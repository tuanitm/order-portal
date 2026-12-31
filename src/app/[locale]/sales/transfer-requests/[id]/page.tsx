"use client";

import { fmtNum, groupTyped, typedToNumber } from "@/lib/numberFormat";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useParams } from "next/navigation";
import { createPortal } from "react-dom";
import { styles, btn, BackLink, Badge } from "../../../admin/adminUi";
import { useStaffBase } from "../../../admin/layout";
import { dmy } from "../../../admin/ar-invoices/arUi";
import { useBackDate } from "../../../admin/useBackDate";
import { TR_STATUS } from "../trUi";

/**
 * Transfer Request — new / edit / view. SAP Inventory Transfer Request: one
 * customer; From (one of the salesman's warehouses) → [in-transit warehouse] →
 * Receiving warehouse; lines typed in (item search) or imported from Excel
 * (Item Code + Quantity). "Save & Submit to SAP" adds it to SAP under the
 * salesman's own SAP user.
 */

interface Customer { sap_card_code: string; card_name: string | null }
interface Item { itemCode: string; itemName: string; uom: string | null; available: number | null }
interface Whs { code: string; name: string | null; type: string | null }
interface Warehouses { from: Whs[]; receiving: Whs[]; transit: Whs[]; defaultTransit: Record<string, string> }
interface Line { key: number; itemCode: string; itemName: string; uom: string | null; quantity: string; available: number | null }
interface Detail {
  doc: {
    id: number; doc_number: string; status: string; sap_card_code: string; card_name: string | null; ship_to_code: string | null; doc_date: string;
    from_whs: string; transit_whs: string | null; to_whs: string; transfer_type: string | null; comments: string | null;
    inv_buyer: string | null; inv_name: string | null; inv_tax_no: string | null; inv_address: string | null;
    created_by_label: string | null; submitted_at: string | null; sap_doc_entry: number | null; sap_doc_num: number | null; sap_doc_no: string | null;
    posted_sap_user: string | null; last_error: string | null;
  };
  lines: { item_code: string; item_name: string | null; uom: string | null; quantity: number; available: number | null }[];
  can: { edit: boolean; submit: boolean; cancel: boolean; delete: boolean };
}

