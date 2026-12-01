"use client";

import { useState, useEffect } from "react";
import { localizeError } from "@/lib/i18n/localizeError";
import { useTranslations, useLocale } from "next-intl";
import { useCart, calculateFreeQty, calculateExtraFreeQty, getCartLineKey } from "@/hooks/useCart";
import { Link } from "@/i18n/navigation";

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(amount) + "₫";
}

interface OrderLine {
  key: string;
  sapItemCode: string;
  itemName: string;
  quantity: number;
  uom: string;
  unitPrice: number;
  originalPrice: number;
  discountPercent: number;
  isGift: boolean;
  /** Set only on the "buy" line of a buy-X-get-Y pair that actually has a gift line attached. */
  promoBuyQty?: number;
  promoGiveQty?: number;
  /** Set only on the gift line — the sapItemCode of the "buy" line (in this same order) it came from. */
  sourceSapItemCode?: string;
  /** Set only on lines added via Excel Import; unset on the gift line (no remark concept there). */
  remark?: string;
  /** Discount-waterfall breakdown — see CartItem's own fields of the same name. Unset on the gift line (0-priced, no waterfall percent is meaningful). */
  periodDiscPct?: number;
  contractDiscPct?: number;
  promoDiscPct?: number;
  /** Which promotion program the customer chose — see CartItem's own fields of the same name. */
  promotionCode?: string;
  promotionName?: string;
  giveawayCode?: string;
  giveawayName?: string;
  /** Display-only brand, used to group this preview — see CartItem's own comment. */
  brandCode?: string | null;
  brandName?: string | null;
}

interface CustomerAddress { name: string; address: string | null }
interface AddressBook {
  billTo: CustomerAddress[];
  shipTo: CustomerAddress[];
  billToDefault: string | null;
  shipToDefault: string | null;
}

