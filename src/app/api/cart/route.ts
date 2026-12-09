import { NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * The signed-in customer's saved shopping cart (scripts/migrate_customer_carts.mjs).
 *
 *   GET /api/cart            → { items, updatedAt, ready }
 *   PUT /api/cart { items }  → replaces the saved cart (the storefront saves it
 *                              automatically a moment after every change)
 *
 * Lines stay until the customer removes them or checks them out (checkout
 * empties the cart → PUT { items: [] }). The browser re-prices a loaded cart
 * from the customer's current prices before showing it — the prices stored
 * here are never trusted for an order (POST /api/orders prices server-side).
 */
const MAX_LINES = 500;
const MAX_BYTES = 1_000_000;

/** Known CartItem fields only — anything else in the body is dropped. */
const STRING_FIELDS = [
  "sapItemCode", "itemName", "uom", "imageUrl", "promoGiveItemCode", "promoGiveItemName", "remark",
  "promotionCode", "promotionName", "giveawayCode", "giveawayName", "brandCode", "brandName", "promoPick", "giveQtyKey",
] as const;
const NUMBER_FIELDS = [
  "unitPrice", "originalPrice", "quantity", "discountPercent", "promoBuyQty", "promoGiveQty", "periodDiscPct", "contractDiscPct", "promoDiscPct",
] as const;

function cleanLine(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const code = typeof r.sapItemCode === "string" ? r.sapItemCode.trim() : "";
  const qty = Number(r.quantity);
  if (!code || !Number.isFinite(qty) || qty <= 0) return null;
  const out: Record<string, unknown> = {};
  for (const k of STRING_FIELDS) if (typeof r[k] === "string") out[k] = (r[k] as string).slice(0, 500);
  else if (r[k] === null) out[k] = null;
  for (const k of NUMBER_FIELDS) if (typeof r[k] === "number" && Number.isFinite(r[k])) out[k] = r[k];
  const g = r.extraGift as Record<string, unknown> | undefined;
  if (g && typeof g === "object" && Number(g.buyQty) > 0 && Number(g.giveQty) > 0) {
    out.extraGift = { code: typeof g.code === "string" ? g.code : null, name: typeof g.name === "string" ? g.name : null, buyQty: Number(g.buyQty), giveQty: Number(g.giveQty) };
  }
  const promoOf = (p: unknown) => {
    const o = p as Record<string, unknown> | undefined;
    if (!o || typeof o !== "object" || !Number.isFinite(Number(o.pct))) return undefined;
    return { code: typeof o.code === "string" ? o.code.slice(0, 50) : undefined, name: typeof o.name === "string" ? o.name.slice(0, 200) : undefined,
      pct: Number(o.pct), minQty: Number(o.minQty) > 1 ? Number(o.minQty) : undefined,
      qtyKey: typeof o.qtyKey === "string" ? o.qtyKey.slice(0, 80) : undefined };
  };
  if (promoOf(r.basePromo)) out.basePromo = promoOf(r.basePromo);
  if (Array.isArray(r.qtyPromos)) {
    const list = r.qtyPromos.slice(0, 20).map(promoOf).filter(Boolean);
    if (list.length) out.qtyPromos = list;
  }
  out.sapItemCode = code;
  out.quantity = qty;
  return out;
}

const missingTable = (e: unknown) => (e as { code?: string })?.code === "ER_NO_SUCH_TABLE";

export async function GET(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  try {
    const row = await queryOne<{ items: string; updated_at: string }>(
      `SELECT items, updated_at FROM customer_carts WHERE company_id = ? AND user_id = ?`, [getCompanyId(), user.id]
    );
    let items: unknown[] = [];
    try { items = row ? JSON.parse(row.items) : []; } catch { items = []; }
    return NextResponse.json({ items: Array.isArray(items) ? items : [], updatedAt: row?.updated_at ?? null, ready: true });
  } catch (e) {
    // Before the migration the cart simply isn't saved (works as before).
    if (missingTable(e)) return NextResponse.json({ items: [], updatedAt: null, ready: false });
    console.error("[Cart] load failed:", e);
    return NextResponse.json({ error: "Failed to load the cart" }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.items)) return NextResponse.json({ error: "items is required" }, { status: 400 });
  if (body.items.length > MAX_LINES) return NextResponse.json({ error: `At most ${MAX_LINES} cart lines` }, { status: 400 });
  const items = (body.items as unknown[]).map(cleanLine).filter((x): x is Record<string, unknown> => x !== null);
  const json = JSON.stringify(items);
  if (json.length > MAX_BYTES) return NextResponse.json({ error: "The cart is too large" }, { status: 413 });
  try {
    await query(
      `INSERT INTO customer_carts (company_id, user_id, items, item_count) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE items = VALUES(items), item_count = VALUES(item_count)`,
      [getCompanyId(), user.id, json, items.length]
    );
    return NextResponse.json({ success: true, count: items.length });
  } catch (e) {
    if (missingTable(e)) return NextResponse.json({ success: false, ready: false });
    console.error("[Cart] save failed:", e);
    return NextResponse.json({ error: "Failed to save the cart" }, { status: 500 });
  }
}
