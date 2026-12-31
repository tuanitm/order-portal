import { getThousandSeparator } from "@/lib/numberFormatServer";
import { fmtNum } from "@/lib/numberFormat";
import { backDateError, getAllowBackDate } from "@/lib/backDate";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId, isFillOwnerEnabled } from "@/lib/config";
import type { AdminSession } from "@/lib/auth/adminSession";
import { getAllowedBrandCodes, getAllowedItemGroupCodes, getOrderAllowedCustomerGroupCodes, groupScopeClause, brandScopeClause } from "@/lib/adminScope";
import { getAdminWarehouseCodes } from "@/lib/adminWarehouses";
import { getCustomerForAdmin } from "@/lib/adminOrderCreate";
import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { vatRateOf } from "@/lib/arInvoice/service";
import { getSapClient } from "@/lib/sap-b1/client";
import { ensureUserSapSession, sapRequestAsUser, SapPasswordInvalidError } from "@/lib/sap-b1/userCredentials";
import { SapSessionExpiredError } from "@/lib/sap-b1/userSession";

/**
 * Return Request — entered on the portal by System Admin, Accountant and
 * Admin (menu after "AR Invoice (CK)"). One customer per request. Lines are
 * typed in (item search) or pulled from posted SAP AR Invoices, found by
 * U_DocNo (AR. No), NumAtCard, or U_InvSeri + NumAtCard; several invoices can
 * be pulled into one request, and every line can then be removed, added, or
 * have its return quantity / price / notes changed.
 *
 * Pulling an invoice: SAP keeps each item's contract / promotion discount as
 * its own negative line (CK99999998 / CK99999999, U_PM_Type 98 / 20, linked by
 * U_PM_BaseLine "n-ItemCode") — those are folded into their item line, so the
 * default return price is what the customer actually paid per unit (net), with
 * the price before discount kept for reference. Free goods (U_PM_Type 31) come
 * in at price 0. A line can't return more than the invoice line's quantity
 * minus what other (not cancelled) return requests already return from it.
 *
 * Status: draft (editable by its creator / Super Admin) → submitted (locked) ·
 * cancelled. Submit = add it to SAP as a Return Request (ORRR, POST
 * /ReturnRequest) as the user's own SAP user — only when SAP accepts it does
 * the request become "submitted" (SAP DocNum + U_DocNo SRR… recorded, and the
 * portal no. becomes the SRR no.); when SAP refuses it stays a draft with the
 * error. A request in SAP can't be reopened or cancelled here (do that in SAP). Data permissions, as in the other modules: customers within the
 * user's customer groups / channels; items (typed in AND pulled from an
 * invoice) within their role's Brands and Product Groups — an invoice line
 * outside them is shown but can't be returned. Requests are listed / opened
 * only within the user's Brands (return_requests.brand_code).
 *
 * One Brand per Return Request (like orders / AR Invoices): when the lines of
 * one save span several Brands (OITM.U_ProdBrand), the request is split —
 * one Return Request per Brand, each with its own lines, totals and only its
 * own invoices' "ĐCG HĐ …" remarks.
 *
 * Mirrors SAP's own Return Request (ORRR / RRR1, e.g. DocNum 427 SRR261130001):
 * header U_SReType = return type (401 Trả lại hàng bán, 402 Giảm giá hàng bán);
 * line U_Reason = reason (@MDM_GE_REASON: 401001, 402001, 302001 FOC for
 * returned free goods), U_BaseRef = the AR. No, U_BaseLine = the invoice
 * LineNum; return price = the invoice price after its discount lines
 * (55,556 − 2,222 − 16,667 = 36,667 on SRR261130001).
 */

export const RETURN_TYPES: { code: string; name: string }[] = [
  { code: "401", name: "Trả lại hàng bán" },
  { code: "402", name: "Giảm giá hàng bán" },
];

/** Default line reason for a return type (free goods returned under 401 → 302001 FOC). */
export function defaultReason(returnType: string, gift = false): string {
  if (returnType === "402") return "402001";
  return gift ? "302001" : "401001";
}

export type ReturnStatus = "draft" | "submitted" | "cancelled";

export class ReturnRequestError extends Error {
  constructor(message: string, public status = 400, public code?: string) { super(message); }
}

/** Who may use Return Request: System Admin, Admin, Accountant (not Sales). */
export function canUseReturnRequests(session: AdminSession): boolean {
  return session.isSuperAdmin || session.kind === "admin" || session.kind === "account";
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? 0 : Number(v));
const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
const S = () => `"${getHanaSchema()}"`;
const round2 = (v: number) => Math.round(v * 100) / 100;
const isoDate = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);

export interface ReturnLineInput {
  itemCode: string;
  /** SAP U_Reason (@MDM_GE_REASON). */
  reasonCode?: string | null;
  quantity: number;
  unitPrice: number;
  vatGroup?: string | null;
  lineNotes?: string | null;
  /** Set when the line came from an AR Invoice line. */
  base?: { docEntry: number; lineNum: number } | null;
}

export interface ReturnRequestInput {
  cardCode: string;
  /** SAP U_SReType: 401 Trả lại hàng bán · 402 Giảm giá hàng bán. */
  returnType?: string | null;
  docDate: string;
  warehouseCode?: string | null;
  reason?: string | null;
  comments?: string | null;
  lines: ReturnLineInput[];
}

