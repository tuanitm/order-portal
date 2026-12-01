import { backDateError, getAllowBackDate } from "@/lib/backDate";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import type { AdminSession } from "@/lib/auth/adminSession";
import { getAllowedBrandCodes, getAllowedItemGroupCodes } from "@/lib/adminScope";
import { getAdminWarehouses } from "@/lib/adminWarehouses";
import { getCustomerForAdmin } from "@/lib/adminOrderCreate";
import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { ensureUserSapSession, sapRequestAsUser, SapPasswordInvalidError } from "@/lib/sap-b1/userCredentials";
import { SapSessionExpiredError } from "@/lib/sap-b1/userSession";

/**
 * Transfer Request — SAP "Inventory Transfer Request" (OWTQ / WTQ1, Service
 * Layer /InventoryTransferRequests) entered by salesmen on the Sales portal
 * (Orders → Transfer Request). One customer per request; lines typed in (item
 * search) or imported from Excel (Item Code + Quantity).
 *
 * Warehouses, as sales users enter them in SAP (e.g. DocNum 3978 TRR260922013):
 *  - via an in-transit warehouse: From 1001 → header ToWhsCode / line WhsCode =
 *    the transit warehouse (1303 HAN_IN TRANSIT), the real destination in
 *    U_FrWhse / U_ToWhse ("Issuing" / "Receiving" warehouse), U_TransType 6702;
 *  - direct: From → To, no U_FrWhse / U_ToWhse, U_TransType 6701.
 * The salesman picks From (one of their warehouses) and Receiving; the transit
 * warehouse defaults to what SAP users used most for that Receiving warehouse
 * (or "Direct"), and can be changed.
 *
 * Header fields SAP's Formatted Searches (FTR.*) fill in the client, set here:
 * U_InvName (CardName), U_InvTaxNo (OCRD.LicTradNum), U_InvAddress / U_Buyer
 * (the ship-to's CRD1.U_BPAddress / U_BPBuyer), U_Creator / U_CreatorName (the
 * SAP user's employee, OHEM.Code / name). U_IM_InvType (transfer type) defaults
 * by the Receiving warehouse: consignment (U_WhsType 40) → 20 XKKGDL, else 10
 * XKVCNB. Lines: FromWarehouseCode, WarehouseCode, U_ReqSLFrom/To 0–100,
 * U_AvailQty (From warehouse OnHand − Committed, FTR.51), U_INVDesc.
 *
 * Status: draft (editable by its creator) → submitted (in SAP, locked) ·
 * cancelled. Submit = POST /InventoryTransferRequests as the salesman's own SAP
 * user; when SAP refuses it, it stays a draft with the error.
 */

export type TransferStatus = "draft" | "submitted" | "cancelled";

export class TransferRequestError extends Error {
  constructor(message: string, public status = 400, public code?: string) { super(message); }
}

export const TRANSFER_TYPES = [
  { code: "10", name: "XKVCNB — Xuất kho vận chuyển nội bộ" },
  { code: "20", name: "XKKGDL — Xuất kho gửi đại lý (consignment)" },
];

/** Who may use Transfer Request: salesmen (role kind "sales") — the Sales portal only. */
export function canUseTransferRequests(session: AdminSession): boolean {
  return session.kind === "sales";
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v: unknown) => (v === null || v === undefined || v === "" ? 0 : Number(v));
const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
const S = () => `"${getHanaSchema()}"`;
const MAX_LINES = 300;

function guard(session: AdminSession) {
  if (!canUseTransferRequests(session)) throw new TransferRequestError("Transfer Request is for Sales users (Sales portal)", 403);
}

export interface TransferRequestRow {
  id: number; doc_number: string; status: TransferStatus;
  sap_card_code: string; card_name: string | null; ship_to_code: string | null; doc_date: string;
  from_whs: string; transit_whs: string | null; to_whs: string; transfer_type: string | null; comments: string | null;
  /** Invoice fields — SAP U_Buyer / U_InvName / U_InvTaxNo / U_InvAddress. */
  inv_buyer: string | null; inv_name: string | null; inv_tax_no: string | null; inv_address: string | null;
  created_by: number | null; created_by_label: string | null; submitted_at: string | null;
  sap_doc_entry: number | null; sap_doc_num: number | null; sap_doc_no: string | null; posted_sap_user: string | null; last_error: string | null;
  created_at: string; updated_at: string;
}
export interface TransferLineRow { line_no: number; item_code: string; item_name: string | null; uom: string | null; quantity: number }

