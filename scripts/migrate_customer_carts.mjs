/**
 * Saved shopping cart (storefront): one row per customer login holding the
 * cart lines, so the cart survives refresh / closing the browser / logout and
 * follows the customer to another device. Lines leave the cart only when the
 * customer removes them or checks them out.
 *
 *   customer_carts   (company_id, user_id) → items JSON
 *
 * Additive only (the database is shared with ADS). Dry run by default:
 *   node scripts/migrate_customer_carts.mjs          # plan
 *   node scripts/migrate_customer_carts.mjs --apply  # apply
 */
import mysql from "mysql2/promise";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const APPLY = process.argv.includes("--apply");
const config = JSON.parse(readFileSync(join(root, "config.json"), "utf-8"));
const COMPANY = config.admin?.entityID;
if (!COMPANY) throw new Error("config.json admin.entityID is missing");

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
const q = async (sql, params = []) => (await db.query(sql, params))[0];
const hasTable = async (t) => (await q("SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?", [t])).length > 0;
const create = async (t, sql) => {
  if (await hasTable(t)) { console.log(`  ${t} exists`); return; }
  console.log(`  CREATE TABLE ${t}`);
  if (APPLY) await q(sql);
};

console.log(`${config.mysql.dbName} · company ${COMPANY} — ${APPLY ? "APPLYING" : "dry run (add --apply)"}`);

await create("customer_carts", `CREATE TABLE customer_carts (
  company_id VARCHAR(50) NOT NULL,
  user_id INT NOT NULL COMMENT 'users.id (customer login)',
  items MEDIUMTEXT NOT NULL COMMENT 'JSON array of cart lines (useCart CartItem)',
  item_count INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT 'Storefront shopping cart, saved per customer - kept until removed or checked out'`);
await db.end();