export interface ReturnRequestRow {
  id: number;
  doc_number: string;
  status: ReturnStatus;
  sap_card_code: string;
  card_name: string | null;
  return_type: string;
  /** SAP U_ProdBrand of the lines (one Brand per request). */
  brand_code: string | null;
  doc_date: string;
  warehouse_code: string | null;
  reason: string | null;
  comments: string | null;
  total_before_vat: number;
  vat_sum: number;
  doc_total: number;
  created_by: number | null;
  created_by_label: string | null;
  submitted_at: string | null;
  /** SAP Return Request (ORRR) once submitted. */
  sap_doc_entry: number | null;
  sap_doc_num: number | null;
  sap_doc_no: string | null;
  posted_sap_user: string | null;
  last_error: string | null;
  /** portal | sap (entered in the SAP client, synced in — read-only). */
  source: string;
  /** ORRR.DocStatus: O open · C closed. */
  sap_status: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReturnLineRow {
  line_no: number;
  item_code: string;
  item_name: string | null;
  uom: string | null;
  quantity: number;
  unit_price: number;
  vat_group: string | null;
  line_total: number;
  line_notes: string | null;
  reason_code: string | null;
  base_doc_entry: number | null;
  base_doc_num: number | null;
  base_doc_no: string | null;
  base_num_at_card: string | null;
  base_inv_seri: string | null;
  base_doc_date: string | null;
  base_line_num: number | null;
  base_qty: number | null;
  base_price: number | null;
  base_net_price: number | null;
}

const COLS = `r.id, r.doc_number, r.status, r.sap_card_code, r.card_name, r.return_type, r.brand_code, DATE_FORMAT(r.doc_date, '%Y-%m-%d') AS doc_date, r.warehouse_code, r.reason, r.comments,
  r.total_before_vat, r.vat_sum, r.doc_total, r.created_by, r.created_by_label, r.submitted_at,
  r.sap_doc_entry, r.sap_doc_num, r.sap_doc_no, r.posted_sap_user, r.last_error, r.source, r.sap_status, r.created_at, r.updated_at`;
const LINE_COLS = `line_no, item_code, item_name, uom, quantity, unit_price, vat_group, line_total, line_notes, reason_code, base_doc_entry, base_doc_num, base_doc_no,
  base_num_at_card, base_inv_seri, DATE_FORMAT(base_doc_date, '%Y-%m-%d') AS base_doc_date, base_line_num, base_qty, base_price, base_net_price`;

/** Customer groups / channels AND Brands the user may see (alias r = return_requests, c = customers). */
async function customerScopeSql(session: AdminSession) {
  const cust = groupScopeClause(await getOrderAllowedCustomerGroupCodes(session), ["c.cus_grp01", "c.cus_grp02", "c.cus_grp03"]);
  const brand = brandScopeClause(getAllowedBrandCodes(session), "r.brand_code");
  // A request without a brand (no brand on its items) stays visible to everyone in the customer scope.
  // SAP links belong to one SAP company DB — requests of another one (e.g. the test DB) are hidden.
  return {
    sql: `${cust.sql} AND (r.brand_code IS NULL OR r.brand_code = '' OR ${brand.sql}) AND (r.sap_db IS NULL OR r.sap_db = ?)`,
    params: [...cust.params, ...brand.params, getHanaSchema()],
  };
}

/**
 * The user's item permissions as an OITM condition (alias I): Brands (U_ProdBrand)
 * and Product Groups (any of U_ItemCat01..06, sub-groups included) — the same
 * rule as Inventory and the other modules. "" = no limit; "1 = 0" = nothing.
 */
async function itemPermissionSql(session: AdminSession): Promise<string> {
  const parts: string[] = [];
  const brands = getAllowedBrandCodes(session);
  if (brands !== null) parts.push(brands.size ? `I."U_ProdBrand" IN (${[...brands].map(lit).join(",")})` : "1 = 0");
  const groups = await getAllowedItemGroupCodes(session);
  if (groups !== null) {
    const g = [...groups].map(lit).join(",");
    parts.push(groups.size ? `(${["01", "02", "03", "04", "05", "06"].map((n) => `I."U_ItemCat${n}" IN (${g})`).join(" OR ")})` : "1 = 0");
  }
  return parts.join(" AND ");
}

/** These items' Brand (U_ProdBrand), and which of them the user may work with (brands + product groups). */
async function itemInfo(session: AdminSession, codes: string[]): Promise<{ brand: Map<string, string | null>; permitted: Set<string> }> {
  const list = [...new Set(codes.filter(Boolean))];
  if (!list.length) return { brand: new Map(), permitted: new Set() };
  const perm = await itemPermissionSql(session);
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT I."ItemCode", I."U_ProdBrand", ${perm ? `CASE WHEN ${perm} THEN 1 ELSE 0 END` : "1"} AS "OK"
       FROM ${S()}."OITM" I WHERE I."ItemCode" IN (${list.map(lit).join(",")})`
  );
  return {
    brand: new Map(rows.map((r) => [String(r.ItemCode), str(r.U_ProdBrand)])),
    permitted: new Set(rows.filter((r) => num(r.OK) === 1).map((r) => String(r.ItemCode))),
  };
}

/** SAP's return reasons (@MDM_GE_REASON) for return requests: 401… / 402… / 302… (FOC). */
export async function getReturnReasons(): Promise<{ code: string; name: string; type: string }[]> {
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT "Code", "Name", "U_Type" FROM ${S()}."@MDM_GE_REASON" WHERE "U_Type" IN ('401', '402', '302') ORDER BY "Code"`
  ).catch(() => []);
  const list = rows.map((r) => ({ code: String(r.Code), name: String(r.Name ?? r.Code), type: String(r.U_Type ?? "") }));
  return list.length ? list : [
    { code: "401001", name: "Trả lại hàng bán", type: "401" }, { code: "402001", name: "Giảm giá hàng bán", type: "402" }, { code: "302001", name: "FOC", type: "302" },
  ];
}

function guard(session: AdminSession) {
  if (!canUseReturnRequests(session)) throw new ReturnRequestError("Return Request is for System Admin, Admin and Accountant users", 403);
}

// ── List / read ────────────────────────────────────────────────────────

export interface ReturnListFilters { status?: string; search?: string; from?: string; to?: string }

export async function listReturnRequests(session: AdminSession, f: ReturnListFilters) {
  guard(session);
  const scope = await customerScopeSql(session);
  const where = ["r.company_id = ?", scope.sql];
  const params: unknown[] = [getCompanyId(), ...scope.params];
  if (f.status && f.status !== "all") { where.push("r.status = ?"); params.push(f.status); }
  if (f.from && DATE_RE.test(f.from)) { where.push("r.doc_date >= ?"); params.push(f.from); }
  if (f.to && DATE_RE.test(f.to)) { where.push("r.doc_date <= ?"); params.push(f.to); }
  if (f.search?.trim()) {
    const like = `%${f.search.trim()}%`;
    where.push(`(r.doc_number LIKE ? OR r.sap_card_code LIKE ? OR r.card_name LIKE ? OR r.reason LIKE ? OR r.comments LIKE ?
      OR EXISTS (SELECT 1 FROM return_request_lines l WHERE l.company_id = r.company_id AND l.return_request_id = r.id
                 AND (l.item_code LIKE ? OR l.item_name LIKE ? OR l.base_doc_no LIKE ? OR l.base_num_at_card LIKE ?)))`);
    params.push(like, like, like, like, like, like, like, like, like);
  }
  const rows = await query<(ReturnRequestRow & { line_count: number; invoices: string | null })[]>(
    `SELECT ${COLS},
            (SELECT COUNT(*) FROM return_request_lines l WHERE l.company_id = r.company_id AND l.return_request_id = r.id) AS line_count,
            (SELECT GROUP_CONCAT(DISTINCT l.base_doc_no ORDER BY l.base_doc_no SEPARATOR ', ') FROM return_request_lines l
              WHERE l.company_id = r.company_id AND l.return_request_id = r.id AND l.base_doc_no IS NOT NULL) AS invoices
       FROM return_requests r
       LEFT JOIN customers c ON c.company_id = r.company_id AND c.sap_card_code = r.sap_card_code
      WHERE ${where.join(" AND ")} ORDER BY r.id DESC LIMIT 500`,
    params
  );
  return { rows };
}

