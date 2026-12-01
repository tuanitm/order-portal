"use client";

import { useState } from "react";
import { btn } from "../adminUi";

type ExportFormat = "pdf" | "xlsx";

const OPTIONS: { key: ExportFormat; label: string; hint: string }[] = [
  { key: "pdf", label: "Sales Order — PDF (.pdf)", hint: "Opens in a new tab, ready to print" },
  { key: "xlsx", label: "Sales Order — Excel (.xlsx)", hint: "Downloads the file" },
];

/**
 * "Export" on the order detail page (Admin and Sales portal): pick the file
 * type, then the order is exported in the SAP Sales Order layout SAL_SO01
 * (GET /api/admin/orders/[id]/export?format=pdf|xlsx).
 */
export default function ExportOrderDialog({ orderId, onClose }: { orderId: number; onClose: () => void }) {
  const [format, setFormat] = useState<ExportFormat>("pdf");

  const run = () => {
    const url = `/api/admin/orders/${orderId}/export?format=${format}`;
    if (format === "pdf") window.open(url, "_blank", "noopener");
    else window.location.href = url;
    onClose();
  };

  return (
    <div
      role="dialog" aria-modal="true" aria-label="Export"
      style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: "1rem" }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}
    >
      <div style={{ background: "var(--bg-primary, #fff)", borderRadius: 12, padding: "1.25rem 1.5rem", width: "100%", maxWidth: 420, boxShadow: "0 20px 50px rgba(0,0,0,0.25)" }}>
        <h2 style={{ fontSize: "1.125rem", fontWeight: 800, margin: "0 0 0.25rem" }}>Export</h2>
        <p style={{ margin: "0 0 0.75rem", fontSize: "0.8125rem", color: "var(--text-secondary, #64748B)" }}>
          Choose the file type. The order is printed in the SAP Sales Order layout (SAL_SO01).
        </p>
        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
          {OPTIONS.map((o) => (
            <label key={o.key} style={{
              display: "flex", alignItems: "center", gap: "0.625rem", padding: "0.625rem 0.75rem", cursor: "pointer",
              border: `1px solid ${format === o.key ? "var(--color-primary, #2BBCB3)" : "var(--color-gray-200, #E2E8F0)"}`,
              background: format === o.key ? "rgba(43,188,179,0.08)" : "transparent", borderRadius: 8,
            }}>
              <input type="radio" name="export-format" checked={format === o.key} onChange={() => setFormat(o.key)} autoFocus={format === o.key} />
              <span>
                <span style={{ display: "block", fontSize: "0.875rem", fontWeight: format === o.key ? 700 : 500 }}>{o.label}</span>
                <span style={{ display: "block", fontSize: "0.75rem", color: "var(--text-tertiary, #94A3B8)" }}>{o.hint}</span>
              </span>
            </label>
          ))}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem", marginTop: "1rem" }}>
          <button type="button" onClick={onClose} style={btn("secondary")}>Cancel</button>
          <button type="button" onClick={run} style={btn("primary")}>Export</button>
        </div>
      </div>
    </div>
  );
}