const today = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
/** A typed box (quantity, price, Disc %) → number, in the system number format. */
const n = typedToNumber;
const qtyFmt = (v: number | null) => (v === null ? "—" : fmtNum(v));
const whsLabel = (w: Whs | undefined, code: string) => (w ? `${w.code}${w.name ? ` – ${w.name}` : ""}` : code);
/** Default transfer type (U_IM_InvType) for a receiving warehouse: consignment (type 40) → 20 XKKGDL, else 10 XKVCNB. */
const typeFor = (w: Whs | undefined) => (w?.type === "40" ? "20" : "10");
let keySeq = 1;
const IMPORT_COLS = ["Item Code", "Quantity"];
const IMPORT_ALIASES = {
  itemCode: ["item code", "itemcode", "mã hàng", "ma hang", "item"],
  quantity: ["quantity", "qty", "số lượng", "so luong"],
};
const label: CSSProperties = { fontSize: "0.6875rem", fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--text-tertiary, #94A3B8)", display: "block", marginBottom: 3 };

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
      const w = Math.max(r.width, 360);
      setPos({ position: "fixed", left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)), width: w, top: r.bottom + 4, maxHeight: Math.min(320, window.innerHeight - r.bottom - 12) });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [show]);
  return (
    <div ref={ref} style={{ position: "relative", width: "100%" }}>
      <input style={{ ...styles.input, width: "100%", boxSizing: "border-box" }} value={q} placeholder={placeholder} disabled={disabled}
        onFocus={(e) => { e.target.select(); setOpen(true); }} onBlur={() => setTimeout(() => setOpen(false), 200)} onChange={(e) => { setQ(e.target.value); setOpen(true); }} />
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

export default function TransferRequestPage() {
  const { id } = useParams<{ id: string }>();
  const { minDate } = useBackDate(); // Settings → "SO AR RR back date"
  const isNew = id === "new";
  const base = useStaffBase();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [whs, setWhs] = useState<Warehouses>({ from: [], receiving: [], transit: [], defaultTransit: {} });
  const [types, setTypes] = useState<{ code: string; name: string }[]>([{ code: "10", name: "XKVCNB" }, { code: "20", name: "XKKGDL" }]);

  const [customer, setCustomer] = useState<Customer | null>(null);
  const [shipTos, setShipTos] = useState<{ name: string; address: string | null }[]>([]);
  const [h, setH] = useState({
    shipToCode: "", docDate: today(), fromWhs: "", transitWhs: "", toWhs: "", transferType: "10", comments: "",
    // Invoice fields (SAP U_Buyer / U_InvName / U_InvTaxNo / U_InvAddress) — filled from the customer + ship-to, editable.
    invBuyer: "", invName: "", invTaxNo: "", invAddress: "",
  });
  const [lines, setLines] = useState<Line[]>([]);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    fetch("/api/sales/transfer-requests/lookups").then((r) => r.json()).then((j) => {
      if (j.warehouses) {
        setWhs(j.warehouses);
        // A new request starts from the salesman's first warehouse.
        if (isNew) setH((x) => (x.fromWhs ? x : { ...x, fromWhs: j.warehouses.from[0]?.code ?? "" }));
      }
      if (Array.isArray(j.transferTypes) && j.transferTypes.length) setTypes(j.transferTypes);
      if (j.error) setError(j.error);
    }).catch(() => {});
  }, [isNew]);

  /** Invoice fields as SAP fills them for this customer + ship-to (replaces what is in the boxes). */
  const fillInvoice = useCallback(async (card: string, shipTo: string) => {
    try {
      const j = await (await fetch(`/api/sales/transfer-requests/lookups?invoice=${encodeURIComponent(card)}&shipTo=${encodeURIComponent(shipTo)}`)).json();
      if (j.error) return;
      setH((x) => ({ ...x, invBuyer: j.buyer ?? "", invName: j.name ?? "", invTaxNo: j.taxNo ?? "", invAddress: j.address ?? "" }));
    } catch { /* leave the boxes as they are */ }
  }, []);
  const loadShipTos = useCallback(async (card: string, keep?: string | null, refillInvoice = true) => {
    try {
      const j = await (await fetch(`/api/sales/transfer-requests/lookups?shipTos=${encodeURIComponent(card)}`)).json();
      const list = (j.shipTos ?? []) as { name: string; address: string | null }[];
      setShipTos(list);
      const ship = keep && list.some((s) => s.name === keep) ? keep : j.defaultShipTo ?? list[0]?.name ?? "";
      setH((x) => ({ ...x, shipToCode: ship }));
      if (refillInvoice) fillInvoice(card, ship);
    } catch { setShipTos([]); }
  }, [fillInvoice]);

  const load = useCallback(async () => {
    if (isNew) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/sales/transfer-requests/${id}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "Failed to load");
      setDetail(j);
      const d = j.doc as Detail["doc"];
      setCustomer({ sap_card_code: d.sap_card_code, card_name: d.card_name });
      setH({
        shipToCode: d.ship_to_code ?? "", docDate: d.doc_date, fromWhs: d.from_whs, transitWhs: d.transit_whs ?? "", toWhs: d.to_whs, transferType: d.transfer_type ?? "10", comments: d.comments ?? "",
        invBuyer: d.inv_buyer ?? "", invName: d.inv_name ?? "", invTaxNo: d.inv_tax_no ?? "", invAddress: d.inv_address ?? "",
      });
      setLines((j.lines as Detail["lines"]).map((l) => ({ key: keySeq++, itemCode: l.item_code, itemName: l.item_name ?? "", uom: l.uom, quantity: fmtNum(l.quantity, { maxDecimals: 6 }), available: l.available })));
      // Keep the saved invoice fields — only a draft saved before they existed gets SAP's defaults.
      if (d.status === "draft") loadShipTos(d.sap_card_code, d.ship_to_code, !(d.inv_buyer || d.inv_name || d.inv_tax_no || d.inv_address));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [id, isNew, loadShipTos]);
  useEffect(() => { load(); }, [load]);

  const editable = isNew || !!detail?.can.edit;
  const receivingOf = (code: string) => whs.receiving.find((w) => w.code === code);

  const searchCustomers = useCallback(async (q: string, signal: AbortSignal) =>
    (await (await fetch(`/api/sales/transfer-requests/lookups?customers=${encodeURIComponent(q)}`, { signal })).json()).customers ?? [], []);
  const searchItems = useCallback(async (q: string, signal: AbortSignal) =>
    (await (await fetch(`/api/sales/transfer-requests/lookups?items=${encodeURIComponent(q)}${h.fromWhs ? `&from=${encodeURIComponent(h.fromWhs)}` : ""}`, { signal })).json()).items ?? [], [h.fromWhs]);

  /** Available quantities of these lines in the From warehouse (after From changes / an import). */
  const refreshAvailable = useCallback(async (from: string, codes: string[]) => {
    if (!from || !codes.length) return;
    try {
      const res = await fetch("/api/sales/transfer-requests/lookups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes, from }) });
      const j = await res.json();
      if (!res.ok) return;
      const avail = new Map((j.items as Item[]).map((it) => [it.itemCode, it.available]));
      setLines((ls) => ls.map((l) => (avail.has(l.itemCode) ? { ...l, available: avail.get(l.itemCode) ?? null } : l)));
    } catch { /* keep what is shown */ }
  }, []);

  const changeFrom = (code: string) => {
    setH((x) => ({ ...x, fromWhs: code }));
    refreshAvailable(code, lines.map((l) => l.itemCode));
  };
  const changeReceiving = (code: string) => {
    const w = receivingOf(code);
    // Transit / transfer type follow the receiving warehouse (what SAP users use for it); both can be changed after.
    setH((x) => ({ ...x, toWhs: code, transitWhs: code in whs.defaultTransit ? whs.defaultTransit[code] : x.transitWhs, transferType: typeFor(w) }));
  };

  const addItem = (it: Item) => {
    setLines((ls) => {
      const at = ls.findIndex((l) => l.itemCode === it.itemCode);
      if (at >= 0) return ls.map((l, i) => (i === at ? { ...l, quantity: fmtNum(n(l.quantity) + 1, { maxDecimals: 6 }) } : l));
      return [...ls, { key: keySeq++, itemCode: it.itemCode, itemName: it.itemName, uom: it.uom, quantity: "1", available: it.available }];
    });
  };

  // ── Excel import ─────────────────────────────────────────────────────
  const fileRef = useRef<HTMLInputElement>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importIssues, setImportIssues] = useState<string[]>([]);
  const downloadTemplate = async () => {
    const XLSX = await import("xlsx");
    const ws = XLSX.utils.aoa_to_sheet([IMPORT_COLS, ["A5115001", 10], ["A5115003", 20]]);
    ws["!cols"] = [{ wch: 18 }, { wch: 12 }];
    const help = XLSX.utils.aoa_to_sheet([
      ["Column", "Required", "Notes"],
      ["Item Code", "Yes", "SAP item code (active inventory item, within your Brands / Product Groups)"],
      ["Quantity", "Yes", "Quantity to transfer, more than 0 (inventory UoM). The same item twice = the quantities are added up."],
    ]);
    help["!cols"] = [{ wch: 14 }, { wch: 10 }, { wch: 100 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Lines");
    XLSX.utils.book_append_sheet(wb, help, "Help");
    XLSX.writeFile(wb, "TransferRequest_Lines_Template.xlsx");
  };
  const importExcel = async (file: File) => {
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
      const ci = { itemCode: col("itemCode"), quantity: col("quantity") };
      if (ci.itemCode < 0 || ci.quantity < 0) throw new Error("The file needs an Item Code and a Quantity column — use the template.");
      const cell = (r: unknown[], i: number) => String(r[i] ?? "").trim();
      const issues: string[] = [];
      const qtyByCode = new Map<string, { code: string; qty: number; row: number }>();
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i] ?? [];
        if (r.every((c) => String(c ?? "").trim() === "")) continue;
        const code = cell(r, ci.itemCode);
        const qty = Number(cell(r, ci.quantity).replace(/[\s,]/g, ""));
        if (!code) { issues.push(`Row ${i + 1}: no item code`); continue; }
        if (!Number.isFinite(qty) || qty <= 0) { issues.push(`Row ${i + 1} (${code}): quantity must be more than 0`); continue; }
        const k = code.toUpperCase();
        const cur = qtyByCode.get(k);
        qtyByCode.set(k, { code, qty: (cur?.qty ?? 0) + qty, row: cur?.row ?? i + 1 });
      }
      const parsed = [...qtyByCode.values()];
      if (!parsed.length && !issues.length) throw new Error("No lines in the file.");
      let added = 0;
      if (parsed.length) {
        const res = await fetch("/api/sales/transfer-requests/lookups", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ codes: parsed.map((p) => p.code), from: h.fromWhs }),
        });
        const j = await res.json();
        if (!res.ok) throw new Error(j.error || "Lookup failed");
        const byCode = new Map((j.items as Item[]).map((it) => [it.itemCode.toUpperCase(), it]));
        const rejected = (j.rejected ?? {}) as Record<string, string>;
        const next = [...lines];
        for (const p of parsed) {
          const it = byCode.get(p.code.toUpperCase());
          if (!it) { issues.push(`Row ${p.row} (${p.code}): ${rejected[p.code.toUpperCase()] ?? "not available"}`); continue; }
          const at = next.findIndex((l) => l.itemCode === it.itemCode);
          if (at >= 0) next[at] = { ...next[at], quantity: fmtNum(n(next[at].quantity) + p.qty, { maxDecimals: 6 }), available: it.available };
          else next.push({ key: keySeq++, itemCode: it.itemCode, itemName: it.itemName, uom: it.uom, quantity: fmtNum(p.qty, { maxDecimals: 6 }), available: it.available });
          added++;
        }
        if (next.length > 300) throw new Error(`At most 300 lines per Transfer Request — this would make ${next.length}.`);
        setLines(next);
      }
      setImportIssues(issues);
      setNotice(`Imported ${added} item(s) from ${file.name}${issues.length ? ` — ${issues.length} row(s) skipped (see below)` : ""}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed");
    } finally {
      setImportBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const totalQty = useMemo(() => lines.reduce((t, l) => t + n(l.quantity), 0), [lines]);
  const short = useMemo(() => lines.filter((l) => l.available !== null && n(l.quantity) > (l.available ?? 0)), [lines]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? lines.filter((l) => `${l.itemCode} ${l.itemName}`.toLowerCase().includes(q)) : lines;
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
    cardCode: customer?.sap_card_code ?? "", ...h,
    lines: lines.map((l) => ({ itemCode: l.itemCode, quantity: n(l.quantity) })),
  });

  const save = async (andSubmit = false) => {
    const missing = [!customer && "Customer", !h.fromWhs && "From warehouse", !h.toWhs && "Receiving warehouse"].filter((x): x is string => !!x);
    if (missing.length) { setError(`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} required`); return; }
    if (lines.some((l) => n(l.quantity) <= 0)) { setError("Every line needs a quantity more than 0"); return; }
    const route = `${h.fromWhs} → ${h.transitWhs ? `${h.transitWhs} (in transit) → ` : ""}${h.toWhs}`;
    if (andSubmit && !confirm(`Submit this Transfer Request to SAP?\n\n${customer?.sap_card_code} · ${route}\n${lines.length} item(s), total quantity ${qtyFmt(totalQty)}.${short.length ? `\n\n⚠ ${short.length} item(s) have less available in ${h.fromWhs} than requested.` : ""}\n\nIt is added to SAP as an Inventory Transfer Request under your SAP user and locked here.`)) return;
    const saved = await call("save", () => fetch(isNew ? "/api/sales/transfer-requests" : `/api/sales/transfer-requests/${id}`, {
      method: isNew ? "POST" : "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body()),
    }));
    if (!saved) return;
    if (andSubmit) {
      setNotice(`Sending ${saved.docNumber} to SAP…`);
      const ok = await call("submit", () => fetch(`/api/sales/transfer-requests/${saved.id}/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "submit" }) }));
      if (!ok) { if (isNew) window.location.href = `${base}/transfer-requests/${saved.id}`; return; }
    }
    if (isNew) { window.location.href = `${base}/transfer-requests/${saved.id}`; return; }
    await load();
    setNotice(andSubmit ? "Submitted — added to SAP." : "Saved.");
  };

  const cancel = async () => {
    if (!confirm("Cancel this Transfer Request?")) return;
    const ok = await call("cancel", () => fetch(`/api/sales/transfer-requests/${id}/status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cancel" }) }));
    if (ok) { await load(); setNotice("Cancelled."); }
  };
  const remove = async () => {
    if (!confirm("Delete this draft Transfer Request?")) return;
    const ok = await call("delete", () => fetch(`/api/sales/transfer-requests/${id}`, { method: "DELETE" }));
    if (ok) window.location.href = `${base}/transfer-requests`;
  };

  if (loading) return <div style={styles.page}><div style={styles.container}><div style={styles.empty}>Loading…</div></div></div>;

  const d = detail?.doc;
  const st = d ? TR_STATUS[d.status] ?? TR_STATUS.draft : null;
  const input: CSSProperties = { ...styles.input, width: "100%", boxSizing: "border-box" };
  const td: CSSProperties = { ...styles.td, padding: "0.4rem 0.5rem", verticalAlign: "middle", fontSize: "0.8125rem" };
  const th: CSSProperties = { ...styles.th, padding: "0.5rem", fontSize: "0.7rem", whiteSpace: "nowrap" };
  const right: CSSProperties = { textAlign: "right", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };
  const shipTo = shipTos.find((s) => s.name === h.shipToCode);
  const ro = (text: ReactNode, title?: string) => <div style={{ fontWeight: 700, padding: "0.45rem 0" }} title={title}>{text}</div>;

  return (
    <div style={styles.page}>
      <div style={{ ...styles.container, maxWidth: 1300 }}>
        <div style={styles.header}>
          <div>
            <h1 style={{ ...styles.title, display: "flex", gap: 10, alignItems: "center" }}>
              {isNew ? "New Transfer Request" : `Transfer Request ${d?.doc_number ?? id}`} {st && <Badge label={st.label} tone={st.tone} title={st.hint} />}
            </h1>
            {d && <div style={styles.subtitle}>{st?.hint}{d.submitted_at ? ` · submitted ${dmy(String(d.submitted_at).slice(0, 10))}` : ""}</div>}
            {d?.sap_doc_entry && (
              <div style={{ marginTop: 4, fontSize: "0.85rem" }}>
                <Badge label="In SAP" tone="success" /> SAP Inventory Transfer Request <b>{d.sap_doc_no ?? "—"}</b> · DocNum <b>{d.sap_doc_num ?? d.sap_doc_entry}</b>
                {d.posted_sap_user ? <span style={{ color: "var(--text-secondary)" }}> · added by SAP user {d.posted_sap_user}</span> : null}
              </div>
            )}
          </div>
          <BackLink href={`${base}/transfer-requests`} label="← Transfer Requests" />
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
        <div style={{ ...styles.cardPadded, display: "flex", flexDirection: "column", gap: "0.9rem" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.9rem", alignItems: "flex-end" }}>
            <div style={{ flex: "1 1 340px", minWidth: 0 }}>
              <span style={label}>Customer *</span>
              {editable ? (
                <Picker<Customer> value={customer ? `${customer.sap_card_code} · ${customer.card_name ?? ""}` : ""} placeholder="🔍 Customer code / name"
                  search={searchCustomers} onPick={(c) => { setCustomer({ sap_card_code: c.sap_card_code, card_name: c.card_name }); loadShipTos(c.sap_card_code); }}
                  render={(c) => <><b>{c.sap_card_code}</b> · {c.card_name}</>} />
              ) : ro(customer ? `${customer.sap_card_code} · ${customer.card_name ?? ""}` : "—")}
            </div>
            <div style={{ flex: "1 1 360px", minWidth: 0 }}>
              <span style={label}>Ship to</span>
              {editable ? (
                <select style={{ ...input, textOverflow: "ellipsis" }} value={h.shipToCode} disabled={!customer || !shipTos.length} title={shipTo?.address ?? undefined}
                  onChange={(e) => { setH({ ...h, shipToCode: e.target.value }); if (customer) fillInvoice(customer.sap_card_code, e.target.value); }}>
                  {!shipTos.length && <option value="">{customer ? "No ship-to address in SAP" : "—"}</option>}
                  {shipTos.map((s) => <option key={s.name} value={s.name}>{s.address || s.name}</option>)}
                </select>
              ) : ro(h.shipToCode || "—")}
            </div>
            <div style={{ width: 160 }}>
              <span style={label}>Request date *</span>
              <input type="date" style={input} disabled={!editable} value={h.docDate} min={minDate} onChange={(e) => setH({ ...h, docDate: e.target.value })} />
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.9rem", alignItems: "flex-end" }}>
            <div style={{ width: 240 }}>
              <span style={label}>From warehouse *</span>
              <select style={{ ...input, borderColor: editable && !h.fromWhs ? "#DC2626" : undefined }} disabled={!editable} value={h.fromWhs} onChange={(e) => changeFrom(e.target.value)}>
                <option value="">—</option>
                {!whs.from.some((w) => w.code === h.fromWhs) && h.fromWhs && <option value={h.fromWhs}>{h.fromWhs}</option>}
                {whs.from.map((w) => <option key={w.code} value={w.code}>{whsLabel(w, w.code)}</option>)}
              </select>
            </div>
            <div style={{ width: 230 }}>
              <span style={label} title="Header To warehouse when not direct (U_TransType 6702 via transit, 6701 direct)">In-transit warehouse</span>
              <select style={input} disabled={!editable} value={h.transitWhs} onChange={(e) => setH({ ...h, transitWhs: e.target.value })}>
                <option value="">Direct (no transit)</option>
                {whs.transit.map((w) => <option key={w.code} value={w.code}>{whsLabel(w, w.code)}</option>)}
              </select>
            </div>
            <div style={{ width: 300 }}>
              <span style={label}>Receiving warehouse *</span>
              <select style={{ ...input, borderColor: editable && !h.toWhs ? "#DC2626" : undefined }} disabled={!editable} value={h.toWhs} onChange={(e) => changeReceiving(e.target.value)}>
                <option value="">—</option>
                {whs.receiving.filter((w) => w.code !== h.fromWhs).map((w) => <option key={w.code} value={w.code}>{whsLabel(w, w.code)}</option>)}
              </select>
            </div>
            <div style={{ width: 230 }}>
              <span style={label}>Transfer type</span>
              <select style={input} disabled={!editable} value={h.transferType} title="SAP U_IM_InvType" onChange={(e) => setH({ ...h, transferType: e.target.value })}>
                {types.map((t) => <option key={t.code} value={t.code}>{t.code} – {t.name}</option>)}
              </select>
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "0.9rem", alignItems: "flex-end" }}>
            <div style={{ flex: "1 1 260px", minWidth: 0 }}>
              <span style={label} title="SAP U_Buyer">Buyer (Invoice)</span>
              <input style={input} disabled={!editable} maxLength={100} value={h.invBuyer} onChange={(e) => setH({ ...h, invBuyer: e.target.value })} />
            </div>
            <div style={{ flex: "2 1 380px", minWidth: 0 }}>
              <span style={label} title="SAP U_InvName">Company Name (Invoice)</span>
              <input style={input} disabled={!editable} maxLength={200} value={h.invName} onChange={(e) => setH({ ...h, invName: e.target.value })} />
            </div>
            <div style={{ width: 180 }}>
              <span style={label} title="SAP U_InvTaxNo">Tax Code (Invoice)</span>
              <input style={input} disabled={!editable} maxLength={20} value={h.invTaxNo} onChange={(e) => setH({ ...h, invTaxNo: e.target.value })} />
            </div>
          </div>
          <div>
            <span style={label} title="SAP U_InvAddress">Address (Invoice)</span>
            <input style={input} disabled={!editable} maxLength={200} value={h.invAddress} onChange={(e) => setH({ ...h, invAddress: e.target.value })} />
          </div>
          <div>
            <span style={label}>Remarks</span>
            <input style={input} disabled={!editable} maxLength={254} value={h.comments} placeholder="e.g. Chuyen hang HCM ra HN" onChange={(e) => setH({ ...h, comments: e.target.value })} />
          </div>
          {h.fromWhs && h.toWhs && (
            <div style={{ fontSize: "0.8rem", color: "var(--text-secondary, #64748B)" }}>
              Route: <b style={{ fontFamily: "monospace" }}>{h.fromWhs}</b> → {h.transitWhs ? <><b style={{ fontFamily: "monospace" }}>{h.transitWhs}</b> (in transit) → </> : null}<b style={{ fontFamily: "monospace" }}>{h.toWhs}</b>
              {" "}· {h.transitWhs ? "6702 Xuất chuyển kho qua kho đi đường" : "6701 Xuất chuyển kho không qua đi đường"}
            </div>
          )}
        </div>

        {/* Add item + Excel */}
        {editable && (
          <div style={{ ...styles.cardPadded, display: "flex", flexWrap: "wrap", gap: "0.9rem", alignItems: "flex-end" }}>
            <div style={{ flex: "1 1 420px", maxWidth: 640 }}>
              <span style={label}>➕ Add item</span>
              <Picker<Item> value="" placeholder="🔍 Item code / name" search={searchItems} onPick={addItem}
                render={(it) => <><b>{it.itemCode}</b> · {it.itemName} <span style={{ color: "var(--text-tertiary)" }}>{it.uom ?? ""}{it.available !== null ? ` · avail ${qtyFmt(it.available)}` : ""}</span></>} />
            </div>
            <button type="button" style={btn("secondary")} onClick={downloadTemplate}>📄 Excel template</button>
            <button type="button" style={btn("secondary", importBusy)} disabled={importBusy} onClick={() => fileRef.current?.click()}
              title="Add lines from an Excel file (Item Code, Quantity)">{importBusy ? "Importing…" : "📤 Import Excel"}</button>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) importExcel(f); }} />
          </div>
        )}

        {/* Lines */}
        <div style={styles.cardPadded}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 800 }}>Items ({lines.length})</span>
            {lines.length > 8 && <input style={{ ...styles.input, flex: "0 1 320px" }} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="🔍 Filter items" />}
            {short.length > 0 && editable && (
              <span style={{ fontSize: "0.78rem", color: "#B45309", background: "#FFFBEB", border: "1px solid #FCD34D", borderRadius: 6, padding: "0.2rem 0.55rem" }}>
                {short.length} item(s) more than available in {h.fromWhs}
              </span>
            )}
          </div>
          {lines.length === 0 ? (
            <div style={{ fontSize: "0.85rem", color: "var(--text-tertiary)", padding: "0.75rem 0" }}>No items yet — search above or import an Excel file.</div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={{ ...styles.table, tableLayout: "fixed", minWidth: 760 }}>
                <colgroup><col style={{ width: 44 }} /><col style={{ width: 130 }} /><col /><col style={{ width: 70 }} /><col style={{ width: 120 }} /><col style={{ width: 120 }} /><col style={{ width: 44 }} /></colgroup>
                <thead>
                  <tr>
                    <th style={th}>#</th><th style={th}>Item Code</th><th style={th}>Item Name</th><th style={th}>UoM</th>
                    <th style={{ ...th, ...right }} title={`OnHand − Committed in ${h.fromWhs || "the From warehouse"}`}>Avail ({h.fromWhs || "From"})</th>
                    <th style={{ ...th, ...right }}>Quantity *</th><th style={th}></th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((l) => {
                    const qty = n(l.quantity);
                    const over = l.available !== null && qty > (l.available ?? 0);
                    return (
                      <tr key={l.key}>
                        <td style={{ ...td, color: "var(--text-tertiary)" }}>{lines.indexOf(l) + 1}</td>
                        <td style={{ ...td, fontFamily: "monospace", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis" }}>{l.itemCode}</td>
                        <td style={{ ...td, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={l.itemName}>{l.itemName}</td>
                        <td style={td}>{l.uom ?? ""}</td>
                        <td style={{ ...td, ...right, color: over && editable ? "#DC2626" : undefined, fontWeight: over && editable ? 700 : undefined }}>{editable ? qtyFmt(l.available) : "—"}</td>
                        <td style={td}>
                          {editable ? (
                            <input style={{ ...input, textAlign: "right", padding: "0.3rem 0.5rem", borderColor: qty <= 0 || over ? "#F87171" : undefined }} inputMode="decimal" value={l.quantity}
                              title={over ? `Only ${qtyFmt(l.available)} available in ${h.fromWhs}` : undefined}
                              onChange={(e) => setLine(l.key, { quantity: groupTyped(e.target.value) })} />
                          ) : <div style={{ ...right, fontWeight: 700 }}>{qtyFmt(qty)}</div>}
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
            <span>Total quantity <b style={{ fontSize: "1rem" }}>{qtyFmt(totalQty)}</b></span>
          </div>
        </div>

        {/* Actions */}
        <div style={{ ...styles.cardPadded, display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
          {!isNew && detail?.can.delete && <button type="button" style={btn("danger", !!busy)} disabled={!!busy} onClick={remove}>Delete</button>}
          {!isNew && detail?.can.cancel && <button type="button" style={btn("secondary", !!busy)} disabled={!!busy} onClick={cancel}>Cancel request</button>}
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
