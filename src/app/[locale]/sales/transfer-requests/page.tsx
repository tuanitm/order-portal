"use client";

import { fmtNum } from "@/lib/numberFormat";
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { styles, btn, LoadingOrEmpty, Badge } from "../../admin/adminUi";
import { useStaffBase } from "../../admin/layout";
import { dmy } from "../../admin/ar-invoices/arUi";
import { TR_STATUS } from "./trUi";

/**
 * Transfer Request — the salesman's SAP Inventory Transfer Requests entered on
 * the portal (Orders → Transfer Request). Click a row to open it.
 */
interface Row {
  id: number; doc_number: string; status: "draft" | "submitted" | "cancelled"; sap_card_code: string; card_name: string | null;
  doc_date: string; from_whs: string; transit_whs: string | null; to_whs: string; transfer_type: string | null; comments: string | null;
  line_count: number; total_qty: number | null; submitted_at: string | null; sap_doc_num: number | null; sap_doc_no: string | null; last_error: string | null;
}

export default function TransferRequestsPage() {
  const base = useStaffBase();
  const blank = { search: "", status: "all", from: "", to: "" };
  const [f, setF] = useState(blank);
  const [applied, setApplied] = useState(blank);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (q: typeof blank) => {
    setLoading(true);
    setError("");
    try {
      const p = new URLSearchParams();
      if (q.search) p.set("search", q.search);
      if (q.status !== "all") p.set("status", q.status);
      if (q.from) p.set("from", q.from);
      if (q.to) p.set("to", q.to);
      const res = await fetch(`/api/sales/transfer-requests?${p}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to load");
      setRows(json.rows);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(applied); }, [load, applied]);
  const run = (q = f) => { setF(q); setApplied({ ...q }); };

  const td: CSSProperties = { ...styles.td, padding: "0.55rem 0.75rem" };
  const th: CSSProperties = { ...styles.th, padding: "0.6rem 0.75rem" };

  return (
    <div style={styles.page}>
      <div style={{ ...styles.container, maxWidth: 1400 }}>
        <div style={styles.header}>
          <div>
            <h1 style={styles.title}>Transfer Request</h1>
            <p style={styles.subtitle}>SAP Inventory Transfer Requests — move stock from your warehouse to another one (via an in-transit warehouse or direct).</p>
          </div>
          <a href={`${base}/transfer-requests/new`} style={{ ...btn("primary"), textDecoration: "none" }}>+ New Transfer Request</a>
        </div>

        <form onSubmit={(e) => { e.preventDefault(); run(); }}
          style={{ ...styles.cardPadded, display: "flex", flexWrap: "wrap", gap: "0.6rem", alignItems: "center", padding: "0.875rem 1.25rem", marginBottom: "1rem" }}>
          <input style={{ ...styles.input, flex: "1 1 300px" }} placeholder="🔍 No., SAP No., customer, warehouse, item, remarks"
            value={f.search} onChange={(e) => setF({ ...f, search: e.target.value })} />
          <select style={styles.input} value={f.status} onChange={(e) => run({ ...f, status: e.target.value })}>
            <option value="all">All statuses</option>
            {Object.entries(TR_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <input type="date" style={styles.input} value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} title="Request date from" />
          <input type="date" style={styles.input} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} title="Request date to" />
          <button type="submit" style={btn("primary", loading)} disabled={loading}>Search</button>
          <button type="button" style={btn("secondary")} onClick={() => run(blank)}>Clear</button>
        </form>

        {error && <div style={{ ...styles.cardPadded, color: "#B91C1C" }}>{error}</div>}

        <div style={styles.card}>
          <LoadingOrEmpty isLoading={loading} isEmpty={!loading && rows.length === 0} emptyLabel="No Transfer Requests yet" />
          {!loading && rows.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={styles.table}>
                <thead>
                  <tr>{["No.", "Date", "Customer", "From → Receiving", "Type", "Lines", "Qty", "Remarks", "Status"].map((h) =>
                    <th key={h} style={{ ...th, textAlign: h === "Lines" || h === "Qty" ? "right" : "left" }}>{h}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const st = TR_STATUS[r.status] ?? TR_STATUS.draft;
                    return (
                      <tr key={r.id} onClick={() => { window.location.href = `${base}/transfer-requests/${r.id}`; }} style={{ cursor: "pointer" }}>
                        <td style={{ ...td, fontWeight: 700, whiteSpace: "nowrap" }}>
                          {r.doc_number}
                          {r.sap_doc_num ? <div style={{ fontSize: "0.72rem", fontWeight: 500, color: "var(--text-secondary, #64748B)" }}>SAP DocNum {r.sap_doc_num}</div> : null}
                        </td>
                        <td style={{ ...td, whiteSpace: "nowrap" }}>{dmy(r.doc_date)}</td>
                        <td style={td}><div style={{ fontWeight: 600 }}>{r.sap_card_code}</div><div style={{ fontSize: "0.75rem", color: "var(--text-secondary, #64748B)" }}>{r.card_name}</div></td>
                        <td style={{ ...td, whiteSpace: "nowrap", fontFamily: "monospace" }}>
                          {r.from_whs} → {r.transit_whs ? <span style={{ color: "var(--text-secondary, #64748B)" }}>{r.transit_whs} → </span> : null}{r.to_whs}
                        </td>
                        <td style={td}>{r.transfer_type ?? "—"}</td>
                        <td style={{ ...td, textAlign: "right" }}>{r.line_count}</td>
                        <td style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtNum(r.total_qty ?? 0)}</td>
                        <td style={{ ...td, maxWidth: 280, fontSize: "0.78rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.comments}</td>
                        <td style={td}>
                          <Badge label={st.label} tone={st.tone} title={st.hint} />
                          {r.status === "draft" && r.last_error ? <div style={{ fontSize: "0.7rem", color: "#B45309", marginTop: 2 }}>SAP error — open it</div> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
