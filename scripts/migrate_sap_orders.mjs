/**
 * SAP Sales Orders entered in the SAP client → the portal's Orders list (src/lib/sapOrderImport.ts):
 *  - orders.source       ENUM('portal','sap') NOT NULL DEFAULT 'portal' — 'sap' = copied from SAP
 *  - orders.sap_db       VARCHAR(50) NULL — the SAP company DB (HANA schema) it was copied from
 *  - orders.sap_version  VARCHAR(60) NULL — SAP's UpdateDate|UpdateTS|status when last copied
 *  - index (company_id, source)
 *
 * Only adds columns (safe for ADS, which shares the database). Dry run by default:
 *   node scripts/migrate_sap_orders.mjs          # plan
 *   node scripts/migrate_sap_orders.mjs --apply  # apply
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
  ["orders", "source", "ALTER TABLE orders ADD COLUMN source ENUM('portal','sap') NOT NULL DEFAULT 'portal' AFTER order_number"],
  ["orders", "sap_db", "ALTER TABLE orders ADD COLUMN sap_db VARCHAR(50) NULL AFTER sap_so_number"],
  ["orders", "sap_version", "ALTER TABLE orders ADD COLUMN sap_version VARCHAR(60) NULL AFTER sap_db"],
];
for (const [table, column, ddl] of steps) {
  if (await hasColumn(table, column)) {
    console.log(`  ${table}.${column} already exists`);
    continue;
  }
  console.log(`  ${ddl}`);
  if (APPLY) await db.query(ddl);
}
const [[ix]] = await db.query(
  `SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'orders' AND index_name = 'idx_orders_source'`
);
if (Number(ix.n) > 0) console.log("  index idx_orders_source already exists");
else {
  console.log("  CREATE INDEX idx_orders_source ON orders (company_id, source)");
  if (APPLY) await db.query("CREATE INDEX idx_orders_source ON orders (company_id, source)");
}
await db.end();
