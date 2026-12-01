import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { getTransferRequest, saveTransferRequest, deleteTransferRequest, TransferRequestError, type TransferRequestInput } from "@/lib/transferRequest/service";
import { audited } from "@/lib/auditLog";
import { trErrorResponse, idOf } from "../respond";

type Ctx = { params: Promise<{ id: string }> };

/** GET (with lines) · PUT (save the draft) · DELETE (a draft) */
export async function GET(request: NextRequest, { params }: Ctx) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  try {
    const detail = await getTransferRequest(guard.session, await idOf(params));
    if (!detail) throw new TransferRequestError("Transfer Request not found", 404);
    return NextResponse.json(detail);
  } catch (error) {
    return trErrorResponse(error, "Failed to load Transfer Request");
  }
}

async function PUTHandler(request: NextRequest, { params }: Ctx) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  try {
    return NextResponse.json(await saveTransferRequest(guard.session, await idOf(params), (await request.json()) as TransferRequestInput));
  } catch (error) {
    return trErrorResponse(error, "Failed to save Transfer Request");
  }
}
export const PUT = audited({ action: "transfer_request_update", entityType: "transfer_request" }, PUTHandler);

async function DELETEHandler(request: NextRequest, { params }: Ctx) {
  const guard = await requireAdminPermission(request, "transfer-request");
  if (guard.response) return guard.response;
  try {
    await deleteTransferRequest(guard.session, await idOf(params));
    return NextResponse.json({ success: true });
  } catch (error) {
    return trErrorResponse(error, "Failed to delete Transfer Request");
  }
}
export const DELETE = audited({ action: "transfer_request_delete", entityType: "transfer_request" }, DELETEHandler);
