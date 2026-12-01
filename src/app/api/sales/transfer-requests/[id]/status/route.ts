import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { changeTransferStatus, TransferRequestError } from "@/lib/transferRequest/service";
import { audited } from "@/lib/auditLog";
import { trErrorResponse, idOf } from "../../respond";

/** POST /api/sales/transfer-requests/[id]/status { action: "submit" | "cancel" } — submit = add it to SAP as the user's own SAP user. */
async function POSTHandler(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  try {
    const { action } = (await request.json().catch(() => ({}))) as { action?: string };
    if (action !== "submit" && action !== "cancel") throw new TransferRequestError("action must be submit or cancel");
    return NextResponse.json({ status: await changeTransferStatus(guard.session, await idOf(params), action) });
  } catch (error) {
    return trErrorResponse(error, "Failed to change the status");
  }
}
export const POST = audited({ action: "transfer_request_status", entityType: "transfer_request" }, POSTHandler);