async function loadRequest(session: AdminSession, id: number): Promise<ReturnRequestRow | null> {
  const scope = await customerScopeSql(session);
  return queryOne<ReturnRequestRow>(
    `SELECT ${COLS} FROM return_requests r LEFT JOIN customers c ON c.company_id = r.company_id AND c.sap_card_code = r.sap_card_code
      WHERE r.company_id = ? AND r.id = ? AND ${scope.sql}`,
    [getCompanyId(), id, ...scope.params]
  );
}

export async function getReturnRequest(session: AdminSession, id: number) {
  guard(session);
  const doc = await loadRequest(session, id);
  if (!doc) return null;
  const lines = await query<ReturnLineRow[]>(
    `SELECT ${LINE_COLS} FROM return_request_lines WHERE company_id = ? AND return_request_id = ? ORDER BY line_no`, [getCompanyId(), id]
  );
  const isOwner = session.isSuperAdmin || (doc.created_by !== null && doc.created_by === session.adminId);
  const inSap = !!doc.sap_doc_entry;
  // What other requests already return from the same invoice lines (for the "returnable" column).
  const returnedElsewhere = await alreadyReturned(lines.filter((l) => l.base_doc_entry).map((l) => ({ docEntry: Number(l.base_doc_entry), lineNum: Number(l.base_line_num) })), id);
  return {
    doc,
    lines: lines.map((l) => ({ ...l, returned_elsewhere: l.base_doc_entry ? returnedElsewhere.get(`${l.base_doc_entry}:${l.base_line_num}`) ?? 0 : 0 })),
    can: {
      edit: isOwner && doc.status === "draft",
      submit: isOwner && doc.status === "draft",
      cancel: isOwner && doc.status !== "cancelled" && !inSap,
      reopen: isOwner && doc.status === "submitted" && !inSap,
      delete: isOwner && doc.status === "draft",
    },
  };
}

/** Quantity other (not cancelled) return requests already return per invoice line ("docEntry:lineNum"). */
async function alreadyReturned(refs: { docEntry: number; lineNum: number }[], exceptId: number | null): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const entries = [...new Set(refs.map((r) => r.docEntry).filter((x) => Number.isInteger(x) && x > 0))];
  if (!entries.length) return out;
  const rows = await query<{ base_doc_entry: number; base_line_num: number; q: number }[]>(
    `SELECT l.base_doc_entry, l.base_line_num, SUM(l.quantity) AS q
       FROM return_request_lines l JOIN return_requests r ON r.company_id = l.company_id AND r.id = l.return_request_id
      WHERE l.company_id = ? AND r.status <> 'cancelled' AND r.id <> ? AND l.base_doc_entry IN (${entries.map(() => "?").join(",")})
      GROUP BY l.base_doc_entry, l.base_line_num`,
    // Prepared statements don't expand an array into IN (?) — one placeholder per value.
    [getCompanyId(), exceptId ?? 0, ...entries]
  ).catch((e) => {
    // Before scripts/migrate_return_requests.mjs has run nothing has been returned yet.
    if ((e as { code?: string })?.code === "ER_NO_SUCH_TABLE") return [];
    throw e;
  });
  for (const r of rows) out.set(`${r.base_doc_entry}:${r.base_line_num}`, num(r.q));
  return out;
}

// ── Lookups (HANA, read-only) ──────────────────────────────────────────

export interface ReturnItemOption { itemCode: string; itemName: string; uom: string | null; vatGroup: string | null; brandCode: string | null; price: number | null }

/** Sellable items within the user's Brands and Product Groups (for typed-in lines), with the customer's price-list price when a customer is given. */
export async function searchReturnItems(session: AdminSession, search: string, cardCode?: string | null): Promise<ReturnItemOption[]> {
  guard(session);
  const where = [`I."SellItem" = 'Y'`, `I."validFor" = 'Y'`];
  const perm = await itemPermissionSql(session);
  if (perm) where.push(perm);
  const q = search.trim().toUpperCase().replace(/[%_]/g, "");
  if (q) where.push(`(UPPER(I."ItemCode") LIKE ${lit(`%${q}%`)} OR UPPER(I."ItemName") LIKE ${lit(`%${q}%`)})`);
  const customer = cardCode ? await getCustomerForAdmin(session, cardCode) : null;
  const list = Number(customer?.price_list_num) || 0;
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT I."ItemCode", I."ItemName", I."SalUnitMsr", I."VatGourpSa", I."U_ProdBrand"${list ? `, P."Price"` : ""}
       FROM ${S()}."OITM" I ${list ? `LEFT JOIN ${S()}."ITM1" P ON P."ItemCode" = I."ItemCode" AND P."PriceList" = ${list}` : ""}
      WHERE ${where.join(" AND ")} ORDER BY I."ItemCode" LIMIT 40`
  );
  return rows.map((r) => ({
    itemCode: String(r.ItemCode), itemName: String(r.ItemName ?? ""), uom: str(r.SalUnitMsr), vatGroup: str(r.VatGourpSa), brandCode: str(r.U_ProdBrand),
    price: r.Price === undefined || r.Price === null ? null : num(r.Price),
  }));
}

/**
 * Excel import of typed-in lines: these item codes (case-insensitive) as
 * sellable items within the user's Brands and Product Groups, with the
 * customer's price-list price. Codes not in the result are unknown, not
 * sellable, or outside the user's permissions — `reasons` says which.
 */
export async function resolveReturnItems(session: AdminSession, codes: string[], cardCode: string): Promise<{ items: ReturnItemOption[]; rejected: Record<string, string> }> {
  guard(session);
  const list = [...new Set(codes.map((c) => String(c ?? "").trim().toUpperCase()).filter(Boolean))].slice(0, 500);
  if (!list.length) return { items: [], rejected: {} };
  const customer = await getCustomerForAdmin(session, cardCode);
  if (!customer) throw new ReturnRequestError("Choose a customer within your data permissions");
  const priceList = Number(customer.price_list_num) || 0;
  const perm = await itemPermissionSql(session);
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT I."ItemCode", I."ItemName", I."SalUnitMsr", I."VatGourpSa", I."U_ProdBrand", I."SellItem", I."validFor",
            ${perm ? `CASE WHEN ${perm} THEN 1 ELSE 0 END` : "1"} AS "OK"${priceList ? `, P."Price"` : ""}
       FROM ${S()}."OITM" I ${priceList ? `LEFT JOIN ${S()}."ITM1" P ON P."ItemCode" = I."ItemCode" AND P."PriceList" = ${priceList}` : ""}
      WHERE UPPER(I."ItemCode") IN (${list.map(lit).join(",")})`
  );
  const items: ReturnItemOption[] = [];
  const rejected: Record<string, string> = {};
  for (const code of list) {
    const r = rows.find((x) => String(x.ItemCode).toUpperCase() === code);
    if (!r) { rejected[code] = "item not found in SAP"; continue; }
    if (String(r.SellItem) !== "Y" || String(r.validFor) !== "Y") { rejected[code] = "item is not sellable / inactive in SAP"; continue; }
    if (num(r.OK) !== 1) { rejected[code] = "outside your item permissions (Brands / Product Groups)"; continue; }
    items.push({
      itemCode: String(r.ItemCode), itemName: String(r.ItemName ?? ""), uom: str(r.SalUnitMsr), vatGroup: str(r.VatGourpSa), brandCode: str(r.U_ProdBrand),
      price: r.Price === undefined || r.Price === null ? null : num(r.Price),
    });
  }
  return { items, rejected };
}

