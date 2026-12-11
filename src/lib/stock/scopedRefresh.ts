import { getPool } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { queryHanaInventoryByWarehouse, queryHanaBatchStock } from "@/lib/hana/inventoryQuery";
import { withTableLocks } from "@/lib/db/tableLock";
import { computeBatchShelfLifePct } from "@/lib/sap-b1/sync";

/**
 * Stock for ONE user's data permission only (the ⟳ Sync in Create sales
 * order): their warehouses × their items, straight from HANA (the same
 * "QRM_Inventory by Warehouse" numbers as the scheduled sync, and the batch
 * shelf-life rows from OBTQ / OBTN). Only rows that changed are written, in
 * all three stock tables — item_warehouse_stock (option 1),
 * item_warehouse_stock_live (option 2) and item_batch_shelf_stock — and only
 * inside that slice: other warehouses and items are left alone.
 */
export async function refreshStockForScope(warehouses: string[], itemCodes: string[]): Promise<{
  rows: number; changed: number; removed: number; batches: number; ms: number;
}> {
  const started = Date.now();
  const whs = [...new Set(warehouses.filter(Boolean))];
  const items = [...new Set(itemCodes.filter(Boolean))];
  if (!whs.length || !items.length) return { rows: 0, changed: 0, removed: 0, batches: 0, ms: 0 };
  const companyId = getCompanyId();

  const [rows, batches] = await Promise.all([
    queryHanaInventoryByWarehouse(whs, undefined, { includeOnOrderOnly: true, itemCodes: items }),
    queryHanaBatchStock(whs, { itemCodes: items }),
  ]);
  const stamp = new Date(Math.floor(started / 1000) * 1000);
  const key = (item: string, wh: string) => `${item}|${wh}`;
  const fresh = new Map(rows.map((r) => [key(r.item_code, r.whs_code), r]));
  const num = (v: unknown) => Number(v) || 0;
  let changed = 0, removed = 0;

  /** Rows of this slice in `table` (chunked by item). */
  const readSlice = async (conn: import("mysql2/promise").PoolConnection, table: string, cols: string) => {
    const out = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < items.length; i += 500) {
      const [rs] = await conn.query(
        `SELECT sap_item_code, warehouse_code, ${cols} FROM ${table} WHERE company_id = ? AND warehouse_code IN (?) AND sap_item_code IN (?)`,
        [companyId, whs, items.slice(i, i + 500)]
      );
      for (const r of rs as Record<string, unknown>[]) out.set(key(String(r.sap_item_code), String(r.warehouse_code)), r);
    }
    return out;
  };

  // ── item_warehouse_stock (scheduled-sync table, option 1) ──
  await withTableLocks(["item_warehouse_stock"], async () => {
    const conn = await getPool().getConnection();
    try {
      const have = await readSlice(conn, "item_warehouse_stock", "in_stock, committed, ordered");
      const upserts: unknown[][] = [];
      for (const [k, r] of fresh) {
        const h = have.get(k);
        if (h && num(h.in_stock) === num(r.on_hand) && num(h.committed) === num(r.committed) && num(h.ordered) === num(r.ordered)) continue;
        upserts.push([companyId, r.item_code, r.whs_code, num(r.on_hand), num(r.committed), num(r.ordered), stamp]);
      }
      const gone = [...have.keys()].filter((k) => !fresh.has(k));
      if (upserts.length || gone.length) {
        await conn.beginTransaction();
        for (let i = 0; i < upserts.length; i += 500) {
          await conn.query(
            `INSERT INTO item_warehouse_stock (company_id, sap_item_code, warehouse_code, in_stock, committed, ordered, last_synced) VALUES ?
             ON DUPLICATE KEY UPDATE in_stock = VALUES(in_stock), committed = VALUES(committed), ordered = VALUES(ordered), last_synced = VALUES(last_synced)`,
            [upserts.slice(i, i + 500)]
          );
        }
        for (let i = 0; i < gone.length; i += 500) {
          await conn.query(`DELETE FROM item_warehouse_stock WHERE company_id = ? AND (sap_item_code, warehouse_code) IN (?)`, [companyId, gone.slice(i, i + 500).map((k) => k.split("|"))]);
        }
        await conn.commit();
      }
      changed = upserts.length;
      removed = gone.length;
    } catch (e) {
      await conn.rollback().catch(() => undefined);
      throw e;
    } finally {
      conn.release();
    }
  }, { waitSeconds: 15 }); // a user is waiting — don't queue behind a full sync for minutes

  // ── item_warehouse_stock_live (live stock, option 2) — optional table ──
  {
    const conn = await getPool().getConnection();
    try {
      const have = await readSlice(conn, "item_warehouse_stock_live", "in_stock, committed");
      const live = [...fresh.values()].filter((r) => num(r.on_hand) !== 0 || num(r.committed) !== 0);
      const liveKeys = new Set(live.map((r) => key(r.item_code, r.whs_code)));
      const upserts = live
        .filter((r) => { const h = have.get(key(r.item_code, r.whs_code)); return !h || num(h.in_stock) !== num(r.on_hand) || num(h.committed) !== num(r.committed); })
        .map((r) => [companyId, r.item_code, r.whs_code, num(r.on_hand), num(r.committed), stamp]);
      const gone = [...have.keys()].filter((k) => !liveKeys.has(k));
      if (upserts.length || gone.length) {
        await conn.beginTransaction();
        for (let i = 0; i < upserts.length; i += 500) {
          await conn.query(
            `INSERT INTO item_warehouse_stock_live (company_id, sap_item_code, warehouse_code, in_stock, committed, refreshed_at) VALUES ?
             ON DUPLICATE KEY UPDATE in_stock = VALUES(in_stock), committed = VALUES(committed), refreshed_at = VALUES(refreshed_at)`,
            [upserts.slice(i, i + 500)]
          );
        }
        for (let i = 0; i < gone.length; i += 500) {
          await conn.query(`DELETE FROM item_warehouse_stock_live WHERE company_id = ? AND (sap_item_code, warehouse_code) IN (?)`, [companyId, gone.slice(i, i + 500).map((k) => k.split("|"))]);
        }
        await conn.commit();
      }
    } catch (e) {
      await conn.rollback().catch(() => undefined);
      console.warn("[Stock] live table refresh for a user's scope failed:", e instanceof Error ? e.message : e);
    } finally {
      conn.release();
    }
  }

  // ── item_batch_shelf_stock — usable qty per shelf-life % (same grouping as replaceBatchStock) ──
  const grouped = new Map<string, Map<string, number>>();
  for (const b of batches) {
    const raw = computeBatchShelfLifePct(b.mnf_date, b.exp_date);
    const pct = raw === null ? "" : (Math.round(raw * 100) / 100).toFixed(2);
    const k = key(b.item_code, b.warehouse_code);
    const m = grouped.get(k) ?? new Map<string, number>();
    m.set(pct, (m.get(pct) ?? 0) + Number(b.qty));
    grouped.set(k, m);
  }
  const sig = (m: Map<string, number>) => [...m.entries()].map(([p, q]) => `${p}=${Number(q).toFixed(3)}`).sort().join(";");
  {
    const conn = await getPool().getConnection();
    try {
      const have = new Map<string, Map<string, number>>();
      for (let i = 0; i < items.length; i += 500) {
        const [rs] = await conn.query(
          `SELECT sap_item_code, warehouse_code, shelf_life_pct, qty FROM item_batch_shelf_stock WHERE company_id = ? AND warehouse_code IN (?) AND sap_item_code IN (?)`,
          [companyId, whs, items.slice(i, i + 500)]
        );
        for (const r of rs as { sap_item_code: string; warehouse_code: string; shelf_life_pct: string | null; qty: string }[]) {
          const k = key(r.sap_item_code, r.warehouse_code);
          const m = have.get(k) ?? new Map<string, number>();
          const p = r.shelf_life_pct === null ? "" : Number(r.shelf_life_pct).toFixed(2);
          m.set(p, (m.get(p) ?? 0) + Number(r.qty));
          have.set(k, m);
        }
      }
      const changedKeys = [...new Set([...grouped.keys(), ...have.keys()])]
        .filter((k) => sig(grouped.get(k) ?? new Map()) !== sig(have.get(k) ?? new Map()));
      if (changedKeys.length) {
        await conn.beginTransaction();
        for (const k of changedKeys) {
          const [item, wh] = k.split("|");
          await conn.query(`DELETE FROM item_batch_shelf_stock WHERE company_id = ? AND sap_item_code = ? AND warehouse_code = ?`, [companyId, item, wh]);
          const m = grouped.get(k);
          if (m?.size) {
            let seq = 0;
            await conn.query(
              `INSERT INTO item_batch_shelf_stock (company_id, sap_item_code, warehouse_code, seq, shelf_life_pct, qty, refreshed_at) VALUES ?`,
              [[...m.entries()].map(([p, q]) => [companyId, item, wh, ++seq, p === "" ? null : Number(p), q, stamp])]
            );
          }
        }
        await conn.commit();
      }
    } catch (e) {
      await conn.rollback().catch(() => undefined);
      console.warn("[Stock] batch shelf-life refresh for a user's scope failed:", e instanceof Error ? e.message : e);
    } finally {
      conn.release();
    }
  }

  return { rows: rows.length, changed, removed, batches: batches.length, ms: Date.now() - started };
}