export default function CheckoutPage() {
  const t = useTranslations();
  const locale = useLocale();
  const { items, subtotal, discountTotal, grandTotal, clearCart } = useCart();

  const [customerName, setCustomerName] = useState("");
  // The customer's SAP addresses — picked from a list, never typed (see POST /api/orders).
  const [addressBook, setAddressBook] = useState<AddressBook | null>(null);
  const [billToCode, setBillToCode] = useState("");
  const [shipToCode, setShipToCode] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [remark, setRemark] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [orderResult, setOrderResult] = useState<{ orderNumbers: string[] } | null>(null);
  const [error, setError] = useState("");

  // Prefill from the customer's own BP master data (SAP customer master).
  // Name and phone are display-only (the server takes them from SAP); the email is editable.
  useEffect(() => {
    fetch("/api/auth/me")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const user = data?.user;
        if (!user) return;
        if (user.sapCardName || user.fullName) setCustomerName(user.sapCardName || user.fullName);
        // Customer master (customers.phone / customers.email, from SAP) first; if the
        // customer has none, fall back to the portal login's own phone / email.
        if (user.bpEmail || user.email) setContactEmail(user.bpEmail || user.email);
        if (user.bpPhone || user.phone) setContactPhone(user.bpPhone || user.phone);
      })
      .catch(() => {
        // Not fatal — the customer can just fill the form in manually.
      });

    fetch("/api/orders/addresses")
      .then((res) => (res.ok ? res.json() : null))
      .then((book: AddressBook | null) => {
        if (!book) return;
        setAddressBook(book);
        const pick = (list: CustomerAddress[], def: string | null) => (list.find((a) => a.name === def) ?? list[0])?.name ?? "";
        setBillToCode(pick(book.billTo, book.billToDefault));
        setShipToCode(pick(book.shipTo, book.shipToDefault));
      })
      .catch(() => undefined);
  }, []);

  // "Buy item / give item, line by line" — a buy-give promo's free quantity
  // (recalculated live from cart quantity, see calculateFreeQty) shows as
  // its own line at 0₫, right under the paid item it came from.
  const orderLines: OrderLine[] = items.flatMap((item) => {
    // Two cart lines can share a sapItemCode now (same selling item, a
    // different free-item choice each) — see getCartLineKey — so the
    // React key below must be the full line key, not the bare item code.
    const lineKey = getCartLineKey(item);
    const lines: OrderLine[] = [
      {
        key: lineKey,
        sapItemCode: item.sapItemCode,
        itemName: item.itemName,
        quantity: item.quantity,
        uom: item.uom,
        unitPrice: item.unitPrice,
        originalPrice: item.originalPrice,
        discountPercent: item.discountPercent,
        isGift: false,
        remark: item.remark,
        periodDiscPct: item.periodDiscPct,
        contractDiscPct: item.contractDiscPct,
        promoDiscPct: item.promoDiscPct,
        promotionCode: item.promotionCode,
        promotionName: item.promotionName,
        giveawayCode: item.giveawayCode,
        giveawayName: item.giveawayName,
        brandCode: item.brandCode,
        brandName: item.brandName,
      },
    ];
    const freeQty = calculateFreeQty(item);
    // Promotion "case c": the same program also gives the bought item itself —
    // listed first, before the other free item.
    const extraQty = calculateExtraFreeQty(item);
    if (extraQty > 0 && item.extraGift) {
      lines.push({
        key: `${lineKey}-gift-same`,
        sapItemCode: item.sapItemCode,
        itemName: item.itemName,
        quantity: extraQty,
        uom: item.uom,
        unitPrice: 0,
        originalPrice: 0,
        discountPercent: 0,
        isGift: true,
        sourceSapItemCode: item.sapItemCode,
        promoBuyQty: item.extraGift.buyQty,
        promoGiveQty: item.extraGift.giveQty,
        giveawayCode: item.extraGift.code ?? undefined,
        giveawayName: item.extraGift.name ?? undefined,
      });
    }
    if (freeQty > 0) {
      const isSameItem = item.promoGiveItemCode === item.sapItemCode;
      // The buy line only carries the ratio when a gift is actually
      // attached to it — see recalculateLinkedGiftQty in orderGifts.ts,
      // which uses this to keep the gift line in sync whenever an admin
      // (or the pre-SAP-push live-stock check) changes this line's own
      // Confirm Qty after the order is placed.
      lines[0].promoBuyQty = item.promoBuyQty;
      lines[0].promoGiveQty = item.promoGiveQty;
      lines.push({
        key: `${lineKey}-gift`,
        sapItemCode: item.promoGiveItemCode || item.sapItemCode,
        itemName: isSameItem ? item.itemName : (item.promoGiveItemName || item.promoGiveItemCode || ""),
        quantity: freeQty,
        uom: item.uom,
        unitPrice: 0,
        originalPrice: 0,
        discountPercent: 0,
        isGift: true,
        sourceSapItemCode: item.sapItemCode,
        // Each gift line keeps its own ratio and program (a buy line can have two — see extraGift).
        promoBuyQty: item.promoBuyQty,
        promoGiveQty: item.promoGiveQty,
        giveawayCode: item.giveawayCode,
        giveawayName: item.giveawayName,
      });
    }
    return lines;
  });

  // VAT preview: each line's total x its item's SAP VAT rate, rounded per line —
  // the same rule as the order detail page, so the totals agree afterwards.
  const [vatRates, setVatRates] = useState<Record<string, number> | null>(null);
  const vatItemKey = [...new Set(items.map((i) => i.sapItemCode))].sort().join(",");
  useEffect(() => {
    if (!vatItemKey) return;
    let cancelled = false;
    fetch(`/api/orders/vat-rates?items=${encodeURIComponent(vatItemKey)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) setVatRates(d?.rates ?? null); })
      .catch(() => { if (!cancelled) setVatRates(null); });
    return () => { cancelled = true; };
  }, [vatItemKey]);
  const tax = (() => {
    if (!vatRates) return null;
    const byRate = new Map<number, number>();
    let complete = true;
    for (const line of orderLines) {
      const lineTotal = line.unitPrice * line.quantity;
      if (line.isGift || lineTotal === 0) continue;
      const rate = vatRates[line.sapItemCode];
      if (rate === undefined) { complete = false; continue; }
      byRate.set(rate, (byRate.get(rate) ?? 0) + Math.round((lineTotal * rate) / 100));
    }
    if (byRate.size === 0) return null;
    const total = [...byRate.values()].reduce((a, b) => a + b, 0);
    return { byRate: [...byRate.entries()].sort((a, b) => a[0] - b[0]), total, complete };
  })();

  // Display-only preview of how many separate orders placing this cart will
  // create — one per Business Brand (Cost Center dimension 1), since SAP's
  // Sales Order header can only carry a single brand. A gift line groups
  // with its buy line's brand (the only one that matters for the split —
  // see POST /api/orders, which re-derives this live/server-side and never
  // trusts this preview for the actual grouping). Order is insertion order
  // (first-seen brand first), stable across re-renders.
  const brandGroups = orderLines.reduce((groups, line) => {
    const key = line.isGift
      ? orderLines.find((l) => l.sapItemCode === line.sourceSapItemCode && !l.isGift)?.brandCode ?? null
      : line.brandCode ?? null;
    const keyStr = key ?? "__no_brand__";
    let group = groups.get(keyStr);
    if (!group) {
      group = { brandName: line.isGift ? undefined : line.brandName, itemCount: 0 };
      groups.set(keyStr, group);
    }
    if (!line.isGift) group.itemCount += 1;
    return groups;
  }, new Map<string, { brandName?: string | null; itemCount: number }>());

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setIsSubmitting(true);

    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          billToCode,
          contactEmail,
          shipToCode,
          remark,
          language: locale,
          lines: orderLines.map((line) => ({
            sapItemCode: line.sapItemCode,
            itemName: line.itemName,
            quantity: line.quantity,
            uom: line.uom,
            unitPrice: line.unitPrice,
            originalPrice: line.originalPrice,
            discountPercent: line.discountPercent,
            isGift: line.isGift,
            promoBuyQty: line.promoBuyQty,
            promoGiveQty: line.promoGiveQty,
            sourceSapItemCode: line.sourceSapItemCode,
            remark: line.remark,
            periodDiscPct: line.periodDiscPct,
            contractDiscPct: line.contractDiscPct,
            promoDiscPct: line.promoDiscPct,
            promotionCode: line.promotionCode,
            promotionName: line.promotionName,
            giveawayCode: line.giveawayCode,
            giveawayName: line.giveawayName,
          })),
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(localizeError(data.error || "Order submission failed", locale));
      }

      const data: { orders: { orderNumber: string }[] } = await res.json();
      setOrderResult({ orderNumbers: data.orders.map((o) => o.orderNumber) });
      clearCart();
    } catch (err) {
      setError(err instanceof Error ? err.message : localizeError("Order submission failed", locale));
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── Order Success View ──
  if (orderResult) {
    return (
      <div className="page">
        <div className="container">
          <div className="order-success">
            <div className="order-success__icon">✓</div>
            <h1 className="order-success__title">{t("checkout.orderSuccess")}</h1>
            {orderResult.orderNumbers.length > 1 && (
              <p style={{ fontSize: "0.875rem", color: "var(--text-tertiary)", marginBottom: "0.5rem" }}>
                {t("checkout.splitIntoOrders", { count: orderResult.orderNumbers.length })}
              </p>
            )}
            {orderResult.orderNumbers.map((orderNumber) => (
              <div className="order-success__number" key={orderNumber}>
                {t("checkout.orderNumber")}: {orderNumber}
              </div>
            ))}
            <p className="order-success__message">
              {t("checkout.orderConfirmMessage")}
            </p>
            <div style={{ display: "flex", gap: "1rem" }}>
              <Link href="/" className="btn btn-primary btn-lg">
                {t("cart.continueShopping")}
              </Link>
              <Link href="/orders" className="btn btn-secondary btn-lg">
                {t("order.title")}
              </Link>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── Empty Cart ──
  if (items.length === 0) {
    return (
      <div className="page">
        <div className="container">
          <div style={{
            textAlign: "center",
            padding: "4rem 2rem",
          }}>
            <div style={{ fontSize: "4rem", marginBottom: "1rem" }}>🛒</div>
            <h2 style={{ marginBottom: "0.5rem" }}>{t("cart.empty")}</h2>
            <p style={{ color: "var(--text-secondary)", marginBottom: "2rem" }}>
              {t("cart.emptyMessage")}
            </p>
            <Link href="/" className="btn btn-primary btn-lg">
              {t("cart.continueShopping")}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // ── Checkout Form ──
  return (
    <div className="page">
      <div className="container">
        <div className="page__header">
          <h1 className="page__title">{t("checkout.title")}</h1>
        </div>

        <div className="checkout-layout">
          {/* Left: Delivery Form */}
          <form className="checkout-form-section" onSubmit={handleSubmit} id="checkout-form">
            <h2 style={{ fontSize: "var(--text-lg)", fontWeight: 700, marginBottom: "1.5rem" }}>
              {t("checkout.deliveryInfo")}
            </h2>

            {error && (
              <div style={{
                padding: "0.75rem 1rem",
                background: "var(--color-error-light)",
                color: "#991B1B",
                borderRadius: "var(--radius-lg)",
                fontSize: "0.875rem",
                fontWeight: 500,
                marginBottom: "1.5rem",
              }}>
                {error}
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: "1.25rem" }}>
              <div className="input-group">
                <label className="input-label" htmlFor="customerName">
                  {t("checkout.customerName")} *
                </label>
                <input type="text" className="input" id="customerName" value={customerName} readOnly
                  style={{ background: "var(--bg-secondary)", cursor: "not-allowed" }} />
              </div>

              {([
                { id: "billToCode", label: t("checkout.billingAddress"), list: addressBook?.billTo ?? [], value: billToCode, set: setBillToCode },
                { id: "shipToCode", label: t("checkout.deliveryAddress"), list: addressBook?.shipTo ?? [], value: shipToCode, set: setShipToCode },
              ]).map((f) => (
                <div className="input-group" key={f.id}>
                  <label className="input-label" htmlFor={f.id}>
                    {f.label} *
                  </label>
                  <select className="input" id={f.id} value={f.value} required disabled={f.list.length === 0}
                    onChange={(e) => f.set(e.target.value)}>
                    {f.list.length === 0 && <option value="">{t("checkout.noAddress")}</option>}
                    {f.list.map((a) => <option key={a.name} value={a.name}>{a.address || a.name}</option>)}
                  </select>
                  {f.list.find((a) => a.name === f.value)?.address && (
                    <div style={{ fontSize: "0.75rem", color: "var(--text-tertiary)", marginTop: "0.25rem", lineHeight: 1.4, whiteSpace: "pre-wrap" }}>
                      {f.list.find((a) => a.name === f.value)?.address}
                    </div>
                  )}
                </div>
              ))}

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "1rem" }}>
                <div className="input-group">
                  <label className="input-label" htmlFor="contactPhone">
                    {t("checkout.contactPhone")}
                  </label>
                  <input type="tel" className="input" id="contactPhone" value={contactPhone} readOnly aria-readonly="true"
                    style={{ background: "var(--bg-secondary, #F8FAFC)", cursor: "default" }} placeholder="—" />
                </div>
                <div className="input-group">
                  <label className="input-label" htmlFor="contactEmail">
                    {t("checkout.contactEmail")}
                  </label>
                  <input type="text" inputMode="email" autoComplete="email" className="input" id="contactEmail" value={contactEmail}
                    maxLength={100} onChange={(e) => setContactEmail(e.target.value)} placeholder="tuan@gmail.com; trongtri@yahoo.com" />
                  <div style={{ fontSize: "0.75rem", color: "var(--text-tertiary)", marginTop: "0.25rem" }}>{t("checkout.contactEmailHint")}</div>
                </div>
              </div>
              <div style={{ fontSize: "0.75rem", color: "var(--text-tertiary)", marginTop: "-0.5rem" }}>{t("checkout.contactLockedHint")}</div>

              <div className="input-group">
                <label className="input-label" htmlFor="remark">{t("checkout.remark")}</label>
                <textarea className="input" id="remark" value={remark}
                  onChange={(e) => setRemark(e.target.value)} rows={3}
                  placeholder={t("checkout.remarkPlaceholder")} style={{ resize: "vertical" }} />
              </div>
            </div>

            <button type="submit" className="btn btn-accent btn-lg"
              disabled={isSubmitting} id="submit-order"
              style={{ width: "100%", marginTop: "2rem" }}>
              {isSubmitting ? t("checkout.submitting") : t("checkout.submitOrder")}
            </button>
          </form>

          {/* Right: Order Summary */}
          <div className="checkout-summary" id="order-summary">
            <h2 style={{ fontSize: "var(--text-lg)", fontWeight: 700, marginBottom: "1.5rem" }}>
              {t("checkout.orderSummary")}
            </h2>

            {brandGroups.size > 1 && (
              <div style={{
                padding: "0.75rem 1rem", background: "var(--color-warning-light, #FFFBEB)",
                borderRadius: "var(--radius-lg)", marginBottom: "1.5rem", fontSize: "0.8125rem",
              }}>
                <p style={{ fontWeight: 600, marginBottom: "0.375rem" }}>
                  {t("checkout.splitIntoOrders", { count: brandGroups.size })}
                </p>
                <ul style={{ paddingLeft: "1.25rem", margin: 0 }}>
                  {[...brandGroups.values()].map((group, idx) => (
                    <li key={idx}>
                      {group.brandName || t("checkout.noBrand")} — {t("cart.itemCount", { count: group.itemCount })}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", marginBottom: "1.5rem" }}>
              {orderLines.map((line) => (
                <div key={line.key} style={{
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                  fontSize: "0.875rem", paddingBottom: "0.75rem",
                  borderBottom: "1px solid var(--color-gray-100)",
                  ...(line.isGift ? { paddingLeft: "1rem" } : {}),
                }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 500, display: "flex", alignItems: "flex-start", flexWrap: "wrap", gap: "0.375rem" }}>
                      {line.isGift && <span aria-hidden>🎁</span>}
                      <span style={{ overflowWrap: "anywhere" }}>{line.itemName}</span>
                      {line.isGift && (
                        <span style={{
                          fontSize: "0.6875rem", fontWeight: 700, color: "#065F46",
                          background: "var(--color-success-light)", borderRadius: "var(--radius-sm)",
                          padding: "1px 6px",
                        }}>
                          {t("checkout.giftLine")}
                        </span>
                      )}
                    </div>
                    <div style={{ color: "var(--text-tertiary)", fontSize: "0.75rem" }}>
                      {line.quantity} × {formatPrice(line.unitPrice)}
                    </div>
                  </div>
                  <div style={{ fontWeight: 600, whiteSpace: "nowrap", marginLeft: "0.75rem", color: line.isGift ? "var(--color-success)" : undefined }}>
                    {formatPrice(line.unitPrice * line.quantity)}
                  </div>
                </div>
              ))}
            </div>

            <div className="cart-sidebar__totals">
              <div className="cart-sidebar__total-row">
                <span>{t("cart.subtotal")}</span>
                <span>{formatPrice(subtotal)}</span>
              </div>
              {discountTotal > 0 && (
                <div className="cart-sidebar__total-row" style={{ color: "var(--color-success)" }}>
                  <span>{t("cart.discount")}</span>
                  <span>-{formatPrice(discountTotal)}</span>
                </div>
              )}
              {tax ? (
                <>
                  <div className="cart-sidebar__total-row" style={{ fontWeight: 600 }}>
                    <span>{t("order.totalBeforeVat")}</span>
                    <span>{formatPrice(grandTotal)}</span>
                  </div>
                  {tax.byRate.map(([rate, amount]) => (
                    <div key={rate} className="cart-sidebar__total-row">
                      <span>{t("order.vatAt", { rate })}</span>
                      <span>{formatPrice(amount)}</span>
                    </div>
                  ))}
                  {tax.byRate.length > 1 && (
                    <div className="cart-sidebar__total-row" style={{ fontWeight: 600 }}>
                      <span>{t("order.vat")}</span>
                      <span>{formatPrice(tax.total)}</span>
                    </div>
                  )}
                  <div className="cart-sidebar__total-row cart-sidebar__total-row--grand">
                    <span>{t("order.totalWithVat")}</span>
                    <span>{formatPrice(grandTotal + tax.total)}</span>
                  </div>
                  {!tax.complete && (
                    <div style={{ fontSize: "0.75rem", color: "var(--text-tertiary)" }}>{t("order.vatIncomplete")}</div>
                  )}
                </>
              ) : (
                <div className="cart-sidebar__total-row cart-sidebar__total-row--grand">
                  <span>{t("cart.total")}</span>
                  <span>{formatPrice(grandTotal)}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
