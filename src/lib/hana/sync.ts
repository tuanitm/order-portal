import { readFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { withTableLocks } from "@/lib/db/tableLock";
import { swapInFreshTable } from "@/lib/db/idReset";
import { getCompanyId } from "@/lib/config";
import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { query, getPool } from "@/lib/db/connection";

/** One row as returned by promotion_program.sql's final SELECT. */
interface PromotionRow {
  doc_entry: number;
  promotion_code: string | null;
  promotion_name: string | null;
  create_date: string | Date | null;
  update_date: string | Date | null;
  begin_date: string | Date | null;
  end_date: string | Date | null;
  after_cus_disc: string | null;
  after_price_disc: string | null;
  disc_type: string | null;
  bp_grp_code: string | null;
  bp_grp_name: string | null;
  bp_code: string | null;
  bp_name: string | null;
  selling_grp_code: string | null;
  selling_grp_name: string | null;
  selling_item_code: string | null;
  selling_item_name: string | null;
  disc_pct: number | null;
  selling_qty: number | null;
  giving_item_code: string | null;
  giving_item_name: string | null;
  giving_qty: number | null;
  /** PM_SELLING_ITEMS.Type — '4' Item, 'UDO_PM_GRP_ITEM' Item Promotion Group, else Item group (OITB). */
  sel_type: string | null;
}

function toMySQLDate(value: string | Date | null): string | null {
  if (!value) return null;
  const iso = value instanceof Date ? value.toISOString() : value;
  return iso.slice(0, 10);
}

const CHUNK_SIZE = 1000;

/**
 * Whether `table` (in `schema`) has a column named `column` — used to
 * detect a company whose Promotion Management add-on install never fully
 * set up group-level promotions: in that case the "@PM_GRP_BP"/
 * "@PM_GRP_ITEM" UDO header table exists but was registered without the
 * usual system columns (no "DocEntry", among others), leaving it with only
 * Code/Name/U_Inactive — confirmed empirically against a real company
 * ("ADS") where "@PM_GRP_ITEM" has just those 3 columns while the sibling
 * "@PM_GRP_BP" has the full ~17-column UDO structure in the SAME schema.
 * Querying SYS.TABLE_COLUMNS (not attempting the join and catching the
 * error) keeps this a cheap, side-effect-free pre-check.
 */
async function hasColumn(schema: string, table: string, column: string): Promise<boolean> {
  const rows = await queryHana<{ cnt: number }>(
    `SELECT COUNT(*) AS "cnt" FROM SYS.TABLE_COLUMNS WHERE SCHEMA_NAME = '${schema.replace(/'/g, "''")}' AND TABLE_NAME = '${table.replace(/'/g, "''")}' AND COLUMN_NAME = '${column}'`
  );
  return (rows[0]?.cnt ?? 0) > 0;
}

/**
 * Removes a marked branch of promotion_program.sql — everything from
 * `-- @@${marker}_START` through `-- @@${marker}_END` inclusive, which
 * covers the `UNION ALL` right after the START marker and the whole SELECT
 * branch up to the END marker — leaving the CTE as just its first SELECT
 * branch. Throws if the markers aren't found, rather than silently
 * returning the unmodified (still-broken) SQL text.
 */
function stripBranch(sqlText: string, marker: string): string {
  // \r?\n around the markers — promotion_program.sql may have CRLF or LF line endings.
  const pattern = new RegExp(`\\r?\\n\\s*-- @@${marker}_START[\\s\\S]*?-- @@${marker}_END\\r?\\n`, "m");
  if (!pattern.test(sqlText)) {
    throw new Error(`[HANA] promotion_program.sql: could not find markers for ${marker} — has the file changed?`);
  }
  return sqlText.replace(pattern, "\n");
}

/**
 * Pull Promotion Discounts straight from SAP HANA (promotion_program.sql —
 * a CTE query SAP B1's own SQLQueries mechanism can't run anyway, since it
 * doesn't support WITH) and replace the local `promotion_discount` cache —
 * the only sync path for this table (the GT_Promotion_Detail.xlsx manual
 * import that used to stand in for this before HANA access was available
 * has been removed).
 *
 * The query's own BP_EXPANDED/ITEM_EXPANDED CTEs already resolve a BP-group
 * or item-group promotion down to each individual member BP/item (via a
 * live join against OCRD/OITM at query time) — unlike the SAP-Service-Layer
 * sourced data elsewhere in this app (contract_discount), which keeps
 * group-level rows and lets the app's own matching SQL expand them at
 * request time. That means:
 *   - bp_code/selling_item_code here are always a concrete CardCode/ItemCode
 *     once present (never a group code) — so bp_type/it_type are set to the
 *     "exact code" values ('2'/'4') for every row that has one, not a CG/IC
 *     group level.
 *   - group membership changes in SAP only take effect on the NEXT sync
 *     (the Service-Layer-sourced tables resolve group membership live, on
 *     every request instead) — an acceptable trade-off for a scheduled
 *     sync, just worth knowing.
 * A row with selling_item_code NULL is dropped, not synced as "applies to
 * all items" — the query's own ITEM_EXPANDED only covers item categories
 * D1/L1/A1/A2 (see promotion_program.sql), so NULL there means "excluded by
 * that filter", not "no item restriction". bp_code NULL IS kept as-is
 * (bp_type NULL too) — that matches this app's own established convention
 * elsewhere for "applies to every customer" (see promotionMatchSql in
 * src/app/api/products/route.ts).
 */
/** Has promotion_discount.sel_type (scripts/migrate_promotion_sel_type.mjs)? Checked once per process. */
let selTypeReady: Promise<boolean> | null = null;
let selTypeCheckedAt = 0;
export function promotionSelTypeReady(): Promise<boolean> {
  if (!selTypeReady) {
    selTypeCheckedAt = Date.now();
    // LIMIT 0 probe — instant, unlike an information_schema lookup.
    selTypeReady = query(`SELECT sel_type FROM promotion_discount LIMIT 0`).then(() => true).catch(() => false);
  }
  const p = selTypeReady;
  // Not there yet → check again a minute later (after the migration runs); there → for good.
  p.then((ok) => { if (!ok && Date.now() - selTypeCheckedAt > 60_000) selTypeReady = null; });
  return p;
}

const groupColumnCache = new Map<string, { at: number; v: [boolean, boolean] }>();

/** promotion_program.sql with the schema filled in and any branch this company can't run removed. */
async function buildPromotionSql(): Promise<string> {
  const schema = getHanaSchema();
  const sqlPath = join(/*turbopackIgnore: true*/ process.cwd(), "promotion_program.sql");
  let sqlText = readFileSync(sqlPath, "utf-8").replace(
    /"@PM_HEADER"|"PM_APPLYBP"|"PM_SELLING_ITEMS"|"@PM_GRP_BP"|"PM_GRP_BP_DETAILS"|"@PM_GRP_ITEM"|"PM_GRP_ITEM_DETAILS"|"OCRD"|"OITM"|"OITB"/g,
    (m) => `"${schema}".${m}`
  );

  // Degrade gracefully for a company whose "@PM_GRP_BP"/"@PM_GRP_ITEM" UDO
  // was never fully set up (missing DocEntry — see hasColumn's own
  // comment): drop that group-level branch from the CTE entirely rather
  // than let the whole sync fail to even compile. Single-BP/single-item
  // promotions (the other branch of each CTE) are unaffected either way.
  // The add-on's table layout doesn't change between syncs — checked once per schema per 30 min.
  const cached = groupColumnCache.get(schema);
  const [hasBpGroupDocEntry, hasItemGroupDocEntry] = cached && Date.now() - cached.at < 30 * 60_000
    ? cached.v
    : await Promise.all([hasColumn(schema, "@PM_GRP_BP", "DocEntry"), hasColumn(schema, "@PM_GRP_ITEM", "DocEntry")]);
  groupColumnCache.set(schema, { at: cached && Date.now() - cached.at < 30 * 60_000 ? cached.at : Date.now(), v: [hasBpGroupDocEntry, hasItemGroupDocEntry] });
  if (!hasBpGroupDocEntry) {
    console.warn(`[HANA] "${schema}"."@PM_GRP_BP" has no DocEntry column — skipping BP-group-level promotions for this sync`);
    sqlText = stripBranch(sqlText, "BP_GROUP_BRANCH");
  }
  if (!hasItemGroupDocEntry) {
    console.warn(`[HANA] "${schema}"."@PM_GRP_ITEM" has no DocEntry column — skipping item-group-level promotions for this sync`);
    sqlText = stripBranch(sqlText, "ITEM_GROUP_BRANCH");
  }
  return sqlText;
}

/** promotion_discount columns written by both syncs (priority at PRIORITY_COL). */
function promotionColumns(withSelType: boolean): string {
  return `company_id, doc_entry, promotion_code, promotion_name, create_date, update_date, begin_date, end_date,
           after_cus_disc, after_price_disc,
           bp_grp_code, bp_grp_name, bp_type, bp_code, bp_name,
           selling_grp_code, selling_grp_name, it_type, selling_item_code, selling_item_name,
           disc_pct, selling_qty, giving_item_code, giving_item_name, giving_qty, priority, last_synced${withSelType ? ", sel_type" : ""}`;
}
const PRIORITY_COL = 25; // position of `priority` in promotionColumns() / each values row
const LAST_SYNCED_COL = 26;

/** HANA rows → promotion_discount value rows (rows without an item / discount / gift dropped). */
function promotionValues(rows: PromotionRow[], withSelType: boolean, now: Date): { values: unknown[][]; rowsSkipped: number } {
  const values: unknown[][] = [];
  let rowsSkipped = 0;
  const companyId = getCompanyId(); // once — it reads the config, far too slow per row (75k rows ≈ 2 s)
  for (const r of rows) {
    if (!r.selling_item_code) {
      rowsSkipped++;
      continue;
    }
    if (r.disc_pct === null && !r.giving_item_code) {
      rowsSkipped++;
      continue;
    }
    values.push([
      companyId,
      r.doc_entry,
      r.promotion_code,
      r.promotion_name,
      toMySQLDate(r.create_date),
      toMySQLDate(r.update_date),
      toMySQLDate(r.begin_date),
      toMySQLDate(r.end_date),
      r.after_cus_disc ?? null,
      r.after_price_disc ?? null,
      r.bp_grp_code,
      r.bp_grp_name,
      r.bp_code ? "2" : null, // see doc comment: always an exact CardCode once present, never a group
      r.bp_code,
      r.bp_name,
      r.selling_grp_code,
      r.selling_grp_name,
      "4", // always an exact ItemCode — rows with no item were already skipped above
      r.selling_item_code,
      r.selling_item_name,
      r.disc_pct,
      r.selling_qty,
      r.giving_item_code,
      r.giving_item_name,
      r.giving_qty,
      null, // priority — filled in under the table lock
      now,
      ...(withSelType ? [r.sel_type ?? null] : []),
    ]);
  }
  return { values, rowsSkipped };
}

/** Portal-set program priority (Admin → Promotion Program) isn't in SAP — read it to carry over. Call under the table lock. */
async function programPriorities(conn: { query: (sql: string, params?: unknown[]) => Promise<unknown> }): Promise<Map<string, number>> {
  const [pr] = (await conn.query(
    `SELECT promotion_code, MIN(priority) AS priority FROM promotion_discount
      WHERE company_id = ? AND priority IS NOT NULL AND promotion_code IS NOT NULL GROUP BY promotion_code`,
    [getCompanyId()]
  )) as [{ promotion_code: string; priority: number }[]];
  return new Map(pr.map((r) => [r.promotion_code, Number(r.priority)]));
}

export async function syncPromotionDiscountsFromHana(): Promise<{ rowsSynced: number; rowsSkipped: number }> {
  const sqlText = await buildPromotionSql();
  const rows = await queryHana<PromotionRow>(sqlText);
  // promotion_discount.sel_type (Item type) — after scripts/migrate_promotion_sel_type.mjs.
  const withSelType = await promotionSelTypeReady();
  const { values, rowsSkipped } = promotionValues(rows, withSelType, new Date());

  // Loaded into a fresh copy of the table and swapped in atomically, instead
  // of DELETE + INSERT in place: every sync replaces ~720k rows, and in-place
  // inserts burned that many ids each time (12M+ after a few weeks, on an
  // INT column). A fresh table numbers from 1 again on every sync. Other
  // companies sharing this database keep their rows (copied across as-is).
  const columns = promotionColumns(withSelType);
  await withTableLocks(["promotion_discount"], () =>
    swapInFreshTable("promotion_discount", async (conn, fresh) => {
      // Carry each program's portal-set priority over to its fresh rows. Read under the
      // lock, which the priority edit takes too, so no edit is lost.
      const priorityByProgram = await programPriorities(conn);
      if (priorityByProgram.size) {
        for (const v of values) v[PRIORITY_COL] = priorityByProgram.get(String(v[2])) ?? null; // v[2] = promotion_code
      }
      await conn.query(
        `INSERT INTO \`${fresh}\` (${columns}) SELECT ${columns} FROM promotion_discount WHERE company_id <> ? ORDER BY id`,
        [getCompanyId()]
      );
      for (let i = 0; i < values.length; i += CHUNK_SIZE) {
        await conn.query(`INSERT INTO \`${fresh}\` (${columns}) VALUES ?`, [values.slice(i, i + CHUNK_SIZE)]);
      }
    })
  );
  return { rowsSynced: values.length, rowsSkipped };
}

const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;

const KEY_SEP = String.fromCharCode(31);
const DATE_COLS = [4, 5, 6, 7];
const DECIMAL_COLS = [20, 21, 24]; // disc_pct, selling_qty, giving_qty

/**
 * One promotion_discount row as a comparable key — everything SAP decides (not id / priority /
 * last_synced), MD5 of the values joined by U+001F. promotionKeySql builds the very same string in
 * MySQL, so the local slice comes back as (id, hash) instead of whole rows.
 */
function promotionRowKey(v: unknown[], withSelType: boolean): string {
  const norm = (x: unknown, i: number): string => {
    if (x === null || x === undefined || x === "") return "";
    if (x instanceof Date) return x.toISOString().slice(0, 10);
    if (DECIMAL_COLS.includes(i)) {
      // DECIMAL(…,2) locally, which rounds half away from zero (28.775 → 28.78; JS toFixed gives 28.77).
      const n = Number(x);
      return ((Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-7)) / 100).toFixed(2);
    }
    if (DATE_COLS.includes(i)) return String(x).slice(0, 10);
    return String(x);
  };
  const parts = v.map(norm).filter((_, i) => i !== PRIORITY_COL && i !== LAST_SYNCED_COL && (withSelType || i <= LAST_SYNCED_COL));
  return createHash("md5").update(parts.join(KEY_SEP), "utf8").digest("hex");
}

