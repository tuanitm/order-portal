import type { AdminSession } from "@/lib/auth/adminSession";

/**
 * Orders list / Sales Detail "User" filter: every role except System Admin only picks users of
 * its own level (role kind) — an Admin role (Admin NO, Admin SO, Admin CT …) sees Admin users,
 * a Sales role (Sales INST, Sales IMA …) Sales users, an Accountant role Accountant users.
 * System Admin sees everyone (null).
 */
export function staffFilterKind(session: AdminSession): string | null {
  return session.isSuperAdmin ? null : session.kind;
}
