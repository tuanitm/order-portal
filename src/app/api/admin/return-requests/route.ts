import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { listReturnRequests, saveReturnRequest, type ReturnRequestInput } from "@/lib/returnRequest/service";
import { audited } from "@/lib/auditLog";
import { rrErrorResponse } from "./respond";
import { importSapReturnRequests } from "@/lib/returnRequest/sapImport";

/**
 * GET  /api/admin/return-requests?status=&search=&from=&to= — Return Requests within the user's customer scope
 * POST /api/admin/return-requests — create a draft (System Admin, Admin, Accountant)
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  const sp = request.nextUrl.searchParams;
  try {
    // Return Requests entered in SAP (from Settings → "Sync SO AR from") — at most once a minute from here.
    await importSapReturnRequests({ minGapMs: 60_000 }).catch((e) => console.warn("[Return Request] SAP sync failed:", e instanceof Error ? e.message : e));
    return NextResponse.json(await listReturnRequests(guard.session, {
      status: sp.get("status") ?? undefined, search: sp.get("search") ?? undefined, from: sp.get("from") ?? undefined, to: sp.get("to") ?? undefined,
    }));
  } catch (error) {
    return rrErrorResponse(error, "Failed to load Return Requests");
  }
}

async function POSTHandler(request: NextRequest) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  try {
    const body = (await request.json()) as ReturnRequestInput;
    const saved = await saveReturnRequest(guard.session, null, body);
    // Lines of several Brands → one Return Request per Brand; `id` = the first (this one when editing).
    return NextResponse.json({ id: saved[0].id, requests: saved });
  } catch (error) {
    return rrErrorResponse(error, "Failed to save Return Request");
  }
}
// Every call is written to the audit log (who, role, target, request, outcome).
export const POST = audited({ action: "return_request_create", entityType: "return_request" }, POSTHandler);
