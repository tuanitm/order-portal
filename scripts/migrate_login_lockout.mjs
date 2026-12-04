/**
 * Wrong-password lockout (src/lib/auth/loginLockout.ts) — 10 wrong passwords in a row lock the
 * account for 20 minutes:
 *  - users.failed_login_count        INT NOT NULL DEFAULT 0
 *  - users.locked_until              DATETIME NULL
 *  - admin_users.failed_login_count  INT NOT NULL DEFAULT 0
 *  - admin_users.locked_until        DATETIME NULL
 *
 * Only adds columns (safe for ADS, which shares the database). Dry run by default:
 *   node scripts/migrate_login_lockout.mjs          # plan
 *   node scripts/migrate_login_lockout.mjs --apply  # apply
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
  ["users", "failed_login_count", "ALTER TABLE users ADD COLUMN failed_login_count INT NOT NULL DEFAULT 0"],
  ["users", "locked_until", "ALTER TABLE users ADD COLUMN locked_until DATETIME NULL"],
  ["admin_users", "failed_login_count", "ALTER TABLE admin_users ADD COLUMN failed_login_count INT NOT NULL DEFAULT 0"],
  ["admin_users", "locked_until", "ALTER TABLE admin_users ADD COLUMN locked_until DATETIME NULL"],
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
