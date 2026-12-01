import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { listTransferRequests, saveTransferRequest, type TransferRequestInput } from "@/lib/transferRequest/service";
import { audited } from "@/lib/auditLog";
import { trErrorResponse } from "./respond";

/**
 * GET  /api/sales/transfer-requests?status=&search=&from=&to= — the salesman's own Transfer Requests
 * POST /api/sales/transfer-requests — create a draft
 */
export async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  const sp = request.nextUrl.searchParams;
  try {
    return NextResponse.json(await listTransferRequests(guard.session, {
      status: sp.get("status") ?? undefined, search: sp.get("search") ?? undefined, from: sp.get("from") ?? undefined, to: sp.get("to") ?? undefined,
    }));
  } catch (error) {
    return trErrorResponse(error, "Failed to load Transfer Requests");
  }
}

async function POSTHandler(request: NextRequest) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  try {
    return NextResponse.json(await saveTransferRequest(guard.session, null, (await request.json()) as TransferRequestInput));
  } catch (error) {
    return trErrorResponse(error, "Failed to save Transfer Request");
  }
}
// Every call is written to the audit log (who, role, target, request, outcome).
export const POST = audited({ action: "transfer_request_create", entityType: "transfer_request" }, POSTHandler);
