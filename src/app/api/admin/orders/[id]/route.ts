import { sortOrderLines } from "@/lib/orderLineSort";
import { markNotificationsRead } from "@/lib/staffNotifications";
import { NextRequest, NextResponse } from "next/server";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { recordOrderStatus, notifyCustomerOfStatusChange } from "@/lib/orderHistory";
import { isOrderInAdminScope } from "@/lib/adminScope";
import { getVatRates } from "@/lib/vatRates";
import { getOrderReasons } from "@/lib/orderReasons";
import { audited } from "@/lib/auditLog";
import { checkSapTotalSafely, sapTotalMismatchMessage } from "@/lib/orderSapTotal";
import { sapSourcedEditLock } from "@/lib/orderSapUpdate";

// 'cancelled' is deliberately excluded — cancelling can mean deleting the
// order's SAP Draft Sales Order too, so it only ever goes through the
// dedicated POST /api/admin/orders/[id]/cancel, never this generic setter.
const VALID_STATUSES = ["draft", "submitted", "processing", "sap_draft_created", "approved", "delivered", "rejected", "completed"];

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;

  const { id } = await params;
  const orderId = parseInt(id, 10);
  if (isNaN(orderId)) return NextResponse.json({ error: "Invalid order ID" }, { status: 400 });

  if (!(await isOrderInAdminScope(guard.session, orderId))) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  const companyId = getCompanyId();
  const order = await queryOne(
    `SELECT o.*, u.email AS customer_email, COALESCE(o.sap_card_code, u.sap_card_code) AS sap_card_code,
            c.card_name AS sap_card_name, au.email AS created_by_admin_email,
            eu.email AS edited_by_email, su.email AS sap_updated_by_email
     FROM orders o
     LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
     LEFT JOIN customers c ON c.company_id = o.company_id AND c.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
     LEFT JOIN admin_users au ON au.company_id = o.company_id AND au.id = o.created_by_admin_id
     LEFT JOIN admin_users eu ON eu.company_id = o.company_id AND eu.id = o.edited_by_admin_id
     LEFT JOIN admin_users su ON su.company_id = o.company_id AND su.id = o.sap_updated_by_admin_id
     WHERE o.company_id = ? AND o.id = ?`,
    [companyId, orderId]
  );
  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  // A Sales Order entered in SAP that went to SAP's Approval Status Report: edit it in SAP only.
  const sapEditLock = await sapSourcedEditLock(order as { source?: string | null; sap_doc_entry: number | null }).catch(() => null);

  // Brand is looked up live from the item's CURRENT brand_code (not
  // snapshotted at order time, unlike item_name) — joined to cost_centers
  // (dimension 1) for a readable name, falling back to the raw code if the
  // cost center sync hasn't run or no longer has it.
  const rawLines = await query<{ id: number; sap_item_code: string; is_gift_line: number; source_line_id: number | null; vat_group: string | null }[]>(
    `SELECT ol.*, i.brand_code, COALESCE(cc.ocr_name, i.brand_code) AS brand_name, i.vat_group
     FROM order_lines ol
     LEFT JOIN items i ON i.company_id = ol.company_id AND i.sap_item_code = ol.sap_item_code
     LEFT JOIN cost_centers cc ON cc.company_id = ol.company_id AND cc.ocr_code = i.brand_code AND cc.dimension = 1
     WHERE ol.company_id = ? AND ol.order_id = ?`,
    [companyId, orderId]
  );

  // VAT % from the item's SAP VAT group (null = unknown). The page computes the
  // amounts itself from line_total, so they follow Cfm Qty edits immediately.
  const vatRates = await getVatRates();
  // Line Reason names (SAP "@MDM_GE_REASON") — only looked up when a line has a reason.
  const reasonNames = new Map<string, string>();
  if (rawLines.some((l) => (l as { reason_code?: string | null }).reason_code)) {
    for (const r of await getOrderReasons().catch(() => [])) reasonNames.set(r.code, r.name);
  }
  const lines = sortOrderLines(rawLines).map((l) => {
    const reason = (l as { reason_code?: string | null }).reason_code ?? null;
    return { ...l, vat_rate: l.vat_group ? vatRates.get(l.vat_group) ?? null : null, reason_name: reason ? reasonNames.get(reason) ?? null : null };
  });

  // SAP SO total vs the portal's (live from HANA) — the page warns when they differ.
  const totalCheck = (order as { sap_doc_entry?: number | null }).sap_doc_entry ? await checkSapTotalSafely(orderId) : null;
  const sapTotal = totalCheck ? { ...totalCheck, message: totalCheck.matches ? null : sapTotalMismatchMessage(totalCheck) } : null;

  // Opened → this order's NEW marker / inbox notifications (approved / rejected …) are read.
  if (guard.session.adminId) await markNotificationsRead(guard.session.adminId, { orderId }).catch(() => undefined);
  return NextResponse.json({ order: { ...(order as object), sap_edit_lock: sapEditLock }, lines, sapTotal });
}

/** PATCH /api/admin/orders/[id] — update status. Body: { status: string } */
async function PATCHHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;

  const { id } = await params;
  const orderId = parseInt(id, 10);
  if (isNaN(orderId)) return NextResponse.json({ error: "Invalid order ID" }, { status: 400 });

  if (!(await isOrderInAdminScope(guard.session, orderId))) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  const body = await request.json();
  if (!VALID_STATUSES.includes(body.status)) {
    return NextResponse.json({ error: `status must be one of: ${VALID_STATUSES.join(", ")}` }, { status: 400 });
  }

  const companyId = getCompanyId();
  const current = await queryOne<{ status: string }>(`SELECT status FROM orders WHERE company_id = ? AND id = ?`, [companyId, orderId]);
  if (!current) return NextResponse.json({ error: "Order not found" }, { status: 404 });

  await query(`UPDATE orders SET status = ? WHERE company_id = ? AND id = ?`, [body.status, companyId, orderId]);
  if (current.status !== body.status) {
    await recordOrderStatus(orderId, body.status);
    await notifyCustomerOfStatusChange(orderId, body.status);
  }
  return NextResponse.json({ success: true });
}

// Every call is written to the audit log (who, role, target, request, outcome).
export const PATCH = audited({ action: "order_update", entityType: "order", entityParam: "id" }, PATCHHandler);
