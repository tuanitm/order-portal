import { NextRequest, NextResponse } from "next/server";
import { unreadOrderIds } from "@/lib/staffNotifications";
import { query, queryOne } from "@/lib/db/connection";
import { staffFilterKind } from "@/lib/orderStaffFilter";
import { getCompanyId } from "@/lib/config";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { getOrderAllowedCustomerGroupCodes, orderGroupScopeClause, getAllowedBrandCodes } from "@/lib/adminScope";
import { importSapSalesOrders, sapOrderSourceReady } from "@/lib/sapOrderImport";

/**
 * GET /api/admin/orders — list orders, optional status filter.
 * Scoped by admin user customer group visibility (or config.json masterdata.customerGroup for root).
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;

  const { searchParams } = new URL(request.url);
  const status   = searchParams.get("status")   || "";
  const brand    = searchParams.get("brand")    || "";   // partial match on brand name
  const customer = searchParams.get("customer") || "";   // partial match on sap_card_code OR card_name
  const docNo    = searchParams.get("docNo")    || "";   // matches portal order_number OR sap_doc_num OR sap_so_number
  // "User" filter (admin_users.id; empty = All): orders this staff member created, pushed to SAP
  // (Admin "confirmed"), or approved in SO Approval (Accountant). Applied ON TOP of the
  // viewer's own data visibility below — picking a user never widens what the viewer may see.
  const staffId  = parseInt(searchParams.get("staff") || "", 10);
  const page  = Math.max(1, parseInt(searchParams.get("page")  || "1",  10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "50", 10) || 50));
  const offset = (page - 1) * limit;

  // Sales Orders entered in the SAP client since the last run (at most once a minute from here).
  await importSapSalesOrders({ minGapMs: 60 * 1000, limit: 50 }).catch((e) => console.warn("[Orders] SAP Sales Order sync failed:", e));
  const withSource = await sapOrderSourceReady();

  const companyId = getCompanyId();
  const whereClauses: string[] = ["o.company_id = ?"];
  const params: (string | number)[] = [companyId];

  // Scoping:
  // - Superadmin sees all orders under config.json's masterdata.customerGroup
  // - Scoped (non-root) admin only sees orders under their assigned customer groups
  const allowedGroups = await getOrderAllowedCustomerGroupCodes(guard.session);
  const scope = orderGroupScopeClause(allowedGroups);
  whereClauses.push(scope.sql);
  params.push(...scope.params);
  // …and to the role's Brands (an order is one brand — see the checkout brand split).
  const brands = getAllowedBrandCodes(guard.session);
  if (brands !== null) {
    const list = [...brands];
    whereClauses.push(list.length === 0 ? "1=0" : `EXISTS (SELECT 1 FROM order_lines bl JOIN items bi ON bi.company_id = bl.company_id AND bi.sap_item_code = bl.sap_item_code
      WHERE bl.company_id = o.company_id AND bl.order_id = o.id AND bl.is_gift_line = 0 AND bi.brand_code IN (${list.map(() => "?").join(",")}))`);
    params.push(...list);
  }

  // "Adm Confirmed" and "AR Approved" share one status column on screen (orderStatusDisplay):
  // an order the Accountant approved in SO Approval is listed under AR Approved only.
  if (status === "ar_approved") {
    whereClauses.push("o.status IN ('processing','sap_draft_created','approved') AND o.ar_status = 'approved'");
  } else if (status) {
    whereClauses.push("o.status = ?");
    params.push(status);
    if (["processing", "sap_draft_created", "approved"].includes(status)) whereClauses.push("(o.ar_status IS NULL OR o.ar_status <> 'approved')");
  }
  if (Number.isInteger(staffId) && staffId > 0) {
    // Non-System-Admin roles may only pick users of their own level (see staffFilterKind).
    const sameKind = staffFilterKind(guard.session);
    if (sameKind) {
      const picked = await queryOne<{ kind: string }>(
        `SELECT r.kind FROM admin_users a JOIN admin_roles r ON r.id = a.role_id AND r.company_id = a.company_id WHERE a.company_id = ? AND a.id = ?`,
        [companyId, staffId]
      );
      if (picked?.kind !== sameKind) {
        return NextResponse.json({ error: `You can only filter by users of your own role level` }, { status: 403 });
      }
    }
    whereClauses.push(`(o.created_by_admin_id = ? OR o.sap_pushed_by_admin_id = ? OR o.ar_decided_by = ?
      OR EXISTS (SELECT 1 FROM so_approvals sa WHERE sa.company_id = o.company_id AND sa.order_id = o.id
                 AND sa.admin_user_id = ? AND sa.decision = 'approved' AND sa.undone_at IS NULL))`);
    params.push(staffId, staffId, staffId, staffId);
  }
  if (customer) {
    whereClauses.push("(COALESCE(o.sap_card_code, u.sap_card_code) LIKE ? OR c.card_name LIKE ? OR o.customer_name LIKE ?)");
    const p = `%${customer}%`;
    params.push(p, p, p);
  }
  if (docNo) {
    whereClauses.push("(o.order_number LIKE ? OR CAST(o.sap_doc_num AS CHAR) LIKE ? OR o.sap_so_number LIKE ?)");
    const p = `%${docNo}%`;
    params.push(p, p, p);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  // Brand filter: applied as a HAVING on the correlated subquery alias.
  // We wrap the base query in a subquery so HAVING can reference the alias.
  const brandHaving = brand ? "HAVING brand LIKE ?" : "";
  const brandParam  = brand ? [`%${brand}%`] : [];

  const countSql = brand
    ? `SELECT COUNT(*) AS cnt FROM (
         SELECT o.id,
           (SELECT GROUP_CONCAT(DISTINCT COALESCE(cc2.ocr_name, i2.brand_code) ORDER BY 1 SEPARATOR ', ')
            FROM order_lines ol2
            LEFT JOIN items i2 ON i2.company_id = ol2.company_id AND i2.sap_item_code = ol2.sap_item_code
            LEFT JOIN cost_centers cc2 ON cc2.company_id = ol2.company_id AND cc2.ocr_code = i2.brand_code AND cc2.dimension = 1
            WHERE ol2.company_id = o.company_id AND ol2.order_id = o.id AND ol2.is_gift_line = 0 AND i2.brand_code IS NOT NULL
           ) AS brand
         FROM orders o
         LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
         LEFT JOIN customers c ON c.company_id = o.company_id AND c.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
         ${whereSql}
         ${brandHaving}
       ) t`
    : `SELECT COUNT(*) AS cnt FROM orders o
       LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
       LEFT JOIN customers c ON c.company_id = o.company_id AND c.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
       ${whereSql}`;

  const totalRows = await query<{ cnt: number }[]>(countSql, [...params, ...brandParam]);
  const total = totalRows[0]?.cnt ?? 0;

  const orders = await query(
    `SELECT o.id, o.order_number, o.customer_name, o.subtotal, o.discount_total, o.grand_total,
            o.status, o.sap_doc_entry, o.sap_doc_num, o.sap_so_number, o.created_at, o.ar_status, o.sap_outdated_at,${withSource ? " o.source," : ""}
            u.email AS customer_email, COALESCE(o.sap_card_code, u.sap_card_code) AS sap_card_code,
            c.card_name AS sap_card_name,
            (SELECT GROUP_CONCAT(DISTINCT COALESCE(cc2.ocr_name, i2.brand_code) ORDER BY 1 SEPARATOR ', ')
             FROM order_lines ol2
             LEFT JOIN items i2 ON i2.company_id = ol2.company_id AND i2.sap_item_code = ol2.sap_item_code
             LEFT JOIN cost_centers cc2 ON cc2.company_id = ol2.company_id AND cc2.ocr_code = i2.brand_code AND cc2.dimension = 1
             WHERE ol2.company_id = o.company_id AND ol2.order_id = o.id AND ol2.is_gift_line = 0 AND i2.brand_code IS NOT NULL
            ) AS brand
     FROM orders o
     LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
     LEFT JOIN customers c ON c.company_id = o.company_id AND c.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
     ${whereSql}
     ${brandHaving}
     ORDER BY o.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, ...brandParam, limit, offset]
  );

  // NEW marker: an unread SO Approval notification (approved / rejected / undone …) for this viewer.
  const list = orders as { id: number; is_new?: boolean }[];
  if (guard.session.adminId && list.length) {
    const fresh = await unreadOrderIds(guard.session.adminId, list.map((o) => o.id)).catch(() => new Set<number>());
    for (const o of list) o.is_new = fresh.has(o.id);
  }

  return NextResponse.json({ orders, total, page, totalPages: Math.ceil(total / limit) });
}