export interface InvoiceForReturn {
  docEntry: number; docNum: number; docNo: string | null; numAtCard: string | null; invSeri: string | null; docDate: string | null;
  cardCode: string; cardName: string | null; docTotal: number;
  lines: {
    lineNum: number; itemCode: string; itemName: string | null; uom: string | null; quantity: number; vatGroup: string | null;
    /** Price per unit before its discount lines. */ price: number;
    /** Price per unit after its contract / promotion discount lines (what the customer paid). */ netPrice: number;
    discountPct: number; gift: boolean; returnedElsewhere: number; returnable: number;
    /** SAP U_ProdBrand of the item. */ brandCode: string | null;
    /** false = the item is outside the user's Brands / Product Groups — shown, but can't be returned. */
    permitted: boolean;
  }[];
}

/**
 * Posted (not cancelled) AR Invoices matching what the user typed — several
 * separated by "," (or ";" / new line), each one a U_DocNo (ARR…), a NumAtCard,
 * "<U_InvSeri><NumAtCard>" (C26TMV1633) or "<U_InvSeri> <NumAtCard>" /
 * "<U_InvSeri>-<NumAtCard>" (NumAtCard alone can exist in two series). Only
 * customers within the user's scope; at most 50 invoices. Lines come back
 * ready to return (see the module note).
 */
export async function findInvoicesForReturn(session: AdminSession, raw: string, cardCode?: string | null, exceptRequestId: number | null = null): Promise<InvoiceForReturn[]> {
  guard(session);
  if (!cardCode?.trim()) throw new ReturnRequestError("Choose the customer first — AR Invoices are searched within that customer");
  const terms = [...new Set(raw.split(/[,;\n]+/).map((t) => t.trim().replace(/\s+/g, " ")).filter((t) => t.length >= 2))].slice(0, 50);
  if (!terms.length) return [];
  const conds: string[] = [];
  for (const v of terms) {
    conds.push(`H."U_DocNo" = ${lit(v)}`, `H."NumAtCard" = ${lit(v)}`);
    const m = /^([A-Za-z0-9/]+)[\s\-:]+(\S+)$/.exec(v);
    if (m) conds.push(`(UPPER(H."U_InvSeri") = ${lit(m[1].toUpperCase())} AND H."NumAtCard" = ${lit(m[2])})`);
    // Series and number written together, as on the printed invoice: C26TMV1633 → U_InvSeri C26TMV + NumAtCard 1633.
    const joined = /^([A-Za-z][A-Za-z0-9/]*?[A-Za-z/])(\d+)$/.exec(v);
    if (joined && !m) conds.push(`(UPPER(H."U_InvSeri") = ${lit(joined[1].toUpperCase())} AND H."NumAtCard" = ${lit(joined[2])})`);
  }
  return invoicesWhere(session, `(${conds.join(" OR ")})`, cardCode, exceptRequestId);
}

/** Posted AR Invoices by DocEntry (re-read when a request is saved). */
async function invoicesByEntries(session: AdminSession, entries: number[], cardCode: string, exceptRequestId: number | null): Promise<InvoiceForReturn[]> {
  const ok = entries.filter((x) => Number.isInteger(x) && x > 0);
  if (!ok.length) return [];
  return invoicesWhere(session, `H."DocEntry" IN (${ok.join(",")})`, cardCode, exceptRequestId);
}

