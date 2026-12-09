// ── Product Types ──

export interface Product {
  id: number;
  sapItemCode: string;
  itemNameVi: string;
  itemNameEn: string;
  uom: string;
  packSize: string;
  category: string;
  basePrice: number;
  imageUrl: string | null;
  isActive: boolean;
}

/** One free gift of a buy-X-get-Y program. */
export interface GiftRule { code: string | null; name: string | null; buyQty: number; giveItemCode: string; giveItemName: string | null; giveQty: number; /** Program end date YYYY-MM-DD (null = open-ended). */ validTo?: string | null; /** Portal-set program priority (1 = first); null = none. */ priority?: number | null }

/**
 * A buy-X-get-Y choice. `extra` is set when the SAME program also gives the
 * bought item itself for free (promotion "case c", e.g. GT261100022: buy 10
 * D11123501 → 1 D11123501, and buy 1 → 1 D72305104): that same-item gift is
 * granted on top of whichever different-item gift is chosen.
 */
export interface GiveawayOption extends GiftRule { extra?: GiftRule }

/** One percent-discount program for an item. `minQty` (promotion_discount.selling_qty > 1, e.g.
 *  GT261200030 "from 200 pcs") = it only applies to a line of at least that quantity — see promoForQty. */
export interface PromotionOption { code: string | null; name: string | null; pct: number; validTo?: string | null; priority?: number | null; minQty?: number | null }

/**
 * The percent-discount program a line of `qty` gets. Programs without a minimum keep their order
 * (index 0 = today's default); a minimum-quantity program the line reaches replaces that default
 * automatically. A program the user picked is kept while it applies — except the plain default,
 * which counts as "automatic" so the line still moves up to a quantity program at its minimum.
 */
export function promoForQty<T extends PromotionOption>(options: T[], qty: number, picked?: string | null): T | undefined {
  const fits = (o: T) => !o.minQty || qty >= o.minQty;
  const plainDefault = options.find((o) => !o.minQty);
  const auto = options.find((o) => !!o.minQty && fits(o)) ?? plainDefault;
  if (picked) {
    const p = options.find((o) => o.code === picked);
    if (p && fits(p) && p !== plainDefault) return p;
  }
  return auto;
}

/** A program as a storefront cart line carries it (see CartItem.basePromo / qtyPromo). */
export interface CartPromo { code?: string; name?: string; pct: number; minQty?: number }

/**
 * Cart-line fields for the program the customer picked on the card, so the cart can re-price the
 * line when its quantity changes (applyQtyPromo): `basePromo` below the minimum, `qtyPromo` from it.
 * Same rule as promoForQty.
 */
export function cartPromoFields(options: PromotionOption[], pickedCode?: string | null): { promoPick?: string; basePromo?: CartPromo; qtyPromo?: CartPromo } {
  const plain = options.find((o) => !o.minQty);
  const picked = (pickedCode ? options.find((o) => o.code === pickedCode) : undefined) ?? plain ?? options[0];
  const asCart = (o?: PromotionOption): CartPromo | undefined =>
    o ? { code: o.code ?? undefined, name: o.name ?? undefined, pct: Number(o.pct), minQty: o.minQty ?? undefined } : undefined;
  if (!picked) return {};
  const qty = picked.minQty ? picked : picked === plain ? options.find((o) => !!o.minQty) : undefined;
  const base = picked.minQty ? plain : picked;
  return { promoPick: picked.code ?? undefined, basePromo: asCart(base), qtyPromo: asCart(qty) };
}

/** "from 200" label for a minimum-quantity program, else "". */
export const promoMinLabel = (o: { minQty?: number | null }) => (o.minQty ? ` · from ${o.minQty}` : "");

export interface ProductWithPricing extends Product {
  /** The customer's price-list (channel) price before Period Discount — the default FOC Price of a FOC line. */
  listPrice?: number;
  displayPrice: number;
  specialPrice: number | null;
  discountPercent: number | null;
  /** Individual waterfall percentages that compound into discountPercent above — 0 when that step didn't apply. */
  periodDiscPct: number;
  contractDiscPct: number;
  promoDiscPct: number;
  /** End date (YYYY-MM-DD) of today's period / contract discount; null = open-ended or none. */
  periodDiscValidTo?: string | null;
  contractDiscValidTo?: string | null;
  hasPromotion: boolean;
  promotionTitle?: string;
  /** The chosen (default: best-match) percent-discount program's code — see promotionOptions. */
  promotionCode?: string;
  /** Every currently-valid percent-discount program for this item, best-match first (index 0 matches promoDiscPct/promotionTitle/promotionCode above).
   *  Length > 1 means the customer qualifies for more than one program at once — the product card shows a picker only in that case. */
  promotionOptions: PromotionOption[];
  /** Buy-X-get-Y ("bonus item") promotion, independent of the percent discount above. */
  hasBuyGivePromo: boolean;
  promoBuyQty?: number;
  promoGiveItemCode?: string;
  promoGiveItemName?: string;
  promoGiveQty?: number;
  /** The chosen (default: best-match) buy-give program's code — see giveawayOptions. */
  giveawayCode?: string;
  /** Every currently-valid buy-give program for this item, best-match first (index 0 matches the promoBuyQty/promoGiveItemCode/etc. fields above). */
  giveawayOptions: GiveawayOption[];
  /** On-hand minus committed, summed across this customer's resolved warehouses (their
   *  Customer Group's assigned warehouses, falling back to the globally Included ones).
   *  null when stock tracking isn't active — distinct from 0 ("really out of stock"). */
  availableQty?: number | null;
  /** Staff Edit order only: this item's quantity already on the order being edited (all its lines). */
  orderedQty?: number;
  /** Staff Edit order only: the quantity of this item the order's own open SAP Sales Order holds in
   *  the warehouse — already added back into availableQty (SAP counts it as Committed). 0 / absent =
   *  the order isn't a Sales Order in SAP yet, so availableQty is the plain free stock. */
  ownSapQty?: number;
  /** Display-only — see src/lib/pricing/productPricing.ts's own comment on where this is (and isn't) trusted. */
  brandCode: string | null;
  brandName: string | null;
}

export interface ProductQuery {
  search?: string;
  category?: string;
  page?: number;
  limit?: number;
}

export interface ProductListResponse {
  items: ProductWithPricing[];
  total: number;
  page: number;
  totalPages: number;
}
