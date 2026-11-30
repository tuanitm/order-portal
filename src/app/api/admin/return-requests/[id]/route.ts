import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { getReturnRequest, saveReturnRequest, deleteReturnRequest, ReturnRequestError, type ReturnRequestInput } from "@/lib/returnRequest/service";
import { audited } from "@/lib/auditLog";
import { rrErrorResponse, idOf } from "../respond";

type Ctx = { params: Promise<{ id: string }> };

/** GET (with lines) · PUT (save the draft) · DELETE (a draft) */
export async function GET(request: NextRequest, { params }: Ctx) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  try {
    const detail = await getReturnRequest(guard.session, await idOf(params));
    if (!detail) throw new ReturnRequestError("Return Request not found", 404);
    return NextResponse.json(detail);
  } catch (error) {
    return rrErrorResponse(error, "Failed to load Return Request");
  }
}

async function PUTHandler(request: NextRequest, { params }: Ctx) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  try {
    const body = (await request.json()) as ReturnRequestInput;
    const saved = await saveReturnRequest(guard.session, await idOf(params), body);
    // Lines of several Brands → one Return Request per Brand; `id` = the first (this one when editing).
    return NextResponse.json({ id: saved[0].id, requests: saved });
  } catch (error) {
    return rrErrorResponse(error, "Failed to save Return Request");
  }
}
export const PUT = audited({ action: "return_request_update", entityType: "return_request" }, PUTHandler);

async function DELETEHandler(request: NextRequest, { params }: Ctx) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  try {
    await deleteReturnRequest(guard.session, await idOf(params));
    return NextResponse.json({ success: true });
  } catch (error) {
    return rrErrorResponse(error, "Failed to delete Return Request");
  }
}
export const DELETE = audited({ action: "return_request_delete", entityType: "return_request" }, DELETEHandler);
