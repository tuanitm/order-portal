import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * Settings → "Allow Selling Expired" (sync_schedule_settings.allow_selling_expired,
 * default ON — scripts/migrate_allow_selling_expired.mjs). Some expired items
 * may still be sold. When ON, and ONLY for a customer with no Customer Required
 * Shelf-life rule for the item (default range 0–100 %), a Sales Order line whose
 * item has an expired batch (remaining shelf life 0 %) in the warehouse is pushed
 * with U_ReqSLFrom = -100, as SAP users enter it (e.g. SO 11976 / SOO261123035,
 * A1500009). Otherwise SAP's stock check refuses it ("(181001701) Insufficient stock at lines").
 * A customer with a rule (e.g. 70–100 %) keeps that range — the setting doesn't apply.
 *
 * Before the migration has run the column doesn't exist — treated as ON (the default).
 */
export async function getAllowSellingExpired(): Promise<boolean> {
  try {
    const row = await queryOne<{ allow_selling_expired: number | null }>(
      `SELECT allow_selling_expired FROM sync_schedule_settings WHERE company_id = ?`, [getCompanyId()]
    );
    return row?.allow_selling_expired == null ? true : !!row.allow_selling_expired;
  } catch {
    return true;
  }
}

/** U_ReqSLFrom for an item that has an expired batch, when selling expired items is allowed. */
export const EXPIRED_SHELF_LIFE_FROM = -100;

/** True when the item's lowest remaining shelf life (computeBatchShelfLifePct, clamped at 0) is 0 % — expired. */
export function isExpiredShelfLife(pct: number | null | undefined): boolean {
  return pct != null && pct <= 0;
}
