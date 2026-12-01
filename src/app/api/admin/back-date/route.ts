import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth/adminSession";
import { getAllowBackDate } from "@/lib/backDate";
import { vnToday } from "@/lib/vnTime";

/**
 * GET /api/admin/back-date — { allowBackDate, today } for the date pickers of
 * the create-order dialog, AR Invoice and Return Request (Settings → "SO AR RR
 * back date"; off = no date before `today`). Any signed-in staff user; the
 * server re-checks on save.
 */
export async function GET(request: NextRequest) {
  const session = await getAdminSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ allowBackDate: await getAllowBackDate(), today: vnToday() }, { headers: { "Cache-Control": "no-store" } });
}
