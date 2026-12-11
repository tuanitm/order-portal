import { query } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import type { AdminSession } from "@/lib/auth/adminSession";
import { getPromotionAllowedGroups, getAllowedBrandCodes } from "@/lib/adminScope";
import { getOrderWarehouses } from "@/lib/adminOrderCreate";
import { syncPromotionDiscountsScoped } from "@/lib/hana/sync";
import { refreshStockForScope } from "@/lib/stock/scopedRefresh";

/**
 * "⟳ Sync SAP" in Create sales order / Edit order (Admin, Sales, …): the
 * user refreshes promotion programs and stock from SAP themselves, limited to
 * their own data permission — unlike System Admin's full syncs:
 *   promotions: their customers (customer groups / channels → BP codes) ×
 *               their items (item groups ∩ brands → item codes)
 *   stock:      their warehouses × the same items
 * Both run at once, straight from HANA, and write only what changed.
 * One run per user at a time; pressed again within COOLDOWN_MS → the last result.
 */
export interface UserSyncScope { bpCodes: string[]; itemCodes: string[]; warehouses: string[] }

export async function userSyncScope(session: AdminSession): Promise<UserSyncScope> {
  const companyId = getCompanyId();
  const { customerGroupCodes, itemGroupCodes } = await getPromotionAllowedGroups(session);
  const brands = getAllowedBrandCodes(session);
  const ph = (n: number) => Array(n).fill("?").join(",");

  let bpCodes: string[] = [];
  if (customerGroupCodes === null) {
    bpCodes = (await query<{ c: string }[]>(`SELECT sap_card_code AS c FROM customers WHERE company_id = ?`, [companyId])).map((r) => r.c);
  } else if (customerGroupCodes.size) {
    const g = [...customerGroupCodes];
    bpCodes = (await query<{ c: string }[]>(
      `SELECT sap_card_code AS c FROM customers WHERE company_id = ? AND (cus_grp01 IN (${ph(g.length)}) OR cus_grp02 IN (${ph(g.length)}) OR cus_grp03 IN (${ph(g.length)}))`,
      [companyId, ...g, ...g, ...g]
    )).map((r) => r.c);
  }

  let itemCodes: string[] = [];
  if (!(brands && brands.size === 0) && !(itemGroupCodes && itemGroupCodes.size === 0)) {
    const where: string[] = ["company_id = ?"];
    const params: string[] = [companyId];
    if (itemGroupCodes) {
      const g = [...itemGroupCodes];
      where.push(`(${["01", "02", "03", "04", "05", "06"].map((n) => `item_cat${n} IN (${ph(g.length)})`).join(" OR ")})`);
      for (let i = 0; i < 6; i++) params.push(...g);
    }
    if (brands) {
      where.push(`brand_code IN (${ph(brands.size)})`);
      params.push(...brands);
    }
    itemCodes = (await query<{ c: string }[]>(`SELECT sap_item_code AS c FROM items WHERE ${where.join(" AND ")}`, params)).map((r) => r.c);
  }

  const warehouses = (await getOrderWarehouses(session)).map((w) => w.code);
  return { bpCodes, itemCodes, warehouses };
}

export interface UserSyncResult {
  syncedAt: string;
  cached: boolean;
  ms: number;
  scope: { customers: number; items: number; warehouses: string[] };
  promotions: { rows: number; inserted: number; deleted: number; ms: number } | { error: string };
  stock: { rows: number; changed: number; removed: number; batches: number; ms: number } | { error: string };
}

const COOLDOWN_MS = 20_000;
const running = new Map<number, Promise<UserSyncResult>>();
const last = new Map<number, UserSyncResult>();

export function runUserSapSync(session: AdminSession): Promise<UserSyncResult> {
  const key = session.adminId ?? 0;
  const inFlight = running.get(key);
  if (inFlight) return inFlight;
  const prev = last.get(key);
  if (prev && Date.now() - new Date(prev.syncedAt).getTime() < COOLDOWN_MS) return Promise.resolve({ ...prev, cached: true });
  const p = (async (): Promise<UserSyncResult> => {
    const started = Date.now();
    const scope = await userSyncScope(session);
    const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
    const [promotions, stock] = await Promise.all([
      syncPromotionDiscountsScoped({ bpCodes: scope.bpCodes, itemCodes: scope.itemCodes })
        .then(({ rows, inserted, deleted, ms }) => ({ rows, inserted, deleted, ms }))
        .catch((e) => { console.error("[User SAP sync] promotions failed:", e); return { error: msg(e) }; }),
      refreshStockForScope(scope.warehouses, scope.itemCodes)
        .catch((e) => { console.error("[User SAP sync] stock failed:", e); return { error: msg(e) }; }),
    ]);
    const result: UserSyncResult = {
      syncedAt: new Date().toISOString(), cached: false, ms: Date.now() - started,
      scope: { customers: scope.bpCodes.length, items: scope.itemCodes.length, warehouses: scope.warehouses },
      promotions, stock,
    };
    last.set(key, result);
    return result;
  })().finally(() => running.delete(key));
  running.set(key, p);
  return p;
}
