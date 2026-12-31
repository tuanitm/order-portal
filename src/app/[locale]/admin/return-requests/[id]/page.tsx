"use client";

import { fmtNum, groupTyped, typedToNumber } from "@/lib/numberFormat";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useParams } from "next/navigation";
import { createPortal } from "react-dom";
import { styles, btn, BackLink, Badge } from "../../adminUi";
import { useStaffBase } from "../../layout";
import { money, dmy } from "../../ar-invoices/arUi";
import { RR_STATUS, RR_REASONS } from "../rrUi";
import { useBackDate } from "../../useBackDate";

/**
 * Return Request — new / edit / view. Lines come from posted AR Invoices
 * ("Pull from AR Invoice": AR. No, NumAtCard, or Series + NumAtCard; several
 * invoices per request) or are typed in ("Add item"). Any line can be removed,
 * and its return quantity, return price and notes changed. The server re-reads
 * every invoice line from SAP when saving (the customer, the item, and how much
 * can still be returned).
 */

interface Customer { sap_card_code: string; card_name: string | null }
interface Item { itemCode: string; itemName: string; uom: string | null; vatGroup: string | null; brandCode: string | null; price: number | null }
interface InvLine {
  lineNum: number; itemCode: string; itemName: string | null; uom: string | null; quantity: number; vatGroup: string | null;
  price: number; netPrice: number; discountPct: number; gift: boolean; returnedElsewhere: number; returnable: number;
  /** false = outside the user's Brands / Product Groups (shown, can't be returned). */
  permitted: boolean;
  brandCode: string | null;
}
interface Invoice {
  docEntry: number; docNum: number; docNo: string | null; numAtCard: string | null; invSeri: string | null; docDate: string | null;
  cardCode: string; cardName: string | null; docTotal: number; lines: InvLine[];
}
interface Line {
  key: number; itemCode: string; itemName: string; uom: string | null; quantity: string; unitPrice: string; vatGroup: string; notes: string;
  /** SAP U_Reason (@MDM_GE_REASON). */ reasonCode: string; gift: boolean;
  /** SAP U_ProdBrand — one Brand per Return Request (several → split on save). */ brand: string | null;
  base: null | { docEntry: number; lineNum: number; docNum: number; docNo: string | null; numAtCard: string | null; invSeri: string | null; docDate: string | null;
    invQty: number; returnable: number; price: number; netPrice: number };
}
interface Detail {
  doc: { id: number; doc_number: string; status: string; sap_card_code: string; card_name: string | null; return_type: string; brand_code: string | null; doc_date: string; warehouse_code: string | null;
    reason: string | null; comments: string | null; total_before_vat: number; vat_sum: number; doc_total: number; created_by_label: string | null; submitted_at: string | null;
    sap_doc_entry: number | null; sap_doc_num: number | null; sap_doc_no: string | null; posted_sap_user: string | null; last_error: string | null; source?: string; sap_status?: string | null };
  lines: {
    item_code: string; item_name: string | null; uom: string | null; quantity: number; unit_price: number; vat_group: string | null; line_notes: string | null; reason_code: string | null;
    base_doc_entry: number | null; base_doc_num: number | null; base_doc_no: string | null; base_num_at_card: string | null; base_inv_seri: string | null;
    base_doc_date: string | null; base_line_num: number | null; base_qty: number | null; base_price: number | null; base_net_price: number | null; returned_elsewhere: number;
  }[];
  can: { edit: boolean; submit: boolean; cancel: boolean; reopen: boolean; delete: boolean };
}

const today = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
/** A typed box (quantity, price, Disc %) → number, in the system number format. */
const n = typedToNumber;
/** A stored price / quantity as the box shows it (system thousand separator); typed text goes through groupTyped / typedToNumber. */
const priceText = (v: number | string) => fmtNum(v, { maxDecimals: 6 });
const rateOf = (code: string) => { const m = /^S(\d{2})$/i.exec(code.trim()); return m ? Number(m[1]) : 0; };
let keySeq = 1;
/** Excel import of typed-in lines: template columns, and the headers accepted for each (case-insensitive, EN / VI). */
const IMPORT_COLS = ["Item Code", "Quantity", "Return Price", "VAT", "Reason", "Line Notes"];
const IMPORT_ALIASES = {
  itemCode: ["item code", "itemcode", "mã hàng", "ma hang", "item"],
  quantity: ["quantity", "qty", "return qty", "số lượng", "so luong"],
  price: ["return price", "price", "unit price", "giá", "gia", "đơn giá", "don gia"],
  vat: ["vat", "vat group", "thuế", "thue"],
  reason: ["reason", "reason code", "lý do", "ly do"],
  notes: ["line notes", "notes", "note", "ghi chú", "ghi chu"],
};
/** Default line reason for a return type (free goods under 401 → 302001 FOC) — same rule as the server. */
const defaultReason = (returnType: string, gift: boolean) => (returnType === "402" ? "402001" : gift ? "302001" : "401001");
/** The remark SAP users write on a return request: "ĐCG HĐ C26TMV10851 - NGÀY 23/11/2026". */
const sapRemarkFor = (inv: { invSeri: string | null; numAtCard: string | null; docNo: string | null; docDate: string | null }) =>
  `ĐCG HĐ ${inv.numAtCard ? `${inv.invSeri ?? ""}${inv.numAtCard}` : inv.docNo ?? ""}${inv.docDate ? ` - NGÀY ${dmy(inv.docDate)}` : ""}`;