async function invoicesWhere(session: AdminSession, cond: string, cardCode: string | null | undefined, exceptRequestId: number | null): Promise<InvoiceForReturn[]> {
  const heads = await queryHana<Record<string, unknown>>(
    `SELECT TOP 50 H."DocEntry", H."DocNum", H."U_DocNo", H."NumAtCard", H."U_InvSeri", H."DocDate", H."CardCode", H."CardName", H."DocTotal"
       FROM ${S()}."OINV" H
      WHERE H."CANCELED" = 'N' AND ${cond}${cardCode ? ` AND H."CardCode" = ${lit(cardCode)}` : ""}
      ORDER BY H."DocDate" DESC, H."DocEntry" DESC`
  );
  // Only customers the user may see.
  const allowed = new Set<string>();
  for (const code of [...new Set(heads.map((h) => String(h.CardCode)))]) if (await getCustomerForAdmin(session, code)) allowed.add(code);
  const visible = heads.filter((h) => allowed.has(String(h.CardCode)));
  if (!visible.length) return [];

  const entries = visible.map((h) => num(h.DocEntry));
  const lines = await queryHana<Record<string, unknown>>(
    `SELECT L."DocEntry", L."LineNum", L."ItemCode", L."Dscription", L."Quantity", L."unitMsr", L."PriceBefDi", L."DiscPrcnt", L."Price", L."LineTotal",
            L."VatGroup", L."U_PM_Type", L."U_PM_BaseLine"
       FROM ${S()}."INV1" L WHERE L."DocEntry" IN (${entries.join(",")}) ORDER BY L."DocEntry", L."LineNum"`
  );
  const returned = await alreadyReturned(lines.map((l) => ({ docEntry: num(l.DocEntry), lineNum: num(l.LineNum) })), exceptRequestId);
  const items = await itemInfo(session, lines.map((l) => String(l.ItemCode)));
  const baseNo = (v: unknown) => { const mm = /^(\d+)-/.exec(String(v ?? "")); return mm ? Number(mm[1]) : null; };

  return visible.map((h) => {
    const docEntry = num(h.DocEntry);
    const own = lines.filter((l) => num(l.DocEntry) === docEntry);
    const type = (l: Record<string, unknown>) => String(l.U_PM_Type ?? "").trim();
    const discountTotalByLine = new Map<number, number>();
    for (const l of own) {
      if (type(l) !== "98" && type(l) !== "20") continue;
      const base = baseNo(l.U_PM_BaseLine);
      if (base === null) continue;
      discountTotalByLine.set(base, (discountTotalByLine.get(base) ?? 0) + num(l.LineTotal)); // negative
    }
    const itemLines = own.filter((l) => type(l) !== "98" && type(l) !== "20" && num(l.Quantity) > 0);
    return {
      docEntry, docNum: num(h.DocNum), docNo: str(h.U_DocNo), numAtCard: str(h.NumAtCard), invSeri: str(h.U_InvSeri), docDate: isoDate(h.DocDate),
      cardCode: String(h.CardCode), cardName: str(h.CardName), docTotal: num(h.DocTotal),
      lines: itemLines.map((l) => {
        const qty = num(l.Quantity);
        const lineNum = num(l.LineNum);
        const gross = num(l.LineTotal);
        const disc = discountTotalByLine.get(lineNum) ?? 0;
        const netPrice = qty ? Math.max(0, (gross + disc) / qty) : 0;
        const done = returned.get(`${docEntry}:${lineNum}`) ?? 0;
        const permitted = items.permitted.has(String(l.ItemCode));
        return {
          lineNum, itemCode: String(l.ItemCode), itemName: str(l.Dscription), uom: str(l.unitMsr) === "NULL" ? null : str(l.unitMsr), quantity: qty,
          vatGroup: str(l.VatGroup), price: num(l.PriceBefDi) || num(l.Price), netPrice: round2(netPrice),
          discountPct: num(l.PriceBefDi) > 0 ? round2((1 - netPrice / num(l.PriceBefDi)) * 100) : 0,
          gift: type(l) === "31" || num(l.Price) === 0, returnedElsewhere: done, returnable: permitted ? Math.max(0, qty - done) : 0, permitted,
          brandCode: items.brand.get(String(l.ItemCode)) ?? null,
        };
      }),
    };
  });
}

// ── Write ──────────────────────────────────────────────────────────────

