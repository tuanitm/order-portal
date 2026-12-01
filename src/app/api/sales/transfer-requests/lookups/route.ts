import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { searchCustomersForAdmin } from "@/lib/adminOrderCreate";
import {
  canUseTransferRequests, getTransferWarehouses, getShipTos, getInvoiceDefaultsFor, searchTransferItems, resolveTransferItems, TRANSFER_TYPES, TransferRequestError,
} from "@/lib/transferRequest/service";
import { trErrorResponse } from "../respond";

/**
 * GET /api/sales/transfer-requests/lookups — what the Transfer Request form needs:
 *   ?customers=<search>               customers within the user's scope
 *   ?shipTos=<CardCode>               the customer's ship-to addresses (+ its default)
 *   ?invoice=<CardCode>&shipTo=<name>  invoice field defaults (Buyer, Company Name, Tax Code, Address)
 *   ?items=<search>&from=<WhsCode>    inventory items within the user's Brands / Product Groups (+ available in From)
 *   (none)                            warehouses (From / Receiving / in-transit + default routes) and transfer types
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  const sp = request.nextUrl.searchParams;
  try {
    if (!canUseTransferRequests(guard.session)) throw new TransferRequestError("Transfer Request is for Sales users (Sales portal)", 403);
    if (sp.has("customers")) return NextResponse.json({ customers: await searchCustomersForAdmin(guard.session, sp.get("customers") ?? "") });
    if (sp.has("shipTos")) return NextResponse.json(await getShipTos(guard.session, sp.get("shipTos") ?? ""));
    if (sp.has("invoice")) return NextResponse.json(await getInvoiceDefaultsFor(guard.session, sp.get("invoice") ?? "", sp.get("shipTo") || null));
    if (sp.has("items")) return NextResponse.json({ items: await searchTransferItems(guard.session, sp.get("items") ?? "", sp.get("from")) });
    return NextResponse.json({ warehouses: await getTransferWarehouses(guard.session), transferTypes: TRANSFER_TYPES });
  } catch (error) {
    return trErrorResponse(error, "Lookup failed");
  }
}

/** POST /api/sales/transfer-requests/lookups { codes: string[], from } — Excel import: the item codes as transferable items (+ why the others aren't). */
export async function POST(request: NextRequest) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  try {
    if (!canUseTransferRequests(guard.session)) throw new TransferRequestError("Transfer Request is for Sales users (Sales portal)", 403);
    const body = (await request.json().catch(() => ({}))) as { codes?: unknown; from?: unknown };
    const codes = Array.isArray(body.codes) ? body.codes.map((c) => String(c ?? "")) : [];
    if (codes.length > 500) throw new TransferRequestError("At most 500 rows per import");
    return NextResponse.json(await resolveTransferItems(guard.session, codes, String(body.from ?? "").trim() || null));
  } catch (error) {
    return trErrorResponse(error, "Lookup failed");
  }
}