const label: CSSProperties = { fontSize: "0.6875rem", fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--text-tertiary, #94A3B8)", display: "block", marginBottom: 3 };
const invRef = (b: { docNo: string | null; docNum: number; invSeri: string | null; numAtCard: string | null }) =>
  `${b.docNo ?? `DocNum ${b.docNum}`}${b.numAtCard ? ` · ${b.invSeri ? `${b.invSeri} ` : ""}${b.numAtCard}` : ""}`;

/** A search box with a dropdown of results, drawn on top of the page. */
function Picker<T>({ value, placeholder, disabled, search, render, onPick }: {
  value: string; placeholder: string; disabled?: boolean;
  search: (q: string, signal: AbortSignal) => Promise<T[]>; render: (x: T) => ReactNode; onPick: (x: T) => void;
}) {
  const [q, setQ] = useState(value);
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<T[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  useEffect(() => setQ(value), [value]);
  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    const t = setTimeout(() => { search(q, ctl.signal).then(setList).catch(() => {}); }, 250);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [q, open, search]);
  const show = open && list.length > 0;
  useEffect(() => {
    if (!show) { setPos(null); return; }
    const place = () => {
      const r = ref.current?.getBoundingClientRect();
      if (!r) return;
      const w = Math.max(r.width, 340);
      setPos({ position: "fixed", left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)), width: w, top: r.bottom + 4, maxHeight: Math.min(320, window.innerHeight - r.bottom - 12) });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [show]);
  return (
    <div ref={ref} style={{ position: "relative", width: "100%" }}>
      <input style={{ ...styles.input, width: "100%" }} value={q} placeholder={placeholder} disabled={disabled}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 200)} onChange={(e) => { setQ(e.target.value); setOpen(true); }} />
      {show && pos && createPortal(
        <div style={{ ...pos, zIndex: 1000, overflowY: "auto", background: "var(--bg-primary, #fff)", border: "1px solid var(--color-gray-200, #E2E8F0)", borderRadius: 8, boxShadow: "0 8px 24px rgba(15,23,42,0.12)" }}>
          {list.map((x, i) => (
            <div key={i} onMouseDown={(e) => { e.preventDefault(); onPick(x); setOpen(false); }}
              style={{ padding: "0.45rem 0.7rem", cursor: "pointer", fontSize: "0.8rem", borderBottom: "1px solid var(--color-gray-100, #F1F5F9)" }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-secondary, #F8FAFC)"; }} onMouseLeave={(e) => { e.currentTarget.style.background = ""; }}>
              {render(x)}
            </div>
          ))}
        </div>,
        document.body
      )}
    </div>
  );
}

