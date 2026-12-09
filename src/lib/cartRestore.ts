import type { CartItem } from "@/hooks/useCart";
import { getCartLineKey } from "@/hooks/useCart";
import { cartPromoFields, programTotals, promoForQty, totalsQty, type ProductWithPricing } from "@/types/product";

/**
 * Re-prices a saved cart (GET /api/cart) from the customer's CURRENT prices
 * (POST /api/products/batch) — prices, discounts and promotions may have
 * changed since the items were added. Same rules as adding from a product
 * card (ProductCard.addToCart): unit price = base price less contract + the
 * chosen promotion %, the chosen buy-give program for the free item.
 *
 * Each line keeps its quantity, remark and the promotion / free-item program
 * the customer chose while that program still applies; otherwise it falls back
 * to today's default program (index 0, as a product card does) and is listed
 * in `changed`. Lines whose item can't be ordered any more are dropped and
 * listed in `removed`. Two lines that end up the same (same program) are merged.
 */
export interface RestoreResult {
  items: CartItem[];
  /** "CODE – name" of items no longer available to this customer. */
  removed: string[];
  /** "CODE – name" of items whose promotion program ended (now on today's default). */
  changed: string[];
}

export function restoreCartItems(saved: CartItem[], products: ProductWithPricing[], locale: string): RestoreResult {
  const byCode = new Map(products.map((p) => [p.sapItemCode.toUpperCase(), p]));
  const out: CartItem[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const label = (code: string, name?: string | null) => (name ? `${code} – ${name}` : code);

  // Minimum-quantity programs count every saved line they cover, together.
  const totals = programTotals(saved.map((s) => ({
    qty: Number(s.quantity) > 0 ? Number(s.quantity) : 1,
    options: byCode.get(String(s.sapItemCode ?? "").toUpperCase())?.promotionOptions ?? [],
  })));

  for (const s of saved) {
    const product = byCode.get(String(s.sapItemCode ?? "").toUpperCase());
    if (!product) { removed.push(label(s.sapItemCode, s.itemName)); continue; }

    const promoOptions = product.promotionOptions ?? [];
    const giveOptions = product.giveawayOptions ?? [];
    // The program the customer chose, while it still applies.
    const qty = Number(s.quantity) > 0 ? Number(s.quantity) : 1;
    const pick = s.promoPick ?? s.promotionCode;
    const promoKept = pick ? promoOptions.find((o) => o.code === pick) : undefined;
    const giveKept = s.promoGiveItemCode
      ? giveOptions.find((o) => (o.code ?? undefined) === (s.giveawayCode ?? undefined) && o.giveItemCode === s.promoGiveItemCode)
        ?? giveOptions.find((o) => o.giveItemCode === s.promoGiveItemCode)
      : undefined;
    const promo = promoForQty(promoOptions, totalsQty(totals, qty), promoKept?.code);
    const give = giveKept ?? giveOptions[0];
    if ((pick && !promoKept) || (s.promoGiveItemCode && !giveKept)) changed.push(label(product.sapItemCode, s.itemName));

    const promoPct = promo?.pct ?? 0;
    const combined = product.contractDiscPct + promoPct;
    const unitPrice = Math.max(0, product.basePrice * (1 - combined / 100));
    const name = (locale === "vi" ? product.itemNameVi : product.itemNameEn) || product.itemNameVi || product.itemNameEn || s.itemName || product.sapItemCode;
    const line: CartItem = {
      sapItemCode: product.sapItemCode,
      itemName: name,
      unitPrice,
      originalPrice: product.basePrice,
      quantity: Number(s.quantity) > 0 ? Number(s.quantity) : 1,
      uom: product.uom || s.uom || "PCS",
      imageUrl: product.imageUrl,
      discountPercent: unitPrice < product.basePrice ? Math.round(combined) : 0,
      promoBuyQty: give?.buyQty,
      promoGiveQty: give?.giveQty,
      promoGiveItemCode: give?.giveItemCode,
      promoGiveItemName: give?.giveItemName ?? undefined,
      giveQtyKey: give?.qtyKey ?? undefined,
      extraGift: give?.extra ? { code: give.extra.code, name: give.extra.name, buyQty: give.extra.buyQty, giveQty: give.extra.giveQty } : undefined,
      remark: s.remark,
      periodDiscPct: product.periodDiscPct,
      contractDiscPct: product.contractDiscPct,
      promoDiscPct: promoPct,
      promotionCode: promo?.code ?? undefined,
      promotionName: promo?.name ?? undefined,
      ...cartPromoFields(promoOptions, promoKept?.code),
      giveawayCode: give?.code ?? undefined,
      giveawayName: give?.name ?? undefined,
      brandCode: product.brandCode,
      brandName: product.brandName,
    };
    const key = getCartLineKey(line);
    const same = out.find((x) => getCartLineKey(x) === key);
    if (same) {
      same.quantity += line.quantity;
      if (line.remark && !same.remark) same.remark = line.remark;
    } else {
      out.push(line);
    }
  }
  return { items: out, removed, changed };
}