async function nextDocNumber(): Promise<string> {
  const d = new Date(Date.now() + 7 * 3600 * 1000); // Vietnam date
  const prefix = `RTR${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  const r = await queryOne<{ n: string | null }>(
    `SELECT MAX(CAST(SUBSTRING(doc_number, ${prefix.length + 1}) AS UNSIGNED)) AS n FROM return_requests WHERE company_id = ? AND doc_number LIKE ?`,
    [getCompanyId(), `${prefix}%`]
  );
  return `${prefix}${String(num(r?.n) + 1).padStart(3, "0")}`;
}

export interface SavedReturnRequest { id: number; docNumber: string; brandCode: string | null; lineCount: number }

/**
 * Create (id = null) or update a draft Return Request — every line checked
 * against SAP (item, invoice line, returnable qty). Lines of several Brands
 * are split into one Return Request per Brand: on an update the request keeps
 * its own Brand's lines (or the first Brand's) and the other Brands become new
 * drafts. Returns every request written, the one with `id` (if any) first.
 */
export async function saveReturnRequest(session: AdminSession, id: number | null, input: ReturnRequestInput): Promise<SavedReturnRequest[]> {
  guard(session);
  await getThousandSeparator(); // for the quantities in error messages
  const companyId = getCompanyId();
  let existing: ReturnRequestRow | null = null;
  if (id !== null) {
    existing = await loadRequest(session, id);
    if (!existing) throw new ReturnRequestError("Return Request not found", 404);
    if (!(session.isSuperAdmin || existing.created_by === session.adminId)) throw new ReturnRequestError("Only the person who created this Return Request can change it", 403);
    if (existing.status !== "draft") throw new ReturnRequestError(`A ${existing.status} Return Request can't be changed — reopen it first`, 409);
  }
  const customer = input.cardCode?.trim() ? await getCustomerForAdmin(session, input.cardCode.trim()) : null;
  if (!customer) throw new ReturnRequestError("Choose a customer within your data permissions");
  if (!DATE_RE.test(String(input.docDate ?? ""))) throw new ReturnRequestError("Request date is required");
  // Settings → "SO AR RR back date": off = no request date before today.
  {
    const err = backDateError("Request date", input.docDate, await getAllowBackDate(), existing?.doc_date);
    if (err) throw new ReturnRequestError(err);
  }
  if (!String(input.reason ?? "").trim()) throw new ReturnRequestError("Reason is required");
  if (!String(input.comments ?? "").trim()) throw new ReturnRequestError("Remarks is required");
  const wh = input.warehouseCode?.trim() || null;
  if (!wh) throw new ReturnRequestError("Return to warehouse is required");
  if (wh && !(await getAdminWarehouseCodes(session)).includes(wh)) throw new ReturnRequestError(`Warehouse ${wh} is not one of your warehouses`);
  const returnType = String(input.returnType ?? "401").trim() || "401";
  if (!RETURN_TYPES.some((t) => t.code === returnType)) throw new ReturnRequestError(`Return type ${returnType} is not 401 or 402`);
  const reasons = await getReturnReasons();
  const lines = (input.lines ?? []).filter((l) => String(l.itemCode ?? "").trim());
  if (!lines.length) throw new ReturnRequestError("Add at least one line");
  if (lines.length > 300) throw new ReturnRequestError("At most 300 lines");

  // Invoice lines: re-read from SAP (never trust the browser's copy) — and they must be this customer's.
  const invoiceEntries = [...new Set(lines.map((l) => l.base?.docEntry).filter((x): x is number => Number.isInteger(x) && (x as number) > 0))];
  const invoices = new Map((await invoicesByEntries(session, invoiceEntries, customer.sap_card_code, id)).map((x) => [x.docEntry, x]));
  // Typed-in items: sellable, within the user's brands.
  const typedCodes = [...new Set(lines.filter((l) => !l.base).map((l) => l.itemCode.trim()))];
  const typedItems = new Map<string, ReturnItemOption>();
  for (const code of typedCodes) {
    const hit = (await searchReturnItems(session, code, customer.sap_card_code)).find((x) => x.itemCode === code);
    if (hit) typedItems.set(code, hit);
  }

  const perBaseLine = new Map<string, number>();
  const clean = lines.map((l, i) => {
    const at = `Line ${i + 1}`;
    const quantity = Number(l.quantity), unitPrice = Number(l.unitPrice);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new ReturnRequestError(`${at}: return quantity must be more than 0`);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new ReturnRequestError(`${at}: return price must be 0 or more`);
    const notes = String(l.lineNotes ?? "").trim().slice(0, 254) || null;
    const reasonOf = (gift: boolean) => {
      const code = String(l.reasonCode ?? "").trim() || defaultReason(returnType, gift);
      if (!reasons.some((r) => r.code === code)) throw new ReturnRequestError(`${at}: reason ${code} is not a return reason in SAP`);
      return code;
    };
    if (l.base) {
      const inv = invoices.get(Number(l.base.docEntry));
      if (!inv) throw new ReturnRequestError(`${at}: AR Invoice ${l.base.docEntry} isn't a posted invoice of ${customer.sap_card_code}`);
      const src = inv.lines.find((x) => x.lineNum === Number(l.base!.lineNum));
      if (!src || src.itemCode !== l.itemCode.trim()) throw new ReturnRequestError(`${at}: ${l.itemCode} isn't on AR Invoice ${inv.docNo ?? inv.docNum}`);
      if (!src.permitted) throw new ReturnRequestError(`${at}: ${src.itemCode} is outside your item permissions (Brands / Product Groups)`);
      const key = `${inv.docEntry}:${src.lineNum}`;
      const total = (perBaseLine.get(key) ?? 0) + quantity;
      perBaseLine.set(key, total);
      if (total > src.returnable + 1e-6) {
        throw new ReturnRequestError(`${at}: ${src.itemCode} — returning ${fmtNum(total)} but only ${fmtNum(src.returnable)} of ${fmtNum(src.quantity)} on ${inv.docNo ?? inv.docNum} can still be returned${src.returnedElsewhere ? ` (${fmtNum(src.returnedElsewhere)} already on other return requests)` : ""}`);
      }
      const vat = (l.vatGroup ?? "").trim() || src.vatGroup;
      return {
        brand: src.brandCode,
        item_code: src.itemCode, item_name: src.itemName, uom: src.uom, quantity, unit_price: unitPrice, vat_group: vat,
        line_total: round2(quantity * unitPrice), line_notes: notes, reason_code: reasonOf(src.gift),
        base_doc_entry: inv.docEntry, base_doc_num: inv.docNum, base_doc_no: inv.docNo, base_num_at_card: inv.numAtCard, base_inv_seri: inv.invSeri,
        base_doc_date: inv.docDate, base_line_num: src.lineNum, base_qty: src.quantity, base_price: src.price, base_net_price: src.netPrice,
      };
    }
    const it = typedItems.get(l.itemCode.trim());
    if (!it) throw new ReturnRequestError(`${at}: ${l.itemCode} is not a sellable item within your item permissions (Brands / Product Groups)`);
    return {
      brand: it.brandCode,
      item_code: it.itemCode, item_name: it.itemName, uom: it.uom, quantity, unit_price: unitPrice, vat_group: (l.vatGroup ?? "").trim() || it.vatGroup,
      line_total: round2(quantity * unitPrice), line_notes: notes, reason_code: reasonOf(unitPrice === 0),
      base_doc_entry: null, base_doc_num: null, base_doc_no: null, base_num_at_card: null, base_inv_seri: null, base_doc_date: null,
      base_line_num: null, base_qty: null, base_price: null, base_net_price: null,
    };
  });

  // One Return Request per Brand (lines keep their order within each).
  type CleanLine = (typeof clean)[number];
  const byBrand = new Map<string, CleanLine[]>();
  for (const l of clean) {
    const b = l.brand ?? "";
    if (!byBrand.has(b)) byBrand.set(b, []);
    byBrand.get(b)!.push(l);
  }
  const brandKeys = [...byBrand.keys()];
  // The request being edited keeps its own Brand's lines (else the first Brand's).
  const keep = existing && byBrand.has(existing.brand_code ?? "") ? existing.brand_code ?? "" : brandKeys[0];
  const ordered = [keep, ...brandKeys.filter((b) => b !== keep)];

  const allComments = String(input.comments ?? "").trim();
  const commentsFor = (group: CleanLine[]) => {
    if (ordered.length === 1) return allComments.slice(0, 1000) || null;
    // "ĐCG HĐ <invoice> - NGÀY …" remarks only for this request's own invoices; other text stays on every request.
    const refs = new Set(group.filter((l) => l.base_doc_entry).flatMap((l) => [
      `${l.base_inv_seri ?? ""}${l.base_num_at_card ?? ""}`.toUpperCase(), String(l.base_doc_no ?? "").toUpperCase(),
    ]).filter(Boolean));
    return allComments.split(/\s*;\s*/).filter((part) => {
      const m = /^ĐCG HĐ\s+(\S+)/i.exec(part);
      return !m || refs.has(m[1].toUpperCase());
    }).join("; ").slice(0, 1000) || null;
  };

  const out: SavedReturnRequest[] = [];
  for (const [gi, b] of ordered.entries()) {
    const group = byBrand.get(b)!;
    const totalBefore = round2(group.reduce((t, l) => t + l.line_total, 0));
    const vatSum = round2(group.reduce((t, l) => t + (l.line_total * (vatRateOf(l.vat_group) ?? 0)) / 100, 0));
    const header = [
      customer.sap_card_code, customer.card_name, returnType, b || null, input.docDate, wh,
      String(input.reason ?? "").trim().slice(0, 100) || null, commentsFor(group),
      totalBefore, vatSum, round2(totalBefore + vatSum),
    ];
    let docId: number;
    let docNumber: string;
    if (gi === 0 && existing) {
      docId = existing.id;
      docNumber = existing.doc_number;
      await query(
        `UPDATE return_requests SET sap_card_code = ?, card_name = ?, return_type = ?, brand_code = ?, doc_date = ?, warehouse_code = ?, reason = ?, comments = ?,
                total_before_vat = ?, vat_sum = ?, doc_total = ? WHERE company_id = ? AND id = ?`,
        [...header, companyId, docId]
      );
    } else {
      docNumber = await nextDocNumber();
      const ins = await query<{ insertId: number }>(
        `INSERT INTO return_requests (company_id, doc_number, status, sap_card_code, card_name, return_type, brand_code, doc_date, warehouse_code, reason, comments,
           total_before_vat, vat_sum, doc_total, created_by, created_by_label)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, docNumber, ...header, session.adminId, session.userid || session.email]
      );
      docId = (ins as unknown as { insertId: number }).insertId;
    }
    await query(`DELETE FROM return_request_lines WHERE company_id = ? AND return_request_id = ?`, [companyId, docId]);
    for (const [i, l] of group.entries()) {
      await query(
        `INSERT INTO return_request_lines (company_id, return_request_id, line_no, item_code, item_name, uom, quantity, unit_price, vat_group, line_total, line_notes, reason_code,
           base_doc_entry, base_doc_num, base_doc_no, base_num_at_card, base_inv_seri, base_doc_date, base_line_num, base_qty, base_price, base_net_price)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [companyId, docId, i + 1, l.item_code, l.item_name, l.uom, l.quantity, l.unit_price, l.vat_group, l.line_total, l.line_notes, l.reason_code,
          l.base_doc_entry, l.base_doc_num, l.base_doc_no, l.base_num_at_card, l.base_inv_seri, l.base_doc_date, l.base_line_num, l.base_qty, l.base_price, l.base_net_price]
      );
    }
    out.push({ id: docId, docNumber, brandCode: b || null, lineCount: group.length });
  }
  return out;
}

