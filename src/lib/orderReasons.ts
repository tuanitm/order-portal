import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { FOC_REASON_CODES, isFocReason } from "@/lib/focReasonCodes";

/**
 * Sales Order line Reason — SAP RDR1.U_Reason, linked to the user table
 * "@MDM_GE_REASON" (Code / Name / U_DocType …). Staff pick it per line in the
 * Admin / Sales create-order dialog; it is stored on order_lines.reason_code
 * and pushed as U_Reason.
 *
 * FOC (free of charge) reasons (src/lib/focReasonCodes.ts) — 301001 BÁN HÀNG
 * GIFT, 302001 FOC, 302002 FOC (Non-price) GWP, 302003 FOC (Non-price) PWP:
 * the line's Base / Unit Price is 0 (no discounts, no promotion / gift program)
 * and its value goes to U_FOCPrice / U_FOCLineTotal instead — the Base Price
 * by default, editable — with the order's U_FOCbefTax / U_FOCTax / U_FOCTotal
 * summed from them, as in SAP (e.g. SO SOO261130038).
 * A whole order can also be FOC (orders.is_foc, src/lib/orderFoc.ts): every
 * line free with FOC Price 0 and no Reason needed (SO SOO261027032).
 */
export { FOC_REASON_CODES, isFocReason };

/**
 * Who may set a line Reason / FOC: Sales and Admin roles only (admin_roles.kind
 * "sales" / "admin") — not Accountant or System Admin. Those can still edit an
 * order that has such lines, but its reasons and FOC prices stay as they are.
 */
export const REASON_INPUT_ERROR = "Only Sales and Admin users can set a line Reason / FOC";

