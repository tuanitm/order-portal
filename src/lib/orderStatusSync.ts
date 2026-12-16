import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { getSapClient } from "@/lib/sap-b1/client";
import { recordOrderStatus, notifyCustomerOfStatusChange } from "@/lib/orderHistory";
import { refreshSapOrder } from "@/lib/sapOrderImport";
import { queryHana, getHanaSchema } from "@/lib/hana/client";

/**
 * Map SAP Sales Order DocumentStatus + Cancelled flag to the portal's orders.status ENUM.
 *
 * SAP DocumentStatus values (Service Layer BoStatus):
 *   "bost_Open"       → Sales Order is open / approved in SAP
 *   "bost_Delivered"  → Delivery Note has been issued
 *   "bost_Close"      → closed (ORDR.DocStatus 'C'; "bost_Closed" is kept for the old spelling):
 *                       "completed" when a line was copied to a Delivery / AR Invoice, else the SO was
 *                       closed by hand with nothing delivered → "cancelled" (see soHasTargetDocument)
 *   "bost_Paid"       → paid (invoices)
 * Cancelled = "tYES"  → order was cancelled in SAP
 */
export function mapSapStatusToPortal(
  docStatus: string | null,
  cancelled: string | null
): string {
  if (cancelled === "tYES") return "cancelled";
  switch (docStatus) {
    case "bost_Close":
    case "bost_Closed":
    case "bost_Paid":      return "completed";
    case "bost_Delivered": return "delivered";
    case "bost_Open":
    default:               return "approved";
  }
}

/**
 * Whether any line of the SAP Sales Order was copied to a target document (Delivery / AR Invoice):
 * RDR1.TrgetEntry — the Service Layer's DocumentLines carry no target field. A closed SO with no
 * target was closed by hand in SAP (nothing will ever be delivered on it), which the portal shows as
 * "cancelled" (user's rule, 2026-12-16). null = HANA couldn't be read (the caller keeps "completed").
 */
export async function soHasTargetDocument(docEntry: number): Promise<boolean | null> {
  try {
    const [row] = await queryHana<{ N: number | string }>(
      `SELECT COUNT(*) AS "N" FROM "${getHanaSchema()}"."RDR1" WHERE "DocEntry" = ${Number(docEntry)} AND "TrgetEntry" IS NOT NULL`
    );
    return Number(row?.N ?? 0) > 0;
  } catch (e) {
    console.warn(`[OrderStatusSync] SO ${docEntry}: target documents not read from HANA:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Fetch the SAP Sales Order status for one portal order and write it back:
 *   - sap_so_number  ← SAP U_DocNo (e.g. "SOO261015001")
 *   - status         ← mapped from SAP DocStatus / Cancelled
 *
 * Queries /Orders(docEntry) — the confirmed Sales Order endpoint, not
 * /Drafts.  Returns unchanged state when:
 *   - The order has no sap_doc_entry (never pushed to SAP)
 *   - The /Orders(docEntry) endpoint 404s (draft not yet approved in SAP)
 *
 * Safe to call repeatedly — idempotent when nothing changed.
 * Used by:
 *   - POST /api/admin/orders/[id]/sync-status (manual "Update Status" button)
 *   - runScheduledSync (cron, via scheduledSync.ts)
 */
export async function syncOneOrderStatusFromSap(orderId: number): Promise<{
  sapSoNumber: string | null;
  sapStatus: string | null;
  portalStatus: string;
  changed: boolean;
}> {
  const companyId = getCompanyId();
  const order = await queryOne<{
    id: number;
    order_number: string;
    sap_doc_entry: number | null;
    status: string;
    sap_so_number: string | null;
  }>(
    `SELECT id, order_number, sap_doc_entry, status, sap_so_number FROM orders WHERE company_id = ? AND id = ?`,
    [companyId, orderId]
  );
  if (!order) throw new Error(`Order ${orderId} not found`);
  if (!order.sap_doc_entry) {
    return { sapSoNumber: null, sapStatus: null, portalStatus: order.status, changed: false };
  }
  // A Sales Order copied from SAP (orders.source = 'sap') is re-copied whole — header, lines,
  // status incl. "delivered" for a (partly) delivered one — see src/lib/sapOrderImport.ts.
  const copied = await refreshSapOrder(orderId).catch(() => null);
  if (copied) {
    return { sapSoNumber: order.sap_so_number, sapStatus: null, portalStatus: copied.status, changed: copied.changed };
  }

  const sap = getSapClient();
  const sapOrder = await sap.getSalesOrderStatus(order.sap_doc_entry, order.order_number);

  // null → draft not yet converted to a confirmed Sales Order in SAP
  if (!sapOrder) {
    return { sapSoNumber: order.sap_so_number, sapStatus: null, portalStatus: order.status, changed: false };
  }

  const newSoNumber = sapOrder.U_DocNo || null;
  let newPortalStatus = mapSapStatusToPortal(sapOrder.DocStatus, sapOrder.Cancelled);
  // Closed in SAP without any Delivery / AR Invoice = closed by hand → cancelled, not completed.
  if (newPortalStatus === "completed" && sapOrder.DocStatus !== "bost_Paid" && (await soHasTargetDocument(sapOrder.DocEntry)) === false) {
    newPortalStatus = "cancelled";
  }
  const changed =
    newSoNumber !== order.sap_so_number ||
    newPortalStatus !== order.status;

  if (changed) {
    await query(
      `UPDATE orders SET sap_so_number = ?, status = ? WHERE company_id = ? AND id = ?`,
      [newSoNumber, newPortalStatus, companyId, orderId]
    );
    if (newPortalStatus !== order.status) {
      await recordOrderStatus(orderId, newPortalStatus);
      await notifyCustomerOfStatusChange(orderId, newPortalStatus);
    }
  }

  return {
    sapSoNumber: newSoNumber,
    sapStatus: sapOrder.DocStatus,
    portalStatus: newPortalStatus,
    changed,
  };
}