const COLS = `r.id, r.doc_number, r.status, r.sap_card_code, r.card_name, r.ship_to_code, DATE_FORMAT(r.doc_date, '%Y-%m-%d') AS doc_date,
  r.from_whs, r.transit_whs, r.to_whs, r.transfer_type, r.comments, r.inv_buyer, r.inv_name, r.inv_tax_no, r.inv_address, r.created_by, r.created_by_label, r.submitted_at,
  r.sap_doc_entry, r.sap_doc_num, r.sap_doc_no, r.posted_sap_user, r.last_error, r.created_at, r.updated_at`;

/** The user's item permissions as an OITM condition (alias I): Brands and Product Groups. "" = no limit. */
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

// ── Warehouses ─────────────────────────────────────────────────────────

export interface WarehouseOption { code: string; name: string | null; type: string | null }
export interface TransferWarehouses {
  /** The salesman's own warehouses (Users → Warehouse) — what can be issued from. */
  from: WarehouseOption[];
  /** Every active SAP warehouse except the in-transit ones. */
  receiving: WarehouseOption[];
  /** In-transit warehouses (U_WhsType 90). */
  transit: WarehouseOption[];
  /** Receiving warehouse → the transit warehouse SAP users used most for it ("" = direct). */
  defaultTransit: Record<string, string>;
}

const g = globalThis as typeof globalThis & { __trqWhs?: { at: number; value: Omit<TransferWarehouses, "from"> } };

async function sapWarehouses(): Promise<Omit<TransferWarehouses, "from">> {
  const hit = g.__trqWhs;
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.value;
  const [whs, routes] = await Promise.all([
    queryHana<Record<string, unknown>>(`SELECT "WhsCode", "WhsName", "U_WhsType" FROM ${S()}."OWHS" WHERE "Inactive" = 'N' ORDER BY "WhsCode"`),
    // The last year of SAP transfer requests: per receiving warehouse, which transit (or direct).
    queryHana<Record<string, unknown>>(
      `SELECT IFNULL(T."U_ToWhse", T."ToWhsCode") AS "Dest", CASE WHEN W."U_WhsType" = '90' THEN T."ToWhsCode" ELSE '' END AS "Via", COUNT(*) AS "N"
         FROM ${S()}."OWTQ" T LEFT JOIN ${S()}."OWHS" W ON W."WhsCode" = T."ToWhsCode"
        WHERE T."CANCELED" = 'N' AND T."DocDate" >= ADD_DAYS(CURRENT_DATE, -365)
        GROUP BY IFNULL(T."U_ToWhse", T."ToWhsCode"), CASE WHEN W."U_WhsType" = '90' THEN T."ToWhsCode" ELSE '' END`
    ),
  ]);
  const opt = (r: Record<string, unknown>): WarehouseOption => ({ code: String(r.WhsCode), name: str(r.WhsName), type: str(r.U_WhsType) });
  const transit = whs.filter((r) => String(r.U_WhsType) === "90").map(opt);
  const receiving = whs.filter((r) => String(r.U_WhsType) !== "90").map(opt);
  const best = new Map<string, { via: string; n: number }>();
  for (const r of routes) {
    const dest = String(r.Dest ?? ""), via = String(r.Via ?? ""), n = num(r.N);
    if (!dest) continue;
    const cur = best.get(dest);
    if (!cur || n > cur.n) best.set(dest, { via, n });
  }
  const value = { receiving, transit, defaultTransit: Object.fromEntries([...best].map(([k, v]) => [k, v.via])) };
  g.__trqWhs = { at: Date.now(), value };
  return value;
}

export async function getTransferWarehouses(session: AdminSession): Promise<TransferWarehouses> {
  guard(session);
  const [own, sap] = await Promise.all([getAdminWarehouses(session), sapWarehouses()]);
  const types = new Map(sap.receiving.map((w) => [w.code, w]));
  return { from: own.map((w) => ({ code: w.code, name: w.name ?? types.get(w.code)?.name ?? null, type: types.get(w.code)?.type ?? null })), ...sap };
}

/** Transfer type (U_IM_InvType) for a receiving warehouse: consignment (U_WhsType 40) → 20, else 10. */
export function defaultTransferType(receivingType: string | null): string {
  return receivingType === "40" ? "20" : "10";
}

// ── Lookups ────────────────────────────────────────────────────────────

export interface ShipToOption { name: string; address: string | null }

