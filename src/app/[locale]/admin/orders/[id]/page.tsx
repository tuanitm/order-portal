"use client";

import { useState, useEffect, useCallback, useRef, Fragment } from "react";
import { useParams } from "next/navigation";
import { styles, btn, Badge, BackLink, SyncButton, ORDER_STATUS_LABELS, orderStatusDisplay } from "../../adminUi";
import SelfCreateOrderDialog, { type DuplicateSource } from "../SelfCreateOrderDialog";
import { useStaffBase, useAdminSession } from "../../layout";
import EditOrderDialog from "../EditOrderDialog";
import ExportOrderDialog from "../ExportOrderDialog";
import { useFloatingScroll, useColumnWidths } from "../../tableTools";
import { VN_TIME_ZONE } from "@/lib/vnTime";
import { useIsMobile } from "@/hooks/useIsMobile";
import { isFocReason } from "@/lib/focReasonCodes";

// 'cancelled' is excluded from the dropdown — it's set exclusively via the
// dedicated "Cancel Order" button below, which also removes the SAP Draft
// if one was already pushed (see POST .../cancel). It stays in
// ORDER_STATUS_LABELS / orderStatusDisplay so an already-cancelled order still
// displays correctly.
const STATUSES = ["draft", "submitted", "processing", "sap_draft_created", "approved", "delivered", "rejected", "completed"];
const TERMINAL_STATUSES = ["cancelled", "completed", "rejected"];
/** No Edit order / Update SAP (see NON_EDITABLE_STATUSES in lib/orderSapUpdate.ts). */
const EDIT_LOCKED_STATUSES = ["cancelled", "completed", "rejected", "delivered"];
/**
 * Full Order Edit (header + add / remove / change SKUs; lib/orderEdit.ts) — Submitted, SAP Draft Created,
 * Adm Confirmed (and Draft / Processing); never once AR Approved. An order already in SAP is then sent with Update SAP.
 */
const FULL_EDIT_STATUSES = ["draft", "submitted", "processing", "sap_draft_created", "approved"];

interface OrderDetail {
  /** 'sap' = entered in the SAP client and copied in (lib/sapOrderImport). */
  source?: "portal" | "sap";
  /** Set for a SAP-entered SO that went to SAP's Approval Status Report — edit it in SAP only. */
  sap_edit_lock?: string | null;
  id: number; order_number: string; customer_name: string | null; customer_email: string | null;
  delivery_address: string | null; contact_phone: string | null; contact_email?: string | null; subtotal: string; discount_total: string;
  grand_total: string; remark: string | null; status: string; sap_doc_entry: number | null;
  /** "Invoice notes" → SAP U_InvNotes (absent before scripts/migrate_order_inv_remark.mjs). */
  inv_remark?: string | null;
  /** FOC order: every line free (orders.is_foc; absent before scripts/migrate_order_foc.mjs). */
  is_foc?: number | null;
  /** "Reference" → SAP U_NumAtCard (absent before scripts/migrate_ref_no.mjs). */
  ref_no?: string | null;
  sap_doc_num: number | null; sap_so_number: string | null; created_at: string;
  /** SO date chosen at "create order" (YYYY-MM-DD) → SAP DocDate; null = the push date. */
  doc_date?: string | null;
  sap_card_code: string | null; sap_card_name: string | null;
  warehouse_code: string | null;
  /** Set on orders an admin created with "Self create" (see schema.sql). */
  created_by_admin_id: number | null; created_by_admin_email: string | null;
  bill_to_code: string | null; billing_address: string | null; ship_to_code: string | null;
  supervisor_code: string | null; supervisor_name: string | null;
  /** SO Approval (Accountant) state — drives the single status badge. */
  ar_status: "pending" | "approved" | "rejected" | null;
  /** Edit order / Update SAP: set while portal edits are not yet in SAP. */
  sap_outdated_at: string | null; sap_updated_at: string | null; sap_updated_by_email: string | null;
  edited_at: string | null; edited_by_email: string | null;
}
interface OrderLine {
  id: number; sap_item_code: string; item_name: string; quantity: number; uom: string;
  base_unit_price: string; unit_price: string; discount_percent: string; line_total: string;
  confirm_qty: number; customer_confirm_status: "pending" | "accepted" | "rejected";
  brand_code: string | null; brand_name: string | null;
  avail_qty: number | null;
  // Already returned by GET /api/admin/orders/[id] (SELECT ol.*) — just not
  // typed/rendered here until now. is_gift_line/source_line_id/promo_buy_qty/
  // promo_give_qty existed before; remark/period_disc_pct/contract_disc_pct/
  // promo_disc_pct are new columns (Excel Import + discount-breakdown work).
  is_gift_line: number;
  source_line_id: number | null;
  promo_buy_qty: number | null;
  promo_give_qty: number | null;
  remark: string | null;
  period_disc_pct: string | null;
  contract_disc_pct: string | null;
  promo_disc_pct: string | null;
  // Which specific promotion PROGRAM the customer chose on the product
  // card (Business Brand/Promotion Program control) — see order_lines.
  // promotion_code/giveaway_promotion_code in schema.sql.
  promotion_code: string | null;
  promotion_name: string | null;
  giveaway_promotion_code: string | null;
  giveaway_promotion_name: string | null;
  /** SAP VAT group of the item (e.g. S08) and its rate in % — null when unknown. */
  vat_group: string | null;
  vat_rate: number | null;
  /** SAP line Reason (U_Reason) + its name; FOC value (U_FOCPrice / U_FOCLineTotal) — see lib/orderReasons.ts. */
  reason_code?: string | null;
  reason_name?: string | null;
  foc_price?: string | null;
  foc_line_total?: string | null;
}

const isFocLine = (l: { reason_code?: string | null }) => isFocReason(l.reason_code);
/** A FOC line's U_FOCLineTotal for its Cfm Qty — same rule as the SAP push (lib/orderReasons.ts focLineTotalFor). */
function focTotalOf(l: OrderLine): number {
  if (l.foc_line_total != null && Number(l.confirm_qty) === Number(l.quantity)) return Math.round(Number(l.foc_line_total));
  return Math.round(Number(l.foc_price ?? 0) * Number(l.confirm_qty));
}

/** VAT on a line: Line Total (before tax) x rate, rounded to whole VND — same rule as the storefront order page. */
function lineVat(l: { line_total: string; vat_rate: number | null }): number | null {
  return l.vat_rate === null ? null : Math.round((Number(l.line_total) * l.vat_rate) / 100);
}
interface Warehouse {
  code: string;
  name: string | null;
}
interface OrderMessage {
  id: number;
  sender_type: "admin" | "customer";
  sender_name: string | null;
  message: string;
  created_at: string;
}

function formatPrice(v: string) {
  return new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(Number(v)) + "₫";
}

/** Format a discount % value to exactly 4 decimal places.
 *  e.g. 20.0003 → "20.0003%",  50.2345 → "50.2345%",  10 → "10.0000%" */
function formatDisc(v: string | null | undefined): string | null {
  const n = Number(v);
  if (!v || isNaN(n) || n <= 0) return null;
  return n.toFixed(4) + "%";
}

function formatQty(v: number) {
  return new Intl.NumberFormat("vi-VN").format(v);
}

/**
 * The order-review message thread with the customer (not enough stock, qty
 * over available, shelf-life gate, ...) — see order_messages in schema.sql.
 * Posting here also emails the customer (see the POST route).
 */
