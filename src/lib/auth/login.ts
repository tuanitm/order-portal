import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { isHttpsRequest } from "@/lib/auth/cookies";
import { signStaffToken, homePathForKind, type RoleKind } from "@/lib/auth/adminSession";
import { logAuditEvent } from "@/lib/auditLog";
import {
  MAX_FAILED_LOGINS, LOCK_MINUTES, IP_BLOCKED_MESSAGE, clearLoginLock, ipBlockedSeconds, lockedMessage, lockedSeconds, recordFailedLogin, recordIpFailure,
} from "@/lib/auth/loginLockout";

const JWT_SECRET = process.env.JWT_SECRET || "order-portal-secret-key-change-in-production";

export interface LoginUserRow {
  id: number;
  userid: string | null;
  email: string | null;
  phone: string | null;
  full_name: string;
  mst_code: string | null;
  sap_card_code: string | null;
  sap_card_name: string | null;
  password_hash: string;
  language: "vi" | "en";
  is_active: number;
  approval_status: "pending" | "approved" | "rejected";
  rejection_reason: string | null;
  must_change_password: number;
  /** null for an account with no role yet (treated as a customer). */
  kind: RoleKind | null;
  /** Which table the account lives in: admin_users (staff) or users (customers). */
  account?: "staff" | "customer";
}

/**
 * Find the account an identifier belongs to. Staff (Super Admin / Admin /
 * Sales) live in `admin_users` and sign in by userid or email; customers
 * live in `users` and sign in by userid, SAP code, email, phone or tax code.
 * Staff are checked first, so a staff userid can't be shadowed by a
 * customer's phone number (userid and email are also kept unique across both
 * tables — see userAdmin.findClash).
 */
export async function findUserByIdentifier(identifier: string): Promise<LoginUserRow | null> {
  const value = identifier.trim();
  const lower = value.toLowerCase();
  const phone = value.replace(/[+\-\s()]/g, "");
  const staff = await queryOne<LoginUserRow>(
    `SELECT a.id, a.userid, a.email, a.phone, a.full_name, NULL AS mst_code, NULL AS sap_card_code, NULL AS sap_card_name,
            a.password_hash, 'vi' AS language, a.is_active, 'approved' AS approval_status, NULL AS rejection_reason,
            a.must_change_password, r.kind
       FROM admin_users a
       JOIN admin_roles r ON r.id = a.role_id AND r.company_id = a.company_id AND r.kind <> 'customer'
      WHERE a.company_id = ? AND (LOWER(a.userid) = ? OR LOWER(a.email) = ?)
      ORDER BY (LOWER(a.userid) = ?) DESC, a.id
      LIMIT 1`,
    [getCompanyId(), lower, lower, lower]
  );
  if (staff) return { ...staff, account: "staff" };
  const customer = await queryOne<LoginUserRow>(
    `SELECT u.id, u.userid, u.email, u.phone, u.full_name, u.mst_code, u.sap_card_code, u.sap_card_name, u.password_hash,
            u.language, u.is_active, u.approval_status, u.rejection_reason, u.must_change_password, 'customer' AS kind
       FROM users u
       LEFT JOIN admin_roles r ON r.id = u.role_id
      WHERE u.company_id = ? AND (u.role_id IS NULL OR r.kind = 'customer')
        AND (LOWER(u.userid) = ? OR LOWER(u.sap_card_code) = ? OR LOWER(u.email) = ? OR u.phone = ? OR u.mst_code = ?)
      ORDER BY (LOWER(u.userid) = ?) DESC, (LOWER(u.sap_card_code) = ?) DESC, (LOWER(u.email) = ?) DESC, u.id
      LIMIT 1`,
    [getCompanyId(), lower, lower, lower, phone, value, lower, lower, lower]
  );
  return customer ? { ...customer, account: "customer" } : null;
}

/**
 * The one login for everyone (POST /api/auth/login; /api/admin/login is an
 * alias). Staff come from admin_users, customers from users (see
 * findUserByIdentifier); signs each in accordingly:
 *  - Super Admin / Admin / Sales → staff session (admin-token cookie, 8h),
 *    lands on /admin or /sales;
 *  - Customer → storefront session (auth-token cookie, 30 days with "remember
 *    me"), lands on /customer — after the approval / SAP-block checks.
 * With "change password at next login" set, `redirect` points at the change
 * password page instead. The response also returns `kind`.
 */
/** Count a failed login against the caller's network address; audit the moment it gets blocked. */
async function ipFailure(request: NextRequest, label: string): Promise<void> {
  if (recordIpFailure(request)) {
    await logAuditEvent({ actorType: "customer", actorLabel: label, action: "login_ip_blocked", details: { minutes: LOCK_MINUTES }, request });
  }
}

