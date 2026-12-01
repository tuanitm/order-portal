import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * The contact phone / email an order gets — from the customer master
 * (customers.phone / customers.email, synced from SAP's BP), falling back to
 * the customer's portal login. Customers can't change these themselves (not at
 * checkout, not on their order); Admin, Accountant and System Admin change
 * them on the order (Edit order). SAP's BP e-mail may hold several addresses
 * ("a@x.vn; b@x.vn") — all of them are kept, as "a@x.vn;b@x.vn" (the order
 * email is the Electronic Invoice email, U_InvEmail, which takes a ";" list).
 */
export async function getCustomerContact(sapCardCode: string | null | undefined, login?: { phone?: string | null; email?: string | null } | null): Promise<{ phone: string | null; email: string | null }> {
  const c = sapCardCode
    ? await queryOne<{ phone: string | null; email: string | null }>(
        `SELECT phone, email FROM customers WHERE company_id = ? AND sap_card_code = ? LIMIT 1`, [getCompanyId(), sapCardCode]
      )
    : null;
  return {
    phone: c?.phone?.trim() || login?.phone?.trim() || null,
    email: allEmails(c?.email) || allEmails(login?.email) || null,
  };
}

/**
 * The order email = the SAP Sales Order's Electronic Invoice email (U_InvEmail,
 * 100 characters). Format: "email address 01; email address 02; …", e.g.
 * "tuan@gmail.com; trongtri@yahoo.com; minhuy@imv.com.vn" — addresses
 * separated by ";" (saved with one space after each ";").
 */
export const ORDER_EMAIL_MAX = 100;
export const ORDER_EMAIL_EXAMPLE = "tuan@gmail.com; trongtri@yahoo.com; minhuy@imv.com.vn";
const EMAIL_RE = /^[^@\s;,]+@[^@\s;,]+\.[^@\s;,]+$/;

/** Lenient split, for stored data (SAP BP e-mail may use ";", "," or spaces). */
function splitEmails(v: unknown): string[] {
  return String(v ?? "").split(/[;,\s]+/).map((e) => e.trim()).filter(Boolean);
}

function joinUnique(list: string[]): string {
  const seen = new Set<string>();
  return list.filter((e) => !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase())).join("; ");
}

export function firstEmail(v: string | null | undefined): string | null {
  return splitEmails(v).find((e) => EMAIL_RE.test(e)) || null;
}

/**
 * Every valid address in a stored value (e.g. the SAP BP e-mail), as "a; b" —
 * invalid parts are skipped, and trailing addresses dropped if the list would
 * not fit the SAP field. Used for defaults, never to validate user input.
 */
export function allEmails(v: string | null | undefined): string | null {
  const out: string[] = [];
  for (const e of splitEmails(v).filter((x) => EMAIL_RE.test(x))) {
    if (joinUnique([...out, e]).length > ORDER_EMAIL_MAX) break;
    out.push(e);
  }
  return joinUnique(out) || null;
}

/**
 * A typed order email: empty = none; otherwise one or more valid addresses
 * separated by ";" ONLY — "tuan@gmail.com; trongtri@yahoo.com". A "," or a
 * space between two addresses is refused. Spaces around ";" are optional;
 * the value is saved as "a@x.vn; b@y.vn".
 */
export function cleanOrderEmails(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  const parts = String(v ?? "").split(";").map((e) => e.trim()).filter(Boolean);
  if (parts.length === 0) return { ok: true, value: null };
  const format = `Separate several emails with ";" — e.g. ${ORDER_EMAIL_EXAMPLE}`;
  const joined = parts.find((e) => /[,\s]/.test(e));
  if (joined) return { ok: false, error: `"${joined}" — ${format}` };
  const bad = parts.find((e) => !EMAIL_RE.test(e));
  if (bad) return { ok: false, error: `"${bad}" is not a valid email address. ${format}` };
  const value = joinUnique(parts);
  if (value.length > ORDER_EMAIL_MAX) return { ok: false, error: `Email is too long — at most ${ORDER_EMAIL_MAX} characters in total (SAP Electronic Invoice email)` };
  return { ok: true, value };
}

/** Staff-entered order email — see cleanOrderEmails. */
export const cleanStaffEmail = cleanOrderEmails;
