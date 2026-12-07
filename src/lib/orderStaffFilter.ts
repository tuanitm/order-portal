import type { AdminSession } from "@/lib/auth/adminSession";

/**
 * Orders list "User" filter: role kinds whose users only pick users of their own level (kind) —
 * an Admin role (Admin NO, Admin SO, Admin CT …) sees Admin users only; a Sales role
 * (Sales INST, Sales IMG …) Sales users only. Accountant and System Admin see everyone (null).
 */
const SAME_LEVEL_KINDS = ["admin", "sales"];

export function staffFilterKind(session: AdminSession): string | null {
  return !session.isSuperAdmin && SAME_LEVEL_KINDS.includes(session.kind) ? session.kind : null;
}
