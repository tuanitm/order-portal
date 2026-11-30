import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { queryHana, getHanaSchema } from "@/lib/hana/client";

/**
 * Return Requests entered in the SAP CLIENT (ORRR / RRR1) → the portal's
 * Return Request list as read-only rows (return_requests.source = 'sap'),
 * so they show next to the portal's own and count against what can still be
 * returned from each AR Invoice line.
 *
 *   which: ORRR with DocDate on or after Settings → "Sync SO AR from"
 *          (sync_schedule_settings.so_approval_from_date — the same date
 *          SO Approval and AR Invoice use); no date set → only open ones
 *          (DocStatus O, not cancelled). At most 500 newest per run.
 *   changes: a request changed in SAP since the last run (UpdateDate /
 *          UpdateTS / status — return_requests.sap_version) is re-read:
 *          header, lines, cancelled / closed.
 *   portal's own: requests the portal added to SAP (Submit) are matched by
 *          sap_db + sap_doc_entry and only get SAP's status (their lines stay
 *          the portal's, with the AR Invoice links).
 *   links: line U_BaseRef (AR. No) → that AR Invoice (OINV) + U_BaseLine, so
 *          "returnable" on the portal counts returns made in SAP too.
 */

const num = (v: unknown) => (v === null || v === undefined || v === "" ? 0 : Number(v));
const str = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const day = (v: unknown) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
const cut = (v: unknown, n: number) => str(v)?.trim().slice(0, n) || null;
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;

let running: Promise<{ imported: number; updated: number }> | null = null;
let lastRun = 0;

/** Sync SAP Return Requests (never twice at once; `minGapMs` skips a run when the last one was that recent). */
export function importSapReturnRequests(opts: { minGapMs?: number } = {}) {
  if (running) return running;
  if (opts.minGapMs && Date.now() - lastRun < opts.minGapMs) return Promise.resolve({ imported: 0, updated: 0 });
  lastRun = Date.now();
  running = run().finally(() => { running = null; });
  return running;
}

