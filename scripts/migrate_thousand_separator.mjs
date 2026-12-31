/**
 * Settings → "Number thousand separator" (src/lib/numberFormat.ts, src/lib/numberFormatServer.ts):
 *  - sync_schedule_settings.thousand_separator VARCHAR(1) NOT NULL DEFAULT ','
 *    (',' '.' ' ' or ''' — System Admin only; applies to quantities, prices and amounts system-wide).
 *
 * Only adds a column (safe for ADS, which shares the database). Dry run by default:
 *   node scripts/migrate_thousand_separator.mjs          # plan
 *   node scripts/migrate_thousand_separator.mjs --apply  # apply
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

const [[r]] = await db.query(
  `SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'sync_schedule_settings' AND column_name = 'thousand_separator'`
);
const ddl = "ALTER TABLE sync_schedule_settings ADD COLUMN thousand_separator VARCHAR(1) NOT NULL DEFAULT ','";
if (Number(r.n) > 0) {
  console.log("  sync_schedule_settings.thousand_separator already exists");
} else {
  console.log(`  ${ddl}`);
  if (APPLY) await db.query(ddl);
}
await db.end();
