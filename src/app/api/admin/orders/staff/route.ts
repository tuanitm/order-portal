import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { staffFilterKind } from "@/lib/orderStaffFilter";

/**
 * GET /api/admin/orders/staff — the Orders list "User" dropdown: active staff users, and the
 * viewer's default choice ("" = All for every role). The list itself is still
 * limited to the viewer's data visibility whatever user is picked (see GET /api/admin/orders).
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;
  const users = await query<{ id: number; userid: string | null; full_name: string | null; email: string | null; kind: string; role_name: string }[]>(
    `SELECT a.id, a.userid, a.full_name, a.email, r.kind, r.name AS role_name
       FROM admin_users a
       JOIN admin_roles r ON r.id = a.role_id AND r.company_id = a.company_id
      WHERE a.company_id = ? AND a.is_active = 1 AND r.kind <> 'customer' ${staffFilterKind(guard.session) ? "AND r.kind = ?" : ""}
      ORDER BY COALESCE(NULLIF(a.full_name, ''), a.userid, a.email)`,
    [getCompanyId(), ...(staffFilterKind(guard.session) ? [staffFilterKind(guard.session)!] : [])]
  );
  const me = guard.session.adminId;
  return NextResponse.json({
    me,
    // Every role starts on All (= everything its role's data visibility / permissions allow).
    defaultStaff: "",
    users: users.map((u) => ({
      id: u.id,
      label: `${u.full_name || u.userid || u.email || `#${u.id}`}${u.userid && u.full_name ? ` (${u.userid})` : ""}`,
      role: u.role_name,
      kind: u.kind,
    })),
  });
}
