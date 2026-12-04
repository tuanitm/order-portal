import type { NextRequest } from "next/server";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * Wrong-password lockout for the one login (/api/auth/login):
 *  - per account: MAX_FAILED_LOGINS wrong passwords in a row lock it for LOCK_MINUTES
 *    (users / admin_users: failed_login_count, locked_until — scripts/migrate_login_lockout.mjs).
 *    A successful login, a forgot-password reset, a password set by Super Admin or "Unlock" on the
 *    Users page clears it. While locked even the right password is refused.
 *  - per network address (in memory, per app process): IP_MAX_FAILURES wrong logins within
 *    LOCK_MINUTES block further tries from that address — stops one machine guessing many accounts.
 *    High enough for an office where everyone shares one public IP.
 * Times are computed in MySQL (NOW()), so app / DB time zones never matter.
 * Before the migration the columns don't exist: the per-account part is skipped, the per-IP part works.
 */
export const MAX_FAILED_LOGINS = 10;
export const LOCK_MINUTES = 20;
export const IP_MAX_FAILURES = 50;

export type LoginTable = "users" | "admin_users";

export function lockedMessage(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `Too many wrong passwords — this account is locked. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

const readyCache = new Map<LoginTable, boolean>();
export async function lockoutReady(table: LoginTable): Promise<boolean> {
  if (readyCache.get(table)) return true;
  try {
    await queryOne(`SELECT failed_login_count, locked_until FROM ${table} LIMIT 0`);
    readyCache.set(table, true);
    return true;
  } catch {
    return false;
  }
}

/** Seconds the account is still locked for (0 = not locked). */
export async function lockedSeconds(table: LoginTable, id: number): Promise<number> {
  if (!(await lockoutReady(table))) return 0;
  const row = await queryOne<{ s: number | null }>(
    `SELECT TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS s FROM ${table} WHERE company_id = ? AND id = ? AND locked_until > NOW()`,
    [getCompanyId(), id]
  );
  return Math.max(0, Number(row?.s ?? 0));
}

/** Count a wrong password; the MAX_FAILED_LOGINS-th in a row locks the account (and restarts the count). */
export async function recordFailedLogin(table: LoginTable, id: number): Promise<{ lockedSeconds: number; failures: number }> {
  if (!(await lockoutReady(table))) return { lockedSeconds: 0, failures: 0 };
  const companyId = getCompanyId();
  await query(`UPDATE ${table} SET failed_login_count = failed_login_count + 1 WHERE company_id = ? AND id = ?`, [companyId, id]);
  const row = await queryOne<{ n: number }>(`SELECT failed_login_count AS n FROM ${table} WHERE company_id = ? AND id = ?`, [companyId, id]);
  const failures = Number(row?.n ?? 0);
  if (failures < MAX_FAILED_LOGINS) return { lockedSeconds: 0, failures };
  await query(
    `UPDATE ${table} SET locked_until = DATE_ADD(NOW(), INTERVAL ${LOCK_MINUTES} MINUTE), failed_login_count = 0 WHERE company_id = ? AND id = ?`,
    [companyId, id]
  );
  return { lockedSeconds: LOCK_MINUTES * 60, failures };
}

/** Clear the count and any lock (successful login, password reset, Unlock). */
export async function clearLoginLock(table: LoginTable, id: number): Promise<void> {
  if (!(await lockoutReady(table))) return;
  await query(
    `UPDATE ${table} SET failed_login_count = 0, locked_until = NULL
      WHERE company_id = ? AND id = ? AND (failed_login_count <> 0 OR locked_until IS NOT NULL)`,
    [getCompanyId(), id]
  );
}

/** Accounts locked right now → seconds left (for the Users page). Empty before the migration. */
export async function currentLocks(table: LoginTable): Promise<Map<number, number>> {
  if (!(await lockoutReady(table))) return new Map();
  const rows = await query<{ id: number; s: number }[]>(
    `SELECT id, TIMESTAMPDIFF(SECOND, NOW(), locked_until) AS s FROM ${table} WHERE company_id = ? AND locked_until > NOW()`,
    [getCompanyId()]
  );
  return new Map(rows.map((r) => [Number(r.id), Math.max(0, Number(r.s))]));
}

// ── per network address ──
interface IpBucket { count: number; resetAt: number }
const g = globalThis as typeof globalThis & { __loginIpFailures?: Map<string, IpBucket> };
const ipFailures = (g.__loginIpFailures ??= new Map());

export function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return request.headers.get("x-real-ip") ?? "unknown";
}

/** Seconds this address is still blocked for (0 = may try). */
export function ipBlockedSeconds(request: NextRequest): number {
  const b = ipFailures.get(clientIp(request));
  if (!b || b.resetAt <= Date.now() || b.count < IP_MAX_FAILURES) return 0;
  return Math.ceil((b.resetAt - Date.now()) / 1000);
}

/** Count a failed login from this address (window LOCK_MINUTES from its first failure). Returns true when it just got blocked. */
export function recordIpFailure(request: NextRequest): boolean {
  const now = Date.now();
  if (ipFailures.size > 10_000) for (const [k, b] of ipFailures) if (b.resetAt <= now) ipFailures.delete(k);
  const key = clientIp(request);
  let b = ipFailures.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + LOCK_MINUTES * 60_000 };
    ipFailures.set(key, b);
  }
  b.count++;
  return b.count === IP_MAX_FAILURES;
}

export const IP_BLOCKED_MESSAGE = "Too many failed logins from this network — please wait and try again later.";
