import { NextResponse } from "next/server";
import { ReturnRequestError } from "@/lib/returnRequest/service";

/** JSON error response for the Return Request routes (ReturnRequestError → its status; anything else → 500). */
export function rrErrorResponse(error: unknown, label: string) {
  if (error instanceof ReturnRequestError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  console.error(`[Return Request] ${label}:`, error);
  return NextResponse.json({ error: `${label}: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}` }, { status: 500 });
}

export const idOf = async (params: Promise<{ id: string }>) => {
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) throw new ReturnRequestError("Return Request not found", 404);
  return id;
};
