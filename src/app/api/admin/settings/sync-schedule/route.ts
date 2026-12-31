import { NextRequest, NextResponse } from "next/server";
import { parseFocCustomers, parseFocFixedReasons, formatFocFixedReasons, getOrderReasons } from "@/lib/orderReasons";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { queryOne, query } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { audited } from "@/lib/auditLog";
import { isThousandSeparator } from "@/lib/numberFormat";
import { getThousandSeparator, invalidateThousandSeparator } from "@/lib/numberFormatServer";
import {
  getSyncGroupSchedules, saveSyncGroupSchedule, syncGroupTableReady, SYNC_GROUPS,
  SYNC_INTERVAL_MIN_HOURS, SYNC_INTERVAL_MAX_HOURS, type SyncGroupKey,
} from "@/lib/sap-b1/scheduledSync";

interface SyncScheduleRow {
  company_id: string;
  is_enabled: number;
  interval_hours: number;
  post_so_mode: "draft" | "sales_order";
  so_approval_required: number;
  /** SO Approval shows only Sales Orders with DocDate on/after this (YYYY-MM-DD); null = all. */
  so_approval_from_date: string | null;
  /** "SO AR RR back date" — absent until scripts/migrate_back_date.mjs has run. */
  allow_back_date?: number;
  /** "Allow Selling Expired" — absent until scripts/migrate_allow_selling_expired.mjs has run (= on). */
  allow_selling_expired?: number;
  /** "FOC customers" — comma-separated SAP customer codes (scripts/migrate_order_line_reason.mjs). */
  foc_customers?: string | null;
  /** "FOC fixed reason" — "OTIC0101=302001, …" (scripts/migrate_order_foc.mjs). */
  foc_fixed_reason?: string | null;
  /** "Number thousand separator" — absent until scripts/migrate_thousand_separator.mjs has run (= ","). */
  thousand_separator?: string | null;
  last_run_at: string | null;
  last_run_status: "success" | "partial" | "failed" | null;
  last_run_summary: string | null;
  updated_at: string;
}

export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "settings");
  if (guard.response) return guard.response;

  const row = await queryOne<SyncScheduleRow>(
    "SELECT *, DATE_FORMAT(so_approval_from_date, '%Y-%m-%d') AS so_approval_from_date FROM sync_schedule_settings WHERE company_id = ?",
    [getCompanyId()]
  );
  // SAP Sync split into groups, each with its own interval (Master Data, Price List, Discount, Promotion, SO status).
  const groups = await getSyncGroupSchedules();
  return NextResponse.json({ schedule: row, groups, groupTableReady: await syncGroupTableReady() });
}

