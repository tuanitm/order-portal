import { cleanOrderEmails, getCustomerContact, ORDER_EMAIL_EXAMPLE } from "@/lib/customerContact";
import { NextRequest, NextResponse } from "next/server";
import { queryOne, query } from "@/lib/db/connection";
import { createOrdersFromLines, type OrderLineInput } from "@/lib/orderCreate";
import { getCompanyId } from "@/lib/config";
import { getSessionUser } from "@/lib/auth/session";
import { audited, logAuditEvent } from "@/lib/auditLog";
import { notifyCustomerOrder } from "@/lib/customerOrderNotifications";
import { getCustomerAddressBook } from "@/lib/customerAddresses";
import { getOrderVatTotals } from "@/lib/vatRates";

/**
 * POST /api/orders — the storefront checkout. Creates one order PER BRAND
 * represented in the cart, all in one transaction, status 'submitted' for
 * admin review — see createOrdersFromLines (src/lib/orderCreate.ts, shared
 * with the admin "Self create" dialog) for the brand split rules. Does NOT
 * push to SAP; an admin confirms each order (POST /api/admin/orders/[id]/confirm).
 */
async function POSTHandler(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const companyId = getCompanyId();

    // Check the linked SAP customer's Enable toggle (admin > SAP Customers)
    let sapCustomerName: string | null = null;
    if (user.sapCardCode) {
      const customer = await queryOne<{ is_enabled: number; card_name: string | null }>(
        "SELECT is_enabled, card_name FROM customers WHERE company_id = ? AND sap_card_code = ? LIMIT 1",
        [companyId, user.sapCardCode]
      );
      if (customer && !customer.is_enabled) {
        return NextResponse.json(
          { error: "This account was blocked, please contact Admin 0908404678 to enable account again." },
          { status: 403 }
        );
      }
      sapCustomerName = customer?.card_name ?? null;
    }

    const body = await request.json();
    const { billToCode, shipToCode, remark, lines, language, contactEmail } = body as {
      billToCode: string;
      shipToCode: string;
      remark: string;
      lines: OrderLineInput[];
      language: "vi" | "en";
      /** Order (Electronic Invoice) email(s), "a@x.vn;b@y.vn"; empty = the customer's SAP email. */
      contactEmail?: string | null;
    };
    const typedEmail = cleanOrderEmails(contactEmail);
    if (!typedEmail.ok) {
      return NextResponse.json(
        { error: language === "en"
            ? `Invalid email: ${typedEmail.error}`
            : `Email không hợp lệ. Nhiều email cách nhau bằng dấu ";" — ví dụ: ${ORDER_EMAIL_EXAMPLE}` },
        { status: 400 }
      );
    }

    // Validate required fields
    if (!lines || lines.length === 0) {
      return NextResponse.json({ error: "Missing required fields: lines" }, { status: 400 });
    }

    // Contact phone: from the customer master (customers.phone), never from the
    // browser. Email: what the customer typed at checkout (one or more, ";"
    // separated — the Electronic Invoice is sent to all of them), else the
    // customer master's. Staff can change both later, on the order.
    const contact = await getCustomerContact(user.sapCardCode, { phone: user.phone, email: user.email });

    // Only the customer's own SAP addresses are accepted — the address text
    // is taken from there, never from the browser.
    const addressBook = await getCustomerAddressBook(user.sapCardCode);
    const billTo = addressBook.billTo.find((a) => a.name === billToCode);
    const shipTo = addressBook.shipTo.find((a) => a.name === shipToCode);
    if (!billTo || !shipTo) {
      return NextResponse.json(
        { error: language === "en"
            ? "Please select a billing and a delivery address from your list. If none is available, contact our staff."
            : "Vui lòng chọn địa chỉ hóa đơn và địa chỉ giao hàng trong danh sách. Nếu chưa có địa chỉ, vui lòng liên hệ nhân viên phụ trách." },
        { status: 400 }
      );
    }

    const createdOrders = await createOrdersFromLines(
      {
        companyId, userId: user.id, sapCardCode: user.sapCardCode || null,
        // From SAP, never from the browser — must match the customer master.
        customerName: sapCustomerName || user.sapCardName || user.fullName,
        deliveryAddress: shipTo.address, contactPhone: contact.phone ?? "", contactEmail: typedEmail.value || contact.email,
        remark: remark || null, language: language === "en" ? "en" : "vi",
        billToCode: billTo.name, billingAddress: billTo.address, shipToCode: shipTo.name,
      },
      lines
    );

    // Checked out → the saved cart is empty (the storefront clears it too; this covers a failed save).
    await query(`UPDATE customer_carts SET items = '[]', item_count = 0 WHERE company_id = ? AND user_id = ?`, [companyId, user.id])
      .catch(() => undefined); // before scripts/migrate_customer_carts.mjs there's no saved cart

    // Admin(s) in charge of each new order — staff bell (best effort, never fails the order).
    for (const o of createdOrders) notifyCustomerOrder(o.orderId, "order_created", { actor: user.sapCardName || user.fullName || user.email });

    await logAuditEvent({
      actorType: "customer", actorId: user.id, actorLabel: user.email || user.fullName,
      action: "order_place", entityType: "order", entityId: createdOrders[0]?.orderId ?? null,
      details: { orders: createdOrders.map((o) => ({ orderId: o.orderId, orderNumber: o.orderNumber, grandTotal: o.grandTotal })) },
      request,
    });

    return NextResponse.json({
      success: true,
      orders: createdOrders,
      status: "submitted",
      message: language === "vi"
        ? "Đơn hàng đã được gửi thành công"
        : "Order submitted successfully",
    });
  } catch (error) {
    console.error("[API] Create order error:", error);
    return NextResponse.json(
      { error: "Failed to create order" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/orders — List the current customer's own orders.
 */
export async function GET(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const companyId = getCompanyId();

    const totalRows = await query<{ cnt: number }[]>(
      `SELECT COUNT(*) as cnt FROM orders WHERE company_id = ? AND user_id = ?`,
      [companyId, user.id]
    );
    const total = totalRows[0]?.cnt ?? 0;

    const rows = await query<{ id: number; grand_total: string }[]>(
      `SELECT o.id, o.order_number, o.customer_name, o.subtotal, o.discount_total, o.grand_total,
              o.status, o.sap_doc_entry, o.sap_doc_num, o.created_at,
              (SELECT COUNT(*) FROM order_lines ol WHERE ol.company_id = o.company_id AND ol.order_id = o.id) AS line_count
       FROM orders o WHERE o.company_id = ? AND o.user_id = ?
       ORDER BY o.created_at DESC
       LIMIT ? OFFSET ?`,
      [companyId, user.id, limit, offset]
    );

    // Customers see totals including VAT (same figure as the order detail page).
    const vatByOrder = await getOrderVatTotals(companyId, rows.map((o) => o.id));
    const orders = rows.map((o) => ({ ...o, grand_total_with_tax: Number(o.grand_total) + (vatByOrder.get(o.id) ?? 0) }));

    return NextResponse.json({
      orders,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error("[API] List orders error:", error);
    return NextResponse.json(
      { error: "Failed to list orders" },
      { status: 500 }
    );
  }
}

// Failed calls are written to the audit log too (successes log their own detailed entry above).
export const POST = audited({ action: "order_place", entityType: "order", failuresOnly: true }, POSTHandler);
