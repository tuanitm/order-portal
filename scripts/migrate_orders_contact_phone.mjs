/**
 * orders.contact_phone VARCHAR(20) → VARCHAR(50), the same size as
 * customers.phone (SAP BP phone) — some customers have two numbers there
 * ("066.3626491 - 0913.739.045", 26 characters), which broke placing /
 * self-creating their orders ("Data too long for column 'contact_phone'").
 * The edit screens already allow 50.
 *
 * Only widens the column (existing values all still fit; safe for ADS, which
 * shares the database). Dry run by default:
 *   node scripts/migrate_orders_contact_phone.mjs          # plan
 *   node scripts/migrate_orders_contact_phone.mjs --apply  # apply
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
const [[col]] = await db.query(
  `SELECT character_maximum_length AS len, is_nullable AS nullable, column_default AS dflt FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'orders' AND column_name = 'contact_phone'`
);
console.log(`${config.mysql.dbName} — ${APPLY ? "APPLYING" : "dry run (add --apply)"}`);
if (!col) {
  console.log("  orders.contact_phone not found — nothing to do");
} else if (Number(col.len) >= 50) {
  console.log(`  orders.contact_phone is already VARCHAR(${col.len})`);
} else {
  // Keep NULL / NOT NULL as it is.
  const ddl = `ALTER TABLE orders MODIFY COLUMN contact_phone VARCHAR(50) ${col.nullable === "YES" ? "NULL" : "NOT NULL"}${col.dflt !== null && col.dflt !== undefined ? ` DEFAULT ${db.escape(col.dflt)}` : ""}`;
  console.log(`  ${ddl}   (was VARCHAR(${col.len}))`);
  if (APPLY) await db.query(ddl);
}
await db.end();
