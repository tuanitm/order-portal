import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { normalizeThousandSeparator, setActiveThousandSeparator } from "@/lib/numberFormat";

/**
 * Reads Settings → "Number thousand separator" and makes it active for fmtNum / fmtAmount on the
 * server. Await it once before building a text with numbers (notification, message, PDF …).
 * Cached for a minute, on globalThis so a save reaches every bundle of this process. Before
 * scripts/migrate_thousand_separator.mjs has run the column is missing — the default "," applies.
 */
const TTL_MS = 60_000;
const store = globalThis as typeof globalThis & { __thousandSeparatorAt?: { at: number; value: string } };

export async function getThousandSeparator(): Promise<string> {
  const hit = store.__thousandSeparatorAt;
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value = normalizeThousandSeparator(hit?.value);
  try {
    const row = await queryOne<{ thousand_separator: string | null }>(
      `SELECT thousand_separator FROM sync_schedule_settings WHERE company_id = ?`, [getCompanyId()]
    );
    value = normalizeThousandSeparator(row?.thousand_separator);
  } catch {
    // Column not there yet, or the database is briefly unreachable: keep the last known value.
  }
  store.__thousandSeparatorAt = { at: Date.now(), value };
  setActiveThousandSeparator(value);
  return value;
}

/** After saving the setting: the next read goes to the database. */
export function invalidateThousandSeparator(): void {
  store.__thousandSeparatorAt = undefined;
}
