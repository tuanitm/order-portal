import { promoForQty, totalsQty, type ProductWithPricing } from "@/types/product";

/**
 * Browser-side PREVIEW of one order line: the same formulas as the server's
 * buildOrderLines (lib/adminOrderCreate.ts) — the picked promotion program's
 * % (else the best match), contract + promotion % off the period-discounted
 * base price, free quantity from the picked (else best) gift program. Only a
 * preview: the server prices every line again on save.
 */
export const giveawayKeyOf = (o: { code: string | null; giveItemCode: string }) => `${o.code ?? ""}::${o.giveItemCode}`;

/** The gift program a line uses: its pick, else the best match; "none" = no gift. */
export function previewGiveaway(p: ProductWithPricing, giveawayKey: string | null) {
  return giveawayKey === "none" ? undefined : p.giveawayOptions.find((o) => giveawayKeyOf(o) === giveawayKey) ?? p.giveawayOptions[0];
}

/** totals: programTotals of the whole order; groupFree: this line's allocateFreeQty share (group gift programs). */
export function previewLine(p: ProductWithPricing, qty: number, promotionCode: string | null, giveawayKey: string | null, totals?: Map<string, number>, groupFree?: number) {
  const promo = promoForQty(p.promotionOptions, totals ? totalsQty(totals, qty) : qty, promotionCode);
  const promoPct = promo ? Number(promo.pct) : 0;
  const unit = Math.max(0, p.basePrice * (1 - (p.contractDiscPct + promoPct) / 100));
  const giveaway = previewGiveaway(p, giveawayKey);
  const freeQty = groupFree ?? (giveaway && giveaway.buyQty && giveaway.giveQty ? Math.floor(qty / giveaway.buyQty) * giveaway.giveQty : 0);
  const extra = giveaway?.extra;
  const extraQty = extra && extra.buyQty && extra.giveQty ? Math.floor(qty / extra.buyQty) * extra.giveQty : 0;
  return { promo, promoPct, unit, total: Math.round(unit * qty), base: p.basePrice * qty, giveaway, freeQty, extraQty };
}
