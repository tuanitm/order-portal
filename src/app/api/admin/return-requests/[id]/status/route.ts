import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { changeReturnStatus, ReturnRequestError } from "@/lib/returnRequest/service";
import { audited } from "@/lib/auditLog";
import { rrErrorResponse, idOf } from "../../respond";

/** POST /api/admin/return-requests/[id]/status { action: "submit" | "reopen" | "cancel" } */
async function POSTHandler(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdminPermission(request, "return-request");
  if (guard.response) return guard.response;
  try {
    const { action } = (await request.json().catch(() => ({}))) as { action?: string };
    if (action !== "submit" && action !== "reopen" && action !== "cancel") throw new ReturnRequestError("action must be submit, reopen or cancel");
    return NextResponse.json({ status: await changeReturnStatus(guard.session, await idOf(params), action) });
  } catch (error) {
    return rrErrorResponse(error, "Failed to change the status");
  }
}
export const POST = audited({ action: "return_request_status", entityType: "return_request" }, POSTHandler);
