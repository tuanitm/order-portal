import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * "Invoice notes" — the order's invoice remark (orders.inv_remark), pushed to the SAP Sales Order's
 * U_InvNotes ("Notes (Invoice)", e.g. the customer's PO number). The order's own Remark stays SAP Comments.
 * Needs scripts/migrate_order_inv_remark.mjs; before that the column doesn't exist (nothing stored / pushed).
 */
export const INV_REMARK_MAX = 100; // CUFD ORDR.U_InvNotes EditSize

export function cleanInvRemark(v: unknown): string | null {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, INV_REMARK_MAX) || null;
}

export async function invRemarkReady(): Promise<boolean> {
  try {
    await queryOne(`SELECT inv_remark FROM orders LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

/** The order's invoice remark, or null (none / column not there yet). */
export async function getOrderInvRemark(orderId: number): Promise<string | null> {
  try {
    const row = await queryOne<{ inv_remark: string | null }>(
      `SELECT inv_remark FROM orders WHERE company_id = ? AND id = ?`, [getCompanyId(), orderId]
    );
    return row?.inv_remark ?? null;
  } catch {
    return null;
  }
}

export const INV_REMARK_MIGRATION_HINT = "\"Invoice notes\" needs a database update first: node scripts/migrate_order_inv_remark.mjs --apply";