/** "A, b ,C" → ["A", "B", "C"] (trimmed, upper-case, no duplicates). */
export function parseFocCustomers(v: string | null | undefined): string[] {
  return [...new Set(String(v ?? "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean))];
}

/**
 * Settings → "FOC customers" (sync_schedule_settings.foc_customers): the SAP
 * customer codes whose orders may get Reason / FOC lines. Empty — or before
 * scripts/migrate_order_line_reason.mjs — = none.
 */
export async function getFocCustomers(): Promise<string[]> {
  try {
    const row = await queryOne<{ foc_customers: string | null }>(
      `SELECT foc_customers FROM sync_schedule_settings WHERE company_id = ?`, [getCompanyId()]
    );
    return parseFocCustomers(row?.foc_customers);
  } catch {
    return [];
  }
}
export async function isFocCustomer(cardCode: string | null | undefined): Promise<boolean> {
  return !!cardCode && (await getFocCustomers()).includes(cardCode.trim().toUpperCase());
}
export const focCustomerError = (cardCode: string) =>
  `${cardCode} is not a FOC customer — Reason / FOC lines are only for the customers in Settings → FOC customers`;

/**
 * Settings → "FOC fixed reason" (sync_schedule_settings.foc_fixed_reason, scripts/migrate_order_foc.mjs):
 * "OTIC0101=302001, XXXX" — customers whose EVERY Sales Order line must carry that Reason
 * (no code after "=" → 302001). Mirrors SAP's own rule 131001709 "[Reason] must be
 * '302001-FOC' for this order", which the Service Layer only reports at push time —
 * the portal sets the Reason on every line of such an order and refuses any other.
 */
export const DEFAULT_FIXED_FOC_REASON = "302001";
export function parseFocFixedReasons(v: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(v ?? "").split(",")) {
    const [code, reason] = part.split("=").map((x) => x.trim());
    if (!code) continue;
    out[code.toUpperCase()] = (reason || DEFAULT_FIXED_FOC_REASON).trim();
  }
  return out;
}
export const formatFocFixedReasons = (m: Record<string, string>) =>
  Object.entries(m).map(([c, r]) => `${c}=${r}`).join(", ") || null;
export async function getFocFixedReasons(): Promise<Record<string, string>> {
  try {
    const row = await queryOne<{ foc_fixed_reason: string | null }>(
      `SELECT foc_fixed_reason FROM sync_schedule_settings WHERE company_id = ?`, [getCompanyId()]
    );
    return parseFocFixedReasons(row?.foc_fixed_reason);
  } catch {
    return {};
  }
}
/** The Reason every line of this customer's orders must carry, or null. */
export async function fixedFocReasonOf(cardCode: string | null | undefined): Promise<string | null> {
  if (!cardCode) return null;
  return (await getFocFixedReasons())[cardCode.trim().toUpperCase()] ?? null;
}
/** Lines (bought items) whose Reason isn't the customer's fixed one — one problem per line (empty = fine). */
export async function fixedReasonProblems(cardCode: string | null | undefined, lines: { sapItemCode: string; reasonCode?: string | null }[]): Promise<string[]> {
  const fixed = await fixedFocReasonOf(cardCode);
  if (!fixed) return [];
  const bad = lines.filter((l) => (l.reasonCode ?? "") !== fixed);
  if (!bad.length) return [];
  const name = await getOrderReasons().then((rs) => rs.find((r) => r.code === fixed)?.name ?? "").catch(() => "");
  const label = name ? `${fixed}-${name}` : fixed;
  return bad.map((l) => `${l.sapItemCode}: Reason must be '${label}' — SAP requires it on every line for ${cardCode} (Settings → FOC fixed reason)`);
}
export function canEnterOrderReasons(session: { kind: string }): boolean {
  return session.kind === "sales" || session.kind === "admin";
}

export interface OrderReason {
  code: string;
  name: string;
  /** "@MDM_GE_REASON".U_DocType — 10 goods receipt, 20 goods issue, 30 sales, 40 sales return, 50 purchase return, 60 transfer. */
  docType: string | null;
}

const TTL_MS = 30 * 60 * 1000;
let cache: { at: number; reasons: OrderReason[] } | null = null;
let inFlight: Promise<OrderReason[]> | null = null;

/** The full reason list from SAP (cached 30 min; the last list is kept when SAP can't be read). */
export async function getOrderReasons(): Promise<OrderReason[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.reasons;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const rows = await queryHana<{ Code: string; Name: string | null; U_DocType: string | null }>(
        `SELECT "Code", "Name", "U_DocType" FROM "${getHanaSchema()}"."@MDM_GE_REASON" ORDER BY "Code"`
      );
      const reasons = rows.map((r) => ({ code: String(r.Code), name: String(r.Name ?? r.Code), docType: r.U_DocType ?? null }));
      cache = { at: Date.now(), reasons };
      return reasons;
    } catch (e) {
      console.error("[Reasons] Could not read @MDM_GE_REASON from SAP:", e);
      if (cache) return cache.reasons;
      throw e;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Whether order_lines.reason_code exists (scripts/migrate_order_line_reason.mjs has run). */
export async function orderLineReasonReady(): Promise<boolean> {
  try {
    await queryOne(`SELECT reason_code, foc_price, foc_line_total FROM order_lines LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

/** A FOC line's U_FOCLineTotal for the quantity actually pushed: the saved total while the quantity is unchanged, else FOC price x qty. */
export function focLineTotalFor(l: { foc_price: string | number | null; foc_line_total: string | number | null; quantity: number }, qty: number): number {
  if (l.foc_line_total !== null && l.foc_line_total !== undefined && Number(qty) === Number(l.quantity)) return Math.round(Number(l.foc_line_total));
  return Math.round(Number(l.foc_price ?? 0) * Number(qty));
}

/**
 * Validates the reason fields the dialog sends on its lines. Returns the
 * problems (empty = fine). Throws only when SAP's reason list can't be read
 * and a line actually uses a reason.
 */
export async function checkLineReasons(lines: { sapItemCode: string; reasonCode?: string | null; focPrice?: number | null; focLineTotal?: number | null }[]): Promise<string[]> {
  const used = lines.filter((l) => l.reasonCode);
  if (used.length === 0) return [];
  if (!(await orderLineReasonReady())) {
    return ["Line Reason / FOC needs a database update first: node scripts/migrate_order_line_reason.mjs --apply"];
  }
  const known = new Set((await getOrderReasons()).map((r) => r.code));
  const problems: string[] = [];
  for (const l of used) {
    if (!known.has(String(l.reasonCode))) { problems.push(`${l.sapItemCode}: reason ${l.reasonCode} is not in SAP's reason list`); continue; }
    if (!isFocReason(l.reasonCode)) continue;
    for (const [name, v] of [["FOC Price", l.focPrice], ["FOC Total", l.focLineTotal]] as const) {
      if (v !== null && v !== undefined && (!Number.isFinite(Number(v)) || Number(v) < 0)) problems.push(`${l.sapItemCode}: ${name} must be a number of 0 or more`);
    }
  }
  return problems;
}