export async function loginResponse(
  request: NextRequest,
  identifier: unknown,
  password: unknown,
  rememberMe: boolean
): Promise<NextResponse> {
  if (typeof identifier !== "string" || !identifier.trim() || typeof password !== "string" || !password) {
    return NextResponse.json({ error: "Identifier and password are required" }, { status: 400 });
  }
  const value = identifier.trim();
  // Too many wrong logins from this network address → refuse before even looking the account up.
  const ipWait = ipBlockedSeconds(request);
  if (ipWait > 0) {
    return NextResponse.json({ error: IP_BLOCKED_MESSAGE }, { status: 429, headers: { "Retry-After": String(ipWait) } });
  }
  const user = await findUserByIdentifier(value);
  const kind: RoleKind = user?.account === "staff" ? (user.kind ?? "admin") : "customer";
  const actorType = kind === "customer" ? "customer" : "admin";
  const label = user?.email || user?.userid || value;

  if (!user) {
    await ipFailure(request, value);
    await logAuditEvent({ actorType: "customer", actorLabel: value, action: "login_failed", details: { reason: "no_such_account" }, request });
    return NextResponse.json({ error: "Sai tên hoặc mật khẩu!" }, { status: 401 });
  }
  // Locked after too many wrong passwords: refused even with the right one (checked before the password).
  const table = user.account === "staff" ? "admin_users" : "users";
  const lockWait = await lockedSeconds(table, user.id);
  if (lockWait > 0) {
    await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_failed", details: { reason: "account_locked", secondsLeft: lockWait }, request });
    return NextResponse.json({ error: lockedMessage(lockWait), locked: true }, { status: 423, headers: { "Retry-After": String(lockWait) } });
  }
  if (!(await bcrypt.compare(password, user.password_hash))) {
    await ipFailure(request, label);
    const { lockedSeconds: justLocked, failures } = await recordFailedLogin(table, user.id);
    await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_failed", details: { reason: "bad_password", failuresInARow: failures }, request });
    if (justLocked > 0) {
      await logAuditEvent({
        actorType, actorId: user.id, actorLabel: label, action: "account_locked",
        entityType: user.account === "staff" ? "staff" : "user", entityId: user.id,
        details: { failures: MAX_FAILED_LOGINS, minutes: LOCK_MINUTES }, request,
      });
      return NextResponse.json({ error: lockedMessage(justLocked), locked: true }, { status: 423, headers: { "Retry-After": String(justLocked) } });
    }
    return NextResponse.json({ error: "Sai tên hoặc mật khẩu!" }, { status: 401 });
  }
  await clearLoginLock(table, user.id).catch(() => undefined);
  if (!user.is_active) {
    await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_failed", details: { reason: "inactive" }, request });
    return NextResponse.json({ error: "Account is disabled" }, { status: 403 });
  }

  if (kind === "customer") {
    if (user.approval_status === "pending") {
      await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_failed", details: { reason: "pending_approval" }, request });
      return NextResponse.json({ error: "pending_approval", message: "Account is pending admin approval" }, { status: 403 });
    }
    if (user.approval_status === "rejected") {
      await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_failed", details: { reason: "account_rejected" }, request });
      return NextResponse.json(
        { error: "account_rejected", message: "Account registration was rejected", reason: user.rejection_reason || "" },
        { status: 403 }
      );
    }
    if (user.sap_card_code) {
      const customer = await queryOne<{ is_enabled: number }>(
        "SELECT is_enabled FROM customers WHERE company_id = ? AND sap_card_code = ? LIMIT 1",
        [getCompanyId(), user.sap_card_code]
      );
      if (customer && !customer.is_enabled) {
        await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_failed", details: { reason: "sap_customer_blocked" }, request });
        return NextResponse.json(
          { error: "This account was blocked, please contact Admin 0908404678 to enable account again." },
          { status: 403 }
        );
      }
    }
  }

  const home = homePathForKind(kind);
  const mustChangePassword = !!user.must_change_password;
  const redirect = mustChangePassword ? (kind === "customer" ? "/change-password?forced=1" : `${home}/change-password`) : home;
  const response = NextResponse.json({
    success: true,
    kind,
    redirect,
    mustChangePassword,
    user: {
      id: user.id, userid: user.userid, email: user.email, phone: user.phone, fullName: user.full_name,
      sapCardCode: user.sap_card_code, sapCardName: user.sap_card_name, language: user.language, approvalStatus: user.approval_status,
    },
  });

  const secure = isHttpsRequest(request);
  if (kind === "customer") {
    // 30-day token either way; "remember me" only decides whether the cookie outlives the browser.
    const token = jwt.sign({ userId: user.id, email: user.email, fullName: user.full_name }, JWT_SECRET, { expiresIn: "30d" });
    response.cookies.set("auth-token", token, { httpOnly: true, secure, sameSite: "lax", ...(rememberMe ? { maxAge: 30 * 24 * 60 * 60 } : {}), path: "/" });
  } else {
    response.cookies.set("admin-token", signStaffToken(user.id), { httpOnly: true, secure, sameSite: "lax", maxAge: 8 * 60 * 60, path: "/" });
  }

  await logAuditEvent({ actorType, actorId: user.id, actorLabel: label, action: "login_success", details: { kind }, request });
  return response;
}
