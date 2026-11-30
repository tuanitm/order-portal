import { NextRequest, NextResponse } from "next/server";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { getSapClient } from "@/lib/sap-b1/client";
import { recordOrderStatus, notifyCustomerOfStatusChange } from "@/lib/orderHistory";
import { postOrderMessage } from "@/lib/orderMessages";
import { isOrderInAdminScope } from "@/lib/adminScope";
import { audited, logAuditEvent } from "@/lib/auditLog";
import { canEditOrders, resolveSapOrderTarget } from "@/lib/orderSapUpdate";
import { getSapCredentialStatus, sapRequestAsUser, SapPasswordInvalidError } from "@/lib/sap-b1/userCredentials";

const TERMINAL_STATUSES = ["cancelled", "completed", "rejected"];

interface OrderRow {
  order_number: string;
  status: string;
  ar_status: string | null;
  sap_doc_entry: number | null;
  sap_doc_num: number | null;
  sap_card_code: string | null;
}

/**
 * POST /api/admin/orders/[id]/cancel — the admin cancelling an order. This
 * is the ONLY place that should ever set status = 'cancelled' on the admin
 * side (the generic PATCH /api/admin/orders/[id] status dropdown rejects
 * it — see VALID_STATUSES there) because, unlike every other status, it
 * has a SAP-side consequence: if the order was already confirmed and
 * pushed as a SAP Draft Sales Order, that Draft is deleted here too.
 *
 * A Draft (ObjectType 112) is just a proposal sitting in SAP — it hasn't
 * reserved stock or posted anything — so there's nothing to "cancel" there
 * in the accounting sense; deleting it is correct and final. If that
 * delete fails for a reason other than the Draft already being gone, this
 * aborts WITHOUT marking the order cancelled, so the portal's status never
 * drifts from what's actually true in SAP.
 *
 * Already a real SAP Sales Order ("Adm Confirmed"): Admin / Accountant /
 * System Admin can cancel it in SAP from here (POST /Orders(n)/Cancel, as
 * their own SAP user when one is saved in My Profile — else the integration
 * user), then the portal order is cancelled. Only while the SO is still open
 * with nothing delivered / invoiced (resolveSapOrderTarget) and the order is
 * not AR Approved (the Accountant undoes the approval first). If SAP refuses,
 * the portal order is NOT cancelled. An SO already cancelled in SAP just
 * cancels the portal order.
 */
async function POSTHandler(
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
  const order = await queryOne<OrderRow>(
    `SELECT o.order_number, o.status, o.ar_status, o.sap_doc_entry, o.sap_doc_num, COALESCE(o.sap_card_code, u.sap_card_code) AS sap_card_code
       FROM orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.company_id = ? AND o.id = ?`,
    [companyId, orderId]
  );
  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  if (TERMINAL_STATUSES.includes(order.status)) {
    return NextResponse.json({ error: `Order is already ${order.status}` }, { status: 409 });
  }

  let sapCancelled: { docNum: number; asUser: string } | null = null;
  if (order.sap_doc_entry) {
    // Where the order lives in SAP now: a real Sales Order (incl. a Draft added in SAP) or still a Draft.
    let target: Awaited<ReturnType<typeof resolveSapOrderTarget>> | null = null;
    let soAlreadyCancelled = false;
    try {
      target = await resolveSapOrderTarget(order);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/is cancelled/i.test(message)) soAlreadyCancelled = true;
      else if (order.status !== "sap_draft_created") {
        return NextResponse.json({ error: `Can't cancel in SAP — ${message}. Cancel / close it in SAP (e.g. with a return), then use Update Status.` }, { status: 409 });
      }
    }
    if (target?.kind === "order" && !soAlreadyCancelled) {
      if (!canEditOrders(guard.session)) {
        return NextResponse.json({ error: "Only Admin, Accountant or System Admin can cancel an order that is already a SAP Sales Order" }, { status: 403 });
      }
      if (order.ar_status === "approved") {
        return NextResponse.json({ error: `SAP Sales Order ${target.docNum} is already AR Approved — the Accountant must undo the approval first (or cancel it in SAP)` }, { status: 409 });
      }
      // As the admin's own SAP user when saved (My Profile) — the same rule as Push / Update SAP.
      let asUser = "integration user";
      try {
        const cred = !guard.session.isSuperAdmin && guard.session.adminId ? await getSapCredentialStatus(guard.session.adminId) : null;
        if (cred?.sapUserCode && cred.hasPassword) {
          await sapRequestAsUser(guard.session.adminId!, "POST", `/Orders(${target.docEntry})/Cancel`);
          asUser = cred.sapUserCode;
        } else {
          await getSapClient().cancelSalesOrder(target.docEntry);
        }
      } catch (error) {
        if (error instanceof SapPasswordInvalidError) {
          return NextResponse.json({ error: `${error.message} — open My Profile to save your SAP user and password`, code: "sap_password_invalid" }, { status: 428 });
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error("[Admin] Failed to cancel SAP Sales Order:", error);
        return NextResponse.json({ error: `SAP refused to cancel Sales Order ${target.docNum} — order was NOT cancelled`, message }, { status: 502 });
      }
      sapCancelled = { docNum: target.docNum, asUser };
    } else if (!soAlreadyCancelled) try {
      await getSapClient().deleteDraftSalesOrder(target?.docEntry ?? order.sap_doc_entry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // "already gone" — e.g. someone deleted/converted it in SAP directly —
      // is fine to proceed past; anything else blocks the cancellation so
      // the portal doesn't claim cancelled while SAP still has a live Draft.
      const alreadyGone = /does not exist|not found|no matching records/i.test(message);
      if (!alreadyGone) {
        console.error("[Admin] Failed to delete SAP draft on cancel:", error);
        return NextResponse.json(
          { error: "Could not remove the SAP Draft Sales Order — order was NOT cancelled", message },
          { status: 502 }
        );
      }
    }
  }

  await query(`UPDATE orders SET status = 'cancelled' WHERE company_id = ? AND id = ?`, [companyId, orderId]);
  await recordOrderStatus(orderId, "cancelled");
  await notifyCustomerOfStatusChange(orderId, "cancelled");

  const admin = await queryOne<{ full_name: string | null }>(
    `SELECT full_name FROM admin_users WHERE company_id = ? AND id = ?`,
    [companyId, guard.session.adminId]
  );
  await postOrderMessage(orderId, "admin", admin?.full_name || null,
    sapCancelled ? `Cancelled this order (SAP Sales Order ${sapCancelled.docNum} cancelled in SAP).` : "Cancelled this order.");

  await logAuditEvent({
    actorType: "admin", actorId: guard.session.adminId, actorLabel: guard.session.email,
    action: "order_cancel", entityType: "order", entityId: orderId,
    details: { previousStatus: order.status, sapSalesOrderCancelled: sapCancelled },
    request,
  });

  return NextResponse.json({ success: true, sapCancelled });
}

// Failed calls are written to the audit log too (successes log their own detailed entry above).
export const POST = audited({ action: "order_cancel", entityType: "order", entityParam: "id", failuresOnly: true }, POSTHandler);
