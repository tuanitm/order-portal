"use client";

import { useCallback, useEffect, useState, type CSSProperties } from "react";
import { styles, btn, LoadingOrEmpty, Badge } from "../adminUi";
import { useStaffBase } from "../layout";
import { money, dmy } from "../ar-invoices/arUi";
import { RR_STATUS } from "./rrUi";

/**
 * Return Request — return requests entered on the portal (System Admin,
 * Accountant, Admin): lines typed in or pulled from posted SAP AR Invoices.
 * Click a row to open it.
 */
interface Row {
  id: number; doc_number: string; status: "draft" | "submitted" | "cancelled"; sap_card_code: string; card_name: string | null; return_type: string; brand_code: string | null;
  doc_date: string; reason: string | null; comments: string | null; doc_total: number; line_count: number; invoices: string | null;
  created_by_label: string | null; submitted_at: string | null; sap_doc_num: number | null; sap_doc_no: string | null; source?: string; sap_status?: string | null;
}

export default function ReturnRequestsPage() {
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
      const res = await fetch(`/api/admin/return-requests?${p}`);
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
            <h1 style={styles.title}>Return Request</h1>
            <p style={styles.subtitle}>Customer returns — lines typed in or pulled from posted AR Invoices (AR. No, NumAtCard, or Series + NumAtCard).</p>
          </div>
          <a href={`${base}/return-requests/new`} style={{ ...btn("primary"), textDecoration: "none" }}>+ New Return Request</a>
        </div>

        <form onSubmit={(e) => { e.preventDefault(); run(); }}
          style={{ ...styles.cardPadded, display: "flex", flexWrap: "wrap", gap: "0.6rem", alignItems: "center", padding: "0.875rem 1.25rem", marginBottom: "1rem" }}>
          <input style={{ ...styles.input, flex: "1 1 300px" }} placeholder="🔍 No., customer, item, AR. No, NumAtCard, reason"
            value={f.search} onChange={(e) => setF({ ...f, search: e.target.value })} />
          <select style={styles.input} value={f.status} onChange={(e) => run({ ...f, status: e.target.value })}>
            <option value="all">All statuses</option>
            {Object.entries(RR_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <input type="date" style={styles.input} value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} title="Request date from" />
          <input type="date" style={styles.input} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} title="Request date to" />
          <button type="submit" style={btn("primary", loading)} disabled={loading}>Search</button>
          <button type="button" style={btn("secondary")} onClick={() => run(blank)}>Clear</button>
        </form>

        {error && <div style={{ ...styles.cardPadded, color: "#B91C1C" }}>{error}</div>}

        <div style={styles.card}>
          <LoadingOrEmpty isLoading={loading} isEmpty={!loading && rows.length === 0} emptyLabel="No Return Requests yet" />
          {!loading && rows.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={styles.table}>
                <thead>
                  <tr>{["No.", "Type", "Brand", "Date", "Customer", "AR Invoices", "Lines", "Reason / Remarks", "Total (incl. VAT)", "Status", "Created by"].map((h) =>
                    <th key={h} style={{ ...th, textAlign: h.startsWith("Total") || h === "Lines" ? "right" : "left" }}>{h}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((r) => {
                    const st = RR_STATUS[r.status] ?? RR_STATUS.draft;
                    return (
                      <tr key={r.id} onClick={() => { window.location.href = `${base}/return-requests/${r.id}`; }} style={{ cursor: "pointer" }}>
                        <td style={{ ...td, fontWeight: 700, whiteSpace: "nowrap" }}>
                          {r.doc_number}
                          {r.sap_doc_num ? <div style={{ fontSize: "0.72rem", fontWeight: 500, color: "var(--text-secondary, #64748B)" }}>SAP DocNum {r.sap_doc_num}{r.source === "sap" ? " · entered in SAP" : ""}{r.sap_status === "C" ? " · closed" : ""}</div> : null}
                        </td>
                        <td style={{ ...td, whiteSpace: "nowrap" }} title={r.return_type === "402" ? "Giảm giá hàng bán" : "Trả lại hàng bán"}>{r.return_type}</td>
                        <td style={{ ...td, whiteSpace: "nowrap" }}>{r.brand_code ?? "—"}</td>
                        <td style={{ ...td, whiteSpace: "nowrap" }}>{dmy(r.doc_date)}</td>
                        <td style={td}><div style={{ fontWeight: 600 }}>{r.sap_card_code}</div><div style={{ fontSize: "0.75rem", color: "var(--text-secondary, #64748B)" }}>{r.card_name}</div></td>
                        <td style={{ ...td, fontSize: "0.75rem", maxWidth: 220 }}>{r.invoices ?? <span style={{ color: "var(--text-tertiary)" }}>typed in</span>}</td>
                        <td style={{ ...td, textAlign: "right" }}>{r.line_count}</td>
                        <td style={{ ...td, maxWidth: 300 }}>
                          {r.reason && <div style={{ fontWeight: 600 }}>{r.reason}</div>}
                          <div style={{ fontSize: "0.75rem", color: "var(--text-secondary, #64748B)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.comments}</div>
                        </td>
                        <td style={{ ...td, textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{money(r.doc_total)}</td>
                        <td style={td}><Badge label={st.label} tone={st.tone} title={st.hint} /></td>
                        <td style={{ ...td, fontSize: "0.75rem" }}>{r.created_by_label}</td>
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
