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

/**
 * What a program line's minimum / buy quantity counts (SAP PM_SELLING_ITEMS.Type):
 * "I:<item>" = Item — that item only; "G:<group>" = Item Promotion Group (e.g. MINI13) or Item
 * group (OITB, e.g. 124) — every item of the group on the order together.
 */
export const qtyKeyOf = (groupCode: string | null | undefined, itemCode: string) => (groupCode ? `G:${groupCode}` : `I:${itemCode}`);

/** One free gift of a buy-X-get-Y program. */
export interface GiftRule { code: string | null; name: string | null; buyQty: number; giveItemCode: string; giveItemName: string | null; giveQty: number; /** Program end date YYYY-MM-DD (null = open-ended). */ validTo?: string | null; /** Portal-set program priority (1 = first); null = none. */ priority?: number | null; /** What buyQty counts — see qtyKeyOf. */ qtyKey?: string | null }

/**
 * Free quantity per line for buy-X-get-Y gifts. An Item gift (qtyKey "I:…") counts its own line:
 * floor(qty / buyQty) × giveQty. A group gift ("G:…") counts every line of the group that chose
 * the same program and free item together, and the whole free quantity goes on the group's
 * biggest line (the first one on a tie) — e.g. buy 10 of MINI13 get 1: BLUE 6 + PINK 6 = 12 → 1
 * free, on the BLUE line.
 */
export function allocateFreeQty(lines: { qty: number; give?: Pick<GiftRule, "code" | "giveItemCode" | "buyQty" | "giveQty" | "qtyKey"> | null }[]): number[] {
  const out = lines.map(() => 0);
  const groups = new Map<string, number[]>();
  lines.forEach((l, i) => {
    const g = l.give;
    if (!g || !g.buyQty || !g.giveQty) return;
    if (g.qtyKey?.startsWith("G:")) {
      const k = `${g.code ?? ""}|${g.qtyKey}|${g.giveItemCode}|${g.buyQty}|${g.giveQty}`;
      groups.set(k, [...(groups.get(k) ?? []), i]);
    } else {
      out[i] = Math.floor((Number(l.qty) || 0) / g.buyQty) * g.giveQty;
    }
  });
  for (const idx of groups.values()) {
    const g = lines[idx[0]].give!;
    const total = idx.reduce((t, i) => t + (Number(lines[i].qty) || 0), 0);
    const biggest = idx.reduce((b, i) => ((Number(lines[i].qty) || 0) > (Number(lines[b].qty) || 0) ? i : b), idx[0]);
    out[biggest] = Math.floor(total / g.buyQty) * g.giveQty;
  }
  return out;
}

/**
 * A buy-X-get-Y choice. `extra` is set when the SAME program also gives the
 * bought item itself for free (promotion "case c", e.g. GT261100022: buy 10
 * D11123501 → 1 D11123501, and buy 1 → 1 D72305104): that same-item gift is
 * granted on top of whichever different-item gift is chosen.
 */
export interface GiveawayOption extends GiftRule { extra?: GiftRule }

/** One percent-discount program for an item. `minQty` (promotion_discount.selling_qty > 1, e.g.
 *  GT261200030 "from 200 pcs") = it only applies once the order has at least that quantity of the
 *  program's items TOGETHER (its selling group — e.g. MINI 13 BLUE 250 + PURPLE 250 = 500) — see promoForQty / programTotals. */
export interface PromotionOption { code: string | null; name: string | null; pct: number; validTo?: string | null; priority?: number | null; minQty?: number | null; /** What minQty counts — see qtyKeyOf. */ qtyKey?: string | null }

/**
 * The percent-discount program a line of `qty` gets. Automatically: the highest % among the
 * programs that match the line's quantity (a minimum-quantity program matches once the line
 * reaches its minimum; a plain program always matches). Ties keep the options' order (program
 * priority, then specificity). A program the user picked is kept at any quantity while it matches.
 */
export function promoForQty<T extends PromotionOption>(options: T[], qty: number | ((o: T) => number), picked?: string | null): T | undefined {
  const qtyOf = typeof qty === "function" ? qty : () => qty;
  const fits = (o: T) => !o.minQty || qtyOf(o) >= o.minQty;
  if (picked) {
    const p = options.find((o) => o.code === picked);
    if (p && fits(p)) return p;
  }
  const plainDefault = options.find((o) => !o.minQty);
  const auto = options.reduce<T | undefined>((best, o) => (fits(o) && (!best || Number(o.pct) > Number(best.pct)) ? o : best), undefined);
  return auto ?? plainDefault;
}

/**
 * Quantity per minimum-quantity program across a whole order / cart: Σ quantity of every line whose
 * item the program covers (it is in that item's options). Pass `(o) => totals.get(o.code ?? "") ?? 0`
 * as promoForQty's quantity.
 */
export function programTotals(lines: { qty: number; options: { code: string | null | undefined; minQty?: number | null; qtyKey?: string | null }[] }[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const l of lines) {
    const q = Number(l.qty) || 0;
    for (const k of new Set(l.options.filter((o) => o.minQty && o.code).map(programKey))) totals.set(k, (totals.get(k) ?? 0) + q);
  }
  return totals;
}

/** A minimum-quantity program's counting key: program + what it counts (item / group, see qtyKeyOf). */
export const programKey = (o: { code?: string | null; qtyKey?: string | null }) => `${o.code ?? ""}|${o.qtyKey ?? ""}`;

/** promoForQty's quantity for one line within an order: the order-wide total of what the program counts. */
export const totalsQty = (totals: Map<string, number>, ownQty: number) =>
  (o: { code?: string | null; minQty?: number | null; qtyKey?: string | null }) => (o.minQty && o.code ? totals.get(programKey(o)) ?? ownQty : ownQty);

/** A program as a storefront cart line carries it (see CartItem.basePromo / qtyPromos). */
export interface CartPromo { code?: string; name?: string; pct: number; minQty?: number; qtyKey?: string }

/**
 * Cart-line fields for the program the customer picked on the card, so the cart can re-price the
 * line when its quantity changes (applyQtyPromo): `basePromo` below the minimum, `qtyPromo` from it.
 * Same rule as promoForQty.
 */
export function cartPromoFields(options: PromotionOption[], pickedCode?: string | null): { promoPick?: string; basePromo?: CartPromo; qtyPromos?: CartPromo[] } {
  const plain = options.find((o) => !o.minQty);
  const picked = (pickedCode ? options.find((o) => o.code === pickedCode) : undefined) ?? plain ?? options[0];
  const asCart = (o?: PromotionOption): CartPromo | undefined =>
    o ? { code: o.code ?? undefined, name: o.name ?? undefined, pct: Number(o.pct), minQty: o.minQty ?? undefined, qtyKey: o.qtyKey ?? undefined } : undefined;
  if (!picked) return {};
  const qty = picked.minQty ? [picked] : picked === plain ? options.filter((o) => !!o.minQty) : [];
  const base = picked.minQty ? plain : picked;
  return { promoPick: picked.code ?? undefined, basePromo: asCart(base), qtyPromos: qty.length ? qty.map((o) => asCart(o)!) : undefined };
}

/** "from 200" label for a minimum-quantity program, else "". */
export const promoMinLabel = (o: { minQty?: number | null }) => (o.minQty ? ` · from ${fmtNum(o.minQty)}` : "");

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
}import { fmtNum } from "@/lib/numberFormat";

