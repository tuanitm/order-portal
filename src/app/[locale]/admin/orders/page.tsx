"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { NewBadge, NOTIFICATIONS_EVENT } from "../StaffInbox";
import { useLocale } from "next-intl";
import { styles, btn, Badge, LoadingOrEmpty, ORDER_STATUS_LABELS, orderStatusDisplay } from "../adminUi";
import SelfCreateOrderDialog from "./SelfCreateOrderDialog";
import { useStaffBase } from "../layout";
import { VN_TIME_ZONE } from "@/lib/vnTime";
import { useIsMobile } from "@/hooks/useIsMobile";

interface Order {
  id: number;
  order_number: string;
  customer_name: string | null;
  customer_email: string | null;
  sap_card_code: string | null;
  sap_card_name: string | null;
  brand: string | null;
  grand_total: string;
  status: string;
  sap_doc_num: number | null;
  sap_so_number: string | null;
  created_at: string;
  /** SO Approval state of the pushed SO (null = no approval needed). */
  ar_status?: "pending" | "approved" | "rejected" | null;
  /** Unread SO Approval notification for me (approved / rejected / undone …). */
  is_new?: boolean;
  /** Edited in the portal, not yet sent with Update SAP. */
  sap_outdated_at?: string | null;
}


function formatPrice(v: string) {
  return new Intl.NumberFormat("vi-VN").format(Number(v)) + "₫";
}

const inputStyle: React.CSSProperties = {
  padding: "0.375rem 0.75rem",
  borderRadius: "var(--radius-md, 6px)",
  border: "1px solid var(--color-gray-200, #E2E8F0)",
  background: "var(--bg-primary, #fff)",
  color: "var(--text-primary, #0F172A)",
  fontSize: "0.8125rem",
  outline: "none",
  minWidth: "160px",
};

/** Text style for every column of a cancelled order (Orders list). */
const CANCELLED_TEXT = { textDecoration: "line-through", color: "var(--text-tertiary, #94A3B8)" } as const;

