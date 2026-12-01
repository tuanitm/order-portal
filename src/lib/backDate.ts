import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { vnToday } from "@/lib/vnTime";

/**
 * Settings → "SO AR RR back date" (sync_schedule_settings.allow_back_date,
 * default off — scripts/migrate_back_date.mjs). Off: the date of a Sales
 * Order, AR Invoice or Return Request can't be before today (Vietnam date) —
 * e.g. on 01/12 neither 30/11 nor any earlier day. On: any date.
 *
 * Before the migration has run the column doesn't exist — treated as off.
 */
export async function getAllowBackDate(): Promise<boolean> {
  try {
    const row = await queryOne<{ allow_back_date: number | null }>(
      `SELECT allow_back_date FROM sync_schedule_settings WHERE company_id = ?`, [getCompanyId()]
    );
    return !!row?.allow_back_date;
  } catch {
    return false;
  }
}

/** Whether orders.doc_date exists (scripts/migrate_back_date.mjs has run). */
export async function orderDocDateReady(): Promise<boolean> {
  try {
    await queryOne(`SELECT doc_date FROM orders LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

/** The order's chosen SO date (YYYY-MM-DD), or null (none chosen / column not there yet). */
export async function getOrderDocDate(orderId: number): Promise<string | null> {
  try {
    const row = await queryOne<{ d: string | null }>(
      `SELECT DATE_FORMAT(doc_date, '%Y-%m-%d') AS d FROM orders WHERE company_id = ? AND id = ?`, [getCompanyId(), orderId]
    );
    return row?.d ?? null;
  } catch {
    return null;
  }
}

/**
 * Null when `date` (YYYY-MM-DD) may be used; else the error to show. A date
 * the document already had (`unchanged`) is always kept — re-saving a draft
 * made yesterday doesn't fail on its own old date.
 */
export function backDateError(label: string, date: string, allowBackDate: boolean, unchanged?: string | null): string | null {
  if (allowBackDate || !date || date === unchanged) return null;
  const today = vnToday();
  if (date >= today) return null;
  const dmy = (d: string) => d.split("-").reverse().join("/");
  return `${label} ${dmy(date)} is before today (${dmy(today)}) — back dates are not allowed (Settings → SO AR RR back date)`;
}
