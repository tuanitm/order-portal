import { NextResponse } from "next/server";
import { TransferRequestError } from "@/lib/transferRequest/service";

/** JSON error response for the Transfer Request routes (TransferRequestError → its status; anything else → 500). */
export function trErrorResponse(error: unknown, label: string) {
  if (error instanceof TransferRequestError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  console.error(`[Transfer Request] ${label}:`, error);
  return NextResponse.json({ error: `${label}: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}` }, { status: 500 });
}

export const idOf = async (params: Promise<{ id: string }>) => {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) throw new TransferRequestError("Transfer Request not found", 404);
  return id;
};