/** The customer's ship-to addresses (as synced from SAP), the default one first. */
export async function getShipTos(session: AdminSession, cardCode: string): Promise<{ shipTos: ShipToOption[]; defaultShipTo: string | null }> {
  guard(session);
  const customer = await getCustomerForAdmin(session, cardCode);
  if (!customer) throw new TransferRequestError("Choose a customer within your data permissions");
  const rows = await query<{ address_name: string; full_address: string | null }[]>(
    `SELECT address_name, full_address FROM customer_addresses WHERE company_id = ? AND sap_card_code = ? AND address_type = 'ship_to' ORDER BY address_name`,
    [getCompanyId(), customer.sap_card_code]
  );
  const def = (customer as { ship_to_default?: string | null }).ship_to_default ?? null;
  const list = rows.map((r) => ({ name: r.address_name, address: r.full_address ? r.full_address.replace(/\s+/g, " ").trim() : null }));
  list.sort((a, b) => (a.name === def ? -1 : b.name === def ? 1 : 0));
  return { shipTos: list, defaultShipTo: def && list.some((x) => x.name === def) ? def : list[0]?.name ?? null };
}

/** SAP field sizes of the invoice UDFs on OWTQ. */
export const INVOICE_FIELD_SIZE = { buyer: 100, name: 200, taxNo: 20, address: 200 } as const;
export interface InvoiceFields { buyer: string | null; name: string | null; taxNo: string | null; address: string | null }

/**
 * The invoice fields SAP's Formatted Searches fill for a customer + ship-to:
 * Company Name = CardName (FTR.02), Tax Code = OCRD.LicTradNum (FTR.01),
 * Address = the ship-to's CRD1.U_BPAddress (FTR.03), Buyer = its CRD1.U_BPBuyer (FTR.05).
 */
export async function getInvoiceDefaults(cardCode: string, shipToCode: string | null): Promise<InvoiceFields> {
  const [bp] = await queryHana<Record<string, unknown>>(
    `SELECT B."CardName", B."LicTradNum", A."U_BPAddress", A."U_BPBuyer"
       FROM ${S()}."OCRD" B LEFT JOIN ${S()}."CRD1" A ON A."CardCode" = B."CardCode" AND A."AdresType" = 'S' AND A."Address" = ${lit(shipToCode ?? "")}
      WHERE B."CardCode" = ${lit(cardCode)}`
  );
  const cut = (v: unknown, n: number) => (str(v) ?? "").trim().slice(0, n) || null;
  return {
    buyer: cut(bp?.U_BPBuyer, INVOICE_FIELD_SIZE.buyer),
    name: cut(bp?.CardName, INVOICE_FIELD_SIZE.name),
    taxNo: cut(bp?.LicTradNum, INVOICE_FIELD_SIZE.taxNo),
    address: cut(bp?.U_BPAddress, INVOICE_FIELD_SIZE.address),
  };
}

/** Lookup for the form: the invoice defaults of a customer (within the user's scope) and ship-to. */
export async function getInvoiceDefaultsFor(session: AdminSession, cardCode: string, shipToCode: string | null): Promise<InvoiceFields> {
  guard(session);
  const customer = await getCustomerForAdmin(session, cardCode);
  if (!customer) throw new TransferRequestError("Choose a customer within your data permissions");
  return getInvoiceDefaults(customer.sap_card_code, shipToCode);
}

export interface TransferItemOption { itemCode: string; itemName: string; uom: string | null; available: number | null }

/** Available quantity (OnHand − Committed, as SAP's FTR.51) of these items in a warehouse. */
async function availableIn(whs: string | null | undefined, codes: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const list = [...new Set(codes.filter(Boolean))];
  if (!whs || !list.length) return out;
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT "ItemCode", IFNULL("OnHand", 0) - IFNULL("IsCommited", 0) AS "Avail" FROM ${S()}."OITW"
      WHERE "WhsCode" = ${lit(whs)} AND "ItemCode" IN (${list.map(lit).join(",")})`
  );
  for (const r of rows) out.set(String(r.ItemCode), num(r.Avail));
  return out;
}

const ITEM_BASE = (perm: string) => [`I."InvntItem" = 'Y'`, `I."validFor" = 'Y'`, ...(perm ? [perm] : [])];

/** Inventory items within the user's Brands and Product Groups, with what's available in the From warehouse. */
export async function searchTransferItems(session: AdminSession, search: string, fromWhs?: string | null): Promise<TransferItemOption[]> {
  guard(session);
  const where = ITEM_BASE(await itemPermissionSql(session));
  const q = search.trim().toUpperCase().replace(/[%_]/g, "");
  if (q) where.push(`(UPPER(I."ItemCode") LIKE ${lit(`%${q}%`)} OR UPPER(I."ItemName") LIKE ${lit(`%${q}%`)})`);
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT I."ItemCode", I."ItemName", I."InvntryUom" FROM ${S()}."OITM" I WHERE ${where.join(" AND ")} ORDER BY I."ItemCode" LIMIT 40`
  );
  const avail = await availableIn(fromWhs, rows.map((r) => String(r.ItemCode)));
  return rows.map((r) => ({
    itemCode: String(r.ItemCode), itemName: String(r.ItemName ?? ""), uom: str(r.InvntryUom),
    available: fromWhs ? avail.get(String(r.ItemCode)) ?? 0 : null,
  }));
}

