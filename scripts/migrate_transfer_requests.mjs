/**
 * Transfer Request (Sales portal → Orders → Transfer Request): SAP Inventory
 * Transfer Requests (OWTQ / WTQ1) entered by salesmen on the portal — lines
 * typed in or imported from Excel, submitted to SAP as the salesman's own SAP user.
 *
 *   transfer_requests        header (one customer, From → [transit →] Receiving warehouse)
 *   transfer_request_lines   lines (item + quantity)
 *
 * Also gives the new "transfer-request" permission to every role of kind
 * "sales", so the menu shows up for salesmen; other Sales roles get it on Roles.
 *
 * Additive only (the database is shared with ADS). Dry run by default:
 *   node scripts/migrate_transfer_requests.mjs          # plan
 *   node scripts/migrate_transfer_requests.mjs --apply  # apply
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

await create("transfer_requests", `CREATE TABLE transfer_requests (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id VARCHAR(50) NOT NULL,
  doc_number VARCHAR(30) NOT NULL COMMENT 'TRQ + yymmdd + nnn; the SAP U_DocNo (TRR...) once submitted',
  status ENUM('draft','submitted','cancelled') NOT NULL DEFAULT 'draft',
  sap_card_code VARCHAR(50) NOT NULL,
  card_name VARCHAR(200) NULL,
  ship_to_code VARCHAR(100) NULL COMMENT 'customer ship-to address name (CRD1, S)',
  doc_date DATE NOT NULL,
  from_whs VARCHAR(20) NOT NULL COMMENT 'OWTQ.Filler / U_FrWhse',
  transit_whs VARCHAR(20) NULL COMMENT 'OWTQ.ToWhsCode via an in-transit warehouse; NULL = direct',
  to_whs VARCHAR(20) NOT NULL COMMENT 'receiving warehouse (U_ToWhse; ToWhsCode when direct)',
  transfer_type VARCHAR(2) NULL COMMENT 'SAP U_IM_InvType: 10 XKVCNB, 20 XKKGDL',
  comments VARCHAR(254) NULL,
  inv_buyer VARCHAR(100) NULL COMMENT 'SAP U_Buyer - Buyer (Invoice)',
  inv_name VARCHAR(200) NULL COMMENT 'SAP U_InvName - Company Name (Invoice)',
  inv_tax_no VARCHAR(20) NULL COMMENT 'SAP U_InvTaxNo - Tax Code (Invoice)',
  inv_address VARCHAR(200) NULL COMMENT 'SAP U_InvAddress - Address (Invoice)',
  created_by INT NULL,
  created_by_label VARCHAR(100) NULL,
  submitted_by INT NULL,
  submitted_at DATETIME NULL,
  sap_db VARCHAR(50) NULL COMMENT 'HANA schema the SAP links belong to',
  sap_doc_entry INT NULL COMMENT 'OWTQ.DocEntry',
  sap_doc_num INT NULL COMMENT 'OWTQ.DocNum',
  sap_doc_no VARCHAR(30) NULL COMMENT 'OWTQ.U_DocNo (TRR...)',
  posted_sap_user VARCHAR(50) NULL,
  posting_at DATETIME NULL COMMENT 'set while being sent to SAP',
  last_error VARCHAR(2000) NULL COMMENT 'last SAP error',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_trq_doc_number (company_id, doc_number),
  KEY idx_trq_card (company_id, sap_card_code),
  KEY idx_trq_creator (company_id, created_by),
  KEY idx_trq_status (company_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT 'Transfer Request (SAP Inventory Transfer Request) - Sales portal'`);

await create("transfer_request_lines", `CREATE TABLE transfer_request_lines (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id VARCHAR(50) NOT NULL,
  transfer_request_id INT NOT NULL,
  line_no INT NOT NULL,
  item_code VARCHAR(50) NOT NULL,
  item_name VARCHAR(200) NULL,
  uom VARCHAR(50) NULL,
  quantity DECIMAL(19,6) NOT NULL,
  KEY idx_trql_request (company_id, transfer_request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT 'Transfer Request lines'`);

// Columns added after the first version (in case the table was created by it).
const hasColumn = async (t, c) => (await q("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?", [t, c])).length > 0;
for (const [t, c, ddl] of [
  ["transfer_requests", "inv_buyer", "ALTER TABLE transfer_requests ADD COLUMN inv_buyer VARCHAR(100) NULL COMMENT 'SAP U_Buyer - Buyer (Invoice)' AFTER comments"],
  ["transfer_requests", "inv_name", "ALTER TABLE transfer_requests ADD COLUMN inv_name VARCHAR(200) NULL COMMENT 'SAP U_InvName - Company Name (Invoice)' AFTER inv_buyer"],
  ["transfer_requests", "inv_tax_no", "ALTER TABLE transfer_requests ADD COLUMN inv_tax_no VARCHAR(20) NULL COMMENT 'SAP U_InvTaxNo - Tax Code (Invoice)' AFTER inv_name"],
  ["transfer_requests", "inv_address", "ALTER TABLE transfer_requests ADD COLUMN inv_address VARCHAR(200) NULL COMMENT 'SAP U_InvAddress - Address (Invoice)' AFTER inv_tax_no"],
]) {
  if (!(await hasTable(t)) || (await hasColumn(t, c))) continue;
  console.log(`  ${ddl}`);
  if (APPLY) await q(ddl);
}

// The new permission for every Sales role (role kind "sales").
const roles = await q(`SELECT id, name, kind, permissions FROM admin_roles WHERE company_id = ?`, [COMPANY]);
for (const r of roles) {
  if (r.kind !== "sales") continue;
  let perms = r.permissions;
  if (typeof perms === "string") { try { perms = JSON.parse(perms); } catch { perms = []; } }
  if (!Array.isArray(perms) || perms.includes("transfer-request")) continue;
  console.log(`  role #${r.id} ${r.name}: + transfer-request`);
  if (APPLY) await q(`UPDATE admin_roles SET permissions = ? WHERE company_id = ? AND id = ?`, [JSON.stringify([...perms, "transfer-request"]), COMPANY, r.id]);
}
await db.end();
