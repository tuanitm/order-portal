import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { getSapClient } from "@/lib/sap-b1/client";
import type { AdminSession } from "@/lib/auth/adminSession";

/**
 * Edit order + "Update SAP" — shared rules for the edit route
 * (PATCH /api/admin/orders/[id]/edit) and the push route's update mode
 * (POST /api/admin/orders/[id]/confirm?mode=update).
 *
 * Who: Admin, Accountant and System Admin (role kinds admin / account /
 * super_admin) with the Orders permission. Sales push their own orders but
 * don't edit / update them.
 */
export function canEditOrders(session: AdminSession): boolean {
  return session.isSuperAdmin || session.kind === "admin" || session.kind === "account";
}

/**
 * Edit an order already in SAP (+ Update SAP): Admin, Accountant, System Admin
 * and Sales — always only until the order is AR Approved (checked separately).
 * Cancelling an SAP Sales Order stays canEditOrders.
 */
export function canEditSapOrders(session: AdminSession): boolean {
  return canEditOrders(session) || session.kind === "sales";
}

/** Portal statuses whose order can no longer be edited. */
export const NON_EDITABLE_STATUSES = ["cancelled", "completed", "rejected", "delivered"];

/** The SAP document an order already pushed to SAP lives in now. */
export type SapOrderTarget =
  | { kind: "order"; docEntry: number; docNum: number; docDate: string | null; dataStatus: string | null }
  | { kind: "draft"; docEntry: number; docNum: number | null };

const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;

/**
 * Find the SAP document of an order already pushed (orders.sap_doc_entry set)
 * and check it can still be changed. Throws an Error with a user-facing
 * message when it can't (closed, cancelled, delivered / invoiced, not found).
 *
 *  - A Sales Order carrying this order's number in U_RelDocs (every push sets
 *    it) — also finds the SO a Draft was turned into in SAP.
 *  - Not found and the order is still a Draft (status sap_draft_created):
 *    the Draft orders.sap_doc_entry points to.
 *  - Else (orders pushed before U_RelDocs): ORDR by orders.sap_doc_entry, for
 *    the same customer.
 */
