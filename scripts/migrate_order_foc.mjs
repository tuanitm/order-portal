/**
 * FOC orders (src/lib/orderFoc.ts) — one orders column:
 *  - is_foc TINYINT(1) NOT NULL DEFAULT 0 — the "FOC" tick on the Admin / Sales create-order
 *    dialog (Settings → FOC customers only): every line free (Base Price / Unit Price / FOC
 *    Price 0, no discount, promotion or gift), like SAP SO SOO261027032.
 * Plus Settings → "FOC fixed reason": sync_schedule_settings.foc_fixed_reason TEXT NULL —
 *   "OTIC0101=302001, …": customers whose every SO line must carry that Reason (SAP rule
 *   131001709 "[Reason] must be '302001-FOC' for this order").
 *
 * Only adds columns (safe for ADS, which shares the database). Dry run by default:
 *   node scripts/migrate_order_foc.mjs          # plan
 *   node scripts/migrate_order_foc.mjs --apply  # apply
 */
import mysql from "mysql2/promise";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const APPLY = process.argv.includes("--apply");
const config = JSON.parse(readFileSync(join(root, "config.json"), "utf-8"));

function secret(name) {
  const env = readFileSync(join(root, ".env"), "utf-8");
  const raw = (env.match(new RegExp(`${name}=["']?([^"'\\r\\n]+)["']?`)) || [])[1] || "";
  const token = raw.replace(/^FERNET:/, "");
  if (!token.startsWith("gAAAAA")) return raw;
  const key = join(root, "scripts", ".encryption_key");
  return execSync(`python -c "from cryptography.fernet import Fernet; print(Fernet(open(r'${key}','rb').read()).decrypt(b'${token}').decode(), end='')"`, { encoding: "utf-8" });
}

const db = await mysql.createConnection({
  host: process.env.MYSQL_HOST || config.mysql.dbIp, port: Number(process.env.MYSQL_PORT) || config.mysql.dbPort,
  user: config.mysql.dpUser, password: secret("MYSQL_DB_PASS"), database: config.mysql.dbName, charset: "utf8mb4",
});
console.log(`${config.mysql.dbName} — ${APPLY ? "APPLYING" : "dry run (add --apply)"}`);

async function hasColumn(table, column) {
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`,
    [table, column]
  );
  return Number(r.n) > 0;
}

const steps = [
  ["orders", "is_foc", "ALTER TABLE orders ADD COLUMN is_foc TINYINT(1) NOT NULL DEFAULT 0"],
  ["sync_schedule_settings", "foc_fixed_reason", "ALTER TABLE sync_schedule_settings ADD COLUMN foc_fixed_reason TEXT NULL"],
];
for (const [table, column, ddl] of steps) {
  if (await hasColumn(table, column)) {
    console.log(`  ${table}.${column} already exists`);
    continue;
  }
  console.log(`  ${ddl}`);
  if (APPLY) await db.query(ddl);
}
// Seed: OTIC0101 is the customer SAP's rule 131001709 applies to today (every 2026 line is 302001-FOC).
const SEED = "OTIC0101=302001";
if (await hasColumn("sync_schedule_settings", "foc_fixed_reason")) {
  const [[cur]] = await db.query(`SELECT foc_fixed_reason FROM sync_schedule_settings LIMIT 1`);
  if (!cur || !cur.foc_fixed_reason) {
    console.log(`  UPDATE sync_schedule_settings SET foc_fixed_reason = '${SEED}' WHERE foc_fixed_reason IS NULL`);
    if (APPLY) await db.query(`UPDATE sync_schedule_settings SET foc_fixed_reason = ? WHERE foc_fixed_reason IS NULL`, [SEED]);
  }
} else if (!APPLY) {
  console.log(`  UPDATE sync_schedule_settings SET foc_fixed_reason = '${SEED}' WHERE foc_fixed_reason IS NULL  (after the column is added)`);
}
await db.end();
