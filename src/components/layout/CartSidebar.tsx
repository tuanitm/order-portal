"use client";

import { fmtAmount, fmtNum } from "@/lib/numberFormat";
import { useTranslations } from "next-intl";
import { useCart, calculateFreeQty, calculateExtraFreeQty, getCartLineKey, type CartItem } from "@/hooks/useCart";
import { Link } from "@/i18n/navigation";
import QtyInput from "@/components/common/QtyInput";

function formatPrice(amount: number): string {
  return fmtAmount(amount);
}

/**
 * Free/bonus item quantity for a buy-give promo, recalculated live from the
 * line's current quantity (see calculateFreeQty) — updates immediately as
 * the customer changes quantity in the cart.
 */
function FreeGiftLine({ item }: { item: CartItem }) {
  const t = useTranslations();
  const freeQty = calculateFreeQty(item);
  const extraQty = calculateExtraFreeQty(item);
  if (freeQty <= 0 && extraQty <= 0) return null;

  const isSameItem = item.promoGiveItemCode === item.sapItemCode;
  // The free quantity itself (wrapped in <b> inside the translation
  // string) is rendered bold + red so it stands out from the surrounding
  // "free gift" sentence.
  const boldRed = { b: (chunks: React.ReactNode) => <strong style={{ color: "var(--color-error, #DC2626)" }}>{chunks}</strong> };
  return (
    <>
      {extraQty > 0 && (
        <div className="cart-item__free-gift">🎁 {t.rich("cart.freeGiftSame", { qty: fmtNum(extraQty), ...boldRed })}</div>
      )}
      {freeQty > 0 && (
        <div className="cart-item__free-gift">
          🎁{" "}
          {isSameItem
            ? t.rich("cart.freeGiftSame", { qty: fmtNum(freeQty), ...boldRed })
            : t.rich("cart.freeGift", { qty: fmtNum(freeQty), item: item.promoGiveItemName || item.promoGiveItemCode || "", ...boldRed })}
        </div>
      )}
    </>
  );
}

export default function CartSidebar() {
  const t = useTranslations();
  const {
    items,
    isOpen,
    subtotal,
    discountTotal,
    grandTotal,
    closeCart,
    removeItem,
    updateQuantity,
    toastMessage,
    restoreNotice,
    dismissRestoreNotice,
  } = useCart();

  return (
    <>
      {/* "Added to cart" confirmation — silent add-to-cart's only feedback;
          the sidebar itself only opens when the customer clicks the Cart
          icon (see Navbar's toggleCart), not as a side effect of adding. */}
      {toastMessage && (
        <div className="toast toast--success" role="status" id="cart-toast">
          ✓ {toastMessage}
        </div>
      )}

      {/* Overlay */}
      <div
        className={`cart-overlay ${isOpen ? "open" : ""}`}
        onClick={closeCart}
        id="cart-overlay"
      />

      {/* Sidebar */}
      <aside
        className={`cart-sidebar ${isOpen ? "open" : ""}`}
        id="cart-sidebar"
        role="dialog"
        aria-label={t("cart.title")}
      >
        {/* Header */}
        <div className="cart-sidebar__header">
          <h2 className="cart-sidebar__title">
            {t("cart.title")} ({items.length})
          </h2>
          <button
            className="cart-sidebar__close"
            onClick={closeCart}
            id="cart-close"
            aria-label={t("common.close")}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        {/* What changed since the cart was saved (re-priced from today's prices on load). */}
        {restoreNotice && (
          <div role="status" style={{ margin: "0.5rem 1rem 0", padding: "0.6rem 0.75rem", borderRadius: 8, background: "#FFFBEB", border: "1px solid #FCD34D", color: "#92400E", fontSize: "0.8rem", position: "relative" }}>
            <button type="button" onClick={dismissRestoreNotice} aria-label={t("common.close")}
              style={{ position: "absolute", top: 4, right: 6, border: 0, background: "none", cursor: "pointer", color: "#92400E" }}>✕</button>
            {restoreNotice.removed.length > 0 && (
              <div style={{ marginBottom: restoreNotice.changed.length ? 6 : 0, paddingRight: 16 }}>
                <b>{t("cart.restoreRemoved", { count: restoreNotice.removed.length })}</b>
                <div>{restoreNotice.removed.join("; ")}</div>
              </div>
            )}
            {restoreNotice.changed.length > 0 && (
              <div style={{ paddingRight: 16 }}>
                <b>{t("cart.restoreChanged", { count: restoreNotice.changed.length })}</b>
                <div>{restoreNotice.changed.join("; ")}</div>
              </div>
            )}
          </div>
        )}

        {/* Items */}
        <div className="cart-sidebar__items">
          {items.length === 0 ? (
            <div className="cart-sidebar__empty">
              <div className="cart-sidebar__empty-icon">🛒</div>
              <p style={{ fontWeight: 600, marginBottom: "0.5rem" }}>
                {t("cart.empty")}
              </p>
              <p style={{ fontSize: "0.875rem" }}>
                {t("cart.emptyMessage")}
              </p>
            </div>
          ) : (
            items.map((item) => {
              const lineKey = getCartLineKey(item);
              return (
              // title: the name is cut to one line below — hovering anywhere on the item shows it in full.
              <div className="cart-item" key={lineKey} id={`cart-item-${lineKey}`} title={item.itemName}>
                <div className="cart-item__image">
                  {item.imageUrl ? (
                    <img src={item.imageUrl} alt={item.itemName} />
                  ) : (
                    <div style={{
                      width: "100%",
                      height: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "1.5rem",
                      color: "var(--text-tertiary)",
                    }}>
                      📦
                    </div>
                  )}
                </div>
                <div className="cart-item__info">
                  <div className="cart-item__name">{item.itemName}</div>
                  <div className="cart-item__price">
                    {formatPrice(item.unitPrice)}
                    <span className="cart-item__uom" style={{ marginLeft: "4px", fontWeight: 400, color: "var(--text-tertiary)", fontSize: "0.75rem" }}>
                      / {item.uom}
                    </span>
                  </div>
                  <FreeGiftLine item={item} />
                  <div className="cart-item__controls">
                    <button
                      className="cart-item__qty-btn"
                      onClick={() => updateQuantity(lineKey, item.quantity - 1)}
                      aria-label={t("common.decrease")}
                    >
                      −
                    </button>
                    <QtyInput
                      value={item.quantity}
                      onCommit={(q) => updateQuantity(lineKey, q)}
                      className="cart-item__qty-input"
                    />
                    <button
                      className="cart-item__qty-btn"
                      onClick={() => updateQuantity(lineKey, item.quantity + 1)}
                      aria-label={t("common.increase")}
                    >
                      +
                    </button>
                    <button
                      className="cart-item__remove"
                      onClick={() => removeItem(lineKey)}
                      aria-label={t("cart.remove")}
                    >
                      {t("cart.remove")}
                    </button>
                  </div>
                </div>
              </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        {items.length > 0 && (
          <div className="cart-sidebar__footer">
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
              <div className="cart-sidebar__total-row cart-sidebar__total-row--grand">
                <span>{t("cart.total")}</span>
                <span>{formatPrice(grandTotal)}</span>
              </div>
            </div>
            <Link
              href="/checkout"
              className="btn btn-primary btn-lg cart-sidebar__checkout-btn"
              onClick={closeCart}
              id="checkout-btn"
            >
              {t("cart.checkout")}
            </Link>
          </div>
        )}
      </aside>
    </>
  );
}