/** submit (draft → submitted, locked) · reopen (submitted → draft) · cancel (any → cancelled). */
export async function changeReturnStatus(session: AdminSession, id: number, action: "submit" | "reopen" | "cancel"): Promise<ReturnStatus> {
  guard(session);
  const detail = await getReturnRequest(session, id);
  if (!detail) throw new ReturnRequestError("Return Request not found", 404);
  const companyId = getCompanyId();
  if (action === "submit") {
    if (!detail.can.submit) throw new ReturnRequestError("Only a draft can be submitted, by the person who created it", 409);
    if (!detail.lines.length) throw new ReturnRequestError("Add at least one line");
    // Quantities against the invoices again (another request may have been submitted since).
    const over = detail.lines.find((l) => l.base_doc_entry && num(l.quantity) > num(l.base_qty) - num(l.returned_elsewhere) + 1e-6);
    if (over) await getThousandSeparator();
    if (over) throw new ReturnRequestError(`${over.item_code}: only ${fmtNum(num(over.base_qty) - num(over.returned_elsewhere))} can still be returned from ${over.base_doc_no ?? over.base_doc_num} — change the quantity first`, 409);
    if (detail.doc.sap_doc_entry) throw new ReturnRequestError(`Already in SAP as Return Request ${detail.doc.sap_doc_no ?? detail.doc.sap_doc_num}`, 409);
    await pushToSap(session, detail.doc, detail.lines);
    return "submitted";
  }
  if (action === "reopen") {
    if (detail.doc.sap_doc_entry) throw new ReturnRequestError(`It is in SAP as Return Request ${detail.doc.sap_doc_no ?? detail.doc.sap_doc_num} — change or cancel it in SAP`, 409);
    if (!detail.can.reopen) throw new ReturnRequestError("Only a submitted Return Request can be reopened, by the person who created it", 409);
    await query(`UPDATE return_requests SET status = 'draft', submitted_by = NULL, submitted_at = NULL WHERE company_id = ? AND id = ?`, [companyId, id]);
    return "draft";
  }
  if (detail.doc.sap_doc_entry) throw new ReturnRequestError(`It is in SAP as Return Request ${detail.doc.sap_doc_no ?? detail.doc.sap_doc_num} — cancel or close it in SAP`, 409);
  if (!detail.can.cancel) throw new ReturnRequestError("This Return Request can't be cancelled", 409);
  await query(`UPDATE return_requests SET status = 'cancelled' WHERE company_id = ? AND id = ?`, [companyId, id]);
  return "cancelled";
}

export async function deleteReturnRequest(session: AdminSession, id: number) {
  guard(session);
  const detail = await getReturnRequest(session, id);
  if (!detail) throw new ReturnRequestError("Return Request not found", 404);
  if (!detail.can.delete) throw new ReturnRequestError("Only a draft can be deleted, by the person who created it", 409);
  const companyId = getCompanyId();
  await query(`DELETE FROM return_request_lines WHERE company_id = ? AND return_request_id = ?`, [companyId, id]);
  await query(`DELETE FROM return_requests WHERE company_id = ? AND id = ?`, [companyId, id]);
}

// ── SAP (Return Request, ORRR) ──────────────────────────────────────────

function credentialError(e: unknown): never {
  if (e instanceof SapPasswordInvalidError) throw new ReturnRequestError(e.message, 428, "sap_password_invalid");
  if (e instanceof SapSessionExpiredError) throw new ReturnRequestError("Save your SAP user and password in My Profile first", 428, "sap_login_required");
  throw e;
}

/**
 * The Service Layer Return Request, as SAP users enter them (ORRR DocNum 408
 * SRR261127002 / 427 SRR261130001): U_SReType; lines with WhsCode, VatGroup,
 * Brand (dim 1 = item brand) and Department (dim 2 = the user's department)
 * cost centers, customer cost center (dim 3) when it exists, U_Reason, and
 * U_BaseRef / U_BaseLine = the AR. No / invoice LineNum the line came from
 * (no SAP base link — BaseType stays -1, as in SAP). U_DocNo / U_OrigDocNo
 * (SRR…), U_DataStatus, U_InvIssue, U_InvTaxCat, U_CusInvFmt, U_GetInv come
 * from SAP itself (defaults / its own numbering).
 */