/** Excel import: these item codes (case-insensitive) as transferable items, and why the others aren't. */
export async function resolveTransferItems(session: AdminSession, codes: string[], fromWhs?: string | null): Promise<{ items: TransferItemOption[]; rejected: Record<string, string> }> {
  guard(session);
  const list = [...new Set(codes.map((c) => String(c ?? "").trim().toUpperCase()).filter(Boolean))].slice(0, 500);
  if (!list.length) return { items: [], rejected: {} };
  const perm = await itemPermissionSql(session);
  const rows = await queryHana<Record<string, unknown>>(
    `SELECT I."ItemCode", I."ItemName", I."InvntryUom", I."InvntItem", I."validFor", ${perm ? `CASE WHEN ${perm} THEN 1 ELSE 0 END` : "1"} AS "OK"
       FROM ${S()}."OITM" I WHERE UPPER(I."ItemCode") IN (${list.map(lit).join(",")})`
  );
  const avail = await availableIn(fromWhs, rows.map((r) => String(r.ItemCode)));
  const items: TransferItemOption[] = [];
  const rejected: Record<string, string> = {};
  for (const code of list) {
    const r = rows.find((x) => String(x.ItemCode).toUpperCase() === code);
    if (!r) { rejected[code] = "item not found in SAP"; continue; }
    if (String(r.InvntItem) !== "Y" || String(r.validFor) !== "Y") { rejected[code] = "not an active inventory item in SAP"; continue; }
    if (num(r.OK) !== 1) { rejected[code] = "outside your item permissions (Brands / Product Groups)"; continue; }
    items.push({ itemCode: String(r.ItemCode), itemName: String(r.ItemName ?? ""), uom: str(r.InvntryUom), available: fromWhs ? avail.get(String(r.ItemCode)) ?? 0 : null });
  }
  return { items, rejected };
}

// ── List / read ────────────────────────────────────────────────────────

export interface TransferListFilters { status?: string; search?: string; from?: string; to?: string }

/** The salesman's own Transfer Requests (this SAP company DB). */
export async function listTransferRequests(session: AdminSession, f: TransferListFilters) {
  guard(session);
  const where = ["r.company_id = ?", "r.created_by = ?", "(r.sap_db IS NULL OR r.sap_db = ?)"];
  const params: unknown[] = [getCompanyId(), session.adminId, getHanaSchema()];
  if (f.status && f.status !== "all") { where.push("r.status = ?"); params.push(f.status); }
  if (f.from && DATE_RE.test(f.from)) { where.push("r.doc_date >= ?"); params.push(f.from); }
  if (f.to && DATE_RE.test(f.to)) { where.push("r.doc_date <= ?"); params.push(f.to); }
  if (f.search?.trim()) {
    const like = `%${f.search.trim()}%`;
    where.push(`(r.doc_number LIKE ? OR r.sap_doc_no LIKE ? OR r.sap_card_code LIKE ? OR r.card_name LIKE ? OR r.comments LIKE ? OR r.from_whs LIKE ? OR r.to_whs LIKE ?
      OR EXISTS (SELECT 1 FROM transfer_request_lines l WHERE l.company_id = r.company_id AND l.transfer_request_id = r.id AND (l.item_code LIKE ? OR l.item_name LIKE ?)))`);
    params.push(like, like, like, like, like, like, like, like, like);
  }
  const rows = await query<(TransferRequestRow & { line_count: number; total_qty: number })[]>(
    `SELECT ${COLS},
            (SELECT COUNT(*) FROM transfer_request_lines l WHERE l.company_id = r.company_id AND l.transfer_request_id = r.id) AS line_count,
            (SELECT SUM(l.quantity) FROM transfer_request_lines l WHERE l.company_id = r.company_id AND l.transfer_request_id = r.id) AS total_qty
       FROM transfer_requests r WHERE ${where.join(" AND ")} ORDER BY r.id DESC LIMIT 500`,
    params
  ).catch((e) => {
    if ((e as { code?: string })?.code === "ER_NO_SUCH_TABLE") throw new TransferRequestError("Transfer Request needs a database update first: node scripts/migrate_transfer_requests.mjs --apply", 409);
    throw e;
  });
  return { rows };
}