export async function resolveSapOrderTarget(order: {
  order_number: string; status: string; sap_doc_entry: number | null; sap_card_code: string | null;
}): Promise<SapOrderTarget> {
  if (!order.sap_doc_entry) throw new Error("This order has not been pushed to SAP yet — use Confirm & Push to SAP");
  const s = `"${getHanaSchema()}"`;
  type Head = { DocEntry: number; DocNum: number; DocStatus: string; CANCELED: string; CardCode: string; DocDate: string | null; U_DataStatus: string | null };
  const cols = `"DocEntry", "DocNum", "DocStatus", "CANCELED", "CardCode", TO_VARCHAR("DocDate", 'YYYY-MM-DD') AS "DocDate", "U_DataStatus"`;
  let head: Head | undefined = (await queryHana<Head>(
    `SELECT ${cols} FROM ${s}."ORDR" WHERE "U_RelDocs" = ${lit(order.order_number)} AND "CANCELED" = 'N' ORDER BY "DocEntry" DESC LIMIT 1`
  ))[0];

  if (!head && order.status === "sap_draft_created") {
    type DraftInfo = { DocEntry?: number; DocNum?: number; DocumentStatus?: string; CardCode?: string };
    let draft = null as DraftInfo | null;
    try {
      draft = (await getSapClient().getDraftSalesOrder(order.sap_doc_entry)) as unknown as DraftInfo;
    } catch (e) {
      throw new Error(`SAP Draft ${order.sap_doc_entry} could not be read (${e instanceof Error ? e.message.slice(0, 160) : String(e)}) — use Update Status first`);
    }
    if (!draft?.DocEntry) throw new Error(`SAP Draft ${order.sap_doc_entry} no longer exists — use Update Status first`);
    if (draft.CardCode && order.sap_card_code && draft.CardCode !== order.sap_card_code) throw new Error(`SAP Draft ${order.sap_doc_entry} belongs to another customer (${draft.CardCode})`);
    if (draft.DocumentStatus && draft.DocumentStatus !== "bost_Open") throw new Error(`SAP Draft ${order.sap_doc_entry} is closed — it can't be updated`);
    return { kind: "draft", docEntry: draft.DocEntry, docNum: draft.DocNum ?? null };
  }
  if (!head && order.status !== "sap_draft_created") {
    head = (await queryHana<Head>(`SELECT ${cols} FROM ${s}."ORDR" WHERE "DocEntry" = ${Number(order.sap_doc_entry)}`))[0];
    if (head && order.sap_card_code && head.CardCode !== order.sap_card_code) head = undefined;
  }
  if (!head) throw new Error(`The SAP Sales Order of ${order.order_number} was not found — use Update Status first`);
  const docNum = Number(head.DocNum);
  if (head.CANCELED !== "N") throw new Error(`SAP Sales Order ${docNum} is cancelled — it can't be updated`);
  if (head.DocStatus !== "O") throw new Error(`SAP Sales Order ${docNum} is closed — it can't be updated`);
  const copied = await queryHana<{ n: number }>(
    `SELECT COUNT(*) AS "n" FROM ${s}."RDR1" WHERE "DocEntry" = ${Number(head.DocEntry)} AND ("TargetType" <> -1 OR "LineStatus" = 'C')`
  );
  if (Number(copied[0]?.n) > 0) {
    throw new Error(`SAP Sales Order ${docNum} is already (partly) delivered or invoiced — it can't be updated`);
  }
  // SAP refuses any change while its own approval request on the SO is open
  // (234000128 "Cannot update documents awaiting approval") — say so before the edit, not after.
  // Open = pending (W), or rejected (N) while the rejected change still sits in its Draft: SAP keeps
  // the SO locked until the originator removes or resubmits that Draft (SO 12641 / Draft 12552).
  const req = (await queryHana<{ WddCode: number; Status: string; IsDraft: string | null; DraftEntry: number | null; Name: string | null; Waiting: string | null; Owner: string | null; Rejected: string | null }>(
    `SELECT W."WddCode", W."Status", W."IsDraft", W."DraftEntry", T."Name", O."USER_CODE" AS "Owner",
            (SELECT STRING_AGG(U."USER_CODE", ', ') FROM ${s}."WDD1" D JOIN ${s}."OUSR" U ON U."USERID" = D."UserID"
              WHERE D."WddCode" = W."WddCode" AND D."StepCode" = W."CurrStep" AND D."Status" = 'W') AS "Waiting",
            (SELECT STRING_AGG(U."USER_CODE" || IFNULL(' ("' || NULLIF(D."Remarks", '') || '")', ''), ', ') FROM ${s}."WDD1" D JOIN ${s}."OUSR" U ON U."USERID" = D."UserID"
              WHERE D."WddCode" = W."WddCode" AND D."Status" = 'N') AS "Rejected"
       FROM ${s}."OWDD" W LEFT JOIN ${s}."OWTM" T ON T."WtmCode" = W."WtmCode" LEFT JOIN ${s}."OUSR" O ON O."USERID" = W."OwnerID"
      WHERE W."ObjType" = '17' AND W."DocEntry" = ${Number(head.DocEntry)} AND W."Status" IN ('W', 'N')
        AND W."WddCode" = (SELECT MAX(X."WddCode") FROM ${s}."OWDD" X WHERE X."ObjType" = '17' AND X."DocEntry" = W."DocEntry")`
  ))[0];
  if (req?.Status === "W") {
    throw new Error(`SAP Sales Order ${docNum} is waiting for approval in SAP (request #${req.WddCode}${req.Name ? `, ${req.Name}` : ""}${req.Waiting ? ` — waiting for ${req.Waiting}` : ""}). SAP doesn't allow changes until it is approved or rejected in SO Approval.`);
  }
  if (req?.Status === "N" && req.IsDraft === "Y" && req.DraftEntry) {
    let draftOpen = false;
    try {
      const d = (await getSapClient().getDocument<{ DocumentStatus?: string }>("Drafts", Number(req.DraftEntry)));
      draftOpen = d?.DocumentStatus === "bost_Open";
    } catch {
      draftOpen = false; // gone (removed in SAP) — nothing holds the SO
    }
    if (draftOpen) {
      throw new Error(`SAP Sales Order ${docNum} is locked in SAP: its change request #${req.WddCode}${req.Name ? ` (${req.Name})` : ""} was rejected${req.Rejected ? ` by ${req.Rejected}` : ""}, but the rejected change is still open as SAP Draft ${req.DraftEntry}. SAP allows no other change until ${req.Owner ?? "its originator"} removes that Draft (or updates and resends it) in SAP — Approval Status Report.`);
    }
  }
  return { kind: "order", docEntry: Number(head.DocEntry), docNum, docDate: head.DocDate ?? null, dataStatus: head.U_DataStatus ?? null };
}

/**
 * Quantity this Sales Order itself already reserves per item in a warehouse
 * (its open lines' OpenQty). Live "available" = in stock − committed counts
 * the SO's own lines as committed, so an update adds them back before
 * capping (a Draft reserves nothing).
 */
/**
 * The open (not cancelled, not closed) SAP Sales Order of a portal order — by U_RelDocs, else the
 * order's own sap_doc_entry — or null (not pushed, only a Draft, or closed). Drafts commit no stock.
 */