async function PATCHHandler(request: NextRequest) {
  const guard = await requireAdminPermission(request, "settings");
  if (guard.response) return guard.response;

  const body = await request.json();
  const { isEnabled, intervalHours, postSoMode, soApprovalRequired, soApprovalFromDate, allowBackDate, allowSellingExpired, focCustomers, focFixedReason, groups, thousandSeparator } = body;

  // "Number thousand separator": System Admin only (checked before anything is saved).
  if (thousandSeparator !== undefined) {
    if (!guard.session.isSuperAdmin) return NextResponse.json({ error: "Only System Admin can change the number thousand separator" }, { status: 403 });
    if (!isThousandSeparator(thousandSeparator)) return NextResponse.json({ error: "Number thousand separator must be a comma, dot, space or apostrophe" }, { status: 400 });
  }

  // Per-group sync schedule: [{ key, isEnabled, intervalHours }]
  if (groups !== undefined) {
    if (!Array.isArray(groups)) return NextResponse.json({ error: "groups must be a list" }, { status: 400 });
    for (const g of groups as { key?: unknown; isEnabled?: unknown; intervalHours?: unknown }[]) {
      const def = SYNC_GROUPS.find((x) => x.key === g?.key);
      if (!def) return NextResponse.json({ error: `Unknown sync group ${String(g?.key)}` }, { status: 400 });
      if (typeof g.isEnabled !== "boolean" || !Number.isInteger(g.intervalHours)
          || (g.intervalHours as number) < SYNC_INTERVAL_MIN_HOURS || (g.intervalHours as number) > SYNC_INTERVAL_MAX_HOURS) {
        return NextResponse.json({ error: `${def.label}: interval must be a whole number of hours, ${SYNC_INTERVAL_MIN_HOURS}–${SYNC_INTERVAL_MAX_HOURS}` }, { status: 400 });
      }
    }
    try {
      for (const g of groups as { key: SyncGroupKey; isEnabled: boolean; intervalHours: number }[]) {
        await saveSyncGroupSchedule(g.key, g.isEnabled, g.intervalHours);
      }
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Failed to save the sync groups" }, { status: 409 });
    }
    if (isEnabled === undefined && intervalHours === undefined && postSoMode === undefined && soApprovalFromDate === undefined) {
      const row = await queryOne<SyncScheduleRow>(
        "SELECT *, DATE_FORMAT(so_approval_from_date, '%Y-%m-%d') AS so_approval_from_date FROM sync_schedule_settings WHERE company_id = ?",
        [getCompanyId()]
      );
      return NextResponse.json({ success: true, schedule: row, groups: await getSyncGroupSchedules() });
    }
  }
  // A real calendar date (2026-02-31 would pass the pattern but isn't one).
  const realDate = (v: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  };
  if (soApprovalFromDate !== undefined && soApprovalFromDate !== null && soApprovalFromDate !== ""
      && !(typeof soApprovalFromDate === "string" && realDate(soApprovalFromDate))) {
    return NextResponse.json({ error: "Sync SO AR from must be YYYY-MM-DD" }, { status: 400 });
  }

  if (typeof isEnabled !== "boolean" || !Number.isInteger(intervalHours) || intervalHours < 1) {
    // (the combined schedule — still saved with Post SO Mode; the per-group intervals above drive the scheduler)
    return NextResponse.json(
      { error: "isEnabled (boolean) and intervalHours (integer >= 1) are required" },
      { status: 400 }
    );
  }
  const soMode = postSoMode === "sales_order" ? "sales_order" : "draft";
  const companyId = getCompanyId();

  // One row per company (company_id is the PRIMARY KEY — see schema.sql) —
  // this company's row may not exist yet, so upsert rather than UPDATE.
  await query(
    `INSERT INTO sync_schedule_settings (company_id, is_enabled, interval_hours, post_so_mode)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE is_enabled = VALUES(is_enabled), interval_hours = VALUES(interval_hours), post_so_mode = VALUES(post_so_mode)`,
    [companyId, isEnabled, intervalHours, soMode]
  );
  // SO Approval: only Sales Orders with DocDate on/after this date are listed (empty = all).
  if (soApprovalFromDate !== undefined) {
    await query(`UPDATE sync_schedule_settings SET so_approval_from_date = ? WHERE company_id = ?`, [soApprovalFromDate || null, companyId]);
  }
  if (thousandSeparator !== undefined) {
    try {
      await query(`UPDATE sync_schedule_settings SET thousand_separator = ? WHERE company_id = ?`, [thousandSeparator, companyId]);
    } catch {
      return NextResponse.json({ error: "\"Number thousand separator\" needs a database update first: node scripts/migrate_thousand_separator.mjs --apply" }, { status: 409 });
    }
    invalidateThousandSeparator();
    await getThousandSeparator();
  }
  // "SO AR RR back date": off = SO / AR Invoice / Return Request dates can't be before today.
  if (typeof allowBackDate === "boolean") {
    try {
      await query(`UPDATE sync_schedule_settings SET allow_back_date = ? WHERE company_id = ?`, [allowBackDate, companyId]);
    } catch {
      return NextResponse.json({ error: "\"SO AR RR back date\" needs a database update first: node scripts/migrate_back_date.mjs --apply" }, { status: 409 });
    }
  }
  // "Allow Selling Expired": on = items with an expired batch are pushed with U_ReqSLFrom = -100.
  if (typeof allowSellingExpired === "boolean") {
    try {
      await query(`UPDATE sync_schedule_settings SET allow_selling_expired = ? WHERE company_id = ?`, [allowSellingExpired, companyId]);
    } catch {
      return NextResponse.json({ error: "\"Allow Selling Expired\" needs a database update first: node scripts/migrate_allow_selling_expired.mjs --apply" }, { status: 409 });
    }
  }
  // "FOC customers": SAP customer codes, comma-separated — each must be a synced SAP customer.
  if (typeof focCustomers === "string") {
    const codes = parseFocCustomers(focCustomers);
    const found = codes.length
      ? await query<{ sap_card_code: string }[]>(
          `SELECT sap_card_code FROM customers WHERE company_id = ? AND sap_card_code IN (${codes.map(() => "?").join(",")})`, [companyId, ...codes])
      : [];
    const known = new Map(found.map((r) => [r.sap_card_code.toUpperCase(), r.sap_card_code]));
    const unknown = codes.filter((c) => !known.has(c));
    if (unknown.length) {
      return NextResponse.json({ error: `FOC customers: not a synced SAP customer — ${unknown.join(", ")}` }, { status: 400 });
    }
    try {
      await query(`UPDATE sync_schedule_settings SET foc_customers = ? WHERE company_id = ?`,
        [codes.map((c) => known.get(c)!).join(", ") || null, companyId]);
    } catch {
      return NextResponse.json({ error: "\"FOC customers\" needs a database update first: node scripts/migrate_order_line_reason.mjs --apply" }, { status: 409 });
    }
  }
  // "FOC fixed reason": "CUSTOMER=REASON, …" — every line of that customer's orders must carry that Reason (SAP rule 131001709).
  if (typeof focFixedReason === "string") {
    const map = parseFocFixedReasons(focFixedReason);
    const codes = Object.keys(map);
    const found = codes.length
      ? await query<{ sap_card_code: string }[]>(
          `SELECT sap_card_code FROM customers WHERE company_id = ? AND sap_card_code IN (${codes.map(() => "?").join(",")})`, [companyId, ...codes])
      : [];
    const known = new Map(found.map((r) => [r.sap_card_code.toUpperCase(), r.sap_card_code]));
    const unknown = codes.filter((c) => !known.has(c));
    if (unknown.length) {
      return NextResponse.json({ error: `FOC fixed reason: not a synced SAP customer — ${unknown.join(", ")}` }, { status: 400 });
    }
    const reasonCodes = await getOrderReasons().then((rs) => new Set(rs.map((r) => r.code))).catch(() => null);
    const badReason = reasonCodes ? Object.values(map).filter((r) => !reasonCodes.has(r)) : [];
    if (badReason.length) {
      return NextResponse.json({ error: `FOC fixed reason: not in SAP's reason list (@MDM_GE_REASON) — ${[...new Set(badReason)].join(", ")}` }, { status: 400 });
    }
    try {
      await query(`UPDATE sync_schedule_settings SET foc_fixed_reason = ? WHERE company_id = ?`,
        [formatFocFixedReasons(Object.fromEntries(codes.map((c) => [known.get(c)!, map[c]]))), companyId]);
    } catch {
      return NextResponse.json({ error: "\"FOC fixed reason\" needs a database update first: node scripts/migrate_order_foc.mjs --apply" }, { status: 409 });
    }
  }
  // Legacy flag — no longer changes the push (SAP's approval procedure decides).
  if (typeof soApprovalRequired === "boolean") {
    await query(`UPDATE sync_schedule_settings SET so_approval_required = ? WHERE company_id = ?`, [soApprovalRequired, companyId]);
  }

  const row = await queryOne<SyncScheduleRow>(
    "SELECT *, DATE_FORMAT(so_approval_from_date, '%Y-%m-%d') AS so_approval_from_date FROM sync_schedule_settings WHERE company_id = ?",
    [companyId]
  );
  return NextResponse.json({ success: true, schedule: row, groups: await getSyncGroupSchedules() });
}

// Every call is written to the audit log (who, role, target, request, outcome).
export const PATCH = audited({ action: "sync_schedule_update", entityType: "setting" }, PATCHHandler);
