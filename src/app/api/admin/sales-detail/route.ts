import { NextRequest, NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { getConfigItemGroupCodes } from "@/lib/adminScope";
import { query, queryOne } from "@/lib/db/connection";
import { staffFilterKind } from "@/lib/orderStaffFilter";
import { getCompanyId } from "@/lib/config";
import { querySalesDetail, SALES_DETAIL_COLUMNS, SALES_DETAIL_NUMERIC, type SalesDetailRow, salesDetailScope } from "@/lib/hana/salesDetailQuery";

/**
 * GET /api/admin/sales-detail — SAP "Q202. Sales Details" (procedure
 * BTS_QRM_FIN_GROSSPROFIT_DETAIL), live from HANA.
 *
 * Always limited to config.json's channels (masterdata.customerGroup) and
 * brands = level-1 product groups (masterdata.itemGroup) — "All" means all of
 * those. Everyone but System Admin is further limited by their role's data
 * permissions: Channels / Customer Groups, Product Groups, Brands, and
 * Warehouses when the role has any (see salesDetailScope).
 *
 *   ?from=YYYY-MM-DD&to=YYYY-MM-DD   bill date range ([%0] / [%1]; at most 92 days)
 *   ?grp1=                           channel = OCRD.U_CusGrp01 ([%2])
 *   ?who=r:<roleId> | u:<adminId>    User role / User: lines whose Salesman (SMCode) or document
 *                                    Sales supervisor (U_CusSEL04) is the SAP employee code
 *                                    (admin_users.owner_code) of that user / any user of that role
 *   ?sup=<code>                      Sales supervisor (document U_CusSEL04)
 *   ?brand=D1                        brand = level-1 product group (config itemGroup)
 *   ?card=GTNO1904                   customer ([%6])
 *   ?format=xlsx                     → every row and every column of the query, as Excel
 *
 * JSON: totals, per-brand totals and the first MAX_ROWS lines (the Excel has all).
 * A run is cached for 2 minutes per filter + scope.
 */
const MAX_DAYS = 92;
const MAX_ROWS = 3000;
const CACHE_MS = 2 * 60 * 1000;
const g = globalThis as typeof globalThis & { __salesDetailCache?: Map<string, { at: number; rows: SalesDetailRow[] }> };
const cache: Map<string, { at: number; rows: SalesDetailRow[] }> = (g.__salesDetailCache ??= new Map());

const clean = (v: string | null, re: RegExp) => (v && re.test(v.trim()) ? v.trim() : "");
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const n = (v: unknown) => (typeof v === "number" ? v : Number(v) || 0);
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "sales-detail");
  if (guard.response) return guard.response;
  const sp = request.nextUrl.searchParams;
  const now = new Date();
  const from = clean(sp.get("from"), /^\d{4}-\d{2}-\d{2}$/) || iso(new Date(now.getFullYear(), now.getMonth(), 1));
  const to = clean(sp.get("to"), /^\d{4}-\d{2}-\d{2}$/) || iso(now);
  if (from > to) return NextResponse.json({ error: "From date is after To date" }, { status: 400 });
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > MAX_DAYS) {
    return NextResponse.json({ error: `Choose at most ${MAX_DAYS} days (for longer periods, export month by month)` }, { status: 400 });
  }
  const code = /^[\w.-]{1,50}$/;
  const grp1 = clean(sp.get("grp1"), code), grp2 = "", grp3 = "";
  const who = clean(sp.get("who"), /^[ru]:\d{1,9}$/), sup = clean(sp.get("sup"), code);
  const brand = clean(sp.get("brand"), code), card = clean(sp.get("card"), code);
  const format = sp.get("format");

  try {
    const scope = await salesDetailScope(guard.session);
    const t0 = Date.now();
    const list = (x: Set<string> | null) => (x === null ? "*" : [...x].sort());
    const key = JSON.stringify([from, to, grp1, grp2, grp3, brand, card, ...Object.values(scope).map(list)]);
    let hit = cache.get(key);
    if (!hit || Date.now() - hit.at >= CACHE_MS) {
      hit = {
        at: Date.now(),
        rows: await querySalesDetail({
          fromDate: from, toDate: to, cusGrp01: grp1, cusGrp02: grp2, cusGrp03: grp3, productGroup: brand, cardCode: card, scope,
        }),
      };
      cache.set(key, hit);
      for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS) cache.delete(k);
    }
    // User role / User and Supervisor: filters on the cached lines (they never widen the data permission above).
    const companyId = getCompanyId();
    const sameKind = staffFilterKind(guard.session);
    let whoCodes: Set<string> | null = null;
    let whoLabel = "";
    if (who) {
      const id = Number(who.slice(2));
      if (sameKind) {
        const k = await queryOne<{ kind: string }>(
          who.startsWith("r:")
            ? `SELECT kind FROM admin_roles WHERE company_id = ? AND id = ?`
            : `SELECT r.kind FROM admin_users a JOIN admin_roles r ON r.id = a.role_id AND r.company_id = a.company_id WHERE a.company_id = ? AND a.id = ?`,
          [companyId, id]);
        if (k?.kind !== sameKind) return NextResponse.json({ error: "You can only filter by users of your own role level" }, { status: 403 });
      }
      const users = await query<{ owner_code: string | null; label: string }[]>(
        `SELECT a.owner_code, COALESCE(NULLIF(a.full_name, ''), a.userid) AS label FROM admin_users a
          WHERE a.company_id = ? AND a.is_active = 1 AND ${who.startsWith("r:") ? "a.role_id = ?" : "a.id = ?"}`,
        [companyId, id]
      );
      whoCodes = new Set(users.map((u) => (u.owner_code || "").trim()).filter(Boolean));
      whoLabel = who.startsWith("r:")
        ? `Role ${(await query<{ name: string }[]>(`SELECT name FROM admin_roles WHERE company_id = ? AND id = ?`, [companyId, id]))[0]?.name ?? id}`
        : `User ${users[0]?.label ?? id}`;
    }
    const rows = hit.rows.filter((r) =>
      (!whoCodes || whoCodes.has(String(r.SMCode ?? "")) || whoCodes.has(String(r.SupCode ?? "")))
      && (!sup || r.SupCode === sup));

    if (format === "xlsx") {
      const filters = [`Bill date ${from} → ${to}`, grp1 && `Channel ${grp1}`, whoLabel, sup && `Supervisor ${sup}`,
        brand && `Brand ${brand}`, card && `Customer ${card}`, !guard.session.isSuperAdmin && "Limited to your data permissions"].filter(Boolean).join(" · ");
      const head = SALES_DETAIL_COLUMNS.map(([, l]) => l);
      const body = rows.map((r) => SALES_DETAIL_COLUMNS.map(([k]) => r[k] ?? null));
      const ws = XLSX.utils.aoa_to_sheet([["Q202. Sales Details (SAP)"], [filters], [], head, ...body]);
      ws["!cols"] = SALES_DETAIL_COLUMNS.map(([k]) => ({ wch: SALES_DETAIL_NUMERIC.has(k) ? 13 : /Name|Customer|Remarks|Notes|Addr/.test(k) ? 30 : 14 }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Sales Details");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
      return new NextResponse(new Uint8Array(buf), {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="Sales_Detail_${from}_${to}.xlsx"`,
          "Cache-Control": "no-store",
        },
      });
    }

    const byBrand = new Map<string, { brand: string; name: string | null; lines: number; qtySale: number; qtyPromo: number; salesAmt: number; focAmt: number }>();
    const customers = new Set<string>();
    const docs = new Set<string>();
    let salesAmt = 0, qtySale = 0, qtyPromo = 0, focAmt = 0;
    for (const r of rows) {
      const b = String(r.BrandCode ?? "—");
      const e = byBrand.get(b) ?? { brand: b, name: (r.BrandName as string | null) ?? null, lines: 0, qtySale: 0, qtyPromo: 0, salesAmt: 0, focAmt: 0 };
      e.lines++; e.qtySale += n(r.QtySale); e.qtyPromo += n(r.QtyPromo); e.salesAmt += n(r.SalesAmt); e.focAmt += n(r.FOCAmt);
      byBrand.set(b, e);
      salesAmt += n(r.SalesAmt); qtySale += n(r.QtySale); qtyPromo += n(r.QtyPromo); focAmt += n(r.FOCAmt);
      if (r.CustCode) customers.add(String(r.CustCode));
      if (r["Doc Internal"]) docs.add(String(r["Doc Internal"]));
    }

    // Filter choices: only what this user may see — customer groups levels 1–3 under config's channels (∩ role),
    // brands = config's level-1 product groups (∩ role Product Groups), in config order.
    const [groups, itemGroups, staff, supervisors] = await Promise.all([
      query<{ level: number; code: string; name: string | null }[]>(`SELECT level, code, name FROM customer_groups WHERE company_id = ? AND level IN (1, 2, 3) ORDER BY level, code`, [companyId]),
      query<{ code: string; name: string | null }[]>(`SELECT code, name FROM item_groups WHERE company_id = ? AND level = 1`, [companyId]),
      // User role → User hierarchy: staff with an SAP employee code (owner_code) — others match no line.
      query<{ id: number; label: string; owner_code: string; role_id: number; role_name: string }[]>(
        `SELECT a.id, COALESCE(NULLIF(a.full_name, ''), a.userid) AS label, a.owner_code, r.id AS role_id, r.name AS role_name
           FROM admin_users a JOIN admin_roles r ON r.id = a.role_id AND r.company_id = a.company_id
          WHERE a.company_id = ? AND a.is_active = 1 AND r.kind <> 'customer' AND a.owner_code IS NOT NULL AND a.owner_code <> ''
            ${sameKind ? "AND r.kind = ?" : ""}
          ORDER BY r.name, label`, sameKind ? [companyId, sameKind] : [companyId]),
      query<{ code: string; name: string | null }[]>(`SELECT code, name FROM sales_supervisors WHERE company_id = ? ORDER BY name, code`, [companyId]),
    ]);
    const roles: { id: number; name: string; users: { id: number; label: string; code: string }[] }[] = [];
    for (const u of staff) {
      let r = roles.find((x) => x.id === u.role_id);
      if (!r) roles.push(r = { id: u.role_id, name: u.role_name, users: [] });
      r.users.push({ id: u.id, label: u.label, code: u.owner_code });
    }
    const inScope = <T extends { code: string }>(l: T[]) => l.filter((x) => scope.customerGroupCodes?.has(x.code) ?? true);
    const brandOptions = getConfigItemGroupCodes()
      .filter((c) => !scope.productGroupCodes || scope.productGroupCodes.has(c))
      .map((code) => ({ code, name: itemGroups.find((g) => g.code === code)?.name ?? null }));

    return NextResponse.json({
      from, to, cachedAt: new Date(hit.at).toISOString(), ms: Date.now() - t0,
      totals: { lines: rows.length, docs: docs.size, customers: customers.size, salesAmt, qtySale, qtyPromo, focAmt },
      brands: [...byBrand.values()].sort((a, b) => b.salesAmt - a.salesAmt),
      columns: SALES_DETAIL_COLUMNS.map(([key, label]) => ({ key, label, numeric: SALES_DETAIL_NUMERIC.has(key) })),
      rows: rows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS, maxRows: MAX_ROWS,
      options: {
        grp1: inScope(groups.filter((x) => x.level === 1)),
        brands: brandOptions, roles, supervisors,
      },
      scope: { limited: !guard.session.isSuperAdmin, brands: brandOptions.map((b) => b.code), channels: inScope(groups.filter((x) => x.level === 1)).map((x) => x.code) },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[Sales Detail] Failed:", msg);
    if (/insufficient privilege/i.test(msg)) {
      return NextResponse.json({ error: "The portal's SAP HANA user can't run the Q202 procedure yet — ask the DBA to GRANT EXECUTE ON BTS_QRM_FIN_GROSSPROFIT_DETAIL to it." }, { status: 503 });
    }
    return NextResponse.json({ error: "Failed to load Sales Details from SAP" }, { status: 500 });
  }
}
