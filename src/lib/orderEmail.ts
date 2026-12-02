// Order email (SAP U_InvEmail) helpers — no server imports, so pages can use them too.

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
