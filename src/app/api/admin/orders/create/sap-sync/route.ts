import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { runUserSapSync } from "@/lib/userSapSync";
import { TableLockBusyError } from "@/lib/db/tableLock";

/**
 * POST /api/admin/orders/create/sap-sync — "⟳ Sync SAP" in Create sales order /
 * Edit order: promotion programs + stock from SAP for this user's own data
 * permission (customers, items, warehouses) — see lib/userSapSync.ts.
 */
export async function POST(request: NextRequest) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;
  try {
    const r = await runUserSapSync(guard.session);
    const failed = [("error" in r.promotions) && `promotions: ${r.promotions.error}`, ("error" in r.stock) && `stock: ${r.stock.error}`].filter(Boolean);
    return NextResponse.json({ ...r, error: failed.length ? `Sync from SAP partly failed — ${failed.join("; ")}` : undefined }, { status: failed.length === 2 ? 502 : 200 });
  } catch (e) {
    if (e instanceof TableLockBusyError) {
      return NextResponse.json({ error: "A full SAP sync is running right now — try again in a minute" }, { status: 409 });
    }
    console.error("[Admin] User SAP sync failed:", e);
    return NextResponse.json({ error: `Sync from SAP failed: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 });
  }
}
