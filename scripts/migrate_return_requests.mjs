/**
 * Return Request (menu after "AR Invoice (CK)"): return requests entered on the
 * portal by System Admin / Accountant / Admin — lines typed in or pulled from
 * posted SAP AR Invoices (by U_DocNo, NumAtCard, or U_InvSeri + NumAtCard).
 *
 *   return_requests        header (one customer per request)
 *   return_request_lines   lines; base_* = the AR Invoice line it came from (NULL = typed in)
 *
 * Also gives the new "return-request" permission to every role that already
 * has "ar-invoice" (the same people), so the menu shows up for them; other
 * roles get it on Admin Roles.
 *
 * Additive only (the database is shared with ADS). Dry run by default:
 *   node scripts/migrate_return_requests.mjs          # plan
 *   node scripts/migrate_return_requests.mjs --apply  # apply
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

await create("return_requests", `CREATE TABLE return_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id VARCHAR(50) NOT NULL,
  doc_number VARCHAR(30) NOT NULL COMMENT 'RTR + yymmdd + nnn',
  source VARCHAR(10) NOT NULL DEFAULT 'portal' COMMENT 'portal | sap (entered in the SAP client)',
  status ENUM('draft','submitted','cancelled') NOT NULL DEFAULT 'draft',
  sap_card_code VARCHAR(50) NOT NULL,
  card_name VARCHAR(200) NULL,
  return_type VARCHAR(10) NOT NULL DEFAULT '401' COMMENT 'SAP U_SReType: 401 Tra lai hang ban, 402 Giam gia hang ban',
  brand_code VARCHAR(20) NULL COMMENT 'SAP U_ProdBrand of the lines - one Brand per request',
  doc_date DATE NOT NULL,
  warehouse_code VARCHAR(20) NULL COMMENT 'warehouse the goods come back to',
  reason VARCHAR(100) NULL,
  comments VARCHAR(1000) NULL,
  total_before_vat DECIMAL(19,2) NOT NULL DEFAULT 0,
  vat_sum DECIMAL(19,2) NOT NULL DEFAULT 0,
  doc_total DECIMAL(19,2) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_by_label VARCHAR(100) NULL,
  submitted_by INT NULL,
  submitted_at DATETIME NULL,
  sap_db VARCHAR(50) NULL COMMENT 'HANA schema the SAP links belong to',
  sap_doc_entry INT NULL COMMENT 'ORRR.DocEntry',
  sap_doc_num INT NULL COMMENT 'ORRR.DocNum',
  sap_doc_no VARCHAR(30) NULL COMMENT 'ORRR.U_DocNo (SRR...)',
  sap_status CHAR(1) NULL COMMENT 'ORRR.DocStatus O/C',
  sap_version VARCHAR(40) NULL COMMENT 'ORRR UpdateDate|UpdateTS|CANCELED|DocStatus at the last sync',
  posted_sap_user VARCHAR(50) NULL,
  posting_at DATETIME NULL COMMENT 'set while being sent to SAP',
  last_error VARCHAR(2000) NULL COMMENT 'last SAP error',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rr_doc_number (company_id, doc_number),
  KEY idx_rr_card (company_id, sap_card_code),
  KEY idx_rr_status (company_id, status),
  KEY idx_rr_sap (company_id, sap_db, sap_doc_entry)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT 'Return Request — portal (menu after AR Invoice (CK))'`);

await create("return_request_lines", `CREATE TABLE return_request_lines (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id VARCHAR(50) NOT NULL,
  return_request_id INT NOT NULL,
  line_no INT NOT NULL,
  item_code VARCHAR(50) NOT NULL,
  item_name VARCHAR(200) NULL,
  uom VARCHAR(50) NULL,
  quantity DECIMAL(19,6) NOT NULL,
  unit_price DECIMAL(19,6) NOT NULL DEFAULT 0 COMMENT 'return price per unit (excl. VAT)',
  vat_group VARCHAR(10) NULL,
  line_total DECIMAL(19,2) NOT NULL DEFAULT 0,
  line_notes VARCHAR(254) NULL,
  reason_code VARCHAR(20) NULL COMMENT 'SAP U_Reason (@MDM_GE_REASON), e.g. 401001',
  base_doc_entry INT NULL COMMENT 'AR Invoice (OINV.DocEntry) the line came from; NULL = typed in',
  base_doc_num INT NULL,
  base_doc_no VARCHAR(30) NULL COMMENT 'OINV.U_DocNo (AR. No)',
  base_num_at_card VARCHAR(100) NULL,
  base_inv_seri VARCHAR(20) NULL,
  base_doc_date DATE NULL,
  base_line_num INT NULL COMMENT 'INV1.LineNum',
  base_qty DECIMAL(19,6) NULL COMMENT 'quantity on the invoice line',
  base_price DECIMAL(19,6) NULL COMMENT 'invoice price per unit before its discount lines',
  base_net_price DECIMAL(19,6) NULL COMMENT 'invoice price per unit after its discount lines',
  KEY idx_rrl_request (company_id, return_request_id),
  KEY idx_rrl_base (company_id, base_doc_entry, base_line_num)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT 'Return Request lines'`);

// Same collation as the rest of the portal (customers, items, ...): MySQL 8's default
// utf8mb4_0900_ai_ci can't be compared with utf8mb4_unicode_ci in a join
// ("Illegal mix of collations"). Converts tables an earlier run created with the default.
for (const t of ["return_requests", "return_request_lines"]) {
  if (!(await hasTable(t))) continue;
  const [row] = await q("SELECT table_collation AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?", [t]);
  if (row?.c === "utf8mb4_unicode_ci") continue;
  console.log(`  ALTER TABLE ${t} CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci  (was ${row?.c})`);
  if (APPLY) await q(`ALTER TABLE ${t} CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
}

// Columns added after the first version (in case the tables were created by it).
const hasColumn = async (t, c) => (await q("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?", [t, c])).length > 0;
for (const [t, c, ddl] of [
  ["return_requests", "return_type", "ALTER TABLE return_requests ADD COLUMN return_type VARCHAR(10) NOT NULL DEFAULT '401' AFTER card_name"],
  ["return_requests", "brand_code", "ALTER TABLE return_requests ADD COLUMN brand_code VARCHAR(20) NULL AFTER return_type"],
  // Submit = add to SAP as a Return Request (ORRR).
  ["return_requests", "sap_db", "ALTER TABLE return_requests ADD COLUMN sap_db VARCHAR(50) NULL COMMENT 'HANA schema the SAP links belong to' AFTER submitted_at"],
  ["return_requests", "sap_doc_entry", "ALTER TABLE return_requests ADD COLUMN sap_doc_entry INT NULL COMMENT 'ORRR.DocEntry' AFTER sap_db"],
  ["return_requests", "sap_doc_num", "ALTER TABLE return_requests ADD COLUMN sap_doc_num INT NULL COMMENT 'ORRR.DocNum' AFTER sap_doc_entry"],
  ["return_requests", "sap_doc_no", "ALTER TABLE return_requests ADD COLUMN sap_doc_no VARCHAR(30) NULL COMMENT 'ORRR.U_DocNo (SRR...)' AFTER sap_doc_num"],
  ["return_requests", "posted_sap_user", "ALTER TABLE return_requests ADD COLUMN posted_sap_user VARCHAR(50) NULL AFTER sap_doc_no"],
  ["return_requests", "posting_at", "ALTER TABLE return_requests ADD COLUMN posting_at DATETIME NULL COMMENT 'set while being sent to SAP' AFTER posted_sap_user"],
  // Return Requests entered in SAP, synced in (Settings → "Sync SO AR from").
  ["return_requests", "source", "ALTER TABLE return_requests ADD COLUMN source VARCHAR(10) NOT NULL DEFAULT 'portal' COMMENT 'portal | sap (entered in the SAP client)' AFTER doc_number"],
  ["return_requests", "sap_status", "ALTER TABLE return_requests ADD COLUMN sap_status CHAR(1) NULL COMMENT 'ORRR.DocStatus O/C' AFTER sap_doc_no"],
  ["return_requests", "sap_version", "ALTER TABLE return_requests ADD COLUMN sap_version VARCHAR(40) NULL COMMENT 'ORRR UpdateDate|UpdateTS|CANCELED|DocStatus at the last sync' AFTER sap_status"],
  ["return_requests", "last_error", "ALTER TABLE return_requests ADD COLUMN last_error VARCHAR(2000) NULL COMMENT 'last SAP error' AFTER posting_at"],
  ["return_request_lines", "reason_code", "ALTER TABLE return_request_lines ADD COLUMN reason_code VARCHAR(20) NULL AFTER line_notes"],
]) {
  if (!(await hasTable(t)) || (await hasColumn(t, c))) continue;
  console.log(`  ${ddl}`);
  if (APPLY) await q(ddl);
}

// Index for the SAP sync (tables an earlier run created without it).
if (await hasTable("return_requests") && (await hasColumn("return_requests", "sap_doc_entry") || !APPLY)) {
  const idx = await q("SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'return_requests' AND index_name = 'idx_rr_sap'");
  if (!idx.length) {
    console.log("  ALTER TABLE return_requests ADD KEY idx_rr_sap (company_id, sap_db, sap_doc_entry)");
    if (APPLY) await q("ALTER TABLE return_requests ADD KEY idx_rr_sap (company_id, sap_db, sap_doc_entry)");
  }
}

// The new permission for the roles that already have AR Invoice (CK).
const roles = await q(`SELECT id, name, permissions FROM admin_roles WHERE company_id = ?`, [COMPANY]);
for (const r of roles) {
  let perms = r.permissions;
  if (typeof perms === "string") { try { perms = JSON.parse(perms); } catch { perms = []; } }
  if (!Array.isArray(perms) || !perms.includes("ar-invoice") || perms.includes("return-request")) continue;
  console.log(`  role #${r.id} ${r.name}: + return-request`);
  if (APPLY) await q(`UPDATE admin_roles SET permissions = ? WHERE company_id = ? AND id = ?`, [JSON.stringify([...perms, "return-request"]), COMPANY, r.id]);
}
await db.end();