export async function openSalesOrderOf(order: { order_number: string; sap_doc_entry: number | null }): Promise<number | null> {
  const s = `"${getHanaSchema()}"`;
  const rows = await queryHana<{ DocEntry: number }>(
    `SELECT "DocEntry" FROM ${s}."ORDR"
      WHERE ("U_RelDocs" = ${lit(order.order_number)}${order.sap_doc_entry ? ` OR "DocEntry" = ${Number(order.sap_doc_entry)}` : ""})
        AND "CANCELED" = 'N' AND "DocStatus" = 'O'
      ORDER BY "DocEntry" DESC LIMIT 1`
  );
  return rows[0]?.DocEntry ?? null;
}

export async function committedBySalesOrder(docEntry: number, warehouseCode: string): Promise<Map<string, number>> {
  const s = `"${getHanaSchema()}"`;
  const rows = await queryHana<{ ItemCode: string; q: number }>(
    `SELECT "ItemCode", SUM("OpenQty") AS "q" FROM ${s}."RDR1"
      WHERE "DocEntry" = ${Number(docEntry)} AND "WhsCode" = ${lit(warehouseCode)} AND "Quantity" > 0 AND "LineStatus" = 'O'
      GROUP BY "ItemCode"`
  );
  return new Map(rows.map((r) => [String(r.ItemCode), Number(r.q) || 0]));
}

/** Shown when a Sales Order copied from SAP is waiting in SAP's Approval Status Report. */
export const SAP_AWAITING_APPROVAL_MESSAGE = "Cannot update document awaiting approval. Please edit directly in SAP system";

/**
 * A Sales Order entered in the SAP client (orders.source = 'sap') can be edited in the portal only
 * while it has never gone to SAP's Approval Status Report (no OWDD request on it). Returns the
 * message to show when it has, else null. Portal orders → always null (their own checks apply).
 */
export async function sapSourcedEditLock(order: { source?: string | null; sap_doc_entry: number | null }): Promise<string | null> {
  if (order.source !== "sap" || !order.sap_doc_entry) return null;
  const s = `"${getHanaSchema()}"`;
  const req = (await queryHana<{ Status: string }>(
    `SELECT W."Status" FROM ${s}."OWDD" W
      WHERE W."ObjType" = '17' AND W."DocEntry" = ${Number(order.sap_doc_entry)}
      ORDER BY W."WddCode" DESC LIMIT 1`
  ))[0];
  if (!req) return null;
  if (req.Status === "W") return SAP_AWAITING_APPROVAL_MESSAGE;
  return "This Sales Order has already gone through approval in SAP (Approval Status Report). Please edit directly in SAP system";
}

/**
 * LineNums for an "Update SAP" PATCH (B1S-ReplaceCollectionsOnPatch). Service Layer fills a
 * line sent WITHOUT a LineNum into the existing line at the same position, and on a PATCH it
 * only writes the fields whose value changed. So a line that lands on an old line of another
 * item keeps that item's defaults wherever the sent value happens to equal the old one: a
 * free item replacing another free item keeps UnitPrice 0 → "unchanged" → SAP re-applies the
 * new item's list price, and IMV's rule 131001725 ("Unit Price must be equal zero for Free
 * Item") refuses the update (SO 12604; reproduced on a test Draft 2026-12-11).
 *
 * The existing lines are kept, by their own LineNum, while the item codes still match position
 * by position (the usual case: quantities changed). From the first position that doesn't
 * match, every line is sent with a fresh LineNum above the document's highest one: SAP deletes
 * the old lines from there and adds these as new lines. An existing line is never switched to
 * another item, and the lines stay in the order sent (SAP orders lines by LineNum; VisualOrder
 * in the payload is ignored).
 *
 * Returns null when the document's current lines can't be read: the caller sends the lines
 * without LineNums, as before.
 */
export async function assignUpdateLineNums<T extends { ItemCode?: unknown }>(
  target: SapOrderTarget, lines: T[]
): Promise<Array<T & { LineNum: number }> | null> {
  const s = `"${getHanaSchema()}"`;
  const table = target.kind === "order" ? `${s}."RDR1"` : `${s}."DRF1"`;
  let current: { LineNum: number; ItemCode: string }[];
  try {
    current = await queryHana<{ LineNum: number; ItemCode: string }>(
      `SELECT "LineNum", "ItemCode" FROM ${table} WHERE "DocEntry" = ${Number(target.docEntry)}${target.kind === "draft" ? ` AND "ObjType" = '17'` : ""} ORDER BY "VisOrder", "LineNum"`
    );
  } catch (e) {
    console.warn(`[orderSapUpdate] lines of SAP ${target.kind} ${target.docEntry} not read — updating without LineNums:`, e instanceof Error ? e.message : e);
    return null;
  }
  if (!current.length) return null;
  let next = Math.max(...current.map((l) => Number(l.LineNum))) + 1;
  let keeping = true;
  return lines.map((line, i) => {
    const old = current[i];
    if (keeping && old && String(old.ItemCode) === String(line.ItemCode)) return { ...line, LineNum: Number(old.LineNum) };
    keeping = false;
    return { ...line, LineNum: next++ };
  });
}
