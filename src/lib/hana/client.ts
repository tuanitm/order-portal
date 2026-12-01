import hdb from "hdb";
import { loadConfig, resolveEnvSecret } from "@/lib/config";

/**
 * Direct SAP HANA connection — read-only, separate from (and independent
 * of) the SAP B1 Service Layer client in src/lib/sap-b1/client.ts. Exists
 * only because some data has NO access path through Service Layer at all:
 * no accessible raw SQLQueries route (blocked by B1's own "Query Generator
 * Authorization", an application-layer check, not a database one) AND no
 * dedicated Service Layer entity binding either (unlike e.g. Contract
 * Discounts/CBD or Customer Required Shelf Life/CSL, which do have one).
 * A genuine HANA database login bypasses B1's application layer entirely —
 * what it can/can't see is governed by ordinary HANA GRANTs on the
 * `hanadb.userId` user instead.
 *
 * One connection per call (connect → query → disconnect), not a pooled
 * singleton — this is only used for occasional admin-triggered syncs, not
 * request-path traffic, so the simplicity/robustness of a fresh connection
 * per run outweighs the cost of reconnecting.
 */

function getConnectionParams() {
  const hana = loadConfig().hanadb;
  const [host, portStr] = hana.hostname.split(":");
  const password = hana.passWrd.startsWith("ENV:")
    ? resolveEnvSecret(hana.passWrd.replace("ENV:", ""))
    : hana.passWrd;
  return { host, port: Number(portStr), user: hana.userId, password, schema: hana.schema };
}

/**
 * Transient network failures (the socket to HANA timed out / was reset
 * mid-query, e.g. "read ETIMEDOUT") get up to two more tries, each on a
 * fresh connection. Every call here is a read, so a retry can't double-write.
 */
const TRANSIENT = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|socket hang up|Connection (?:closed|lost)|closed connection/i;
const RETRY_DELAYS_MS = [500, 2000];

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt >= RETRY_DELAYS_MS.length || !TRANSIENT.test(msg)) throw e;
      console.warn(`[HANA] ${msg} — retrying (${attempt + 1}/${RETRY_DELAYS_MS.length})`);
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

/** Close the client without letting a broken socket throw. */
function safeEnd(client: { end: () => void }) {
  try { safeEnd(client); } catch { /* already gone */ }
}

/**
 * Run one SQL statement against HANA and return its rows. Connects fresh,
 * runs the query, disconnects — see the module doc for why.
 */
export function queryHana<T = Record<string, unknown>>(sql: string): Promise<T[]> {
  return withRetry(() => queryHanaOnce<T>(sql));
}

async function queryHanaOnce<T>(sql: string): Promise<T[]> {
  const { host, port, user, password } = getConnectionParams();

  return new Promise<T[]>((resolve, reject) => {
    const client = hdb.createClient({ host, port, user, password });

    client.on("error", (err) => {
      safeEnd(client);
      reject(new Error(`[HANA] Connection error: ${err.message}`));
    });

    client.connect((connectErr) => {
      if (connectErr) {
        reject(new Error(`[HANA] Connect failed: ${connectErr.message}`));
        return;
      }
      client.exec(sql, (queryErr, rows) => {
        safeEnd(client);
        if (queryErr) {
          reject(new Error(`[HANA] Query failed: ${queryErr.message}`));
          return;
        }
        resolve(rows as T[]);
      });
    });
  });
}

/** The configured schema name (e.g. "IMV261104") — queries must qualify table names with it: `"SCHEMA"."@TABLE"`. */
export function getHanaSchema(): string {
  return getConnectionParams().schema;
}

/**
 * Like queryHana, but with the configured schema as the session's current
 * schema (SET SCHEMA) — for SQL written with unqualified table names, e.g.
 * SAP's own saved queries (OUQR) such as approval-template conditions.
 */
export function queryHanaInSchema<T = Record<string, unknown>>(sql: string): Promise<T[]> {
  return withRetry(() => queryHanaInSchemaOnce<T>(sql));
}

async function queryHanaInSchemaOnce<T>(sql: string): Promise<T[]> {
  const { host, port, user, password, schema } = getConnectionParams();
  return new Promise<T[]>((resolve, reject) => {
    const client = hdb.createClient({ host, port, user, password });
    client.on("error", (err) => { safeEnd(client); reject(new Error(`[HANA] Connection error: ${err.message}`)); });
    client.connect((connectErr) => {
      if (connectErr) { reject(new Error(`[HANA] Connect failed: ${connectErr.message}`)); return; }
      client.exec(`SET SCHEMA "${schema.replace(/"/g, '""')}"`, (schemaErr) => {
        if (schemaErr) { safeEnd(client); reject(new Error(`[HANA] SET SCHEMA failed: ${schemaErr.message}`)); return; }
        client.exec(sql, (queryErr, rows) => {
          safeEnd(client);
          if (queryErr) { reject(new Error(`[HANA] Query failed: ${queryErr.message}`)); return; }
          resolve(rows as T[]);
        });
      });
    });
  });
}

/**
 * CALL a stored procedure with bound IN parameters and return the rows of its
 * first table OUT parameter (e.g. SAP Query Manager reports that call a
 * "BTS_QRM_…" procedure). `procName` is the unquoted name in the configured
 * schema; the HANA user needs EXECUTE on it.
 */
export function callHanaProcedure<T = Record<string, unknown>>(procName: string, inParams: (string | number | null)[], outParams = 1): Promise<T[]> {
  return withRetry(() => callHanaProcedureOnce<T>(procName, inParams, outParams));
}

async function callHanaProcedureOnce<T>(procName: string, inParams: (string | number | null)[], outParams: number): Promise<T[]> {
  const { host, port, user, password, schema } = getConnectionParams();
  const marks = Array.from({ length: inParams.length + outParams }, () => "?").join(", ");
  const sql = `CALL "${schema.replace(/"/g, '""')}"."${procName.replace(/"/g, '""')}"(${marks})`;
  return new Promise<T[]>((resolve, reject) => {
    const client = hdb.createClient({ host, port, user, password });
    client.on("error", (err) => { safeEnd(client); reject(new Error(`[HANA] Connection error: ${err.message}`)); });
    client.connect((connectErr) => {
      if (connectErr) { reject(new Error(`[HANA] Connect failed: ${connectErr.message}`)); return; }
      client.prepare(sql, (prepErr, statement) => {
        if (prepErr) { safeEnd(client); reject(new Error(`[HANA] ${procName}: ${prepErr.message}`)); return; }
        statement.exec(inParams, (execErr: Error | null, ...results: unknown[]) => {
          safeEnd(client);
          if (execErr) { reject(new Error(`[HANA] ${procName}: ${execErr.message}`)); return; }
          // results = [scalar OUT params, table OUT #1, …]
          const table = results.find((r) => Array.isArray(r)) as T[] | undefined;
          resolve(table ?? []);
        });
      });
    });
  });
}
