import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * "Reference" — the customer's reference / PO number, pushed to SAP UDF U_NumAtCard ("Reference No.",
 * size 50 on ORDR / ODRF / OINV). Stored in orders.ref_no (Sales Order) and ar_documents.ref_no (AR Invoice).
 * Not the SAP field NumAtCard: on A/R invoices SAP fills that with its own invoice number.
 * Needs scripts/migrate_ref_no.mjs; before that the columns don't exist (nothing stored / pushed).
 */
export type RefNoTable = "orders" | "ar_documents";
export const REF_NO_MAX = 50;
export const REF_NO_MIGRATION_HINT = "\"Reference\" needs a database update first: node scripts/migrate_ref_no.mjs --apply";

export function cleanRefNo(v: unknown): string | null {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, REF_NO_MAX) || null;
}

export async function refNoReady(table: RefNoTable): Promise<boolean> {
  try {
    await queryOne(`SELECT ref_no FROM ${table} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

export async function getRefNo(table: RefNoTable, id: number): Promise<string | null> {
  try {
    const row = await queryOne<{ ref_no: string | null }>(`SELECT ref_no FROM ${table} WHERE company_id = ? AND id = ?`, [getCompanyId(), id]);
    return row?.ref_no ?? null;
  } catch {
    return null;
  }
}

/** Store it on one or more rows (no-op before the migration). */
export async function setRefNo(table: RefNoTable, ids: number | number[], v: string | null): Promise<void> {
  const list = Array.isArray(ids) ? ids : [ids];
  if (!list.length || !(await refNoReady(table))) return;
  await query(`UPDATE ${table} SET ref_no = ? WHERE company_id = ? AND id IN (${list.map(() => "?").join(",")})`, [v, getCompanyId(), ...list]);
}