/** SQL for the same MD5 as promotionRowKey, over promotion_discount's own columns. */
function promotionKeySql(withSelType: boolean): string {
  const cols = promotionColumns(withSelType).split(",").map((c) => c.trim());
  const parts = cols
    .map((c, i) => ({ c, i }))
    .filter(({ i }) => i !== PRIORITY_COL && i !== LAST_SYNCED_COL)
    .map(({ c, i }) => DATE_COLS.includes(i) ? `IFNULL(DATE_FORMAT(${c}, '%Y-%m-%d'), '')` : `IFNULL(CAST(${c} AS CHAR), '')`);
  return `MD5(CONCAT_WS(CHAR(31 USING utf8mb4), ${parts.join(", ")}))`;
}

/**
 * Promotion programs for ONE user's data permission only (the ⟳ in Create
 * sales order): the same promotion_program.sql, limited in HANA to these
 * customers (plus programs for every customer — bp_code NULL) and these
 * selling items. The local rows of that same slice are compared with SAP's and
 * only the differences written (rows gone → deleted, new / changed →
 * inserted), so a sync that finds nothing new writes nothing and the rest of
 * the table — other users' customers and items — is untouched. The scheduled
 * full sync stays the authority for everything.
 */
export async function syncPromotionDiscountsScoped(scope: { bpCodes: string[]; itemCodes: string[] }): Promise<{
  rows: number; inserted: number; deleted: number; ms: number; hanaMs: number;
}> {
  const started = Date.now();
  const bpCodes = [...new Set(scope.bpCodes.filter(Boolean))];
  const itemCodes = [...new Set(scope.itemCodes.filter(Boolean))];
  if (!bpCodes.length || !itemCodes.length) return { rows: 0, inserted: 0, deleted: 0, ms: 0, hanaMs: 0 };

  const base = await buildPromotionSql();
  if (!base.includes("-- @@SCOPE_FILTER")) throw new Error("[HANA] promotion_program.sql: the @@SCOPE_FILTER marker is missing — has the file changed?");
  const sqlText = base.replace(
    "-- @@SCOPE_FILTER",
    `AND (BP."BPCode" IS NULL OR BP."BPCode" IN (${bpCodes.map(lit).join(",")}))\nAND IT."SellingItemCode" IN (${itemCodes.map(lit).join(",")})`
  );
  const rows = await queryHana<PromotionRow>(sqlText);
  const hanaMs = Date.now() - started;
  const withSelType = await promotionSelTypeReady();
  const { values } = promotionValues(rows, withSelType, new Date());
  const columns = promotionColumns(withSelType);

  let inserted = 0, deleted = 0;
  await withTableLocks(["promotion_discount"], async () => {
    const conn = await getPool().getConnection();
    try {
      // The same slice, locally — in two steps: the slice's ids from the covering index
      // (company_id, selling_item_code, bp_code) only, then just those rows by primary key.
      // Reading full rows by item or by customer alone pulls in every other customer's / item's rows.
      const have = new Map<string, number[]>(); // key → ids
      const bpSet = new Set(bpCodes);
      const ids: number[] = [];
      for (let i = 0; i < itemCodes.length; i += 500) {
        const [rs] = await conn.query(
          `SELECT id, bp_code FROM promotion_discount FORCE INDEX (idx_company_item_bp) WHERE company_id = ? AND selling_item_code IN (?)`,
          [getCompanyId(), itemCodes.slice(i, i + 500)]
        );
        for (const r of rs as { id: number; bp_code: string | null }[]) if (r.bp_code === null || bpSet.has(r.bp_code)) ids.push(Number(r.id));
      }
      const keySql = promotionKeySql(withSelType);
      for (let i = 0; i < ids.length; i += 10000) {
        const [rs] = await conn.query(`SELECT id, ${keySql} AS k FROM promotion_discount WHERE id IN (?)`, [ids.slice(i, i + 10000)]);
        for (const r of rs as { id: number; k: string }[]) {
          const list = have.get(r.k) ?? [];
          list.push(Number(r.id));
          have.set(r.k, list);
        }
      }
      const toInsert: unknown[][] = [];
      for (const v of values) {
        const key = promotionRowKey(v, withSelType);
        const ids = have.get(key);
        if (ids?.length) ids.pop(); // unchanged — keep the local row
        else toInsert.push(v);
      }
      const toDelete = [...have.values()].flat();
      if (!toInsert.length && !toDelete.length) return;

      await conn.beginTransaction();
      if (toInsert.length) {
        const priorityByProgram = await programPriorities(conn);
        for (const v of toInsert) v[PRIORITY_COL] = priorityByProgram.get(String(v[2])) ?? null;
      }
      for (let i = 0; i < toDelete.length; i += CHUNK_SIZE) {
        await conn.query(`DELETE FROM promotion_discount WHERE id IN (?)`, [toDelete.slice(i, i + CHUNK_SIZE)]);
      }
      for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
        await conn.query(`INSERT INTO promotion_discount (${columns}) VALUES ?`, [toInsert.slice(i, i + CHUNK_SIZE)]);
      }
      await conn.commit();
      inserted = toInsert.length;
      deleted = toDelete.length;
    } catch (e) {
      await conn.rollback().catch(() => undefined);
      throw e;
    } finally {
      conn.release();
    }
  }, { waitSeconds: 15 }); // a user is waiting — don't queue behind a full sync for minutes
  return { rows: values.length, inserted, deleted, ms: Date.now() - started, hanaMs };
}
