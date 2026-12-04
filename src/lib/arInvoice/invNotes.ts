import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * AR Invoice "Invoice notes" (ar_documents.inv_notes) → SAP U_InvNotes ("Notes (Invoice)", size 100),
 * next to Remarks (SAP Comments). Needs scripts/migrate_ar_inv_notes.mjs; before that the column
 * doesn't exist — nothing is stored or pushed, and typing one asks for the migration.
 */
export const AR_INV_NOTES_MAX = 100;
export const AR_INV_NOTES_MIGRATION_HINT = "\"Invoice notes\" needs a database update first: node scripts/migrate_ar_inv_notes.mjs --apply";

export function cleanArInvNotes(v: unknown): string | null {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, AR_INV_NOTES_MAX) || null;
}

export async function arInvNotesReady(): Promise<boolean> {
  try {
    await queryOne(`SELECT inv_notes FROM ar_documents LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

export async function getArInvNotes(id: number): Promise<string | null> {
  try {
    const row = await queryOne<{ inv_notes: string | null }>(`SELECT inv_notes FROM ar_documents WHERE company_id = ? AND id = ?`, [getCompanyId(), id]);
    return row?.inv_notes ?? null;
  } catch {
    return null;
  }
}

/** Store it (no-op before the migration). */
export async function setArInvNotes(id: number, v: string | null): Promise<void> {
  if (!(await arInvNotesReady())) return;
  await query(`UPDATE ar_documents SET inv_notes = ? WHERE company_id = ? AND id = ?`, [v, getCompanyId(), id]);
}
