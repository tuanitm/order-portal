import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * The contact phone / email an order gets — from the customer master
 * (customers.phone / customers.email, synced from SAP's BP), falling back to
 * the customer's portal login. Customers can't change these themselves (not at
 * checkout, not on their order); Admin, Accountant and System Admin change
 * them on the order (Edit order). SAP's BP e-mail may hold several addresses
 * ("a@x.vn; b@x.vn") — the first one is used.
 */
export async function getCustomerContact(sapCardCode: string | null | undefined, login?: { phone?: string | null; email?: string | null } | null): Promise<{ phone: string | null; email: string | null }> {
  const c = sapCardCode
    ? await queryOne<{ phone: string | null; email: string | null }>(
        `SELECT phone, email FROM customers WHERE company_id = ? AND sap_card_code = ? LIMIT 1`, [getCompanyId(), sapCardCode]
      )
    : null;
  return {
    phone: c?.phone?.trim() || login?.phone?.trim() || null,
    email: firstEmail(c?.email) || firstEmail(login?.email) || null,
  };
}

export function firstEmail(v: string | null | undefined): string | null {
  return (v ?? "").split(/[;,\s]+/).map((e) => e.trim()).find((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) || null;
}

/** A staff-entered email: empty = none; otherwise one valid address. */
export function cleanStaffEmail(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  const s = String(v ?? "").trim();
  if (!s) return { ok: true, value: null };
  if (s.length > 255 || !/^[^@\s;,]+@[^@\s;,]+\.[^@\s;,]+$/.test(s)) return { ok: false, error: `"${s}" is not a valid email address` };
  return { ok: true, value: s };
}
