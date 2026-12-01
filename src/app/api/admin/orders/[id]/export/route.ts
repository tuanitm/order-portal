import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { isOrderInAdminScope } from "@/lib/adminScope";
import { loadSalesOrderPrintData } from "@/lib/salesOrderPrint/data";
import { buildSalesOrderPdf } from "@/lib/salesOrderPrint/pdf";
import { buildSalesOrderXlsx } from "@/lib/salesOrderPrint/xlsx";

export const runtime = "nodejs";

/** Content-Disposition with a UTF-8 file name plus a plain-ASCII fallback. */
function contentDisposition(kind: "inline" | "attachment", fileName: string): string {
  const ascii = fileName.replace(/đ/g, "d").replace(/Đ/g, "D").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * GET /api/admin/orders/[id]/export?format=pdf|xlsx — the order printed in
 * the SAP Sales Order layout SAL_SO01 (see src/lib/salesOrderPrint). PDF opens
 * inline (new tab), Excel downloads. Admin and Sales portal (same staff
 * session and order scope as the order detail page), any order status.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;

  const { id } = await params;
  const orderId = parseInt(id, 10);
  if (isNaN(orderId)) return NextResponse.json({ error: "Invalid order ID" }, { status: 400 });
  if (!(await isOrderInAdminScope(guard.session, orderId))) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  const format = new URL(request.url).searchParams.get("format") === "pdf" ? "pdf" : "xlsx";
  try {
    const data = await loadSalesOrderPrintData(orderId);
    if (!data) return NextResponse.json({ error: "Order not found" }, { status: 404 });
    const body = format === "pdf" ? await buildSalesOrderPdf(data) : await buildSalesOrderXlsx(data);
    const fileName = `SAL_SO01-Sales Order_${data.docNo.replace(/[^A-Za-z0-9._-]/g, "_")}.${format}`;
    return new NextResponse(new Uint8Array(body), {
      headers: {
        "Content-Type": format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": contentDisposition(format === "pdf" ? "inline" : "attachment", fileName),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("[Orders] export failed:", error);
    return NextResponse.json({ error: "Export failed" }, { status: 500 });
  }
}
