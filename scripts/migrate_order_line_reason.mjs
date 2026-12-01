/**
 * FOC Sales Order lines (src/lib/orderReasons.ts) — three order_lines columns
 * mapped to the SAP Sales Order line UDFs:
 *  - reason_code    VARCHAR(50)    → RDR1.U_Reason (code of "@MDM_GE_REASON")
 *  - foc_price      DECIMAL(18,2)  → RDR1.U_FOCPrice
 *  - foc_line_total DECIMAL(18,2)  → RDR1.U_FOCLineTotal
 * A line with a FOC reason (302001 / 302002 / 302003) has Unit Price 0.
 * Plus Settings → "FOC customers": sync_schedule_settings.foc_customers TEXT NULL
 * (comma-separated SAP customer codes allowed to get Reason / FOC lines).
 *
 * Only adds columns (safe for ADS, which shares the database). Dry run by default:
 *   node scripts/migrate_order_line_reason.mjs          # plan
 *   node scripts/migrate_order_line_reason.mjs --apply  # apply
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
  ["order_lines", "reason_code", "ALTER TABLE order_lines ADD COLUMN reason_code VARCHAR(50) NULL AFTER giveaway_promotion_name"],
  ["order_lines", "foc_price", "ALTER TABLE order_lines ADD COLUMN foc_price DECIMAL(18,2) NULL AFTER reason_code"],
  ["order_lines", "foc_line_total", "ALTER TABLE order_lines ADD COLUMN foc_line_total DECIMAL(18,2) NULL AFTER foc_price"],
  ["sync_schedule_settings", "foc_customers", "ALTER TABLE sync_schedule_settings ADD COLUMN foc_customers TEXT NULL"],
];
for (const [table, column, ddl] of steps) {
  if (await hasColumn(table, column)) {
    console.log(`  ${table}.${column} already exists`);
    continue;
  }
  console.log(`  ${ddl}`);
  if (APPLY) await db.query(ddl);
}
await db.end();