async function loadRequest(session: AdminSession, id: number): Promise<TransferRequestRow | null> {
  return queryOne<TransferRequestRow>(
    `SELECT ${COLS} FROM transfer_requests r WHERE r.company_id = ? AND r.id = ? AND r.created_by = ?`,
    [getCompanyId(), id, session.adminId]
  );
}

export async function getTransferRequest(session: AdminSession, id: number) {
  guard(session);
  const doc = await loadRequest(session, id);
  if (!doc) return null;
  const lines = await query<TransferLineRow[]>(
    `SELECT line_no, item_code, item_name, uom, quantity FROM transfer_request_lines WHERE company_id = ? AND transfer_request_id = ? ORDER BY line_no`,
    [getCompanyId(), id]
  );
  const inSap = !!doc.sap_doc_entry;
  const avail = doc.status === "draft" ? await availableIn(doc.from_whs, lines.map((l) => l.item_code)).catch(() => new Map<string, number>()) : new Map<string, number>();
  return {
    doc,
    lines: lines.map((l) => ({ ...l, available: doc.status === "draft" ? avail.get(l.item_code) ?? 0 : null })),
    can: {
      edit: doc.status === "draft",
      submit: doc.status === "draft",
      cancel: doc.status === "draft" && !inSap,
      delete: doc.status === "draft",
    },
  };
}

// ── Write ──────────────────────────────────────────────────────────────

export interface TransferLineInput { itemCode: string; quantity: number }
export interface TransferRequestInput {
  cardCode: string;
  shipToCode?: string | null;
  docDate: string;
  fromWhs: string;
  /** In-transit warehouse; "" / null = direct. */
  transitWhs?: string | null;
  toWhs: string;
  transferType?: string | null;
  comments?: string | null;
  /** Invoice fields (U_Buyer / U_InvName / U_InvTaxNo / U_InvAddress); blank = SAP's default for the customer + ship-to. */
  invBuyer?: string | null;
  invName?: string | null;
  invTaxNo?: string | null;
  invAddress?: string | null;
  lines: TransferLineInput[];
}

