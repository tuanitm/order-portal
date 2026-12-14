import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * FOC order — orders.is_foc (scripts/migrate_order_foc.mjs): the "FOC" tick on the
 * Admin / Sales create-order dialog, for Settings → FOC customers only. Every line
 * of a FOC order is free: Base Price, Unit Price and FOC Price 0, no discount /
 * promotion / gift, no Reason unless staff pick one — like SAP SO SOO261027032
 * (zero-priced lines, no U_Reason, no U_FOCPrice). A line that does get a FOC
 * Reason (src/lib/focReasonCodes.ts) carries its value in U_FOCPrice (= Base
 * Price by default) / U_FOCLineTotal as on any other order.
 */
export const FOC_ORDER_MIGRATION_HINT = "FOC orders need a database update first: node scripts/migrate_order_foc.mjs --apply";

let readyCache: { at: number; ok: boolean } | null = null;
/** Whether orders.is_foc exists. Cached once true (rechecked every minute while false). */
export async function orderFocReady(): Promise<boolean> {
  if (readyCache && (readyCache.ok || Date.now() - readyCache.at < 60_000)) return readyCache.ok;
  let ok = false;
  try {
    await queryOne(`SELECT is_foc FROM orders LIMIT 0`);
    ok = true;
  } catch {
    ok = false;
  }
  readyCache = { at: Date.now(), ok };
  return ok;
}

/** The order's FOC flag — false when none / the column isn't there yet. */
export async function getOrderFoc(orderId: number): Promise<boolean> {
  try {
    const row = await queryOne<{ is_foc: number | null }>(`SELECT is_foc FROM orders WHERE company_id = ? AND id = ?`, [getCompanyId(), orderId]);
    return !!row?.is_foc;
  } catch {
    return false;
  }
}

export async function setOrderFoc(orderIds: number[], foc: boolean): Promise<void> {
  if (orderIds.length === 0) return;
  await query(
    `UPDATE orders SET is_foc = ? WHERE company_id = ? AND id IN (${orderIds.map(() => "?").join(",")})`,
    [foc ? 1 : 0, getCompanyId(), ...orderIds]
  );
}