async function buildSapPayload(session: AdminSession, doc: ReturnRequestRow, lines: ReturnLineRow[]) {
  const companyId = getCompanyId();
  const admin = await queryOne<{ department_code: string | null; owner_code: string | null }>(
    `SELECT department_code, owner_code FROM admin_users WHERE company_id = ? AND id = ?`, [companyId, session.adminId]
  );
  const cc3 = (await queryOne<{ ocr_code: string }>(
    `SELECT ocr_code FROM cost_centers WHERE company_id = ? AND dimension = 3 AND ocr_code = ?`, [companyId, doc.sap_card_code]
  ))?.ocr_code || undefined;
  const dept = admin?.department_code || undefined;
  const sap = getSapClient();
  const [bp, owner] = await Promise.all([
    sap.getBusinessPartner(doc.sap_card_code).catch(() => null),
    isFillOwnerEnabled() ? sap.resolveOrderOwner(admin?.owner_code || null) : Promise.resolve(null),
  ]);
  // Item brands (dim 1) from SAP — the request's own brand_code is the same for every line.
  const brandOf = new Map<string, string | null>();
  const codes = [...new Set(lines.map((l) => l.item_code))];
  const rows = await queryHana<Record<string, unknown>>(`SELECT "ItemCode", "U_ProdBrand" FROM ${S()}."OITM" WHERE "ItemCode" IN (${codes.map(lit).join(",")})`);
  for (const r of rows) brandOf.set(String(r.ItemCode), str(r.U_ProdBrand));
  const comments = String(doc.comments ?? "");
  return {
    CardCode: doc.sap_card_code,
    DocDate: doc.doc_date,
    DocDueDate: doc.doc_date,
    TaxDate: doc.doc_date,
    Comments: [comments, doc.reason ? `Lý do: ${doc.reason}` : ""].filter(Boolean).join("\n").slice(0, 254) || undefined,
    JournalMemo: `Return Request - ${doc.sap_card_code}`.slice(0, 50),
    U_SReType: doc.return_type || "401",
    U_BPPaymentMethod: "TM/CK",
    U_InvEmail: bp?.EmailAddress || undefined,
    U_InvName: (bp?.CardName || doc.card_name || "").slice(0, 200) || undefined,
    U_InvTaxNo: (bp?.FederalTaxID || "").slice(0, 20) || undefined,
    U_InvAddress: (bp?.Address || "").slice(0, 200) || undefined,
    ...(owner ? { DocumentsOwner: owner.employeeId, U_OwnerName: owner.ownerName } : {}),
    DocumentLines: lines.map((l) => {
      const brand = brandOf.get(l.item_code) ?? doc.brand_code ?? undefined;
      return {
        ItemCode: l.item_code,
        Quantity: num(l.quantity),
        UnitPrice: num(l.unit_price),
        VatGroup: l.vat_group || undefined,
        WarehouseCode: doc.warehouse_code || undefined,
        CostingCode: brand || undefined,
        COGSCostingCode: brand || undefined,
        CostingCode2: dept,
        COGSCostingCode2: dept,
        CostingCode3: cc3,
        COGSCostingCode3: cc3,
        U_Reason: l.reason_code || undefined,
        U_BaseRef: l.base_doc_no || undefined,
        U_BaseLine: l.base_line_num ?? undefined,
        U_INVDesc: l.item_name || undefined,
      };
    }),
  };
}

/** Add the request to SAP (as the user's own SAP user); on success it becomes "submitted". */
async function pushToSap(session: AdminSession, doc: ReturnRequestRow, lines: ReturnLineRow[]) {
  const companyId = getCompanyId();
  if (!lines.length) throw new ReturnRequestError("Add at least one line");
  if (!doc.warehouse_code) throw new ReturnRequestError("Choose the warehouse the goods come back to (Return to warehouse) before submitting");
  if (!doc.reason?.trim() || !doc.comments?.trim()) throw new ReturnRequestError("Reason and Remarks are required");

  let sapUser: string;
  try {
    const sess = await ensureUserSapSession(session.adminId!);
    if (!sess) throw new ReturnRequestError("Save your SAP user and password in My Profile first", 428, "sap_login_required");
    sapUser = sess.sapUser;
  } catch (e) {
    if (e instanceof ReturnRequestError) throw e;
    credentialError(e);
  }

  // One push at a time per request (double click / two tabs).
  const lock = await query<{ affectedRows: number }>(
    `UPDATE return_requests SET posting_at = NOW() WHERE company_id = ? AND id = ? AND sap_doc_entry IS NULL
        AND (posting_at IS NULL OR posting_at < NOW() - INTERVAL 2 MINUTE)`, [companyId, doc.id]
  );
  if (!(lock as unknown as { affectedRows: number }).affectedRows) throw new ReturnRequestError("This Return Request is being sent to SAP already — wait a moment and reload", 409);

  try {
    const payload = await buildSapPayload(session, doc, lines);
    let result: { DocEntry?: number; DocNum?: number };
    try {
      result = await sapRequestAsUser<{ DocEntry: number; DocNum: number }>(session.adminId!, "POST", "/ReturnRequest", payload);
    } catch (e) {
      if (e instanceof SapPasswordInvalidError || e instanceof SapSessionExpiredError) credentialError(e);
      const msg = e instanceof Error ? e.message : String(e);
      await query(`UPDATE return_requests SET last_error = ?, posted_sap_user = ? WHERE company_id = ? AND id = ?`, [msg.slice(0, 2000), sapUser, companyId, doc.id]);
      throw new ReturnRequestError(`SAP refused the Return Request: ${msg}`, 502, "sap_error");
    }
    if (!result?.DocEntry) throw new ReturnRequestError("SAP returned no document", 502, "sap_error");
    const [h] = await queryHana<Record<string, unknown>>(`SELECT "DocNum", "U_DocNo" FROM ${S()}."ORRR" WHERE "DocEntry" = ${Number(result.DocEntry)}`).catch(() => []);
    const docNum = h ? num(h.DocNum) : result.DocNum ?? null;
    const docNo = h ? str(h.U_DocNo) : null;
    await query(
      `UPDATE return_requests SET status = 'submitted', submitted_by = ?, submitted_at = NOW(), sap_db = ?, sap_doc_entry = ?, sap_doc_num = ?, sap_doc_no = ?,
              posted_sap_user = ?, last_error = NULL WHERE company_id = ? AND id = ?`,
      [session.adminId, getHanaSchema(), result.DocEntry, docNum, docNo, sapUser, companyId, doc.id]
    );
    // Portal no. = SAP's no. (SRR…), as on AR Invoice — unless another request already has it.
    if (docNo) {
      await query(
        `UPDATE return_requests r SET r.doc_number = ? WHERE r.company_id = ? AND r.id = ?
            AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM return_requests WHERE company_id = ? AND doc_number = ?) x WHERE x.id <> ?)`,
        [docNo, companyId, doc.id, companyId, docNo, doc.id]
      ).catch((e) => console.warn("[Return Request] keep portal no.:", e));
    }
    return { docEntry: result.DocEntry, docNum, docNo };
  } finally {
    await query(`UPDATE return_requests SET posting_at = NULL WHERE company_id = ? AND id = ?`, [companyId, doc.id]).catch(() => undefined);
  }
}
