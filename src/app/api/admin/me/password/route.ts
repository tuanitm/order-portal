import { isStrongPassword, WEAK_PASSWORD_ERROR } from "@/lib/passwordPolicy";
import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { getAdminSession } from "@/lib/auth/adminSession";
import { audited } from "@/lib/auditLog";

/**
 * POST /api/admin/me/password — self-service password change for the
 * CURRENTLY logged-in admin (any admin, root or role-scoped — not gated by
 * the "admin-users" permission, which is root-only and about managing
 * other accounts; changing your own password is a different, universal
 * capability). Body: { currentPassword, newPassword }. Requires
 * currentPassword to match, unlike the root-only PATCH on
 * /api/admin/users/[id] which can set any admin's password with no check.
 */
async function POSTHandler(request: NextRequest) {
  const session = await getAdminSession(request);
  if (!session || !session.adminId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { currentPassword, newPassword } = await request.json();
  if (typeof currentPassword !== "string" || typeof newPassword !== "string") {
    return NextResponse.json({ error: "currentPassword and newPassword are required" }, { status: 400 });
  }
  // At least 6 characters, letters and numbers (src/lib/passwordPolicy.ts).
  if (!isStrongPassword(newPassword)) {
    return NextResponse.json({ error: WEAK_PASSWORD_ERROR }, { status: 400 });
  }

  const companyId = getCompanyId();
  const row = await queryOne<{ password_hash: string }>(
    `SELECT password_hash FROM admin_users WHERE company_id = ? AND id = ?`,
    [companyId, session.adminId]
  );
  if (!row) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  const currentValid = await bcrypt.compare(currentPassword, row.password_hash);
  if (!currentValid) {
    return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 });
  }

  const newHash = await bcrypt.hash(newPassword, 12);
  await query(`UPDATE admin_users SET password_hash = ?, must_change_password = FALSE WHERE company_id = ? AND id = ?`, [newHash, companyId, session.adminId]);

  return NextResponse.json({ success: true });
}

// Every call is written to the audit log (who, role, target, request, outcome).
export const POST = audited({ action: "password_change", entityType: "user" }, POSTHandler);
