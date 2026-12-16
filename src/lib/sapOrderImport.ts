import { getPool, query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { orderFocReady } from "@/lib/orderFoc";

/**
 * Sales Orders entered in the SAP CLIENT (ORDR / RDR1) → the portal's Orders
 * list (orders.source = 'sap'), the same way AR Invoices and Return Requests
 * raised in SAP are copied in. Once here they are ordinary portal orders: staff
 * open them, Edit order and "Update SAP" them like an order pushed from the portal.
 *
 *   which: ORDR with DocDate on or after Settings → "Sync SO AR from"
 *          (sync_schedule_settings.so_approval_from_date); no date set → only
 *          open ones. Not the portal's own pushes: a Sales Order whose
 *          U_RelDocs is a portal order number, or whose DocEntry a portal order
 *          already holds. Newest first, `limit` new ones per run.
 *   lines: SAP's own layout is the portal push's (confirm route): every item
 *          line carries U_PM_BaseLine "<LineNum>-<ItemCode>"; the Contract
 *          (CK99999998, U_PM_Type 98) and Promotion (CK99999999, 20, U_CTKM)
 *          discount lines and the free-item lines (31) point at it with the same
 *          value. They fold back into one portal line each: list price
 *          (PriceBefDi), period % (DiscPrcnt), contract / promotion % and
 *          program, net unit price, Reason / FOC; free items become gift lines
 *          linked to their buy line.
 *   status: cancelled / closed (completed) / open but (partly) delivered or
 *          invoiced (delivered — no editing, like SAP) / open (approved);
 *          ar_status from SAP's own approval request (OWDD) when there is one.
 *   changes: a Sales Order changed in SAP since it was copied (UpdateDate /
 *          UpdateTS / status / delivered lines / approval — sap_version) is
 *          copied again: header, status and — unless the order has portal
 *          edits not yet in SAP (sap_outdated_at) on an SO never sent to SAP's
 *          approval — its lines (an SO in SAP's approval is edited in SAP only,
 *          so SAP's copy replaces any unsent portal edit). The portal's
 *          own Update SAP changes the version too, so the copy re-reads what
 *          SAP stored.
 *
 * Needs scripts/migrate_sap_orders.mjs (orders.source / sap_db / sap_version);
 * before that, nothing is imported.
 */

const num = (v: unknown) => (v === null || v === undefined || v === "" ? 0 : Number(v));
const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const day = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const cut = (v: unknown, n: number) => str(v)?.trim().slice(0, n) || null;
const isDiscountItem = (code: string) => code === "CK99999998" || code === "CK99999999";

let readyCache: { at: number; ok: boolean } | null = null;
/** Whether orders.source exists (scripts/migrate_sap_orders.mjs has run). Cached once true (rechecked every minute while false). */
export async function sapOrderSourceReady(): Promise<boolean> {
  if (readyCache && (readyCache.ok || Date.now() - readyCache.at < 60_000)) return readyCache.ok;
  let ok = false;
  try {
    await queryOne(`SELECT source, sap_db, sap_version FROM orders LIMIT 0`);
    ok = true;
  } catch {
    ok = false;
  }
  readyCache = { at: Date.now(), ok };
  return ok;
}

type Head = Record<string, unknown>;
type Line = Record<string, unknown>;

/** Portal status of a SAP Sales Order (see the doc comment). A closed SO with no line copied to a
 *  Delivery / AR Invoice (Targeted 0) was closed by hand → "cancelled" (same rule as lib/orderStatusSync.ts). */
function statusOf(h: Head): string {
  if (str(h.CANCELED) === "Y") return "cancelled";
  if (str(h.DocStatus) === "C") return num(h.Targeted) > 0 ? "completed" : "cancelled";
  if (num(h.Copied) > 0) return "delivered";
  return "approved";
}

/** ar_status from SAP's latest approval request on the SO, or undefined when it has none. */
function arStatusOf(h: Head): "pending" | "approved" | "rejected" | undefined {
  const s = str(h.WddStatus);
  if (!s) return undefined;
  if (s === "W") return "pending";
  if (["Y", "P", "A"].includes(s)) return "approved";
  if (s === "N") return "rejected";
  return undefined;
}

const version = (h: Head) =>
  `${day(h.UpdateDate) ?? ""}|${num(h.UpdateTS)}|${str(h.CANCELED) ?? ""}|${str(h.DocStatus) ?? ""}|${num(h.Copied)}|${num(h.Targeted)}|${num(h.WddCode)}${str(h.WddStatus) ?? ""}`.slice(0, 60);

/** SAP CreateDate + CreateTS (HHMMSS / HHMM) → "YYYY-MM-DD HH:MM:SS" (SAP server time = VN). */
function createdAt(h: Head): string | null {
  const d = day(h.CreateDate);
  if (!d) return null;
  const t = String(num(h.CreateTS)).padStart(6, "0").slice(-6);
  // Portal timestamps are UTC (MySQL session time zone) — VN is UTC+7.
  const local = new Date(`${d}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}+07:00`);
  return Number.isNaN(local.getTime()) ? null : local.toISOString().slice(0, 19).replace("T", " ");
}

const HEAD_COLS = (s: string) => `H."DocEntry", H."DocNum", H."U_DocNo", H."CANCELED", H."DocStatus", H."DocDate", H."CardCode", H."CardName",
            H."Comments", H."U_InvNotes", H."U_NumAtCard", H."U_InvName", H."U_InvAddress", H."U_InvEmail", H."U_BPPhone",
            H."PayToCode", H."ShipToCode", H."Address", H."Address2", H."U_CusSEL04", H."U_RelDocs",
            H."CreateDate", H."CreateTS", H."UpdateDate", H."UpdateTS", H."OwnerCode", U."USER_CODE" AS "Creator", E."Code" AS "OwnerExt",
            (SELECT COUNT(*) FROM ${s}."RDR1" C WHERE C."DocEntry" = H."DocEntry" AND (C."TargetType" <> -1 OR C."LineStatus" = 'C')) AS "Copied",
            (SELECT COUNT(*) FROM ${s}."RDR1" T WHERE T."DocEntry" = H."DocEntry" AND T."TrgetEntry" IS NOT NULL) AS "Targeted",
            W."WddCode", W."Status" AS "WddStatus"`;
const HEAD_FROM = (s: string) => `${s}."ORDR" H
       LEFT JOIN ${s}."OUSR" U ON U."USERID" = H."UserSign"
       LEFT JOIN ${s}."OHEM" E ON E."empID" = H."OwnerCode"
       LEFT JOIN ${s}."OWDD" W ON W."ObjType" = '17' AND W."DocEntry" = H."DocEntry"
            AND W."WddCode" = (SELECT MAX(X."WddCode") FROM ${s}."OWDD" X WHERE X."ObjType" = '17' AND X."DocEntry" = H."DocEntry")`;

let running: Promise<{ imported: number; updated: number }> | null = null;
let lastRun = 0;

/**
 * Copy new / changed SAP Sales Orders into the portal (never twice at once;
 * `minGapMs` skips a run when the last one was that recent). `limit` caps how
 * many are written per run (the rest follow on the next runs).
 */
export function importSapSalesOrders(opts: { minGapMs?: number; limit?: number } = {}) {
  if (running) return running;
  if (opts.minGapMs && Date.now() - lastRun < opts.minGapMs) return Promise.resolve({ imported: 0, updated: 0 });
  lastRun = Date.now();
  running = run(opts.limit ?? 200).finally(() => { running = null; });
  return running;
}

async function run(limit: number): Promise<{ imported: number; updated: number }> {
  if (!(await sapOrderSourceReady())) return { imported: 0, updated: 0 };
  const companyId = getCompanyId();
  const sapDb = getHanaSchema();
  const s = `"${sapDb}"`;
  const st = await queryOne<{ from: string | null }>(
    `SELECT DATE_FORMAT(so_approval_from_date, '%Y-%m-%d') AS \`from\` FROM sync_schedule_settings WHERE company_id = ?`, [companyId]
  );
  const from = st?.from && /^\d{4}-\d{2}-\d{2}$/.test(st.from) ? st.from : null;
  // Copies still moving (not closed / cancelled) whose SO is older than the window — kept current too.
  const live = await query<{ sap_doc_entry: number }[]>(
    `SELECT sap_doc_entry FROM orders WHERE company_id = ? AND source = 'sap' AND sap_db = ? AND status NOT IN ('completed', 'cancelled')`, [companyId, sapDb]
  );
  const liveIn = live.length ? ` OR H."DocEntry" IN (${live.map((r) => Number(r.sap_doc_entry)).join(",")})` : "";
  const heads = await queryHana<Head>(
    `SELECT TOP 3000 ${HEAD_COLS(s)}
       FROM ${HEAD_FROM(s)}
      WHERE (${from ? `H."DocDate" >= TO_DATE('${from}')` : `H."DocStatus" = 'O' AND H."CANCELED" = 'N'`})${liveIn}
      ORDER BY H."DocEntry" DESC`
  );
  return applyHeads(heads, limit);
}

/** Copy (or refresh) one SAP Sales Order by DocEntry now — returns the portal order id, or null when it is the portal's own / not found. */
export async function importOneSapSalesOrder(docEntry: number): Promise<number | null> {
  if (!(await sapOrderSourceReady())) return null;
  const s = `"${getHanaSchema()}"`;
  const heads = await queryHana<Head>(`SELECT ${HEAD_COLS(s)} FROM ${HEAD_FROM(s)} WHERE H."DocEntry" = ${Number(docEntry)}`);
  if (!heads.length) return null;
  await applyHeads(heads, 1);
  const r = await queryOne<{ id: number }>(
    `SELECT id FROM orders WHERE company_id = ? AND source = 'sap' AND sap_db = ? AND sap_doc_entry = ?`, [getCompanyId(), getHanaSchema(), Number(docEntry)]
  );
  return r?.id ?? null;
}

/** Re-copy one SAP-copied order now ("Update Status" on its page). */
export async function refreshSapOrder(orderId: number): Promise<{ status: string; changed: boolean } | null> {
  const companyId = getCompanyId();
  const o = await queryOne<{ sap_doc_entry: number | null; status: string; sap_db: string | null }>(
    `SELECT sap_doc_entry, status, sap_db FROM orders WHERE company_id = ? AND id = ? AND source = 'sap'`, [companyId, orderId]
  );
  if (!o?.sap_doc_entry || (o.sap_db && o.sap_db !== getHanaSchema())) return null;
  const s = `"${getHanaSchema()}"`;
  const heads = await queryHana<Head>(`SELECT ${HEAD_COLS(s)} FROM ${HEAD_FROM(s)} WHERE H."DocEntry" = ${Number(o.sap_doc_entry)}`);
  const r = await applyHeads(heads, 1);
  const now = await queryOne<{ status: string }>(`SELECT status FROM orders WHERE company_id = ? AND id = ?`, [companyId, orderId]);
  return { status: now?.status ?? o.status, changed: r.updated > 0 };
}

async function applyHeads(heads: Head[], limit: number): Promise<{ imported: number; updated: number }> {
  if (!heads.length) return { imported: 0, updated: 0 };
  const companyId = getCompanyId();
  const sapDb = getHanaSchema();
  const s = `"${sapDb}"`;

  // The portal's own pushes: by DocEntry (a Draft's entry is not an SO's — skip those) and by U_RelDocs.
  const entries = heads.map((h) => num(h.DocEntry));
  const have = new Map<number, { id: number; source: string; sap_version: string | null; sap_outdated_at: string | null; sap_approval_templates: unknown }>();
  for (let i = 0; i < entries.length; i += 500) {
    const chunk = entries.slice(i, i + 500);
    const rows = await query<{ id: number; sap_doc_entry: number; source: string; sap_db: string | null; status: string; sap_version: string | null; sap_outdated_at: string | null; sap_approval_templates: unknown }[]>(
      `SELECT id, sap_doc_entry, source, sap_db, status, sap_version, sap_outdated_at, sap_approval_templates FROM orders
        WHERE company_id = ? AND sap_doc_entry IN (${chunk.map(() => "?").join(",")})`, [companyId, ...chunk]
    );
    for (const r of rows) {
      if (r.source === "sap" ? r.sap_db !== sapDb : r.status === "sap_draft_created") continue;
      have.set(Number(r.sap_doc_entry), r);
    }
  }
  const relDocs = [...new Set(heads.map((h) => str(h.U_RelDocs)?.trim()).filter((x): x is string => !!x))];
  const portalNos = new Set<string>();
  for (let i = 0; i < relDocs.length; i += 500) {
    const chunk = relDocs.slice(i, i + 500);
    const rows = await query<{ order_number: string }[]>(
      `SELECT order_number FROM orders WHERE company_id = ? AND source = 'portal' AND order_number IN (${chunk.map(() => "?").join(",")})`, [companyId, ...chunk]
    );
    for (const r of rows) portalNos.add(r.order_number);
  }

  const todo: Head[] = [];
  let fresh = 0;
  for (const h of heads) {
    const ex = have.get(num(h.DocEntry));
    if (ex && ex.source !== "sap") continue; // the portal's own push — the status sync looks after it
    if (!ex && portalNos.has(str(h.U_RelDocs)?.trim() ?? "")) continue;
    if (ex && ex.sap_version === version(h)) continue;
    if (!ex) {
      if (str(h.CANCELED) === "Y") continue; // never copy one already cancelled
      if (fresh >= limit) continue;
      fresh++;
    }
    todo.push(h);
  }
  if (!todo.length) return { imported: 0, updated: 0 };

  const todoEntries = todo.map((h) => num(h.DocEntry));
  const lines: Line[] = [];
  for (let i = 0; i < todoEntries.length; i += 200) {
    lines.push(...await queryHana<Line>(
      `SELECT L."DocEntry", L."LineNum", L."VisOrder", L."ItemCode", L."Dscription", L."unitMsr", L."Quantity", L."Price", L."PriceBefDi", L."DiscPrcnt",
              L."LineTotal", L."WhsCode", L."OcrCode", L."U_PM_Type", L."U_PM_BaseLine", L."U_PM_BaseItem", L."U_PM_DiscPercent",
              L."U_CTKM", L."U_CTKM_NAME", L."U_Reason", L."U_FOCPrice", L."U_FOCLineTotal"
         FROM ${s}."RDR1" L WHERE L."DocEntry" IN (${todoEntries.slice(i, i + 200).join(",")}) ORDER BY L."DocEntry", L."VisOrder", L."LineNum"`
    ));
  }

  // Who created it in SAP → the portal staff user with that SAP user; several share one SAP user (sa09) →
  // the one whose Owner code is the SO Owner's employee Code (OHEM.Code, e.g. VNIMVHCM805707).
  const staff = await query<{ id: number; sap_user_code: string; owner_code: string | null }[]>(
    `SELECT id, LOWER(sap_user_code) AS sap_user_code, owner_code FROM admin_users WHERE company_id = ? AND sap_user_code IS NOT NULL AND sap_user_code <> '' ORDER BY is_active DESC, id`, [companyId]
  );
  const staffOf = (h: Head): number | null => {
    const code = str(h.Creator)?.toLowerCase();
    const hits = code ? staff.filter((x) => x.sap_user_code === code) : [];
    if (hits.length <= 1) return hits[0]?.id ?? null;
    const ext = str(h.OwnerExt);
    return (ext && hits.find((x) => x.owner_code === ext)?.id) || hits[0].id;
  };
  const supervisors = new Map((await query<{ code: string; name: string | null }[]>(
    `SELECT code, name FROM sales_supervisors WHERE company_id = ?`, [companyId]
  )).map((r) => [r.code, r.name]));

  // Free-item ratios (buy N get M) of the programs the gift lines name.
  const giftCodes = [...new Set(lines.filter((l) => str(l.U_PM_Type) === "31" && str(l.U_CTKM)).map((l) => String(l.U_CTKM)))];
  const ratios = giftCodes.length ? await query<{ promotion_code: string; selling_item_code: string | null; giving_item_code: string; selling_qty: number | null; giving_qty: number | null }[]>(
    `SELECT promotion_code, selling_item_code, giving_item_code, selling_qty, giving_qty FROM promotion_discount
      WHERE company_id = ? AND giving_item_code IS NOT NULL AND promotion_code IN (${giftCodes.map(() => "?").join(",")})`, [companyId, ...giftCodes]
  ) : [];

  let imported = 0, updated = 0;
  for (const h of todo) {
    const docEntry = num(h.DocEntry);
    try {
      const ex = have.get(docEntry);
      const own = lines.filter((l) => num(l.DocEntry) === docEntry);
      // Portal edits not yet in SAP are kept — unless the SO has gone to SAP's Approval Status Report:
      // then it is edited in SAP only (sapSourcedEditLock), the edit can never be sent, and SAP's copy wins.
      const keepLines = !!ex?.sap_outdated_at && !num(h.WddCode);
      await writeOrder(h, own, ex ?? null, keepLines, { staffOf, supervisors, ratios });
      if (ex) updated++; else imported++;
    } catch (e) {
      console.warn(`[SAP orders] copy of Sales Order ${num(h.DocNum)} (DocEntry ${docEntry}) failed:`, e instanceof Error ? e.message : e);
    }
  }
  if (imported || updated) console.log(`[SAP orders] ${imported} Sales Order(s) copied from SAP, ${updated} refreshed`);
  return { imported, updated };
}

interface PortalLine {
  sapItemCode: string; itemName: string | null; uom: string | null; quantity: number;
  base: number; unit: number; total: number; discPct: number;
  periodPct: number | null; contractPct: number | null; promoPct: number | null;
  promoCode: string | null; promoName: string | null; reason: string | null; focPrice: number | null; focTotal: number | null;
  gift: boolean; baseKey: string | null; giftCode: string | null; giftName: string | null; buyQty: number | null; giveQty: number | null;
}

/** SAP lines → portal lines (see the doc comment). */
export function toPortalLines(own: Line[], ratios: { promotion_code: string; selling_item_code: string | null; giving_item_code: string; selling_qty: number | null; giving_qty: number | null }[]): PortalLine[] {
  const keyOf = (l: Line) => str(l.U_PM_BaseLine)?.trim() || `${num(l.LineNum)}-${str(l.ItemCode) ?? ""}`;
  const items = own.filter((l) => !isDiscountItem(String(l.ItemCode ?? "")) && str(l.U_PM_Type) !== "31" && num(l.Quantity) > 0);
  const discounts = own.filter((l) => isDiscountItem(String(l.ItemCode ?? "")));
  const gifts = own.filter((l) => str(l.U_PM_Type) === "31" && !isDiscountItem(String(l.ItemCode ?? "")));
  const itemByKey = new Map(items.map((l) => [keyOf(l), l]));
  /** The item line a discount / free-item line belongs to: U_PM_BaseLine, else the first line of U_PM_BaseItem. */
  const ownerKey = (d: Line): string | null => {
    const k = str(d.U_PM_BaseLine)?.trim();
    if (k && itemByKey.has(k)) return k;
    const bi = str(d.U_PM_BaseItem);
    const hit = bi ? items.find((l) => str(l.ItemCode) === bi) : undefined;
    return hit ? keyOf(hit) : null;
  };

  const out: PortalLine[] = [];
  for (const l of items) {
    const key = keyOf(l);
    const qty = Math.round(num(l.Quantity));
    const mine = discounts.filter((d) => ownerKey(d) === key);
    const contract = mine.find((d) => str(d.ItemCode) === "CK99999998");
    const promo = mine.find((d) => str(d.ItemCode) === "CK99999999");
    const base = num(l.PriceBefDi) || num(l.Price);
    // Net = the item's own amount less its discount lines' (they're negative), per unit.
    const total = num(l.LineTotal) + mine.reduce((t, d) => t + num(d.LineTotal), 0);
    const unit = qty ? total / qty : num(l.Price);
    const reason = cut(l.U_Reason, 50);
    out.push({
      sapItemCode: String(l.ItemCode), itemName: cut(l.Dscription, 255), uom: cut(l.unitMsr, 20), quantity: qty,
      base, unit, total,
      discPct: base > 0 ? Math.min(100, Math.max(0, Math.round((1 - unit / base) * 10000) / 100)) : 0,
      periodPct: num(l.DiscPrcnt) ? Math.round(num(l.DiscPrcnt) * 10000) / 10000 : null,
      contractPct: contract ? num(contract.U_PM_DiscPercent) : null,
      promoPct: promo ? num(promo.U_PM_DiscPercent) : null,
      promoCode: promo ? cut(promo.U_CTKM, 50) : null,
      promoName: promo ? cut(promo.U_CTKM_NAME ?? promo.Dscription, 255) : null,
      reason, focPrice: str(l.U_FOCPrice) !== null && num(l.U_FOCPrice) ? num(l.U_FOCPrice) : null,
      focTotal: str(l.U_FOCLineTotal) !== null && num(l.U_FOCLineTotal) ? num(l.U_FOCLineTotal) : null,
      gift: false, baseKey: key, giftCode: null, giftName: null, buyQty: null, giveQty: null,
    });
  }
  for (const g of gifts) {
    const key = ownerKey(g);
    const buy = key ? out.find((x) => !x.gift && x.baseKey === key) : undefined;
    const code = cut(g.U_CTKM, 50);
    const ratio = code ? ratios.find((r) => r.promotion_code === code && r.giving_item_code === str(g.ItemCode) && (!buy || !r.selling_item_code || r.selling_item_code === buy.sapItemCode))
      ?? ratios.find((r) => r.promotion_code === code && r.giving_item_code === str(g.ItemCode)) : undefined;
    const line: PortalLine = {
      sapItemCode: String(g.ItemCode), itemName: cut(g.Dscription, 255), uom: cut(g.unitMsr, 20), quantity: Math.round(num(g.Quantity)),
      base: 0, unit: 0, total: 0, discPct: 0, periodPct: null, contractPct: null, promoPct: null, promoCode: null, promoName: null,
      reason: null, focPrice: null, focTotal: null,
      gift: true, baseKey: buy ? key : null, giftCode: code, giftName: cut(g.U_CTKM_NAME, 255),
      buyQty: ratio?.selling_qty ? Number(ratio.selling_qty) : null, giveQty: ratio?.giving_qty ? Number(ratio.giving_qty) : null,
    };
    if (buy && !buy.giftCode) { buy.giftCode = line.giftCode; buy.giftName = line.giftName; buy.buyQty = line.buyQty; buy.giveQty = line.giveQty; }
    out.push(line);
  }
  return out;
}

async function writeOrder(
  h: Head, own: Line[],
  ex: { id: number; sap_approval_templates: unknown } | null,
  keepLines: boolean,
  ctx: {
    staffOf: (h: Head) => number | null;
    supervisors: Map<string, string | null>;
    ratios: { promotion_code: string; selling_item_code: string | null; giving_item_code: string; selling_qty: number | null; giving_qty: number | null }[];
  }
): Promise<void> {
  const companyId = getCompanyId();
  const sapDb = getHanaSchema();
  const pl = toPortalLines(own, ctx.ratios);
  const status = statusOf(h);
  const ar = arStatusOf(h);
  const firstItem = own.find((l) => !isDiscountItem(String(l.ItemCode ?? "")) && str(l.WhsCode));
  const sup = cut(h.U_CusSEL04, 50);
  const subtotal = pl.reduce((t, l) => t + Math.round(l.base) * l.quantity, 0);
  const grand = pl.reduce((t, l) => t + Math.round(l.total), 0);
  // Zero-priced SO (every bought line at 0, e.g. SOO261027032) = a FOC order (orders.is_foc, src/lib/orderFoc.ts).
  const bought = pl.filter((l) => !l.gift);
  const isFoc = bought.length > 0 && bought.every((l) => Math.round(l.base) === 0 && Math.round(l.unit) === 0);
  const header = {
    ...((await orderFocReady()) ? { is_foc: isFoc ? 1 : 0 } : {}),
    sap_card_code: cut(h.CardCode, 50),
    customer_name: cut(h.U_InvName, 255) ?? cut(h.CardName, 255) ?? "",
    delivery_address: str(h.Address2)?.trim() || null,
    contact_phone: cut(h.U_BPPhone, 50),
    contact_email: cut(h.U_InvEmail, 255),
    remark: str(h.Comments)?.trim() || null,
    ref_no: cut(h.U_NumAtCard, 50),
    inv_remark: cut(h.U_InvNotes, 100),
    doc_date: day(h.DocDate),
    warehouse_code: cut(firstItem?.WhsCode, 50),
    bill_to_code: cut(h.PayToCode, 100),
    billing_address: cut(h.U_InvAddress, 1000) ?? cut(h.Address, 1000),
    ship_to_code: cut(h.ShipToCode, 100),
    supervisor_code: sup,
    supervisor_name: sup ? cut(ctx.supervisors.get(sup), 255) : null,
    sap_doc_num: num(h.DocNum) || null,
    sap_so_number: cut(h.U_DocNo, 50),
    sap_version: version(h),
  };

  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    let orderId: number;
    let oldStatus: string | null = null;
    if (ex) {
      orderId = ex.id;
      const [rows] = await conn.query(`SELECT status FROM orders WHERE company_id = ? AND id = ? FOR UPDATE`, [companyId, orderId]);
      oldStatus = (rows as { status: string }[])[0]?.status ?? null;
      const cols = Object.keys(header);
      await conn.execute(
        `UPDATE orders SET ${cols.map((c) => `${c} = ?`).join(", ")}, created_by_admin_id = COALESCE(?, created_by_admin_id), status = ?${keepLines ? "" : ", subtotal = ?, discount_total = ?, grand_total = ?, sap_outdated_at = NULL"} WHERE company_id = ? AND id = ?`,
        [...Object.values(header), ctx.staffOf(h), status, ...(keepLines ? [] : [subtotal, subtotal - grand, grand]), companyId, orderId]
      );
      // SAP's own approval request — not when the portal runs this SO's approval (Update SAP matched templates).
      if (ar && !ex.sap_approval_templates) {
        await conn.execute(
          `UPDATE orders SET ar_status = ?, ar_decided_at = IF(? = 'pending', NULL, COALESCE(ar_decided_at, NOW())) WHERE company_id = ? AND id = ? AND sap_approval_templates IS NULL`,
          [ar, ar, companyId, orderId]
        );
      }
    } else {
      // Portal no. = SAP's SO No. (U_DocNo) when free, else "SAP-<DocNum>" (+ the DB for another SAP company DB).
      const soNo = cut(h.U_DocNo, 64);
      const taken = async (n: string) => ((await conn.query(`SELECT id FROM orders WHERE company_id = ? AND order_number = ?`, [companyId, n]))[0] as unknown[]).length > 0;
      let orderNumber = soNo && !(await taken(soNo)) ? soNo : `SAP-${num(h.DocNum)}`;
      if (orderNumber !== soNo && await taken(orderNumber)) orderNumber = `${orderNumber}-${sapDb}`.slice(0, 64);
      const staffId = ctx.staffOf(h);
      const cols = Object.keys(header);
      const [res] = await conn.execute(
        `INSERT INTO orders (company_id, order_number, source, sap_db, user_id, created_by_admin_id, sap_doc_entry, status, ar_status, language,
           subtotal, discount_total, grand_total, created_at, ${cols.join(", ")})
         VALUES (?, ?, 'sap', ?, NULL, ?, ?, ?, ?, 'vi', ?, ?, ?, COALESCE(?, NOW()), ${cols.map(() => "?").join(", ")})`,
        [companyId, orderNumber, sapDb, staffId, num(h.DocEntry), status, ar ?? null, subtotal, subtotal - grand, grand, createdAt(h), ...Object.values(header)]
      );
      orderId = (res as { insertId: number }).insertId;
    }
    if (!ex || oldStatus !== status) {
      await conn.execute(`INSERT INTO order_status_history (company_id, order_id, status) VALUES (?, ?, ?)`, [companyId, orderId, status]);
    }

    if (!keepLines) {
      await conn.execute(`DELETE FROM order_lines WHERE company_id = ? AND order_id = ?`, [companyId, orderId]);
      const idByKey = new Map<string, number>();
      for (const l of pl) {
        const [r] = await conn.execute(
          `INSERT INTO order_lines (company_id, order_id, sap_item_code, item_name, quantity, uom, base_unit_price, unit_price, discount_percent, line_total, confirm_qty,
             customer_confirm_status, is_gift_line, source_line_id, promo_buy_qty, promo_give_qty, period_disc_pct, contract_disc_pct, promo_disc_pct,
             promotion_code, promotion_name, giveaway_promotion_code, giveaway_promotion_name, reason_code, foc_price, foc_line_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            companyId, orderId, l.sapItemCode, l.itemName, l.quantity, l.uom, Math.round(l.base), Math.round(l.unit), l.discPct, Math.round(l.total), l.quantity,
            l.gift ? 1 : 0, l.gift && l.baseKey ? idByKey.get(l.baseKey) ?? null : null, l.buyQty, l.giveQty,
            l.periodPct, l.contractPct, l.promoPct, l.promoCode, l.promoName, l.giftCode, l.giftName, l.reason, l.focPrice, l.focTotal,
          ]
        );
        if (!l.gift && l.baseKey) idByKey.set(l.baseKey, (r as { insertId: number }).insertId);
      }
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

/** Whether this order was copied from SAP (orders.source = 'sap'); false before the migration. */
export async function isSapSourcedOrder(orderId: number): Promise<boolean> {
  if (!(await sapOrderSourceReady())) return false;
  const r = await queryOne<{ source: string }>(`SELECT source FROM orders WHERE company_id = ? AND id = ?`, [getCompanyId(), orderId]);
  return r?.source === "sap";
}