function MessagesThread({ orderId }: { orderId: number }) {
  const [messages, setMessages] = useState<OrderMessage[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const res = await fetch(`/api/admin/orders/${orderId}/messages`);
    if (!res.ok) return;
    const data = await res.json();
    setMessages(data.messages || []);
    setIsLoading(false);
  }, [orderId]);

  useEffect(() => {
    load();
  }, [load]);

  const send = async () => {
    const message = draft.trim();
    if (!message) return;
    setIsSending(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send message");
      setDraft("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      setIsSending(false);
    }
  };

  return (
    <div style={styles.cardPadded}>
      <h2 style={{ fontSize: "1.125rem", fontWeight: 700, marginBottom: "1rem" }}>Messages</h2>
      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", maxHeight: "320px", overflowY: "auto", marginBottom: "1rem" }}>
        {isLoading && <div style={{ fontSize: "0.8125rem", color: "var(--text-tertiary, #94A3B8)" }}>Loading...</div>}
        {!isLoading && messages.length === 0 && (
          <div style={{ fontSize: "0.8125rem", color: "var(--text-tertiary, #94A3B8)" }}>No messages yet.</div>
        )}
        {messages.map((m) => (
          <div
            key={m.id}
            style={{
              alignSelf: m.sender_type === "admin" ? "flex-end" : "flex-start",
              maxWidth: "75%",
              padding: "0.5rem 0.75rem",
              borderRadius: "var(--radius-lg, 8px)",
              background: m.sender_type === "admin" ? "var(--color-primary, #2BBCB3)" : "var(--bg-secondary, #F8FAFC)",
              color: m.sender_type === "admin" ? "#fff" : "var(--text-primary, #0F172A)",
            }}
          >
            <div style={{ fontSize: "0.7rem", fontWeight: 600, opacity: 0.8, marginBottom: "0.1875rem" }}>
              {m.sender_type === "admin" ? `Admin${m.sender_name ? ` (${m.sender_name})` : ""}` : m.sender_name || "Customer"}
              {" — "}
              {new Date(m.created_at).toLocaleString(undefined, { timeZone: VN_TIME_ZONE })}
            </div>
            <div style={{ fontSize: "0.8125rem", whiteSpace: "pre-wrap" }}>{m.message}</div>
          </div>
        ))}
      </div>
      {error && <div style={{ color: "#991B1B", fontSize: "0.8125rem", marginBottom: "0.5rem" }}>{error}</div>}
      <div style={{ display: "flex", gap: "0.5rem" }}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Message the customer — e.g. insufficient stock, qty adjusted, shelf-life gate..."
          rows={2}
          style={{ ...styles.input, flex: 1, resize: "vertical" }}
        />
        <button onClick={send} disabled={isSending || !draft.trim()} style={btn("primary", isSending || !draft.trim())}>
          {isSending ? "Sending..." : "Send"}
        </button>
      </div>
    </div>
  );
}

/**
 * Typeable Confirm Qty box — defaults to the line's ordered Qty, editable
 * by the admin down to 0 (never above Qty — see the PATCH route) when live
 * stock or the shelf-life gate shows less than what was ordered. Commits on
 * blur/Enter same as before, AND auto-commits (debounced) on every change —
 * including a mouse click on the native number input's up/down spinner
 * arrows, which fires onChange without blurring the field — so a linked
 * free-item line's quantity (see saveConfirmQty's giftAdjustment patch)
 * updates right away instead of waiting for the admin to click elsewhere.
 */
function ConfirmQtyInput({ line, onSave }: { line: OrderLine; onSave: (lineId: number, qty: number) => Promise<void> }) {
  const [draft, setDraft] = useState(String(line.confirm_qty));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Shown with thousand separators (same as the Qty column) except while being edited.
  const [focused, setFocused] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPendingCommit = () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  };

  useEffect(() => {
    setDraft(String(line.confirm_qty));
    clearPendingCommit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [line.confirm_qty]);

  useEffect(() => () => clearPendingCommit(), []);

  const commit = async (value: string) => {
    setError("");
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      setDraft(String(line.confirm_qty));
      return;
    }
    if (parsed === line.confirm_qty) {
      setDraft(String(parsed));
      return;
    }
    setSaving(true);
    try {
      await onSave(line.id, parsed);
      setDraft(String(parsed));
    } catch (err) {
      setDraft(String(line.confirm_qty)); // revert — the save didn't actually go through
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const commitNow = () => {
    clearPendingCommit();
    commit(draft);
  };

  const handleChange = (raw: string) => {
    const value = raw.replace(/\D/g, ""); // digits only — the box is text, not type=number
    setDraft(value);
    // Debounced so typing several digits from scratch doesn't fire one
    // PATCH per keystroke; a spinner click or arrow key almost always
    // pauses right after, so it still commits within a fraction of a
    // second — blur/Enter below commit immediately on top of this.
    clearPendingCommit();
    debounceRef.current = setTimeout(() => commit(value), 350);
  };

  return (
    <div>
      <input
        type="text"
        inputMode="numeric"
        disabled={saving}
        value={focused || draft === "" || !/^\d+$/.test(draft) ? draft : formatQty(Number(draft))}
        onChange={(e) => handleChange(e.target.value)}
        onFocus={(e) => { setFocused(true); requestAnimationFrame(() => e.target.select()); }}
        onBlur={() => { setFocused(false); commitNow(); }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitNow();
            e.currentTarget.blur();
          }
          // Arrow keys step by 1, like the number spinner this replaced.
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            const next = Math.max(0, (parseInt(draft, 10) || 0) + (e.key === "ArrowUp" ? 1 : -1));
            handleChange(String(next));
          }
        }}
        style={{ ...styles.input, width: "80px", padding: "0.25rem 0.5rem", textAlign: "right" }}
      />
      {error && <div style={{ fontSize: "0.7rem", color: "#DC2626", marginTop: "0.25rem" }}>{error}</div>}
    </div>
  );
}

// Order lines table — column order and starting widths (px); the user can drag each header edge (remembered in this browser).
const LINE_COLS = ["Item Code", "Item Name", "Avail Qty", "Qty", "Cfm Qty", "Uom", "Base Price", "STD Disc %", "CT Disc %", "PM Disc %", "Unit Price", "Line Total", "VAT", "Reason", "FOC Price", "FOC Total"] as const;
const LINE_COL_WIDTH: Record<string, number> = {
  "Item Code": 120, "Item Name": 320, "Avail Qty": 90, "Qty": 80, "Cfm Qty": 130, "Uom": 70, "Base Price": 110,
  "STD Disc %": 85, "CT Disc %": 85, "PM Disc %": 85, "Unit Price": 110, "Line Total": 120, "VAT": 140,
  "Reason": 170, "FOC Price": 110, "FOC Total": 120,
};

