import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { searchCustomersForAdmin } from "@/lib/adminOrderCreate";
import { getAdminWarehouses } from "@/lib/adminWarehouses";
import { canUseReturnRequests, findInvoicesForReturn, searchReturnItems, resolveReturnItems, getReturnReasons, RETURN_TYPES, ReturnRequestError } from "@/lib/returnRequest/service";
import { rrErrorResponse } from "../respond";

/**
 * GET /api/admin/return-requests/lookups — what the Return Request form needs:
 *   ?customers=<search>                     customers within the user's scope
 *   ?items=<search>&card=<CardCode>         sellable items within the user's brands (+ the customer's price-list price)
 *   ?invoice=<AR. No | NumAtCard | Series NumAtCard>&card=&doc=<request id>
 *                                           posted AR Invoices matching it, lines ready to return
 *   (none)                                  the user's warehouses, return types (U_SReType) and reasons (@MDM_GE_REASON)
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  const sp = request.nextUrl.searchParams;
  try {
    if (!canUseReturnRequests(guard.session)) throw new ReturnRequestError("Return Request is for System Admin, Admin and Accountant users", 403);
    if (sp.has("customers")) return NextResponse.json({ customers: await searchCustomersForAdmin(guard.session, sp.get("customers") ?? "") });
    if (sp.has("items")) return NextResponse.json({ items: await searchReturnItems(guard.session, sp.get("items") ?? "", sp.get("card")) });
    if (sp.has("invoice")) {
      const doc = Number(sp.get("doc")) || null;
      return NextResponse.json({ invoices: await findInvoicesForReturn(guard.session, sp.get("invoice") ?? "", sp.get("card") || null, doc) });
    }
    const [warehouses, reasons] = await Promise.all([getAdminWarehouses(guard.session).catch(() => []), getReturnReasons()]);
    return NextResponse.json({ warehouses, returnTypes: RETURN_TYPES, reasons });
  } catch (error) {
    return rrErrorResponse(error, "Lookup failed");
  }
}

/** POST /api/admin/return-requests/lookups { codes: string[], card } — Excel import: the item codes as returnable items (+ why the others aren't). */
export async function POST(request: NextRequest) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  try {
    if (!canUseReturnRequests(guard.session)) throw new ReturnRequestError("Return Request is for System Admin, Admin and Accountant users", 403);
    const body = (await request.json().catch(() => ({}))) as { codes?: unknown; card?: unknown };
    const codes = Array.isArray(body.codes) ? body.codes.map((c) => String(c ?? "")) : [];
    if (!String(body.card ?? "").trim()) throw new ReturnRequestError("Choose the customer first");
    if (codes.length > 500) throw new ReturnRequestError("At most 500 rows per import");
    return NextResponse.json(await resolveReturnItems(guard.session, codes, String(body.card).trim()));
  } catch (error) {
    return rrErrorResponse(error, "Lookup failed");
  }
}