async function nextDocNumber(): Promise<string> {
  const d = new Date(Date.now() + 7 * 3600 * 1000); // Vietnam date
  const prefix = `TRQ${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  const r = await queryOne<{ n: string | null }>(
    `SELECT MAX(CAST(SUBSTRING(doc_number, ${prefix.length + 1}) AS UNSIGNED)) AS n FROM transfer_requests WHERE company_id = ? AND doc_number LIKE ?`,
    [getCompanyId(), `${prefix}%`]
  );
  return `${prefix}${String(num(r?.n) + 1).padStart(3, "0")}`;
}

/** Create (id = null) or update a draft — header and every line checked against SAP. */
export async function saveTransferRequest(session: AdminSession, id: number | null, input: TransferRequestInput): Promise<{ id: number; docNumber: string }> {
  guard(session);
  const companyId = getCompanyId();
  let existing: TransferRequestRow | null = null;
  if (id !== null) {
    existing = await loadRequest(session, id);
    if (!existing) throw new TransferRequestError("Transfer Request not found", 404);
    if (existing.status !== "draft") throw new TransferRequestError(`A ${existing.status} Transfer Request can't be changed`, 409);
  }
  const customer = input.cardCode?.trim() ? await getCustomerForAdmin(session, input.cardCode.trim()) : null;
  if (!customer) throw new TransferRequestError("Choose a customer within your data permissions");
  if (!DATE_RE.test(String(input.docDate ?? ""))) throw new TransferRequestError("Request date is required");
  {
    const err = backDateError("Request date", input.docDate, await getAllowBackDate(), existing?.doc_date);
    if (err) throw new TransferRequestError(err);
  }
  const whs = await getTransferWarehouses(session);
  const from = String(input.fromWhs ?? "").trim();
  const to = String(input.toWhs ?? "").trim();
  const transit = String(input.transitWhs ?? "").trim() || null;
  if (!from) throw new TransferRequestError("From warehouse is required");
  if (!whs.from.some((w) => w.code === from)) throw new TransferRequestError(`Warehouse ${from} is not one of your warehouses (Users → Warehouse)`);
  if (!to) throw new TransferRequestError("Receiving warehouse is required");
  if (!whs.receiving.some((w) => w.code === to)) throw new TransferRequestError(`Receiving warehouse ${to} is not an active SAP warehouse`);
  if (to === from) throw new TransferRequestError("From and Receiving warehouse must be different");
  if (transit && !whs.transit.some((w) => w.code === transit)) throw new TransferRequestError(`${transit} is not an in-transit warehouse`);
  const transferType = String(input.transferType ?? "").trim() || defaultTransferType(whs.receiving.find((w) => w.code === to)?.type ?? null);
  if (!TRANSFER_TYPES.some((t) => t.code === transferType)) throw new TransferRequestError(`Transfer type ${transferType} is not 10 or 20`);
  const shipTos = await getShipTos(session, customer.sap_card_code);
  const shipTo = String(input.shipToCode ?? "").trim() || shipTos.defaultShipTo;
  if (shipTo && !shipTos.shipTos.some((s) => s.name === shipTo)) throw new TransferRequestError(`Ship-to "${shipTo}" is not one of ${customer.sap_card_code}'s addresses`);

  const raw = (input.lines ?? []).filter((l) => String(l.itemCode ?? "").trim());
  if (!raw.length) throw new TransferRequestError("Add at least one item");
  if (raw.length > MAX_LINES) throw new TransferRequestError(`At most ${MAX_LINES} lines`);
  const { items, rejected } = await resolveTransferItems(session, raw.map((l) => l.itemCode), null);
  const byCode = new Map(items.map((it) => [it.itemCode.toUpperCase(), it]));
  const seen = new Set<string>();
  const clean = raw.map((l, i) => {
    const code = String(l.itemCode).trim().toUpperCase();
    const at = `Line ${i + 1} (${l.itemCode})`;
    const it = byCode.get(code);
    if (!it) throw new TransferRequestError(`${at}: ${rejected[code] ?? "not available"}`);
    if (seen.has(it.itemCode)) throw new TransferRequestError(`${at}: the item is on the request twice — change its quantity instead`);
    seen.add(it.itemCode);
    const quantity = Number(l.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new TransferRequestError(`${at}: quantity must be more than 0`);
    return { item_code: it.itemCode, item_name: it.itemName, uom: it.uom, quantity };
  });

  // Invoice fields: what was typed, else SAP's default for this customer + ship-to.
  const invDefaults = await getInvoiceDefaults(customer.sap_card_code, shipTo);
  const inv = (v: unknown, def: string | null, size: number, labelText: string) => {
    const t = String(v ?? "").trim();
    if (t.length > size) throw new TransferRequestError(`${labelText} is at most ${size} characters in SAP (now ${t.length})`);
    return t || def;
  };
  const header = [
    customer.sap_card_code, customer.card_name, shipTo, input.docDate, from, transit, to, transferType,
    String(input.comments ?? "").trim().slice(0, 254) || null,
    inv(input.invBuyer, invDefaults.buyer, INVOICE_FIELD_SIZE.buyer, "Buyer (Invoice)"),
    inv(input.invName, invDefaults.name, INVOICE_FIELD_SIZE.name, "Company Name (Invoice)"),
    inv(input.invTaxNo, invDefaults.taxNo, INVOICE_FIELD_SIZE.taxNo, "Tax Code (Invoice)"),
    inv(input.invAddress, invDefaults.address, INVOICE_FIELD_SIZE.address, "Address (Invoice)"),
  ];
  let docId: number;
  let docNumber: string;
  if (existing) {
    docId = existing.id;
    docNumber = existing.doc_number;
    await query(
      `UPDATE transfer_requests SET sap_card_code = ?, card_name = ?, ship_to_code = ?, doc_date = ?, from_whs = ?, transit_whs = ?, to_whs = ?, transfer_type = ?, comments = ?,
              inv_buyer = ?, inv_name = ?, inv_tax_no = ?, inv_address = ?
        WHERE company_id = ? AND id = ?`,
      [...header, companyId, docId]
    );
  } else {
    docNumber = await nextDocNumber();
    const ins = await query<{ insertId: number }>(
      `INSERT INTO transfer_requests (company_id, doc_number, status, sap_card_code, card_name, ship_to_code, doc_date, from_whs, transit_whs, to_whs, transfer_type, comments,
         inv_buyer, inv_name, inv_tax_no, inv_address, created_by, created_by_label)
       VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyId, docNumber, ...header, session.adminId, session.userid || session.email]
    );
    docId = (ins as unknown as { insertId: number }).insertId;
  }
  await query(`DELETE FROM transfer_request_lines WHERE company_id = ? AND transfer_request_id = ?`, [companyId, docId]);
  for (const [i, l] of clean.entries()) {
    await query(
      `INSERT INTO transfer_request_lines (company_id, transfer_request_id, line_no, item_code, item_name, uom, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [companyId, docId, i + 1, l.item_code, l.item_name, l.uom, l.quantity]
    );
  }
  return { id: docId, docNumber };
}

/** submit (draft → SAP, submitted) · cancel (draft → cancelled). */
export async function changeTransferStatus(session: AdminSession, id: number, action: "submit" | "cancel"): Promise<TransferStatus> {
  guard(session);
  const detail = await getTransferRequest(session, id);
  if (!detail) throw new TransferRequestError("Transfer Request not found", 404);
  if (action === "submit") {
    if (!detail.can.submit) throw new TransferRequestError("Only a draft can be submitted", 409);
    if (detail.doc.sap_doc_entry) throw new TransferRequestError(`Already in SAP as ${detail.doc.sap_doc_no ?? detail.doc.sap_doc_num}`, 409);
    await pushToSap(session, detail.doc, detail.lines);
    return "submitted";
  }
  if (!detail.can.cancel) throw new TransferRequestError("Only a draft that isn't in SAP can be cancelled — cancel it in SAP", 409);
  await query(`UPDATE transfer_requests SET status = 'cancelled' WHERE company_id = ? AND id = ?`, [getCompanyId(), id]);
  return "cancelled";
}

export async function deleteTransferRequest(session: AdminSession, id: number) {
  guard(session);
  const detail = await getTransferRequest(session, id);
  if (!detail) throw new TransferRequestError("Transfer Request not found", 404);
  if (!detail.can.delete) throw new TransferRequestError("Only a draft can be deleted", 409);
  const companyId = getCompanyId();
  await query(`DELETE FROM transfer_request_lines WHERE company_id = ? AND transfer_request_id = ?`, [companyId, id]);
  await query(`DELETE FROM transfer_requests WHERE company_id = ? AND id = ?`, [companyId, id]);
}

// ── SAP (Inventory Transfer Request, OWTQ) ─────────────────────────────

function credentialError(e: unknown): never {
  if (e instanceof SapPasswordInvalidError) throw new TransferRequestError(e.message, 428, "sap_password_invalid");
  if (e instanceof SapSessionExpiredError) throw new TransferRequestError("Save your SAP user and password in My Profile first", 428, "sap_login_required");
  throw e;
}

/** The Service Layer document, as sales users enter it in SAP (see the module note). */
export async function buildTransferPayload(doc: TransferRequestRow, lines: TransferLineRow[], sapUser: string | null) {
  const def = await getInvoiceDefaults(doc.sap_card_code, doc.ship_to_code);
  const [creator] = sapUser
    ? await queryHana<Record<string, unknown>>(
        `SELECT E."Code", E."firstName" || ' ' || E."lastName" AS "Name" FROM ${S()}."OHEM" E JOIN ${S()}."OUSR" U ON U."USERID" = E."userId" WHERE U."USER_CODE" = ${lit(sapUser)}`
      ).catch(() => [])
    : [];
  const avail = await availableIn(doc.from_whs, lines.map((l) => l.item_code)).catch(() => new Map<string, number>());
  const viaTransit = !!doc.transit_whs;
  const toHeader = doc.transit_whs || doc.to_whs;
  return {
    CardCode: doc.sap_card_code,
    ShipToCode: doc.ship_to_code || undefined,
    DocDate: doc.doc_date,
    DueDate: doc.doc_date,
    TaxDate: doc.doc_date,
    Comments: doc.comments || undefined,
    JournalMemo: `Inventory Transfer Request - ${doc.sap_card_code}`.slice(0, 50),
    FromWarehouse: doc.from_whs,
    ToWarehouse: toHeader,
    // Issuing / Receiving warehouse — only when it goes through an in-transit warehouse.
    ...(viaTransit ? { U_FrWhse: doc.from_whs, U_ToWhse: doc.to_whs } : {}),
    U_TransType: viaTransit ? "6702" : "6701",
    U_IM_InvType: doc.transfer_type || undefined,
    // Invoice fields as entered on the request (else SAP's default for the customer + ship-to).
    U_Buyer: (doc.inv_buyer ?? def.buyer ?? "").slice(0, INVOICE_FIELD_SIZE.buyer) || undefined,
    U_InvName: (doc.inv_name ?? def.name ?? doc.card_name ?? "").slice(0, INVOICE_FIELD_SIZE.name) || undefined,
    U_InvTaxNo: (doc.inv_tax_no ?? def.taxNo ?? "").slice(0, INVOICE_FIELD_SIZE.taxNo) || undefined,
    U_InvAddress: (doc.inv_address ?? def.address ?? "").slice(0, INVOICE_FIELD_SIZE.address) || undefined,
    U_Creator: str(creator?.Code) ?? undefined,
    U_CreatorName: (str(creator?.Name) ?? "").slice(0, 50) || undefined,
    // The portal no., as on Sales Orders.
    U_RelDocs: doc.doc_number,
    StockTransferLines: lines.map((l) => ({
      ItemCode: l.item_code,
      Quantity: num(l.quantity),
      FromWarehouseCode: doc.from_whs,
      WarehouseCode: toHeader,
      U_ReqSLFrom: 0,
      U_ReqSLTo: 100,
      U_AvailQty: avail.get(l.item_code) ?? 0,
      U_INVDesc: l.item_name || undefined,
    })),
  };
}

/** Add the request to SAP (as the user's own SAP user); on success it becomes "submitted". */
async function pushToSap(session: AdminSession, doc: TransferRequestRow, lines: TransferLineRow[]) {
  const companyId = getCompanyId();
  if (!lines.length) throw new TransferRequestError("Add at least one item");

  let sapUser: string;
  try {
    const sess = await ensureUserSapSession(session.adminId!);
    if (!sess) throw new TransferRequestError("Save your SAP user and password in My Profile first", 428, "sap_login_required");
    sapUser = sess.sapUser;
  } catch (e) {
    if (e instanceof TransferRequestError) throw e;
    credentialError(e);
  }

  // One push at a time per request (double click / two tabs).
  const lock = await query<{ affectedRows: number }>(
    `UPDATE transfer_requests SET posting_at = NOW() WHERE company_id = ? AND id = ? AND sap_doc_entry IS NULL
        AND (posting_at IS NULL OR posting_at < NOW() - INTERVAL 2 MINUTE)`, [companyId, doc.id]
  );
  if (!(lock as unknown as { affectedRows: number }).affectedRows) throw new TransferRequestError("This Transfer Request is being sent to SAP already — wait a moment and reload", 409);

  try {
    // Already in SAP (an earlier push that timed out after SAP added it)? Link it instead of adding it twice.
    const [already] = await queryHana<Record<string, unknown>>(
      `SELECT TOP 1 "DocEntry", "DocNum", "U_DocNo" FROM ${S()}."OWTQ" WHERE "U_RelDocs" = ${lit(doc.doc_number)} AND "CANCELED" = 'N' ORDER BY "DocEntry" DESC`
    ).catch(() => []);
    let docEntry: number, docNum: number | null, docNo: string | null;
    if (already) {
      docEntry = num(already.DocEntry); docNum = num(already.DocNum); docNo = str(already.U_DocNo);
    } else {
      const payload = await buildTransferPayload(doc, lines, sapUser);
      let result: { DocEntry?: number; DocNum?: number };
      try {
        result = await sapRequestAsUser<{ DocEntry: number; DocNum: number }>(session.adminId!, "POST", "/InventoryTransferRequests", payload);
      } catch (e) {
        if (e instanceof SapPasswordInvalidError || e instanceof SapSessionExpiredError) credentialError(e);
        const msg = e instanceof Error ? e.message : String(e);
        await query(`UPDATE transfer_requests SET last_error = ?, posted_sap_user = ? WHERE company_id = ? AND id = ?`, [msg.slice(0, 2000), sapUser, companyId, doc.id]);
        throw new TransferRequestError(`SAP refused the Transfer Request: ${msg}`, 502, "sap_error");
      }
      if (!result?.DocEntry) throw new TransferRequestError("SAP returned no document", 502, "sap_error");
      const [h] = await queryHana<Record<string, unknown>>(`SELECT "DocNum", "U_DocNo" FROM ${S()}."OWTQ" WHERE "DocEntry" = ${Number(result.DocEntry)}`).catch(() => []);
      docEntry = result.DocEntry; docNum = h ? num(h.DocNum) : result.DocNum ?? null; docNo = h ? str(h.U_DocNo) : null;
    }
    await query(
      `UPDATE transfer_requests SET status = 'submitted', submitted_by = ?, submitted_at = NOW(), sap_db = ?, sap_doc_entry = ?, sap_doc_num = ?, sap_doc_no = ?,
              posted_sap_user = ?, last_error = NULL WHERE company_id = ? AND id = ?`,
      [session.adminId, getHanaSchema(), docEntry, docNum, docNo, sapUser, companyId, doc.id]
    );
    return { docEntry, docNum, docNo };
  } finally {
    await query(`UPDATE transfer_requests SET posting_at = NULL WHERE company_id = ? AND id = ?`, [companyId, doc.id]).catch(() => undefined);
  }
}