export default function AdminOrderDetailPage() {
  const linesScroll = useFloatingScroll();
  // Phones: lines as cards, the main actions pinned to the bottom of the screen.
  const isMobile = useIsMobile();
  const lineCols = useColumnWidths((c) => LINE_COL_WIDTH[c] ?? 100, "imv.orderLines.colWidths");
  const params = useParams<{ id: string; locale: string }>();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  /** SAP SO total vs this order's (null = not in SAP / couldn't check). */
  const [sapTotal, setSapTotal] = useState<{ portal: number; sap: number; diff: number; matches: boolean; message: string | null } | null>(null);
  const [lines, setLines] = useState<OrderLine[]>([]);
  // Reason / FOC Price / FOC Total columns only on a FOC order or when a line has a reason (Settings → FOC customers).
  const hasReasons = lines.some((l) => !!l.reason_code) || !!order?.is_foc;
  // FOC order (the "FOC" tick, or a line has a Reason): Reason / FOC Price / FOC Total instead of Cfm Qty and the STD / CT / PM Disc % columns.
  const FOC_HIDDEN: readonly string[] = ["Cfm Qty", "STD Disc %", "CT Disc %", "PM Disc %"];
  const shownCols = hasReasons
    ? LINE_COLS.filter((c) => !FOC_HIDDEN.includes(c))
    : LINE_COLS.filter((c) => c !== "Reason" && c !== "FOC Price" && c !== "FOC Total");
  const [isSaving, setIsSaving] = useState(false);
  const [duplicateFrom, setDuplicateFrom] = useState<DuplicateSource | null>(null);
  const [fullEditFrom, setFullEditFrom] = useState<DuplicateSource | null>(null);
  const staffBase = useStaffBase();
  const me = useAdminSession();
  const [editOpen, setEditOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  // Warehouse stock check — "Warehouse Visibility" dropdown (the warehouses
  // THIS order's customer can see) plus a live (uncached) per-item Avail
  // Qty fetched from SAP for the selected warehouse, gated by this
  // customer's customer_require_shelflife rules. Separate from order/lines
  // loading since it depends on the customer resolved from the order and
  // can be re-run on its own (warehouse change / "Get Stock").
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [selectedWarehouse, setSelectedWarehouse] = useState("");
  const [availByItem, setAvailByItem] = useState<Record<string, number>>({});
  const [isLoadingStock, setIsLoadingStock] = useState(false);
  const [stockError, setStockError] = useState("");

  const [loadError, setLoadError] = useState("");
  const isPushedToSap = !!(order?.sap_doc_entry || order?.sap_doc_num);

  const loadStock = useCallback(async (warehouseCode: string) => {
    if (!warehouseCode) return;
    setIsLoadingStock(true);
    setStockError("");
    try {
      const res = await fetch(`/api/admin/orders/${params.id}/stock?warehouseCode=${encodeURIComponent(warehouseCode)}`);
      // The server can fail before it ever writes a JSON body (e.g. a SAP
      // timeout) — read as text first so a non-OK response never crashes
      // this with "Unexpected end of JSON input" instead of a real message.
      const text = await res.text();
      const data = text ? JSON.parse(text) : {};
      if (!res.ok) throw new Error(data.error || `Failed to fetch stock (${res.status})`);
      const map: Record<string, number> = {};
      for (const it of data.items || []) map[it.sapItemCode] = it.availableQty;
      setAvailByItem(map);
    } catch (err) {
      setStockError(err instanceof Error ? err.message : "Failed to fetch stock");
    } finally {
      setIsLoadingStock(false);
    }
  }, [params.id]);

  const load = useCallback(async () => {
    setLoadError("");
    const res = await fetch(`/api/admin/orders/${params.id}`);
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      setLoadError(errData.error || `Order not found or access denied (${res.status})`);
      return;
    }
    const data = await res.json();
    const loadedOrder: OrderDetail = data.order;
    const loadedLines: OrderLine[] = data.lines || [];
    setOrder(loadedOrder);
    setLines(loadedLines);
    setSapTotal(data.sapTotal ?? null);

    // Load visible warehouses for customer
    let whList: Warehouse[] = [];
    try {
      const whRes = await fetch(`/api/admin/orders/${params.id}/warehouses`);
      if (whRes.ok) {
        const whData = await whRes.json();
        whList = whData.warehouses || [];
        setWarehouses(whList);
      }
    } catch {
      // ignore warehouse fetch errors
    }

    const isPushed = !!(loadedOrder?.sap_doc_entry || loadedOrder?.sap_doc_num);
    const chosenWh = loadedOrder?.warehouse_code || (whList.length > 0 ? whList[0].code : "");
    if (chosenWh) {
      setSelectedWarehouse(chosenWh);
    }

    if (isPushed) {
      // Order already pushed to SAP: restore saved avail_qty from lines, do NOT fetch live SAP stock
      const map: Record<string, number> = {};
      for (const l of loadedLines) {
        if (l.avail_qty !== null && l.avail_qty !== undefined) {
          map[l.sap_item_code] = l.avail_qty;
        }
      }
      setAvailByItem(map);
    } else if (chosenWh) {
      // Order not pushed to SAP: fetch live inventory available from SAP
      loadStock(chosenWh);
    }
  }, [params.id, loadStock]);

  useEffect(() => {
    load();
  }, [load]);

  const saveConfirmQty = async (lineId: number, confirmQty: number) => {
    const res = await fetch(`/api/admin/orders/${params.id}/lines/${lineId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmQty }),
    });
    const text = await res.text();
    const data: {
      error?: string;
      giftAdjustments?: { lineId: number; sapItemCode: string; from: number; to: number }[];
      totals?: { subtotal: number; discountTotal: number; grandTotal: number; lines: { id: number; lineTotal: number }[] };
    } = text ? JSON.parse(text) : {};
    if (!res.ok) throw new Error(data.error || `Failed to save Confirm Qty (${res.status})`);
    // Patch local state directly from THIS response instead of reloading
    // the whole order — the server already computed both this line's own
    // new confirm_qty AND, if this is the "buy" side of a buy-X-get-Y
    // promo, its linked gift line's recalculated confirm_qty
    // (giftAdjustment.to, from recalculateLinkedGiftQty) — so the free
    // item row updates in the same render, with no extra round trip.
    setLines((prev) =>
      prev.map((l): OrderLine => {
        if (l.id === lineId) {
          return { ...l, confirm_qty: confirmQty, customer_confirm_status: confirmQty === l.quantity ? "accepted" : "pending" };
        }
        const gift = data.giftAdjustments?.find((g) => g.lineId === l.id);
        if (gift) {
          const to = gift.to;
          return { ...l, confirm_qty: to, customer_confirm_status: to === l.quantity ? "accepted" : "pending" };
        }
        return l;
      }).map((l) => {
        // Line Total follows Cfm Qty (server recalculated — see recalculateOrderTotals).
        const t = data.totals?.lines.find((x) => x.id === l.id);
        return t ? { ...l, line_total: String(t.lineTotal) } : l;
      })
    );
    if (data.totals) {
      const { subtotal, discountTotal, grandTotal } = data.totals;
      setOrder((o) => (o ? { ...o, subtotal: String(subtotal), discount_total: String(discountTotal), grand_total: String(grandTotal) } : o));
    }
  };

  const updateStatus = async (status: string) => {
    setIsSaving(true);
    await fetch(`/api/admin/orders/${params.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    await load();
    setIsSaving(false);
  };

  const cancelOrder = async () => {
    if (!order) return;
    const isSo = order.status === "approved" || !!order.sap_so_number;
    const warning = !order.sap_doc_entry
      ? "Are you sure you want to cancel this order?"
      : isSo
        ? `This order is already SAP Sales Order ${order.sap_so_number ?? `#${order.sap_doc_num}`} (Adm Confirmed).\n\nCancelling will CANCEL that Sales Order in SAP too (its reserved stock is released), then cancel the order here. This can't be undone. Continue?`
        : `This order was already pushed to SAP as Doc #${order.sap_doc_num}. Cancelling will also DELETE that Draft Sales Order in SAP. Continue?`;
    if (!confirm(warning)) return;
    setIsSaving(true);
    try {
      const res = await fetch(`/api/admin/orders/${params.id}/cancel`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error([data.error, data.message].filter(Boolean).join(" — "));
      await load();
    } catch (err) {
      alert(err instanceof Error ? err.message : "Failed to cancel order");
    } finally {
      setIsSaving(false);
    }
  };

  if (loadError) {
    return (
      <div style={styles.page}>
        <div style={styles.container}>
          <div style={{ ...styles.card, padding: "2rem" }}>
            <div style={{ color: "#DC2626", fontWeight: 600, marginBottom: "1rem" }}>{loadError}</div>
            <BackLink href={`${staffBase}/orders`} label="Back to Orders" />
          </div>
        </div>
      </div>
    );
  }

  if (!order) {
    return <div style={styles.page}><div style={styles.container}>Loading...</div></div>;
  }

  // Full edit (every staff role, Sales too) until the order is AR Approved — before SAP, and after
  // Adm Confirmed with Update SAP while the SAP document is still open. AR Approved = locked.
  const arApproved = order.ar_status === "approved";
  const canFullEdit = !!me && !arApproved && FULL_EDIT_STATUSES.includes(order.status);
  const canUpdateSap = !!me && !arApproved && !EDIT_LOCKED_STATUSES.includes(order.status);
  /** Cancel an order that is already a SAP Sales Order (cancels it in SAP too) — not Sales (server: canEditOrders). */
  const canCancelSo = !!me && me.kind !== "sales";
  // The older header / quantity edit stays only for an in-SAP order whose status isn't one of the full-edit ones.
  const canEdit = !canFullEdit && canUpdateSap;
  const fmtTime = (v: string | null) => (v ? new Date(v).toLocaleString("vi-VN", { timeZone: VN_TIME_ZONE }) : "");

  /** Alerts for the result of a push or an Update SAP (approval, stock caps, rejected lines). */
  const showSapResult = (data: Record<string, unknown>) => {
    if (data.dataStatusWarning) alert(String(data.dataStatusWarning));
    if (data.totalMismatch) alert(`⚠ ${String(data.totalMismatch)}`);
    // An approval template applies — the SO stays I until the stage approves.
    const appr = data.sapApproval as { requestNo: number | null; template: string | null; waitingFor: string[]; portal?: boolean } | null;
    if (appr) {
      alert(`Credit approval required${appr.template ? ` (SAP template ${appr.template})` : ""}${appr.requestNo ? ` — SAP request #${appr.requestNo}` : ""}.\n` +
        `The Sales Order stays U_DataStatus = I until approved in SO Approval by: ${appr.waitingFor.join(", ") || "the stage authorizers"}.`);
    }
    // The server re-checks live stock right before sending and caps any line
    // that no longer has enough — flag it clearly.
    const adjustments = (data.adjustments as { sapItemCode: string; from: number; to: number }[]) || [];
    if (adjustments.length > 0) {
      alert(
        "Confirm Qty was reduced due to insufficient live stock:\n" +
        adjustments.map((a) => `${a.sapItemCode}: ${a.from} → ${a.to}`).join("\n")
      );
    }
    // Lines the customer Rejected are never sent to SAP — flag what got left out.
    const rejectedItems = (data.rejectedItems as string[]) || [];
    if (rejectedItems.length > 0) {
      alert("These items were rejected by the customer and were NOT included in SAP:\n" + rejectedItems.join(", "));
    }
    if (data.updated) {
      alert(`SAP ${data.target === "draft" ? "Draft" : "Sales Order"} ${String(data.sapDocNum ?? "")} updated (as SAP user ${String(data.pushedAsSapUser ?? "")}).`);
    }
  };


  // "Duplicate": open the Self create dialog pre-filled with this order —
  // header and items (ordered quantity, chosen promotion / gift programs);
  // gift lines are rebuilt there, prices are today's.
  const sourceOf = (forEdit: boolean): DuplicateSource | null => {
    if (!order) return null;
    if (!order.sap_card_code) {
      alert(`This order has no SAP customer code, so it can't be ${forEdit ? "edited" : "duplicated"}.`);
      return null;
    }
    return {
      orderNumber: order.order_number,
      customerCode: order.sap_card_code,
      billTo: order.bill_to_code,
      shipTo: order.ship_to_code,
      warehouse: order.warehouse_code,
      supervisor: order.supervisor_code,
      remark: order.remark,
      invRemark: order.inv_remark ?? null,
      refNo: order.ref_no ?? null,
      foc: !!order.is_foc,
      contactPhone: order.contact_phone,
      contactEmail: order.contact_email ?? null,
      lines: lines.filter((l) => !l.is_gift_line).map((l) => {
        // With two gifts (promotion "case c") the choice is the different-item one;
        // the same-item gift comes back with it automatically.
        const gifts = lines.filter((g) => g.is_gift_line && g.source_line_id === l.id);
        const gift = gifts.find((g) => g.sap_item_code !== l.sap_item_code) ?? gifts[0];
        return {
          sapItemCode: l.sap_item_code,
          // Edit starts from what will be delivered: the quantity the customer accepted (staff suggestion), else the ordered one.
          quantity: forEdit && l.customer_confirm_status === "accepted" ? Number(l.confirm_qty) : Number(l.quantity),
          promotionCode: l.promotion_code,
          giveawayKey: gift ? `${l.giveaway_promotion_code ?? ""}::${gift.sap_item_code}` : null,
          reasonCode: l.reason_code ?? null,
          focPrice: isFocLine(l) && l.foc_price != null ? Number(l.foc_price) : null,
          // Edit keeps the saved FOC Total only for the same quantity; Duplicate recomputes it.
          focLineTotal: forEdit && isFocLine(l) && l.foc_line_total != null && Number(l.confirm_qty) === Number(l.quantity) ? Number(l.foc_line_total) : null,
        };
      }).filter((l) => l.quantity > 0),
    };
  };
  const openDuplicate = () => { const src = sourceOf(false); if (src) setDuplicateFrom(src); };
  const openFullEdit = () => { const src = sourceOf(true); if (src) setFullEditFrom(src); };
  const duplicateButton = (
    <button
      type="button"
      onClick={openDuplicate}
      disabled={isSaving}
      title="Create a new order pre-filled with this order's customer, header and items"
      style={btn("secondary", isSaving)}
    >
      ⧉ Duplicate
    </button>
  );
  // "Export": the order in the SAP Sales Order layout (SAL_SO01), as PDF or Excel.
  const exportButton = (
    <button type="button" onClick={() => setExportOpen(true)} style={btn("secondary")}
      title="Export this order in the SAP Sales Order layout (SAL_SO01) — PDF or Excel">
      ⤓ Export
    </button>
  );

  // Push / Edit / Update SAP — next to the status on desktop, pinned to the bottom of the screen on phones.
  const mainActions = (
    <>
      {!order.sap_doc_num && (
        <SyncButton
          url={`/api/admin/orders/${params.id}/confirm?warehouseCode=${encodeURIComponent(selectedWarehouse)}`}
          label="Confirm & Push to SAP"
          loadingLabel="Pushing to SAP..."
          onDone={(data) => {
            showSapResult(data);
            load();
          }}
          disabled={!selectedWarehouse}
        />
      )}
      {canFullEdit && (
        <button type="button" onClick={() => (order.sap_edit_lock ? alert(order.sap_edit_lock) : openFullEdit())} disabled={isSaving} style={btn("secondary", isSaving)}
          title="Change the header and the lines: add, remove or change SKUs, quantities and programs — re-priced with today's setup">
          ✎ Edit order
        </button>
      )}
      {canEdit && (
        <button type="button" onClick={() => (order.sap_edit_lock ? alert(order.sap_edit_lock) : setEditOpen(true))} disabled={isSaving} style={btn("secondary", isSaving)}
          title="In SAP already: change warehouse, addresses, supervisor, phone, remark and quantities, then Update SAP">
          ✎ Edit order
        </button>
      )}
      {canUpdateSap && isPushedToSap && order.sap_edit_lock && (
        <button type="button" onClick={() => alert(order.sap_edit_lock)} style={btn("secondary", false)} title={order.sap_edit_lock}>
          ⟳ Update SAP
        </button>
      )}
      {canUpdateSap && isPushedToSap && !order.sap_edit_lock && (
        <SyncButton
          url={`/api/admin/orders/${params.id}/confirm?mode=update&warehouseCode=${encodeURIComponent(order.warehouse_code || selectedWarehouse)}`}
          label={order.sap_outdated_at ? "⟳ Update SAP (changes pending)" : "⟳ Update SAP"}
          loadingLabel="Updating SAP..."
          onDone={(data) => { showSapResult(data); load(); }}
          disabled={!(order.warehouse_code || selectedWarehouse)}
        />
      )}
    </>
  );
  const hasMainActions = !TERMINAL_STATUSES.includes(order.status) && (!order.sap_doc_num || canFullEdit || canEdit || (canUpdateSap && isPushedToSap));

  return (
    <div style={styles.page}>
      <div style={styles.container}>
        <div style={{ ...styles.header, alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: isMobile ? "0.625rem" : "1rem" }}>
            <div style={{ paddingTop: "0.35rem", flexShrink: 0 }}>
              <BackLink href="../orders" label="← Back" />
            </div>
            <div>
              <h1 style={styles.title}>
                {order.order_number}
                {order.source === "sap" && <span title="Entered in the SAP client — copied from SAP" style={{ marginLeft: 6, fontSize: "0.7rem", fontWeight: 700, color: "#1D4ED8", background: "#DBEAFE", borderRadius: 4, padding: "1px 5px", fontFamily: "inherit", verticalAlign: "middle" }}>SAP</span>}
                {!!order.is_foc && <span title="FOC order — every line free of charge (price 0)" style={{ marginLeft: 6, fontSize: "0.7rem", fontWeight: 700, color: "#92400E", background: "#FEF3C7", borderRadius: 4, padding: "1px 5px", fontFamily: "inherit", verticalAlign: "middle" }}>FOC</span>}
                {(order.sap_card_name || order.customer_name) && (
                  <span style={{
                    fontSize: "0.9rem", fontWeight: 400,
                    color: "var(--text-secondary, #64748B)",
                    ...(isMobile ? { display: "block", marginTop: "0.25rem" } : { marginLeft: "0.75rem" }),
                  }}>
                    [ {order.sap_card_name || order.customer_name || order.customer_email} ]
                  </span>
                )}
              </h1>
            </div>
          </div>
        </div>

        <div style={{ ...styles.cardPadded }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", marginBottom: "1rem", flexWrap: "wrap" }}>
            <Badge {...orderStatusDisplay(order.status, order.ar_status)} />
            {TERMINAL_STATUSES.includes(order.status) && <>{exportButton}{duplicateButton}</>}
            {!TERMINAL_STATUSES.includes(order.status) && (
              <>
                <select
                  value={order.status}
                  disabled={isSaving}
                  onChange={(e) => updateStatus(e.target.value)}
                  style={{ ...styles.input, ...(isMobile ? { flex: "1 1 100%" } : {}) }}
                >
                  {STATUSES.map((s) => <option key={s} value={s}>{ORDER_STATUS_LABELS[s] || s}</option>)}
                </select>
                {order.sap_doc_num && (
                  <span style={{ fontSize: "0.8125rem", color: "var(--color-primary, #2BBCB3)", fontWeight: 600 }}>
                    ✓ Pushed to SAP — Doc #{order.sap_doc_num}
                  </span>
                )}
                {!isMobile && mainActions}
                {/* A confirmed SAP Sales Order (Adm Confirmed) is cancelled in SAP too — Admin / Accountant /
                    System Admin, not once AR Approved (the server re-checks: open, nothing delivered / invoiced). */}
                {exportButton}
                {duplicateButton}
                {(() => {
                  const isSapSalesOrder = (order.status === "approved" || !!order.sap_so_number) && (arApproved || !canCancelSo);
                  return (
                    <button
                      type="button"
                      onClick={cancelOrder}
                      disabled={isSaving || isSapSalesOrder}
                      title={isSapSalesOrder
                        ? (arApproved ? "Cannot cancel — AR Approved (the Accountant must undo the approval first)" : "Only Admin, Accountant or System Admin can cancel a SAP Sales Order")
                        : order.sap_doc_entry ? "Cancel the order here and in SAP" : undefined}
                      style={{
                        ...btn("secondary", isSaving || isSapSalesOrder),
                        color: isSapSalesOrder ? "var(--text-tertiary, #94A3B8)" : "#DC2626",
                        borderColor: isSapSalesOrder ? "var(--color-gray-200, #E2E8F0)" : "#DC2626",
                        cursor: isSapSalesOrder ? "not-allowed" : undefined,
                      }}
                    >
                      Cancel Order
                    </button>
                  );
                })()}
              </>
            )}
          </div>
          {!TERMINAL_STATUSES.includes(order.status) && !order.sap_doc_num && !order.sap_card_code && (
            <p style={{ fontSize: "0.75rem", color: "#DC2626", marginBottom: "1rem" }}>
              This customer has no linked SAP BP code — confirming will fail until one is set.
            </p>
          )}
          {!TERMINAL_STATUSES.includes(order.status) && !order.sap_doc_num && !selectedWarehouse && (
            <p style={{ fontSize: "0.75rem", color: "#DC2626", marginBottom: "1rem" }}>
              Select a warehouse above before confirming — it's stamped onto the SAP draft order's lines.
            </p>
          )}

          {order.sap_outdated_at && (
            <div style={{ fontSize: "0.8125rem", color: "#B45309", background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 8, padding: "0.5rem 0.75rem", marginBottom: "1rem" }}>
              ⚠ Edited in the portal on {fmtTime(order.sap_outdated_at)}{order.edited_by_email ? ` by ${order.edited_by_email}` : ""} — not yet in SAP. Use <strong>Update SAP</strong> to send the changes.
            </div>
          )}
          {sapTotal?.message && !order.sap_outdated_at && (
            <div style={{ fontSize: "0.8125rem", color: "#B91C1C", background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: 8, padding: "0.5rem 0.75rem", marginBottom: "1rem", fontWeight: 600 }}>
              ⚠ {sapTotal.message}
            </div>
          )}
          {(order.sap_updated_at || order.edited_at) && !order.sap_outdated_at && (
            <div style={{ fontSize: "0.75rem", color: "var(--text-tertiary, #94A3B8)", marginBottom: "0.75rem" }}>
              {order.edited_at && <>Last edited {fmtTime(order.edited_at)}{order.edited_by_email ? ` by ${order.edited_by_email}` : ""}. </>}
              {order.sap_updated_at && <>Last updated in SAP {fmtTime(order.sap_updated_at)}{order.sap_updated_by_email ? ` by ${order.sap_updated_by_email}` : ""}.</>}
            </div>
          )}

          {/* SAP SO# + Update Status — visible once the order has been pushed to SAP.
              U_DocNo (e.g. SOO261015001) is filled by SAP's own trigger after the draft
              is approved; the "Update Status" button fetches it (and DocStatus) immediately
              without waiting for the next scheduled sync run. */}
          {order.sap_doc_entry && (
            <div style={{ display: "flex", alignItems: "center", gap: "1rem", marginBottom: "1rem", flexWrap: "wrap" }}>
              <div style={{ fontSize: "0.8125rem" }}>
                <span style={{ fontWeight: 600, color: "var(--text-secondary, #64748B)" }}>SAP SO #: </span>
                {order.sap_so_number
                  ? <span style={{ fontFamily: "monospace", color: "var(--color-primary, #2BBCB3)", fontWeight: 700 }}>{order.sap_so_number}</span>
                  : <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>Not yet assigned</em>
                }
              </div>
              <SyncButton
                url={`/api/admin/orders/${params.id}/sync-status`}
                label="Update Status"
                loadingLabel="Syncing from SAP..."
                onDone={(data) => {
                  if (data.changed) load();
                }}
              />
            </div>
          )}

          {/* Warehouse stock check — "Avail Qty" below is fetched live from
              SAP for whichever warehouse is selected here, not from the
              daily-synced cache (when not yet pushed to SAP); changing the warehouse
              re-fetches automatically, and "Get Stock" re-runs it manually.
              When already pushed to SAP, previously saved stock is shown and Get Stock is disabled. */}
          <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", marginBottom: "1rem", flexWrap: "wrap" }}>
            <label style={{ fontSize: "0.8125rem", fontWeight: 600, color: "var(--text-secondary, #64748B)" }}>
              Warehouse:
            </label>
            <select
              value={selectedWarehouse}
              onChange={(e) => {
                const wh = e.target.value;
                setSelectedWarehouse(wh);
                if (!isPushedToSap && wh) loadStock(wh);
              }}
              disabled={isPushedToSap || warehouses.length === 0}
              style={{ ...styles.input, ...(isMobile ? { flex: "1 1 100%", minWidth: 0 } : {}) }}
            >
              {warehouses.length === 0 && <option value="">No warehouse visible to this customer</option>}
              {selectedWarehouse && !warehouses.some((w) => w.code === selectedWarehouse) && (
                <option value={selectedWarehouse}>{selectedWarehouse}</option>
              )}
              {warehouses.map((w) => (
                <option key={w.code} value={w.code}>
                  {w.name ? `${w.name} (${w.code})` : w.code}
                </option>
              ))}
            </select>
            <button
              onClick={() => loadStock(selectedWarehouse)}
              disabled={isPushedToSap || !selectedWarehouse || isLoadingStock}
              style={btn("secondary", isPushedToSap || !selectedWarehouse || isLoadingStock)}
              title={isPushedToSap ? "Order already pushed to SAP — live stock cannot be fetched" : undefined}
            >
              {isLoadingStock ? "Fetching stock..." : "Get Stock"}
            </button>
            {isPushedToSap && (
              <span style={{ fontSize: "0.75rem", color: "var(--text-tertiary, #94A3B8)" }}>
                (Saved stock from when order was pushed to SAP)
              </span>
            )}
            {stockError && <span style={{ fontSize: "0.75rem", color: "#DC2626" }}>{stockError}</span>}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "1rem", fontSize: "0.8125rem" }}>
            <div><strong>{order.ship_to_code ? `Ship to (${order.ship_to_code}):` : "Address:"}</strong> {order.delivery_address || "—"}</div>
            {order.bill_to_code && <div><strong>Bill to ({order.bill_to_code}):</strong> {order.billing_address || "—"}</div>}
            <div><strong>Phone:</strong> {order.contact_phone || "—"}</div>
            <div><strong>Email:</strong> {order.contact_email || "—"}</div>
            {order.doc_date && <div><strong>SO date:</strong> {order.doc_date.split("-").reverse().join("/")}</div>}
            {order.supervisor_code && <div><strong>Sales supervisor:</strong> {order.supervisor_name || order.supervisor_code}</div>}
            <div><strong>Remark:</strong> {order.remark || "—"}</div>
            <div><strong>Invoice notes:</strong> {order.inv_remark || "—"}</div>
            <div><strong>Reference:</strong> {order.ref_no || "—"}</div>
            {order.created_by_admin_id && <div><strong>Created by:</strong> {order.created_by_admin_email || `admin #${order.created_by_admin_id}`} (Self create)</div>}
          </div>
        </div>

        {/* overflow visible (not the card's hidden) so the floating scrollbar can stick to the window bottom */}
        <div style={{ ...styles.card, overflow: "visible" }}>
          {isMobile ? (
            <div style={{ padding: "0.5rem" }}>
              <div style={{ fontSize: "0.75rem", fontWeight: 700, color: "var(--text-secondary, #64748B)", textTransform: "uppercase", letterSpacing: "0.05em", padding: "0.25rem 0.25rem 0.5rem" }}>
                {lines.length} line{lines.length !== 1 ? "s" : ""}
              </div>
              <div className="m-card-list">
                {lines.map((l) => {
                  const avail = l.sap_item_code in availByItem ? availByItem[l.sap_item_code] : l.avail_qty;
                  const discs = ([["STD", l.period_disc_pct], ["CT", l.contract_disc_pct], ["PM", l.promo_disc_pct]] as [string, string | null | undefined][])
                    .map(([k, v]) => [k, formatDisc(v)] as const).filter(([, v]) => v);
                  const editableQty = !hasReasons && !l.is_gift_line && !isPushedToSap;
                  return (
                    <div key={l.id} className="m-card" style={l.is_gift_line ? { background: "var(--color-success-light, #ECFDF5)" } : undefined}>
                      <div className="m-card__row">
                        <span className="m-card__title" style={{ fontWeight: 600 }}>
                          {!!l.is_gift_line && <span aria-hidden>🎁 </span>}{l.item_name}
                          {!!l.is_gift_line && <span style={{ marginLeft: 6, fontSize: "0.6875rem", fontWeight: 700, color: "#065F46" }}>FREE</span>}
                        </span>
                        <span className="m-card__value">{formatPrice(l.line_total)}</span>
                      </div>
                      <div className="m-card__row">
                        <span className="m-card__muted" style={{ fontFamily: "monospace" }}>{l.sap_item_code}</span>
                        <span className="m-card__muted">{formatPrice(l.unit_price)} / {l.uom}</span>
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0.375rem 1rem", marginTop: "0.5rem", fontSize: "0.8125rem" }}>
                        <span>Qty <strong>{formatQty(l.quantity)}</strong></span>
                        {!hasReasons && (
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "0.375rem" }}>
                            Cfm {editableQty ? <ConfirmQtyInput line={l} onSave={saveConfirmQty} /> : <strong>{formatQty(l.confirm_qty)}</strong>}
                            {l.confirm_qty !== l.quantity && (
                              <span style={{
                                fontSize: "0.7rem", fontWeight: 600,
                                color: l.customer_confirm_status === "accepted" ? "#059669" : l.customer_confirm_status === "rejected" ? "#DC2626" : "#D97706",
                              }}>
                                {l.customer_confirm_status === "accepted" ? "Accepted" : l.customer_confirm_status === "rejected" ? "Rejected" : "Pending"}
                              </span>
                            )}
                          </span>
                        )}
                        <span style={{ color: (avail ?? 0) >= l.quantity ? "#059669" : "#DC2626", fontWeight: 600 }}>
                          Avail {isLoadingStock ? "…" : avail !== null && avail !== undefined ? formatQty(avail) : "—"}
                        </span>
                      </div>
                      {(discs.length > 0 || l.vat_rate !== null || l.reason_code || l.remark || (l.is_gift_line && l.giveaway_promotion_name)) && (
                        <details style={{ marginTop: "0.375rem" }}>
                          <summary style={{ fontSize: "0.75rem", color: "var(--color-primary, #2BBCB3)", fontWeight: 600, cursor: "pointer", padding: "0.25rem 0" }}>
                            Details{discs.length > 0 ? ` · Disc ${discs.map(([k, v]) => `${k} ${v}`).join(", ")}` : ""}
                          </summary>
                          <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "0.125rem 0.75rem", fontSize: "0.75rem", color: "var(--text-secondary, #64748B)", marginTop: "0.25rem" }}>
                            <span>Base price</span><span>{formatPrice(l.base_unit_price)}</span>
                            {discs.map(([k, v]) => <Fragment key={k}><span>{k} Disc</span><span>{v}</span></Fragment>)}
                            <span>VAT</span><span>{l.vat_rate === null ? "—" : <>{formatPrice(String(lineVat(l)))} ({l.vat_rate}%)</>}</span>
                            {l.reason_code && <><span>Reason</span><span>{isFocLine(l) ? "FOC · " : ""}{l.reason_code}{l.reason_name ? ` - ${l.reason_name}` : ""}</span></>}
                            {isFocLine(l) && <><span>FOC Price</span><span>{formatPrice(String(Math.round(Number(l.foc_price ?? 0))))}</span><span>FOC Total</span><span>{formatPrice(String(focTotalOf(l)))}</span></>}
                            {!!l.is_gift_line && l.giveaway_promotion_name && <><span>Program</span><span>{l.giveaway_promotion_name}{l.giveaway_promotion_code ? ` (${l.giveaway_promotion_code})` : ""}</span></>}
                            {l.remark && <><span>Remark</span><span>{l.remark}</span></>}
                          </div>
                        </details>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (<>
          <div style={{ display: "flex", justifyContent: "flex-end", padding: "0.375rem 0.75rem 0" }}>
            <button type="button" onClick={lineCols.resetAll} title="Drag a column header's right edge to resize it; double-click it to reset that column"
              style={{ border: "none", background: "none", cursor: "pointer", fontSize: "0.75rem", color: "var(--text-tertiary, #94A3B8)" }}>
              ↔ Reset column widths
            </button>
          </div>
          <div ref={linesScroll.wrapRef} onScroll={linesScroll.onWrapScroll} style={{ overflowX: "auto", scrollbarWidth: "none" }}>
            <table ref={linesScroll.tableRef} style={{ ...styles.table, tableLayout: "fixed", width: shownCols.reduce((t, c) => t + lineCols.widthOf(c), 0) }}>
              <colgroup>{shownCols.map((c) => <col key={c} style={{ width: lineCols.widthOf(c) }} />)}</colgroup>
              <thead>
                <tr>
                  {shownCols.map((c) => (
                    <th key={c} style={{ ...styles.th, position: "relative", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={c}>
                      {c}
                      {lineCols.handle(c)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.id} style={!!l.is_gift_line ? { background: "var(--color-success-light, #ECFDF5)" } : undefined}>
                    <td style={{ ...styles.td, fontFamily: "monospace", fontSize: "0.75rem", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" }} title={l.sap_item_code}>{l.sap_item_code}</td>
                    <td style={{ ...styles.td, whiteSpace: "normal", overflowWrap: "anywhere" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "0.375rem" }}>
                        {!!l.is_gift_line && <span aria-hidden>🎁</span>}
                        {l.item_name}
                        {!!l.is_gift_line && (
                          <span style={{
                            fontSize: "0.6875rem", fontWeight: 700, color: "#065F46",
                            background: "var(--color-success-light, #ECFDF5)", borderRadius: "var(--radius-sm)",
                            padding: "1px 6px",
                          }}>
                            FREE
                          </span>
                        )}
                      </div>
                      {!!l.is_gift_line && l.giveaway_promotion_name && (
                        <div style={{ fontSize: "0.7rem", color: "var(--text-tertiary, #94A3B8)", marginTop: "2px" }}>
                          🎁 {l.giveaway_promotion_name} {l.giveaway_promotion_code ? `(${l.giveaway_promotion_code})` : ""}
                        </div>
                      )}
                      {l.remark && (
                        <div style={{ fontSize: "0.7rem", color: "var(--text-tertiary, #94A3B8)", marginTop: "2px" }}>
                          📝 {l.remark}
                        </div>
                      )}
                    </td>
                    <td style={{
                      ...styles.td,
                      fontWeight: 600,
                      color: ((l.sap_item_code in availByItem ? availByItem[l.sap_item_code] : l.avail_qty) ?? 0) >= l.quantity ? "#059669" : "#DC2626"
                    }}>
                      {isLoadingStock ? "…" : (
                        l.sap_item_code in availByItem
                          ? formatQty(availByItem[l.sap_item_code])
                          : (l.avail_qty !== null && l.avail_qty !== undefined ? formatQty(l.avail_qty) : "—")
                      )}
                    </td>
                    <td style={styles.td}>{formatQty(l.quantity)}</td>
                    {!hasReasons && <td style={styles.td}>
                      {l.is_gift_line || isPushedToSap ? (
                        // Once the order is in SAP, quantities change through Edit order + Update SAP only.
                        // Free item quantity is derived from its buy line's
                        // confirm_qty x the promo's buy/give ratio (see
                        // recalculateLinkedGiftQty) — never admin-editable
                        // directly, or it could drift from that ratio. The
                        // PATCH route also rejects a direct edit server-side.
                        <div style={{ fontWeight: 600 }} title={l.is_gift_line ? "Follows its buy line's quantity automatically" : "In SAP — change it with Edit order"}>
                          {formatQty(l.confirm_qty)}
                        </div>
                      ) : (
                        <ConfirmQtyInput line={l} onSave={saveConfirmQty} />
                      )}
                      {l.confirm_qty !== l.quantity && (
                        <div style={{
                          fontSize: "0.7rem", marginTop: "0.25rem", fontWeight: 600,
                          color: l.customer_confirm_status === "accepted" ? "#059669"
                               : l.customer_confirm_status === "rejected" ? "#DC2626" : "#D97706",
                        }}>
                          {l.customer_confirm_status === "accepted" && "Accepted"}
                          {l.customer_confirm_status === "rejected" && "Rejected"}
                          {l.customer_confirm_status === "pending" && "Pending"}
                        </div>
                      )}
                    </td>}
                    <td style={styles.td}>{l.uom}</td>
                    <td style={styles.td}>{formatPrice(l.base_unit_price)}</td>
                    {!hasReasons && <>
                    <td style={styles.td}>
                      {formatDisc(l.period_disc_pct) ?? <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}
                    </td>
                    <td style={styles.td}>
                      {formatDisc(l.contract_disc_pct) ?? <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}
                    </td>
                    <td style={styles.td}>
                      {formatDisc(l.promo_disc_pct) ?? <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}
                    </td>
                    </>}
                    <td style={styles.td}>{formatPrice(l.unit_price)}</td>
                    <td style={styles.td}>{formatPrice(l.line_total)}</td>
                    <td style={{ ...styles.td, whiteSpace: "nowrap" }} title={l.vat_group ? `VAT group ${l.vat_group}` : "No VAT group / rate"}>
                      {l.vat_rate === null ? (
                        <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>
                      ) : (
                        <>{formatPrice(String(lineVat(l)))} ({l.vat_rate}%)</>
                      )}
                    </td>
                    {hasReasons && <>
                    <td style={{ ...styles.td, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={l.reason_code ? `${l.reason_code} — ${l.reason_name ?? ""}` : undefined}>
                      {l.reason_code ? (
                        <>{isFocLine(l) && <span style={{ fontSize: "0.6875rem", fontWeight: 700, color: "#92400E", background: "#FEF3C7", borderRadius: "var(--radius-sm)", padding: "1px 6px", marginRight: 4 }}>FOC</span>}
                          {l.reason_code}{l.reason_name ? ` - ${l.reason_name}` : ""}</>
                      ) : <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}
                    </td>
                    <td style={styles.td}>{isFocLine(l) ? formatPrice(String(Math.round(Number(l.foc_price ?? 0)))) : <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}</td>
                    <td style={{ ...styles.td, fontWeight: isFocLine(l) ? 600 : undefined }}>{isFocLine(l) ? formatPrice(String(focTotalOf(l))) : <em style={{ color: "var(--text-tertiary, #94A3B8)" }}>—</em>}</td>
                    </>}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                {(() => {
                  // Row 1: the bought items; row 2 (only when there are any): the free items.
                  const sum = (ls: OrderLine[]) => ({
                    qty: ls.reduce((t, l) => t + Number(l.quantity || 0), 0),
                    cfm: ls.reduce((t, l) => t + Number(l.confirm_qty || 0), 0),
                    total: ls.reduce((t, l) => t + Number(l.line_total || 0), 0),
                    vat: ls.reduce((t, l) => t + (lineVat(l) ?? 0), 0),
                    foc: ls.reduce((t, l) => t + (isFocLine(l) ? focTotalOf(l) : 0), 0),
                  });
                  const buy = sum(lines.filter((l) => !l.is_gift_line));
                  const gifts = lines.filter((l) => !!l.is_gift_line);
                  const free = sum(gifts);
                  const rows = [
                    { key: "buy", label: "Total", s: buy, bg: "var(--bg-secondary, #F8FAFC)" },
                    ...(gifts.length ? [{ key: "free", label: "🎁 Free items", s: free, bg: "var(--color-success-light, #ECFDF5)" }] : []),
                  ];
                  const qtyCols = new Set(["Qty", "Cfm Qty"]);
                  return rows.map((r, i) => {
                    const value: Record<string, string> = {
                      "Item Name": r.label, "Qty": formatQty(r.s.qty), "Cfm Qty": formatQty(r.s.cfm),
                      "Line Total": formatPrice(String(r.s.total)), "VAT": formatPrice(String(r.s.vat)),
                      ...(r.s.foc > 0 ? { "FOC Total": formatPrice(String(r.s.foc)) } : {}),
                    };
                    return (
                      <tr key={r.key}>
                        {shownCols.map((c) => (
                          <td key={c} title={value[c]} style={{
                            ...styles.td, fontWeight: 800, whiteSpace: "nowrap", background: r.bg,
                            borderTop: i === 0 ? "2px solid var(--color-gray-200, #E2E8F0)" : undefined,
                            // Qty totals in the same style as the Line Total total (never cut off).
                            ...(qtyCols.has(c) ? { overflow: "visible" } : { overflow: "hidden", textOverflow: "ellipsis" }),
                          }}>{value[c] ?? ""}</td>
                        ))}
                      </tr>
                    );
                  });
                })()}
              </tfoot>
            </table>
          </div>
          {linesScroll.bar}
          </>)}
          <div style={{ padding: "1rem", textAlign: "right", fontSize: "0.875rem", borderTop: "1px solid var(--color-gray-200, #E2E8F0)" }}>
            <div>Subtotal: {formatPrice(order.subtotal)}</div>
            <div>Discount: -{formatPrice(order.discount_total)}</div>
            {(() => {
              const byRate = new Map<number, number>();
              for (const l of lines) {
                const vat = lineVat(l);
                if (vat !== null && l.vat_rate !== null) byRate.set(l.vat_rate, (byRate.get(l.vat_rate) ?? 0) + vat);
              }
              const vatTotal = [...byRate.values()].reduce((s, v) => s + v, 0);
              const incomplete = lines.some((l) => l.vat_rate === null && Number(l.line_total) !== 0);
              return (
                <>
                  <div style={{ fontWeight: 600, marginTop: "0.25rem" }}>Total before VAT: {formatPrice(order.grand_total)}</div>
                  {[...byRate.entries()].sort((a, b) => a[0] - b[0]).map(([rate, amount]) => (
                    <div key={rate}>VAT ({rate}%): {formatPrice(String(amount))}</div>
                  ))}
                  <div style={{ fontWeight: 700, fontSize: "1rem", marginTop: "0.25rem" }}>
                    Total incl. VAT: {formatPrice(String(Number(order.grand_total) + vatTotal))}
                  </div>
                  {incomplete && (
                    <div style={{ fontSize: "0.75rem", color: "#B45309" }}>Some lines have no VAT rate — VAT total may be incomplete.</div>
                  )}
                </>
              );
            })()}
          </div>
        </div>

        <MessagesThread orderId={order.id} />

        {isMobile && hasMainActions && <div className="m-actionbar">{mainActions}</div>}
      </div>

      {editOpen && (
        <EditOrderDialog
          order={order}
          lines={lines}
          onClose={() => setEditOpen(false)}
          onSaved={(sapResult) => {
            setEditOpen(false);
            if (sapResult) showSapResult(sapResult);
            load();
          }}
        />
      )}

      {fullEditFrom && (
        <SelfCreateOrderDialog
          locale={params.locale}
          initial={fullEditFrom}
          editOrder={{ orderId: order.id, orderNumber: order.order_number, previousTotal: Number(order.grand_total),
            inSap: isPushedToSap, onSapUpdated: (data) => showSapResult(data) }}
          onClose={() => setFullEditFrom(null)}
          onCreated={() => load()}
        />
      )}

      {duplicateFrom && (
        <SelfCreateOrderDialog
          locale={params.locale}
          initial={duplicateFrom}
          onClose={() => setDuplicateFrom(null)}
          onCreated={() => undefined}
        />
      )}

      {exportOpen && <ExportOrderDialog orderId={order.id} onClose={() => setExportOpen(false)} />}
    </div>
  );
}