async function run(): Promise<{ imported: number; updated: number }> {
  const companyId = getCompanyId();
  const sapDb = getHanaSchema();
  const s = `"${sapDb}"`;
  const st = await queryOne<{ from: string | null }>(
    `SELECT DATE_FORMAT(so_approval_from_date, '%Y-%m-%d') AS \`from\` FROM sync_schedule_settings WHERE company_id = ?`, [companyId]
  );
  const from = st?.from && /^\d{4}-\d{2}-\d{2}$/.test(st.from) ? st.from : null;
  const heads = await queryHana<Record<string, unknown>>(
    `SELECT TOP 500 H."DocEntry", H."DocNum", H."U_DocNo", H."CANCELED", H."DocStatus", H."DocDate", H."CardCode", H."CardName", H."U_SReType",
            H."Comments", H."VatSum", H."DocTotal", H."UpdateDate", H."UpdateTS", U."USER_CODE" AS "Creator"
       FROM ${s}."ORRR" H LEFT JOIN ${s}."OUSR" U ON U."USERID" = H."UserSign"
      WHERE ${from ? `H."DocDate" >= TO_DATE('${from}')` : `H."DocStatus" = 'O' AND H."CANCELED" = 'N'`}
      ORDER BY H."DocEntry" DESC`
  );
  if (!heads.length) return { imported: 0, updated: 0 };
  const version = (h: Record<string, unknown>) => `${day(h.UpdateDate) ?? ""}|${num(h.UpdateTS)}|${str(h.CANCELED) ?? ""}|${str(h.DocStatus) ?? ""}`.slice(0, 40);

  const entries = heads.map((h) => num(h.DocEntry));
  const have = new Map((await query<{ id: number; sap_doc_entry: number; source: string; sap_version: string | null }[]>(
    `SELECT id, sap_doc_entry, source, sap_version FROM return_requests WHERE company_id = ? AND sap_db = ? AND sap_doc_entry IN (${entries.map(() => "?").join(",")})`, [companyId, sapDb, ...entries]
  )).map((r) => [Number(r.sap_doc_entry), r]));
  const todo = heads.filter((h) => have.get(num(h.DocEntry))?.sap_version !== version(h));
  if (!todo.length) return { imported: 0, updated: 0 };

  const todoEntries = todo.map((h) => num(h.DocEntry));
  const lines = await queryHana<Record<string, unknown>>(
    `SELECT L."DocEntry", L."LineNum", L."ItemCode", L."Dscription", L."unitMsr", L."Quantity", L."Price", L."VatGroup", L."LineTotal",
            L."U_Reason", L."U_BaseRef", L."U_BaseLine", L."OcrCode", L."WhsCode"
       FROM ${s}."RRR1" L WHERE L."DocEntry" IN (${todoEntries.join(",")}) ORDER BY L."DocEntry", L."VisOrder", L."LineNum"`
  );
  // AR Invoices the lines came from (U_BaseRef = AR. No) and their lines (qty / price for "returnable").
  const refs = [...new Set(lines.map((l) => str(l.U_BaseRef)?.trim()).filter((x): x is string => !!x))];
  const invByNo = new Map<string, Record<string, unknown>>();
  const invLine = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < refs.length; i += 200) {
    const chunk = refs.slice(i, i + 200);
    const invs = await queryHana<Record<string, unknown>>(
      `SELECT "DocEntry", "DocNum", "U_DocNo", "NumAtCard", "U_InvSeri", "DocDate" FROM ${s}."OINV" WHERE "CANCELED" = 'N' AND "U_DocNo" IN (${chunk.map(lit).join(",")})`
    );
    for (const v of invs) invByNo.set(String(v.U_DocNo), v);
    if (invs.length) {
      const ils = await queryHana<Record<string, unknown>>(
        `SELECT "DocEntry", "LineNum", "Quantity", "PriceBefDi", "Price" FROM ${s}."INV1" WHERE "DocEntry" IN (${invs.map((v) => num(v.DocEntry)).join(",")})`
      );
      for (const il of ils) invLine.set(`${num(il.DocEntry)}:${num(il.LineNum)}`, il);
    }
  }

  let imported = 0, updated = 0;
  for (const h of todo) {
    const docEntry = num(h.DocEntry);
    const existing = have.get(docEntry);
    const status = str(h.CANCELED) === "Y" ? "cancelled" : "submitted";
    try {
      if (existing && existing.source !== "sap") {
        // Added by the portal: SAP's status only.
        await query(`UPDATE return_requests SET status = ?, sap_status = ?, sap_version = ? WHERE company_id = ? AND id = ?`,
          [status, cut(h.DocStatus, 1), version(h), companyId, existing.id]);
        updated++;
        continue;
      }
      const own = lines.filter((l) => num(l.DocEntry) === docEntry);
      const brand = cut(own.find((l) => str(l.OcrCode))?.OcrCode, 20);
      const wh = cut(own.find((l) => str(l.WhsCode))?.WhsCode, 20);
      const totalBefore = own.reduce((t, l) => t + num(l.LineTotal), 0);
      const header = [
        cut(h.CardCode, 50) ?? "", cut(h.CardName, 200), cut(h.U_SReType, 10) ?? "401", brand, day(h.DocDate), wh, cut(h.Comments, 1000),
        Math.round(totalBefore * 100) / 100, num(h.VatSum), num(h.DocTotal), `${str(h.Creator) ?? "SAP"} (SAP)`.slice(0, 100),
        status, num(h.DocNum), cut(h.U_DocNo, 30), cut(h.DocStatus, 1), version(h),
      ];
      let id: number;
      if (existing) {
        id = existing.id;
        await query(
          `UPDATE return_requests SET sap_card_code = ?, card_name = ?, return_type = ?, brand_code = ?, doc_date = ?, warehouse_code = ?, comments = ?,
                  total_before_vat = ?, vat_sum = ?, doc_total = ?, created_by_label = ?, status = ?, sap_doc_num = ?, sap_doc_no = ?, sap_status = ?, sap_version = ?
            WHERE company_id = ? AND id = ?`, [...header, companyId, id]
        );
        updated++;
      } else {
        // Portal no. = SAP's SRR no.; the same no. can exist in another SAP DB (test copy) → keep it unique.
        const want = str(h.U_DocNo) ?? `SAP-${num(h.DocNum)}`;
        const taken = await queryOne<{ id: number }>(`SELECT id FROM return_requests WHERE company_id = ? AND doc_number = ?`, [companyId, want]);
        const docNumber = (taken ? `${want}-${sapDb}` : want).slice(0, 30);
        const ins = await query<{ insertId: number }>(
          `INSERT INTO return_requests (company_id, doc_number, source, sap_db, sap_doc_entry, sap_card_code, card_name, return_type, brand_code, doc_date, warehouse_code, comments,
             total_before_vat, vat_sum, doc_total, created_by_label, status, sap_doc_num, sap_doc_no, sap_status, sap_version, submitted_at)
           VALUES (?, ?, 'sap', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [companyId, docNumber, sapDb, docEntry, ...header, day(h.DocDate)]
        );
        id = (ins as unknown as { insertId: number }).insertId;
        imported++;
      }
      await query(`DELETE FROM return_request_lines WHERE company_id = ? AND return_request_id = ?`, [companyId, id]);
      for (const [i, l] of own.entries()) {
        const inv = invByNo.get(str(l.U_BaseRef)?.trim() ?? "");
        const baseLine = l.U_BaseLine === null || l.U_BaseLine === undefined || l.U_BaseLine === "" ? null : num(l.U_BaseLine);
        const il = inv && baseLine !== null ? invLine.get(`${num(inv.DocEntry)}:${baseLine}`) : undefined;
        await query(
          `INSERT INTO return_request_lines (company_id, return_request_id, line_no, item_code, item_name, uom, quantity, unit_price, vat_group, line_total, line_notes, reason_code,
             base_doc_entry, base_doc_num, base_doc_no, base_num_at_card, base_inv_seri, base_doc_date, base_line_num, base_qty, base_price, base_net_price)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [companyId, id, i + 1, String(l.ItemCode ?? ""), cut(l.Dscription, 200), cut(l.unitMsr, 50), num(l.Quantity), num(l.Price), cut(l.VatGroup, 10),
            num(l.LineTotal), null, cut(l.U_Reason, 20),
            // Only a line that really points at an invoice line is linked (counts against "returnable").
            il ? num(inv!.DocEntry) : null, inv ? num(inv.DocNum) : null, cut(l.U_BaseRef, 30), inv ? cut(inv.NumAtCard, 100) : null, inv ? cut(inv.U_InvSeri, 20) : null,
            inv ? day(inv.DocDate) : null, il ? baseLine : null, il ? num(il.Quantity) : null, il ? num(il.PriceBefDi) || num(il.Price) : null, null]
        );
      }
    } catch (e) {
      console.warn(`[Return Request] import of SAP Return Request ${str(h.U_DocNo) ?? docEntry} failed:`, e instanceof Error ? e.message : e);
    }
  }
  return { imported, updated };
}
