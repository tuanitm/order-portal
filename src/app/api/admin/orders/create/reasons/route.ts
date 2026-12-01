import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { FOC_REASON_CODES, getOrderReasons, orderLineReasonReady, canEnterOrderReasons, getFocCustomers } from "@/lib/orderReasons";

/**
 * GET /api/admin/orders/create/reasons — SAP's full line Reason list
 * ("@MDM_GE_REASON", RDR1.U_Reason) for the create / edit order dialog, plus
 * which codes are FOC (Unit Price 0, FOC Price / FOC Total enabled) and
 * whether the database already has the columns (migrate_order_line_reason.mjs)
 * and whether this user may set them (`canEdit`: Sales and Admin only), and
 * Settings → FOC customers (`focCustomers`: only their orders show the columns).
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;
  try {
    const [reasons, ready, focCustomers] = await Promise.all([getOrderReasons(), orderLineReasonReady(), getFocCustomers()]);
    return NextResponse.json({ reasons, focCodes: FOC_REASON_CODES, ready, canEdit: canEnterOrderReasons(guard.session), focCustomers });
  } catch (e) {
    return NextResponse.json({ error: `Could not read SAP's reason list: ${e instanceof Error ? e.message : String(e)}`, reasons: [], focCodes: FOC_REASON_CODES, ready: false, canEdit: false, focCustomers: [] }, { status: 502 });
  }
}