export default function AdminOrdersPage() {
  const locale = useLocale();
  // /admin or /sales — this page is shared by both areas.
  const staffBase = useStaffBase();
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState("");
  const [brand, setBrand] = useState("");
  const [customer, setCustomer] = useState("");
  const [docNo, setDocNo] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  // Phones: one card per order instead of the wide table.
  const isMobile = useIsMobile();

  // Debounce text filters so we don't hammer the API on every keystroke
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async (s: string, b: string, c: string, d: string) => {
    setIsLoading(true);
    const p = new URLSearchParams({ limit: "50" });
    if (s) p.set("status", s);
    if (b) p.set("brand", b);
    if (c) p.set("customer", c);
    if (d) p.set("docNo", d);
    const res = await fetch(`/api/admin/orders?${p}`);
    const data = await res.json();
    setOrders(data.orders || []);
    setTotal(data.total || 0);
    setIsLoading(false);
  }, []);

  // Status pill changes fire immediately; text filters are debounced
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      load(status, brand, customer, docNo);
    }, 400);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [status, brand, customer, docNo, load]);

  // A notification just arrived (staff inbox) → refresh the NEW markers.
  useEffect(() => {
    const onNew = () => load(status, brand, customer, docNo);
    window.addEventListener(NOTIFICATIONS_EVENT, onNew);
    return () => window.removeEventListener(NOTIFICATIONS_EVENT, onNew);
  }, [status, brand, customer, docNo, load]);

  const hasFilters = brand || customer || docNo;

  return (
    <div style={styles.page}>
      <div style={styles.container}>
        <div style={styles.header}>
          <div>
            <h1 style={styles.title}>Orders</h1>
            <p style={styles.subtitle}>{total} order{total !== 1 ? "s" : ""}{hasFilters ? " matching filters" : ""}.</p>
          </div>
        </div>

        {/* ── Text filters ─────────────────────────────────────── */}
        <div className="m-stack" style={{ display: "flex", gap: "0.5rem", marginBottom: "0.75rem", flexWrap: "wrap", alignItems: "center" }}>
          <input
            style={inputStyle}
            placeholder="🔍 Brand"
            value={brand}
            onChange={(e) => setBrand(e.target.value)}
          />
          <input
            style={inputStyle}
            placeholder="🔍 Customer (code or name)"
            value={customer}
            onChange={(e) => setCustomer(e.target.value)}
          />
          <input
            style={inputStyle}
            placeholder="🔍 Doc No (portal or SAP)"
            value={docNo}
            onChange={(e) => setDocNo(e.target.value)}
          />
          <button
            onClick={() => setIsCreateOpen(true)}
            title="Create a sales order on behalf of a customer or distributor"
            className="m-tap"
            style={{ ...btn("primary"), padding: "0.375rem 0.875rem" }}
          >
            ＋ Self create
          </button>
          {hasFilters && (
            <button
              onClick={() => { setBrand(""); setCustomer(""); setDocNo(""); }}
              style={{
                padding: "0.375rem 0.75rem", borderRadius: "var(--radius-full)",
                fontSize: "0.75rem", fontWeight: 600, cursor: "pointer",
                background: "transparent", color: "var(--text-secondary, #64748B)",
                border: "1px solid var(--color-gray-200, #E2E8F0)",
              }}
            >
              ✕ Clear
            </button>
          )}
        </div>

        {/* ── Status pills ──────────────────────────────────────── */}
        {/* Phones: one scrollable row of pills instead of several wrapped lines. */}
        <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1rem", flexWrap: isMobile ? "nowrap" : "wrap", overflowX: isMobile ? "auto" : undefined, paddingBottom: isMobile ? "0.25rem" : undefined }}>
          {["", "submitted", "processing", "sap_draft_created", "approved", "ar_approved", "delivered", "completed", "rejected", "cancelled"].map((s) => (
            <button
              key={s || "all"}
              onClick={() => setStatus(s)}
              style={{
                padding: isMobile ? "0.5rem 0.875rem" : "0.375rem 0.875rem", borderRadius: "var(--radius-full)",
                fontSize: "0.75rem", fontWeight: 600, cursor: "pointer", flexShrink: 0, whiteSpace: "nowrap",
                background: status === s ? "var(--color-primary, #2BBCB3)" : "var(--bg-primary, #fff)",
                color: status === s ? "#fff" : "var(--text-secondary, #64748B)",
                border: status === s ? "none" : "1px solid var(--color-gray-200, #E2E8F0)",
              }}
            >
              {s === "ar_approved" ? "AR Approved" : s ? ORDER_STATUS_LABELS[s] || s : "All"}
            </button>
          ))}
        </div>

        {isMobile && !isLoading && orders.length > 0 ? (
          <div className="m-card-list">
            {orders.map((o) => {
              const cancelled = o.status === "cancelled";
              const strike = cancelled ? CANCELLED_TEXT : undefined;
              return (
                <a key={o.id} href={`${staffBase}/orders/${o.id}`} className="m-card">
                  <div className="m-card__row">
                    <span className="m-card__title" style={{ fontFamily: "monospace", ...strike }}>
                      {o.order_number}{o.is_new && <NewBadge title="SO Approval update — open the order to see it" />}
                    </span>
                    <Badge {...orderStatusDisplay(o.status, o.ar_status)} />
                  </div>
                  <div className="m-card__row">
                    <span style={{ fontSize: "0.8125rem", minWidth: 0, overflowWrap: "anywhere", ...strike }}>
                      {o.sap_card_name || o.customer_name || o.customer_email || "—"}
                      {o.sap_card_code && <span className="m-card__muted"> · {o.sap_card_code}</span>}
                    </span>
                    <span className="m-card__value" style={strike}>{formatPrice(o.grand_total)}</span>
                  </div>
                  <div className="m-card__row">
                    <span className="m-card__muted" style={strike}>
                      {o.brand || "—"}
                      {o.sap_so_number && <> · <span style={{ fontFamily: "monospace", fontWeight: 600, color: "var(--text-secondary, #64748B)" }}>{o.sap_so_number}</span></>}
                      {o.sap_outdated_at && <span style={{ marginLeft: 6, fontSize: "0.65rem", fontWeight: 700, color: "#B45309", background: "#FEF3C7", borderRadius: 4, padding: "1px 5px" }}>✎ not in SAP</span>}
                    </span>
                    <span className="m-card__muted" style={{ flexShrink: 0, ...strike }}>
                      {new Date(o.created_at).toLocaleString(undefined, { timeZone: VN_TIME_ZONE, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>
                </a>
              );
            })}
          </div>
        ) : (
        <div style={styles.card}>
          <LoadingOrEmpty isLoading={isLoading} isEmpty={!isLoading && orders.length === 0} emptyLabel="No orders match" />
          {!isLoading && orders.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={styles.table}>
                <thead>
                  <tr>
                    <th style={styles.th}>Brand</th>
                    <th style={styles.th}>Order #</th>
                    <th style={styles.th}>Cust Code</th>
                    <th style={styles.th}>Cust Name</th>
                    <th style={styles.th}>Total</th>
                    <th style={styles.th}>SAP Doc #</th>
                    <th style={styles.th}>SAP SO #</th>
                    <th style={styles.th}>Status</th>
                    <th style={styles.th}>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((o) => {
                    // Cancelled: every text column struck through (the Status badge stays readable).
                    const strike = o.status === "cancelled" ? CANCELLED_TEXT : undefined;
                    return (
                    <tr key={o.id} style={{ cursor: "pointer" }} onClick={() => (window.location.href = `${staffBase}/orders/${o.id}`)}>
                      <td style={{ ...styles.td, fontSize: "0.75rem", fontWeight: 600, ...strike }}>{o.brand || <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}</td>
                      <td style={{
                        ...styles.td, fontFamily: "monospace", fontWeight: 600,
                        ...strike,
                      }}>{o.order_number}{o.is_new && <NewBadge title="SO Approval update — open the order to see it" />}{o.sap_outdated_at && <span title="Edited in the portal — not yet in SAP (Update SAP on the order page)" style={{ marginLeft: 6, fontSize: "0.65rem", fontWeight: 700, color: "#B45309", background: "#FEF3C7", borderRadius: 4, padding: "1px 5px" }}>✎ not in SAP</span>}</td>
                      <td style={{ ...styles.td, ...strike }}>{o.sap_card_code || "—"}</td>
                      <td style={{ ...styles.td, ...strike }}>{o.sap_card_name || o.customer_name || o.customer_email || "—"}</td>
                      <td style={{ ...styles.td, ...strike }}>{formatPrice(o.grand_total)}</td>
                      <td style={{ ...styles.td, fontFamily: "monospace", ...strike }}>{o.sap_doc_num || "—"}</td>
                      <td style={{ ...styles.td, fontFamily: "monospace", fontWeight: 600, color: o.sap_so_number ? undefined : "var(--text-tertiary, #94A3B8)", ...strike }}>
                        {o.sap_so_number || "—"}
                      </td>
                      <td style={styles.td}>
                        <Badge {...orderStatusDisplay(o.status, o.ar_status)} />
                      </td>
                      <td style={{ ...styles.td, fontSize: "0.75rem", color: "var(--text-tertiary, #94A3B8)", ...strike }}>
                        {new Date(o.created_at).toLocaleString(undefined, { timeZone: VN_TIME_ZONE })}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        )}
      </div>

      {isCreateOpen && (
        <SelfCreateOrderDialog
          locale={locale}
          onClose={() => setIsCreateOpen(false)}
          onCreated={() => load(status, brand, customer, docNo)}
        />
      )}
    </div>
  );
}