export default function ReturnRequestPage() {
  const { id } = useParams<{ id: string }>();
  const { minDate } = useBackDate(); // Settings → "SO AR RR back date"
  const isNew = id === "new";
  const base = useStaffBase();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [warehouses, setWarehouses] = useState<{ code: string; name: string | null }[]>([]);
  const [returnTypes, setReturnTypes] = useState<{ code: string; name: string }[]>([{ code: "401", name: "Trả lại hàng bán" }, { code: "402", name: "Giảm giá hàng bán" }]);
  const [reasons, setReasons] = useState<{ code: string; name: string; type: string }[]>([]);

  const [customer, setCustomer] = useState<Customer | null>(null);
  const [h, setH] = useState({ returnType: "401", docDate: today(), warehouseCode: "", reason: "", comments: "" });
  const [lines, setLines] = useState<Line[]>([]);
  const [filter, setFilter] = useState("");

  // Pull from AR Invoice
  const [invQuery, setInvQuery] = useState("");
  const [invResults, setInvResults] = useState<Invoice[] | null>(null);
  const [invPick, setInvPick] = useState<Record<string, boolean>>({});
  const [invBusy, setInvBusy] = useState(false);

  useEffect(() => {
    fetch("/api/admin/return-requests/lookups").then((r) => r.json()).then((j) => {
      setWarehouses(j.warehouses ?? []);
      if (Array.isArray(j.returnTypes) && j.returnTypes.length) setReturnTypes(j.returnTypes);
      setReasons(j.reasons ?? []);
    }).catch(() => {});
  }, []);

  const load = useCallback(async () => {
    if (isNew) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/return-requests/${id}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Failed to load");
      setDetail(j);
      const d = j.doc as Detail["doc"];
      setCustomer({ sap_card_code: d.sap_card_code, card_name: d.card_name });
      setH({ returnType: d.return_type || "401", docDate: d.doc_date, warehouseCode: d.warehouse_code ?? "", reason: d.reason ?? "", comments: d.comments ?? "" });
      setLines((j.lines as Detail["lines"]).map((l) => ({
        key: keySeq++, itemCode: l.item_code, itemName: l.item_name ?? "", uom: l.uom, quantity: priceText(l.quantity),
        unitPrice: priceText(l.unit_price), vatGroup: l.vat_group ?? "", notes: l.line_notes ?? "",
        reasonCode: l.reason_code ?? defaultReason(d.return_type || "401", Number(l.unit_price) === 0), gift: Number(l.unit_price) === 0, brand: d.brand_code,
        base: l.base_doc_entry ? {
          docEntry: l.base_doc_entry, lineNum: Number(l.base_line_num), docNum: Number(l.base_doc_num), docNo: l.base_doc_no, numAtCard: l.base_num_at_card,
          invSeri: l.base_inv_seri, docDate: l.base_doc_date, invQty: Number(l.base_qty), returnable: Math.max(0, Number(l.base_qty) - Number(l.returned_elsewhere)),
          price: Number(l.base_price), netPrice: Number(l.base_net_price),
        } : null,
      })));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [id, isNew]);
  useEffect(() => { load(); }, [load]);

  const editable = isNew || !!detail?.can.edit;
  const cardCode = customer?.sap_card_code ?? "";

  const searchCustomers = useCallback(async (q: string, signal: AbortSignal) =>
    (await (await fetch(`/api/admin/return-requests/lookups?customers=${encodeURIComponent(q)}`, { signal })).json()).customers ?? [], []);
  const searchItems = useCallback(async (q: string, signal: AbortSignal) =>
    (await (await fetch(`/api/admin/return-requests/lookups?items=${encodeURIComponent(q)}${cardCode ? `&card=${encodeURIComponent(cardCode)}` : ""}`, { signal })).json()).items ?? [], [cardCode]);

  const findInvoices = async () => {
    const q = invQuery.trim();
    if (!cardCode) { setError("Choose the customer first — AR Invoices are searched within that customer"); return; }
    if (q.length < 2) { setError("Type AR. No (ARR…), NumAtCard, or Series + NumAtCard (e.g. C26TMV1633) — several separated by commas"); return; }
    setInvBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/return-requests/lookups?invoice=${encodeURIComponent(q)}&card=${encodeURIComponent(cardCode)}${isNew ? "" : `&doc=${id}`}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Lookup failed");
      const invs = (j.invoices ?? []) as Invoice[];
      setInvResults(invs);
      // Preselect every line that can still be returned (and isn't already on this request).
      const pick: Record<string, boolean> = {};
      for (const inv of invs) for (const l of inv.lines) {
        const onRequest = lines.some((x) => x.base?.docEntry === inv.docEntry && x.base.lineNum === l.lineNum);
        pick[`${inv.docEntry}:${l.lineNum}`] = l.permitted && l.returnable > 0 && !onRequest;
      }
      setInvPick(pick);
      if (!invs.length) setError(`No posted AR Invoice found for "${q}" for customer ${cardCode}`);
      else {
        // Which of the typed invoices weren't found (several, comma-separated).
        const terms = q.split(/[,;\n]+/).map((t) => t.trim()).filter((t) => t.length >= 2);
        const norm = (v: string) => v.replace(/[\s\-:]+/g, "").toUpperCase();
        const missing = terms.filter((t) => !invs.some((inv) => [inv.docNo, inv.numAtCard, `${inv.invSeri ?? ""}${inv.numAtCard ?? ""}`].some((v) => v && norm(v) === norm(t))));
        const customers = new Set(invs.map((inv) => inv.cardCode));
        const notes = [
          missing.length ? `Not found: ${missing.join(", ")}.` : "",
          customers.size > 1 ? `These invoices belong to ${customers.size} customers (${[...customers].join(", ")}) — one customer per Return Request.` : "",
        ].filter(Boolean);
        if (notes.length) setError(notes.join(" "));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Lookup failed");
    } finally {
      setInvBusy(false);
    }
  };

  /** Adds the ticked lines of these invoices (one, or every invoice found). */
  const addFromInvoices = (invs: Invoice[]) => {
    const withPicks = invs.filter((inv) => inv.lines.some((l) => invPick[`${inv.docEntry}:${l.lineNum}`]));
    if (!withPicks.length) { setError("Tick the invoice lines to return"); return; }
    const card = lines.length && customer ? customer.sap_card_code : withPicks[0].cardCode;
    const other = withPicks.filter((inv) => inv.cardCode !== card);
    if (other.length) {
      setError(`${other.map(invRef).join(", ")} ${other.length > 1 ? "are" : "is"} for ${[...new Set(other.map((i) => i.cardCode))].join(", ")}, but this request is for ${card} — one customer per Return Request`);
      return;
    }
    const first = withPicks[0];
    if (!customer || customer.sap_card_code !== first.cardCode) setCustomer({ sap_card_code: first.cardCode, card_name: first.cardName });
    let added = 0;
    setLines((ls) => {
      const next = [...ls];
      for (const inv of withPicks) for (const l of inv.lines) {
        if (!invPick[`${inv.docEntry}:${l.lineNum}`] || next.some((x) => x.base?.docEntry === inv.docEntry && x.base.lineNum === l.lineNum)) continue;
        added++;
        next.push({
          key: keySeq++, itemCode: l.itemCode, itemName: l.itemName ?? "", uom: l.uom, quantity: priceText(l.returnable), unitPrice: priceText(l.netPrice),
          vatGroup: l.vatGroup ?? "", notes: "", reasonCode: defaultReason(h.returnType, l.gift), gift: l.gift, brand: l.brandCode,
          base: { docEntry: inv.docEntry, lineNum: l.lineNum, docNum: inv.docNum, docNo: inv.docNo, numAtCard: inv.numAtCard, invSeri: inv.invSeri, docDate: inv.docDate,
            invQty: l.quantity, returnable: l.returnable, price: l.price, netPrice: l.netPrice },
        });
      }
      return next;
    });
    const done = new Set(withPicks.map((inv) => inv.docEntry));
    setInvResults((r) => (r ? r.filter((x) => !done.has(x.docEntry)) : r));
    // Remarks the way SAP users write them: "ĐCG HĐ C26TMV10851 - NGÀY 23/11/2026" (one per invoice).
    setH((x) => {
      let c = x.comments;
      for (const inv of withPicks) { const remark = sapRemarkFor(inv); if (!c.includes(remark)) c = c ? `${c}; ${remark}` : remark; }
      return { ...x, comments: c.slice(0, 1000) };
    });
    const count = withPicks.reduce((t, inv) => t + inv.lines.filter((l) => invPick[`${inv.docEntry}:${l.lineNum}`]).length, 0);
    setNotice(`Added ${added || count} line(s) from ${withPicks.map(invRef).join(", ")}.`);
    setError("");
  };

  const addItem = (it: Item) => {
    if (!customer) { setError("Choose the customer first (or pull an AR Invoice)"); return; }
    setLines((ls) => [...ls, {
      key: keySeq++, itemCode: it.itemCode, itemName: it.itemName, uom: it.uom, quantity: "1", unitPrice: priceText(it.price ?? 0),
      vatGroup: it.vatGroup ?? "", notes: "", base: null, reasonCode: defaultReason(h.returnType, false), gift: false, brand: it.brandCode,
    }]);
  };

  // ── Excel import of typed-in lines ────────────────────────────────
  const fileRef = useRef<HTMLInputElement>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importIssues, setImportIssues] = useState<string[]>([]);
  const downloadTemplate = async () => {
    const XLSX = await import("xlsx");
    const ws = XLSX.utils.aoa_to_sheet([IMPORT_COLS, ["L5200001", 10, 117777, "S08", h.returnType === "402" ? "402001" : "401001", "damaged box"]]);
    ws["!cols"] = [{ wch: 16 }, { wch: 10 }, { wch: 14 }, { wch: 8 }, { wch: 10 }, { wch: 30 }];
    const help = XLSX.utils.aoa_to_sheet([
      ["Column", "Required", "Notes"],
      ["Item Code", "Yes", "SAP item code (sellable, within your Brands / Product Groups)"],
      ["Quantity", "Yes", "Return quantity, more than 0"],
      ["Return Price", "No", "Price per unit excl. VAT; blank = the customer's price list price"],
      ["VAT", "No", "VAT group (S08, S10 ...); blank = the item's VAT group"],
      ["Reason", "No", "Reason code: 401001 Trả lại hàng bán, 402001 Giảm giá hàng bán, 302001 FOC; blank = by the Return type"],
      ["Line Notes", "No", "Up to 254 characters"],
    ]);
    help["!cols"] = [{ wch: 14 }, { wch: 10 }, { wch: 90 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Lines");
    XLSX.utils.book_append_sheet(wb, help, "Help");
    XLSX.writeFile(wb, "ReturnRequest_Lines_Template.xlsx");
  };
  const importExcel = async (file: File) => {
    if (!customer) { setError("Choose the customer first"); return; }
    setImportBusy(true);
    setImportIssues([]);
    setError("");
    setNotice("");
    try {
      const XLSX = await import("xlsx");
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const rows: unknown[][] = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
      const head = (rows[0] ?? []).map((c) => String(c ?? "").trim().toLowerCase());
      const col = (k: keyof typeof IMPORT_ALIASES) => head.findIndex((c) => IMPORT_ALIASES[k].includes(c));
      const ci = { itemCode: col("itemCode"), quantity: col("quantity"), price: col("price"), vat: col("vat"), reason: col("reason"), notes: col("notes") };
      if (ci.itemCode < 0 || ci.quantity < 0) throw new Error("The file needs an Item Code and a Quantity column — use the template.");
      const cell = (r: unknown[], i: number) => (i < 0 ? "" : String(r[i] ?? "").trim());
      const numOf = (v: string) => (v === "" ? null : Number(v.replace(/[\s,₫]/g, "")));
      const issues: string[] = [];
      const parsed: { row: number; code: string; qty: number; price: number | null; vat: string; reason: string; notes: string }[] = [];
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i] ?? [];
        if (r.every((c) => String(c ?? "").trim() === "")) continue;
        const code = cell(r, ci.itemCode);
        const qty = numOf(cell(r, ci.quantity));
        const price = numOf(cell(r, ci.price));
        const reason = cell(r, ci.reason);
        if (!code) { issues.push(`Row ${i + 1}: no item code`); continue; }
        if (qty === null || !Number.isFinite(qty) || qty <= 0) { issues.push(`Row ${i + 1} (${code}): quantity must be more than 0`); continue; }
        if (price !== null && (!Number.isFinite(price) || price < 0)) { issues.push(`Row ${i + 1} (${code}): return price "${cell(r, ci.price)}" is not a number`); continue; }
        if (reason && reasons.length && !reasons.some((x) => x.code === reason)) { issues.push(`Row ${i + 1} (${code}): reason ${reason} is not a return reason in SAP`); continue; }
        parsed.push({ row: i + 1, code, qty, price, vat: cell(r, ci.vat).toUpperCase(), reason, notes: cell(r, ci.notes).slice(0, 254) });
      }
      if (!parsed.length && !issues.length) throw new Error("No lines in the file.");
      if (lines.length + parsed.length > 300) throw new Error(`At most 300 lines per Return Request — the file has ${parsed.length}, the request already ${lines.length}.`);
      const added: Line[] = [];
      if (parsed.length) {
        const res = await fetch("/api/admin/return-requests/lookups", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes: parsed.map((p) => p.code), card: customer.sap_card_code }),
        });
        const j = await res.json();
        if (!res.ok) throw new Error(j.error || "Lookup failed");
        const byCode = new Map((j.items as Item[]).map((it) => [it.itemCode.toUpperCase(), it]));
        const rejected = (j.rejected ?? {}) as Record<string, string>;
        for (const p of parsed) {
          const it = byCode.get(p.code.toUpperCase());
          if (!it) { issues.push(`Row ${p.row} (${p.code}): ${rejected[p.code.toUpperCase()] ?? "not available"}`); continue; }
          const price = p.price ?? it.price ?? 0;
          added.push({
            key: keySeq++, itemCode: it.itemCode, itemName: it.itemName, uom: it.uom, quantity: priceText(p.qty), unitPrice: priceText(price),
            vatGroup: p.vat || it.vatGroup || "", notes: p.notes, base: null, reasonCode: p.reason || defaultReason(h.returnType, price === 0), gift: price === 0, brand: it.brandCode,
          });
        }
      }
      if (added.length) setLines((ls) => [...ls, ...added]);
      setImportIssues(issues);
      setNotice(`Imported ${added.length} line(s) from ${file.name}${issues.length ? ` — ${issues.length} row(s) skipped (see below)` : ""}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed");
    } finally {
      setImportBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const totals = useMemo(() => {
    const before = lines.reduce((t, l) => t + n(l.quantity) * n(l.unitPrice), 0);
    const vat = lines.reduce((t, l) => t + (n(l.quantity) * n(l.unitPrice) * rateOf(l.vatGroup)) / 100, 0);
    return { before, vat, total: before + vat };
  }, [lines]);
  /** Brands on the lines — more than one → split into one Return Request per Brand on save. */
  const brands = useMemo(() => [...new Set(lines.map((l) => l.brand ?? ""))], [lines]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter((l) => [l.itemCode, l.itemName, l.notes, l.base?.docNo, l.base?.numAtCard, l.base ? `${l.base.invSeri ?? ""} ${l.base.numAtCard ?? ""}` : "", l.base ? String(l.base.docNum) : ""]
      .some((v) => (v ?? "").toLowerCase().includes(q)));
  }, [lines, filter]);

  const call = async (what: string, fn: () => Promise<Response>) => {
    setBusy(what);
    setError("");
    setNotice("");
    try {
      const res = await fn();
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(j.code === "sap_login_required" || j.code === "sap_password_invalid"
          ? `${j.error} — open My Profile to save your SAP user and password.` : j.error || "Failed");
      }
      return j;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
      return null;
    } finally {
      setBusy("");
    }
  };

  const body = () => ({
    cardCode, ...h,
    lines: lines.map((l) => ({
      itemCode: l.itemCode, quantity: n(l.quantity), unitPrice: n(l.unitPrice), vatGroup: l.vatGroup, lineNotes: l.notes, reasonCode: l.reasonCode,
      base: l.base ? { docEntry: l.base.docEntry, lineNum: l.base.lineNum } : null,
    })),
  });

  const save = async (andSubmit = false) => {
    const missing = [!h.reason.trim() && "Reason", !h.comments.trim() && "Remarks"].filter((x): x is string => !!x);
    if (!h.warehouseCode) missing.push("Return to warehouse");
    if (missing.length) { setError(`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} required`); return; }
    if (andSubmit && !confirm(`Submit this Return Request for ${cardCode} to SAP?\n\n${lines.length} line(s), total ${money(totals.total)}.${brands.length > 1 ? `\nThe lines are of ${brands.length} Brands (${brands.map((b) => b || "—").join(", ")}) — they become ${brands.length} Return Requests, one per Brand.` : ""}\nIt is added to SAP as a Return Request under your SAP user and locked here (change or cancel it in SAP afterwards).`)) return;
    const saved = await call("save", () => fetch(isNew ? "/api/admin/return-requests" : `/api/admin/return-requests/${id}`, {
      method: isNew ? "POST" : "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()),
    }));
    if (!saved) return;
    const written = (saved.requests ?? [{ id: saved.id }]) as { id: number; docNumber?: string; brandCode?: string | null; lineCount?: number }[];
    if (andSubmit) {
      for (const r of written) {
        setNotice(`Sending ${r.docNumber ?? "the Return Request"} to SAP…`);
        const ok = await call("submit", () => fetch(`/api/admin/return-requests/${r.id}/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "submit" }) }));
        if (!ok) { if (isNew || written.length > 1) window.location.href = `${base}/return-requests/${r.id}`; return; }
      }
    }
    if (written.length > 1) {
      alert(`The lines are of ${written.length} Brands, so they were saved as ${written.length} Return Requests (one per Brand):\n\n${written.map((r) => `${r.docNumber} · Brand ${r.brandCode ?? "—"} · ${r.lineCount} line(s)`).join("\n")}`);
    }
    if (isNew) { window.location.href = `${base}/return-requests/${saved.id}`; return; }
    await load();
    setNotice(`${andSubmit ? "Submitted — added to SAP" : "Saved"}.${written.length > 1 ? ` Other Brands moved to ${written.slice(1).map((r) => r.docNumber).join(", ")}.` : ""}`);
  };

  const status = async (action: "reopen" | "cancel" | "submit") => {
    if (action === "cancel" && !confirm("Cancel this Return Request?")) return;
    const ok = await call(action, () => fetch(`/api/admin/return-requests/${id}/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) }));
    if (ok) { await load(); setNotice(action === "reopen" ? "Reopened — you can change it now." : action === "cancel" ? "Cancelled." : "Submitted — added to SAP."); }
  };

  const remove = async () => {
    if (!confirm("Delete this draft Return Request?")) return;
    const ok = await call("delete", () => fetch(`/api/admin/return-requests/${id}`, { method: "DELETE" }));
    if (ok) window.location.href = `${base}/return-requests`;
  };

  if (loading) return <div style={styles.page}><div style={styles.container}><div style={styles.empty}>Loading…</div></div></div>;

  const d = detail?.doc;
  const st = d ? RR_STATUS[d.status] ?? RR_STATUS.draft : null;
  const input: CSSProperties = { ...styles.input, width: "100%", boxSizing: "border-box" };
  const td: CSSProperties = { ...styles.td, padding: "0.35rem 0.4rem", verticalAlign: "top", fontSize: "0.8rem" };
  const th: CSSProperties = { ...styles.th, padding: "0.45rem 0.4rem", fontSize: "0.68rem", whiteSpace: "nowrap" };
  const right: CSSProperties = { textAlign: "right", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };

  return (
    <div style={styles.page}>
      <div style={{ ...styles.container, maxWidth: 1500 }}>
        <div style={styles.header}>
          <div>
            <h1 style={{ ...styles.title, display: "flex", gap: 10, alignItems: "center" }}>
              {isNew ? "New Return Request" : `Return Request ${d?.doc_number ?? id}`} {st && <Badge label={st.label} tone={st.tone} title={st.hint} />}
            </h1>
            {d && <div style={styles.subtitle}>{st?.hint}{d.created_by_label ? ` · created by ${d.created_by_label}` : ""}{d.submitted_at ? ` · submitted ${dmy(String(d.submitted_at).slice(0, 10))}` : ""}</div>}
            {d?.sap_doc_entry && (
              <div style={{ marginTop: 4, fontSize: "0.85rem" }}>
                <Badge label={d.source === "sap" ? "Entered in SAP" : "In SAP"} tone="success" />{d.sap_status === "C" ? <> <Badge label="Closed in SAP" tone="neutral" /></> : null} SAP Return Request <b>{d.sap_doc_no ?? "—"}</b> · DocNum <b>{d.sap_doc_num ?? d.sap_doc_entry}</b>
                {d.posted_sap_user ? <span style={{ color: "var(--text-secondary)" }}> · added by SAP user {d.posted_sap_user}</span> : null}
              </div>
            )}
          </div>
          <BackLink href={`${base}/return-requests`} label="← Return Requests" />
        </div>

        {d && !d.sap_doc_entry && d.last_error && !error && (
          <div style={{ ...styles.cardPadded, padding: "0.8rem 1.1rem", color: "#92400E", background: "#FFFBEB", borderColor: "#FCD34D" }}>
            <b>Last SAP error:</b> {d.last_error}
          </div>
        )}
        {error && <div style={{ ...styles.cardPadded, padding: "0.8rem 1.1rem", color: "#B91C1C", background: "#FEF2F2", borderColor: "#FCA5A5" }}>{error}</div>}
        {notice && <div style={{ ...styles.cardPadded, padding: "0.8rem 1.1rem", color: "#065F46", background: "#ECFDF5", borderColor: "#6EE7B7" }}>{notice}</div>}
        {importIssues.length > 0 && (
          <div style={{ ...styles.cardPadded, padding: "0.8rem 1.1rem", color: "#92400E", background: "#FFFBEB", borderColor: "#FCD34D" }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
              <span>Excel rows not imported ({importIssues.length})</span>
              <button type="button" onClick={() => setImportIssues([])} style={{ border: 0, background: "none", cursor: "pointer", color: "#92400E" }}>✕</button>
            </div>
            <ul style={{ margin: "0.35rem 0 0 1.1rem", fontSize: "0.8rem" }}>{importIssues.slice(0, 100).map((x, i) => <li key={i}>{x}</li>)}</ul>
          </div>
        )}

        {/* Header */}
        <div style={{ ...styles.cardPadded, display: "flex", flexWrap: "wrap", gap: "0.9rem", alignItems: "flex-end" }}>
          <div style={{ width: 360 }}>
            <span style={label}>Customer *</span>
            {editable && !lines.some((l) => l.base) ? (
              <Picker<Customer> value={customer ? `${customer.sap_card_code} · ${customer.card_name ?? ""}` : ""} placeholder="Search customer code / name"
                search={searchCustomers} onPick={(c) => setCustomer({ sap_card_code: c.sap_card_code, card_name: c.card_name })}
                render={(c) => <><b>{c.sap_card_code}</b> · {c.card_name}</>} />
            ) : (
              <div style={{ fontWeight: 700, padding: "0.45rem 0" }} title={lines.some((l) => l.base) ? "Set by the pulled AR Invoice(s) — remove those lines to change it" : undefined}>
                {customer ? `${customer.sap_card_code} · ${customer.card_name ?? ""}` : "—"}
              </div>
            )}
          </div>
          <div style={{ width: 210 }}>
            <span style={label}>Return type *</span>
            <select style={input} disabled={!editable} value={h.returnType} title="SAP U_SReType"
              onChange={(e) => {
                const t = e.target.value;
                setH({ ...h, returnType: t });
                // Line reasons follow the return type (401001 / 402001; free goods 302001 under 401).
                setLines((ls) => ls.map((l) => ({ ...l, reasonCode: defaultReason(t, l.gift) })));
              }}>
              {returnTypes.map((t) => <option key={t.code} value={t.code}>{t.code} – {t.name}</option>)}
            </select>
          </div>
          <div style={{ width: 110 }}>
            <span style={label}>Brand</span>
            <div style={{ fontWeight: 700, padding: "0.45rem 0" }} title="SAP U_ProdBrand — one Brand per Return Request">
              {brands.length > 1 ? <span style={{ color: "#B45309" }}>{brands.length} Brands</span> : (brands[0] || d?.brand_code || "—")}
            </div>
          </div>
          <div style={{ width: 160 }}>
            <span style={label}>Request date *</span>
            <input type="date" style={input} disabled={!editable} value={h.docDate} min={minDate} onChange={(e) => setH({ ...h, docDate: e.target.value })} />
          </div>
          <div style={{ width: 220 }}>
            <span style={label}>Return to warehouse *</span>
            <select style={{ ...input, borderColor: editable && !h.warehouseCode ? "#DC2626" : undefined }} required disabled={!editable} value={h.warehouseCode} onChange={(e) => setH({ ...h, warehouseCode: e.target.value })}>
              <option value="">—</option>
              {warehouses.map((w) => <option key={w.code} value={w.code}>{w.code}{w.name ? ` – ${w.name}` : ""}</option>)}
            </select>
          </div>
          <div style={{ width: 280 }}>
            <span style={label}>Reason *</span>
            <input style={{ ...input, borderColor: editable && !h.reason.trim() ? "#DC2626" : undefined }} required disabled={!editable} list="rr-reasons" maxLength={100} value={h.reason} placeholder="Pick or type" onChange={(e) => setH({ ...h, reason: e.target.value })} />
            <datalist id="rr-reasons">{RR_REASONS.map((r) => <option key={r} value={r} />)}</datalist>
          </div>
          <div style={{ flex: "1 1 320px" }}>
            <span style={label}>Remarks *</span>
            <input style={{ ...input, borderColor: editable && !h.comments.trim() ? "#DC2626" : undefined }} required disabled={!editable} maxLength={1000} value={h.comments} onChange={(e) => setH({ ...h, comments: e.target.value })} />
          </div>
        </div>

        {/* Pull from AR Invoice + Add item */}
        {editable && (
          <div style={{ ...styles.cardPadded, display: "grid", gridTemplateColumns: "minmax(320px, 1.3fr) minmax(300px, 1fr)", gap: "1.25rem" }}>
            <div>
              <span style={label}>📥 Pull from AR Invoice</span>
              <form onSubmit={(e) => { e.preventDefault(); findInvoices(); }} style={{ display: "flex", gap: 8 }}>
                <input style={{ ...input, flex: 1 }} value={invQuery} onChange={(e) => setInvQuery(e.target.value)} disabled={!customer}
                  placeholder={customer ? "AR. No, NumAtCard or Series+NumAtCard — several separated by commas: ARR260306050, C26TMV1633" : "Choose the customer first"} />
                <button type="submit" style={btn("primary", invBusy || !customer)} disabled={invBusy || !customer}>{invBusy ? "Finding…" : "Find"}</button>
              </form>
              <div style={{ fontSize: "0.72rem", color: "var(--text-tertiary)", marginTop: 4 }}>
                {customer ? "Several invoices at once: separate them with commas (same customer)." : "Choose the customer above first."}
              </div>
            </div>
            <div>
              <span style={label}>➕ Add item (typed in)</span>
              <Picker<Item> value="" placeholder={customer ? "Search item code / name" : "Choose the customer first"} disabled={!customer} search={searchItems} onPick={addItem}
                render={(it) => <><b>{it.itemCode}</b> · {it.itemName} <span style={{ color: "var(--text-tertiary)" }}>{it.uom ?? ""}{it.price !== null ? ` · ${money(it.price)}` : ""}</span></>} />
              <div style={{ fontSize: "0.72rem", color: "var(--text-tertiary)", marginTop: 4 }}>Price = the customer&apos;s price list; change it on the line.</div>
              <div style={{ display: "flex", gap: 8, marginTop: 8, alignItems: "center", flexWrap: "wrap" }}>
                <button type="button" style={{ ...btn("secondary"), padding: "0.3rem 0.7rem" }} onClick={downloadTemplate}>📄 Excel template</button>
                <button type="button" style={{ ...btn("secondary", !customer || importBusy), padding: "0.3rem 0.7rem" }} disabled={!customer || importBusy}
                  title={customer ? "Add typed-in lines from an Excel file (Item Code, Quantity, Return Price, VAT, Reason, Line Notes)" : "Choose the customer first"}
                  onClick={() => fileRef.current?.click()}>{importBusy ? "Importing…" : "📤 Import lines from Excel"}</button>
                <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) importExcel(f); }} />
              </div>
            </div>
          </div>
        )}

        {/* Invoice search results */}
        {editable && invResults && invResults.length > 0 && (
          <div style={{ ...styles.cardPadded }}>
            {invResults.length > 1 && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: "0.75rem" }}>
                <b style={{ fontSize: "0.85rem" }}>{invResults.length} AR Invoices found</b>
                <button type="button" style={{ ...btn("primary"), padding: "0.25rem 0.7rem", marginLeft: "auto" }} onClick={() => addFromInvoices(invResults)}>Add ticked lines of all invoices</button>
                <button type="button" style={{ ...btn("secondary"), padding: "0.25rem 0.6rem" }} onClick={() => setInvResults(null)}>Close all</button>
              </div>
            )}
            {invResults.map((inv) => {
              const keyOf = (l: InvLine) => `${inv.docEntry}:${l.lineNum}`;
              const all = inv.lines.filter((l) => l.permitted && l.returnable > 0);
              return (
                <div key={inv.docEntry} style={{ border: "1px solid var(--color-gray-200, #E2E8F0)", borderRadius: 8, padding: "0.6rem 0.75rem", marginBottom: "0.75rem" }}>
                  <div style={{ display: "flex", gap: 10, alignItems: "baseline", flexWrap: "wrap", marginBottom: 6 }}>
                    <b>{invRef(inv)}</b>
                    <span style={{ fontSize: "0.8rem", color: "var(--text-secondary)" }}>DocNum {inv.docNum} · {dmy(inv.docDate)} · {inv.cardCode} {inv.cardName} · {money(inv.docTotal)}</span>
                    <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                      {all.length > 0 && <button type="button" style={{ ...btn("secondary"), padding: "0.25rem 0.6rem" }}
                        onClick={() => setInvPick((p) => { const next = { ...p }; const on = !all.every((l) => p[keyOf(l)]); for (const l of all) next[keyOf(l)] = on; return next; })}>Tick / untick all</button>}
                      <button type="button" style={{ ...btn("primary"), padding: "0.25rem 0.7rem" }} onClick={() => addFromInvoices([inv])}>Add ticked lines</button>
                      <button type="button" style={{ ...btn("secondary"), padding: "0.25rem 0.6rem" }} onClick={() => setInvResults((r) => r?.filter((x) => x.docEntry !== inv.docEntry) ?? null)}>✕</button>
                    </span>
                  </div>
                  {inv.lines.length === 0 ? <div style={{ fontSize: "0.8rem", color: "var(--text-tertiary)" }}>No item lines to return on this invoice (discount / service lines only).</div> : (
                    <table style={{ ...styles.table, fontSize: "0.78rem" }}>
                      <thead><tr>
                        <th style={th}></th><th style={th}>Line</th><th style={th}>Item</th><th style={th}>Brand</th><th style={{ ...th, ...right }}>Inv. qty</th><th style={{ ...th, ...right }}>Returnable</th>
                        <th style={{ ...th, ...right }}>Price</th><th style={{ ...th, ...right }}>Disc %</th><th style={{ ...th, ...right }}>Net price</th><th style={th}>VAT</th>
                      </tr></thead>
                      <tbody>
                        {inv.lines.map((l) => (
                          <tr key={l.lineNum} style={{ opacity: l.returnable > 0 ? 1 : 0.5 }} title={l.permitted ? undefined : "Outside your item permissions (Brands / Product Groups)"}>
                            <td style={td}><input type="checkbox" disabled={l.returnable <= 0} checked={!!invPick[keyOf(l)]} onChange={(e) => setInvPick((p) => ({ ...p, [keyOf(l)]: e.target.checked }))} /></td>
                            <td style={td}>{l.lineNum + 1}</td>
                            <td style={td}>
                              <b>{l.itemCode}</b> {l.gift && <Badge label="Free" tone="warning" />} {!l.permitted && <Badge label="Not in your permissions" tone="neutral" />}
                              <div style={{ color: "var(--text-secondary)" }}>{l.itemName}</div>
                            </td>
                            <td style={td}>{l.brandCode ?? "—"}</td>
                            <td style={{ ...td, ...right }}>{fmtNum(l.quantity)} {l.uom ?? ""}</td>
                            <td style={{ ...td, ...right, fontWeight: 700 }} title={l.returnedElsewhere ? `${fmtNum(l.returnedElsewhere)} already on other Return Requests` : undefined}>{fmtNum(l.returnable)}{l.returnedElsewhere ? " *" : ""}</td>
                            <td style={{ ...td, ...right }}>{money(l.price)}</td>
                            <td style={{ ...td, ...right }}>{l.discountPct ? `${fmtNum(l.discountPct, { maxDecimals: 4 })}%` : "—"}</td>
                            <td style={{ ...td, ...right, fontWeight: 700 }}>{money(l.netPrice)}</td>
                            <td style={td}>{l.vatGroup}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Lines */}
        <div style={styles.cardPadded}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 800 }}>Return lines ({lines.length})</span>
            <input style={{ ...styles.input, flex: "0 1 360px" }} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="🔍 Filter by item, AR. No or NumAtCard" />
            {filter && <span style={{ fontSize: "0.75rem", color: "var(--text-tertiary)" }}>{shown.length} of {lines.length} shown</span>}
            {brands.length > 1 && (
              <span style={{ fontSize: "0.78rem", color: "#B45309", background: "#FFFBEB", border: "1px solid #FCD34D", borderRadius: 6, padding: "0.2rem 0.55rem" }}>
                {brands.length} Brands ({brands.map((b) => b || "—").join(", ")}) — saving makes one Return Request per Brand
              </span>
            )}
          </div>
          {lines.length === 0 ? (
            <div style={{ fontSize: "0.85rem", color: "var(--text-tertiary)", padding: "0.75rem 0" }}>No lines yet — pull an AR Invoice or add an item above.</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={styles.table}>
                <thead>
                  <tr>
                    <th style={th}>#</th><th style={th}>AR Doc No.</th><th style={th}>Inv Date</th><th style={th}>Inv No.</th>
                    <th style={th}>Item Code</th><th style={th}>Item Name</th><th style={th}>Brand</th><th style={th}>UoM</th>
                    <th style={{ ...th, ...right }}>Inv. qty</th><th style={{ ...th, ...right }}>Returnable</th><th style={{ ...th, ...right }}>Return qty *</th>
                    <th style={{ ...th, ...right }}>Inv. price / net</th><th style={{ ...th, ...right }}>Return price *</th><th style={th}>VAT</th>
                    <th style={{ ...th, ...right }}>Line total</th><th style={th}>Reason *</th><th style={th}>Line notes</th><th style={th}></th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((l) => {
                    const qty = n(l.quantity);
                    const over = l.base ? qty > l.base.returnable : false;
                    const idx = lines.indexOf(l) + 1;
                    return (
                      <tr key={l.key}>
                        <td style={{ ...td, color: "var(--text-tertiary)" }}>{idx}</td>
                        <td style={{ ...td, whiteSpace: "nowrap" }} title={l.base ? `DocNum ${l.base.docNum} · line ${l.base.lineNum + 1}` : undefined}>
                          {l.base ? <b>{l.base.docNo ?? `DocNum ${l.base.docNum}`}</b> : <span style={{ color: "var(--text-tertiary)" }}>typed in</span>}
                        </td>
                        <td style={{ ...td, whiteSpace: "nowrap" }}>{l.base?.docDate ? dmy(l.base.docDate) : ""}</td>
                        <td style={{ ...td, whiteSpace: "nowrap" }}>{l.base?.numAtCard ? `${l.base.invSeri ?? ""}${l.base.numAtCard}` : ""}</td>
                        <td style={{ ...td, whiteSpace: "nowrap", fontWeight: 700 }}>{l.itemCode}</td>
                        <td style={{ ...td, minWidth: 200 }}>{l.itemName}</td>
                        <td style={{ ...td, whiteSpace: "nowrap" }}>{l.brand ?? "—"}</td>
                        <td style={td}>{l.uom ?? ""}</td>
                        <td style={{ ...td, ...right }}>{l.base ? l.base.invQty : "—"}</td>
                        <td style={{ ...td, ...right }}>{l.base ? fmtNum(l.base.returnable) : "—"}</td>
                        <td style={{ ...td, width: 90 }}>
                          <input style={{ ...input, textAlign: "right", borderColor: over || qty <= 0 ? "#DC2626" : undefined }} disabled={!editable} inputMode="decimal" value={l.quantity}
                            title={over ? `At most ${fmtNum(l.base?.returnable)} can be returned from this invoice line` : undefined}
                            onChange={(e) => setLine(l.key, { quantity: groupTyped(e.target.value) })} />
                        </td>
                        <td style={{ ...td, ...right, fontSize: "0.74rem" }}>{l.base ? <>{money(l.base.price)}<div style={{ fontWeight: 700 }}>{money(l.base.netPrice)}</div></> : "—"}</td>
                        <td style={{ ...td, width: 130 }}>
                          <input style={{ ...input, textAlign: "right" }} disabled={!editable} inputMode="decimal" value={l.unitPrice} onChange={(e) => setLine(l.key, { unitPrice: groupTyped(e.target.value) })} />
                        </td>
                        <td style={{ ...td, width: 70 }}>
                          <input style={input} disabled={!editable} value={l.vatGroup} maxLength={10} onChange={(e) => setLine(l.key, { vatGroup: e.target.value.toUpperCase() })} />
                        </td>
                        <td style={{ ...td, ...right, fontWeight: 700 }}>{money(qty * n(l.unitPrice))}</td>
                        <td style={{ ...td, minWidth: 170 }}>
                          <select style={input} disabled={!editable} value={l.reasonCode} title="SAP U_Reason" onChange={(e) => setLine(l.key, { reasonCode: e.target.value })}>
                            {!reasons.some((r) => r.code === l.reasonCode) && <option value={l.reasonCode}>{l.reasonCode}</option>}
                            {reasons.filter((r) => r.type === h.returnType || r.type === "302" || r.code === l.reasonCode).map((r) => <option key={r.code} value={r.code}>{r.code} – {r.name}</option>)}
                          </select>
                        </td>
                        <td style={{ ...td, minWidth: 180 }}>
                          <input style={input} disabled={!editable} maxLength={254} value={l.notes} placeholder="e.g. damaged box" onChange={(e) => setLine(l.key, { notes: e.target.value })} />
                        </td>
                        <td style={td}>
                          {editable && <button type="button" title="Remove line" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                            style={{ border: 0, background: "none", cursor: "pointer", color: "#DC2626", fontSize: "1rem" }}>✕</button>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "1.5rem", marginTop: 10, fontSize: "0.875rem" }}>
            <span>Total (excl. VAT) <b>{money(totals.before)}</b></span>
            <span>VAT <b>{money(totals.vat)}</b></span>
            <span>Total <b style={{ fontSize: "1rem" }}>{money(totals.total)}</b></span>
          </div>
        </div>

        {/* Actions */}
        <div style={{ ...styles.cardPadded, display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
          {!isNew && detail?.can.delete && <button type="button" style={btn("danger", !!busy)} disabled={!!busy} onClick={remove}>Delete</button>}
          {!isNew && detail?.can.cancel && <button type="button" style={btn("secondary", !!busy)} disabled={!!busy} onClick={() => status("cancel")}>Cancel request</button>}
          {!isNew && detail?.can.reopen && <button type="button" style={btn("secondary", !!busy)} disabled={!!busy} onClick={() => status("reopen")}>Reopen</button>}
          {editable && (
            <>
              <button type="button" style={btn("secondary", !!busy || !customer || !lines.length)} disabled={!!busy || !customer || !lines.length} onClick={() => save(false)}>
                {busy === "save" ? "Saving…" : "Save draft"}
              </button>
              <button type="button" style={btn("primary", !!busy || !customer || !lines.length)} disabled={!!busy || !customer || !lines.length} onClick={() => save(true)}>
                {busy === "submit" ? "Sending to SAP…" : "Save & Submit to SAP"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
