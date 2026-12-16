import { cleanRefNo, refNoReady, setRefNo, REF_NO_MIGRATION_HINT } from "@/lib/refNo";
import { allEmails, cleanOrderEmails } from "@/lib/customerContact";
import { backDateError, getAllowBackDate, orderDocDateReady } from "@/lib/backDate";
import { vnToday } from "@/lib/vnTime";
import { cleanInvRemark, invRemarkReady, INV_REMARK_MIGRATION_HINT } from "@/lib/orderInvRemark";
import { NextRequest, NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { audited, logAuditEvent } from "@/lib/auditLog";
import { createOrdersFromLines } from "@/lib/orderCreate";
import { getAllowedBrandCodes } from "@/lib/adminScope";
import {
  getCustomerForAdmin,
  findCustomerLogin,
  getOrderWarehouses,
  priceItemsForCustomer,
  buildOrderLines,
  lineRequestKey,
  type SelfCreateLineRequest,
} from "@/lib/adminOrderCreate";
import { checkLineReasons, canEnterOrderReasons, REASON_INPUT_ERROR, isFocCustomer, focCustomerError, fixedReasonProblems } from "@/lib/orderReasons";
import { orderFocReady, setOrderFoc, FOC_ORDER_MIGRATION_HINT } from "@/lib/orderFoc";

const MAX_LINES = 300;

/**
 * POST /api/admin/orders/create — the "Self create" sales order dialog on
 * Admin → Orders: an admin places an order on behalf of a SAP customer (for
 * customers and distributors who don't order through the storefront
 * themselves). Every price is recomputed here from the customer's own
 * pricing; the result follows the normal flow — status 'submitted', then
 * "Confirm & Push to SAP" on the order page, which sends the chosen
 * addresses and Sales Supervisor along. Split into one order per brand, the
 * same as a storefront checkout.
 *
 * Body: { customer, warehouse, billTo?, shipTo?, supervisor?, remark?, foc?,
 *         lines: [{ sapItemCode, quantity, promotionCode?, giveawayKey?, reasonCode?, focPrice?, focLineTotal? }] }
 * foc = FOC order (Settings → FOC customers only): every line free — see src/lib/orderFoc.ts.
 */
async function POSTHandler(request: NextRequest) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;
  const session = guard.session;

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  const { customer: cardCode, warehouse, billTo, shipTo, supervisor, remark, invRemark: rawInvRemark, refNo: rawRefNo, lines, docDate: rawDocDate, contactEmail: rawEmail, foc: rawFoc } = body as {
    customer?: string; warehouse?: string; billTo?: string | null; shipTo?: string | null;
    supervisor?: string | null; remark?: string | null; invRemark?: string | null; refNo?: string | null; lines?: SelfCreateLineRequest[];
    /** FOC order: every line free (orders.is_foc) — Settings → FOC customers only. */
    foc?: boolean;
    /** Order (E-invoice, SAP U_InvEmail) email(s), "a@x.vn; b@y.vn"; omitted = the customer master's. */
    contactEmail?: string | null;
    /** SO date (YYYY-MM-DD) → SAP DocDate; omitted = today. */
    docDate?: string | null;
  };

  // SO date: Settings → "SO AR RR back date" off = today or later only.
  const docDate = String(rawDocDate ?? "").trim() || vnToday();
  {
    const d = new Date(`${docDate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(docDate) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== docDate) {
      return NextResponse.json({ error: "SO date must be a valid date" }, { status: 400 });
    }
    const err = backDateError("SO date", docDate, await getAllowBackDate());
    if (err) return NextResponse.json({ error: err }, { status: 400 });
    if (docDate !== vnToday() && !(await orderDocDateReady())) {
      return NextResponse.json({ error: "Choosing an SO date other than today needs a database update first: node scripts/migrate_back_date.mjs --apply" }, { status: 409 });
    }
  }

  // Staff may change the order email — one address, or several separated by ";".
  const typedEmail = cleanOrderEmails(rawEmail);
  if (!typedEmail.ok) return NextResponse.json({ error: "Wrong email format" }, { status: 400 });

  if (!cardCode) return NextResponse.json({ error: "Select a customer" }, { status: 400 });
  if (!warehouse) return NextResponse.json({ error: "Select a warehouse" }, { status: 400 });
  if (!Array.isArray(lines) || lines.length === 0) return NextResponse.json({ error: "Add at least one item" }, { status: 400 });
  if (lines.length > MAX_LINES) return NextResponse.json({ error: `At most ${MAX_LINES} items per order` }, { status: 400 });
  const codes = lines.map((l) => String(l?.sapItemCode ?? "").trim());
  if (codes.some((c) => !c)) return NextResponse.json({ error: "Every line needs an item" }, { status: 400 });
  // The same item may be on the order twice with different programs (Import Excel split) or
  // reasons (sale + FOC) — not with the same ones.
  const lineKeys = lines.map((l, i) => lineRequestKey({ ...l, sapItemCode: codes[i] }));
  const dupIdx = lineKeys.findIndex((k, i) => lineKeys.indexOf(k) !== i);
  if (dupIdx >= 0) return NextResponse.json({ error: `${codes[dupIdx]} is on the order twice with the same programs and reason — change its quantity instead` }, { status: 400 });
  const foc = rawFoc === true;
  // Line Reason / FOC (U_Reason, U_FOCPrice, U_FOCLineTotal) and FOC orders — Sales and Admin only.
  if ((foc || lines.some((l) => l?.reasonCode)) && !canEnterOrderReasons(session)) {
    return NextResponse.json({ error: REASON_INPUT_ERROR }, { status: 403 });
  }
  if (foc && !(await orderFocReady())) return NextResponse.json({ error: FOC_ORDER_MIGRATION_HINT }, { status: 409 });
  try {
    const reasonProblems = await checkLineReasons(lines.map((l, i) => ({ ...l, sapItemCode: codes[i] })));
    if (reasonProblems.length) return NextResponse.json({ error: "Some lines can't be ordered", problems: reasonProblems }, { status: 400 });
  } catch {
    return NextResponse.json({ error: "Could not read SAP's reason list (@MDM_GE_REASON) — try again" }, { status: 502 });
  }

  const companyId = getCompanyId();
  const customer = await getCustomerForAdmin(session, cardCode);
  if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  // Reason / FOC lines and FOC orders only for Settings → FOC customers.
  if ((foc || lines.some((l) => l?.reasonCode)) && !(await isFocCustomer(customer.sap_card_code))) {
    return NextResponse.json({ error: focCustomerError(customer.sap_card_code) }, { status: 403 });
  }
  if (!customer.is_enabled) {
    return NextResponse.json({ error: `${customer.sap_card_code} is blocked (SAP Customers → Enable) — no orders can be created for it` }, { status: 403 });
  }
  // Settings → FOC fixed reason: SAP refuses this customer's order unless every line carries that Reason (rule 131001709).
  {
    const fixedProblems = await fixedReasonProblems(customer.sap_card_code, lines.map((l, i) => ({ ...l, sapItemCode: codes[i] })));
    if (fixedProblems.length) return NextResponse.json({ error: "Some lines can't be ordered", problems: fixedProblems }, { status: 400 });
  }

  const warehouses = await getOrderWarehouses(session);
  if (!warehouses.some((w) => w.code === warehouse)) {
    return NextResponse.json({ error: `Warehouse ${warehouse} is not one of your warehouses (Admin Users → Warehouse)` }, { status: 400 });
  }

  const addresses = await query<{ address_type: string; address_name: string; full_address: string | null }[]>(
    `SELECT address_type, address_name, full_address FROM customer_addresses WHERE company_id = ? AND sap_card_code = ?`,
    [companyId, customer.sap_card_code]
  );
  const findAddress = (type: string, name: string | null | undefined) =>
    name ? addresses.find((a) => a.address_type === type && a.address_name === name) : undefined;
  const billing = findAddress("bill_to", billTo);
  const shipping = findAddress("ship_to", shipTo);
  if (billTo && !billing) return NextResponse.json({ error: `Bill-to address "${billTo}" not found for this customer` }, { status: 400 });
  if (shipTo && !shipping) return NextResponse.json({ error: `Ship-to address "${shipTo}" not found for this customer` }, { status: 400 });

  if (!supervisor || !String(supervisor).trim()) {
    return NextResponse.json({ error: "Select a Sales supervisor — it is required" }, { status: 400 });
  }
  const supervisorRow = supervisor
    ? await queryOne<{ code: string; name: string | null }>(
        `SELECT code, name FROM sales_supervisors WHERE company_id = ? AND code = ?`, [companyId, supervisor])
    : null;
  if (supervisor && !supervisorRow) return NextResponse.json({ error: `Sales supervisor ${supervisor} not found` }, { status: 400 });
  // "Invoice notes" → orders.inv_remark → SAP U_InvNotes on push.
  const invRemark = cleanInvRemark(rawInvRemark);
  if (invRemark && !(await invRemarkReady())) return NextResponse.json({ error: INV_REMARK_MIGRATION_HINT }, { status: 409 });
  // "Reference" → orders.ref_no → SAP U_NumAtCard on push.
  const refNo = cleanRefNo(rawRefNo);
  if (refNo && !(await refNoReady("orders"))) return NextResponse.json({ error: REF_NO_MIGRATION_HINT }, { status: 409 });

  try {
    const products = await priceItemsForCustomer(customer, warehouse, { codes: [...new Set(codes)], brands: getAllowedBrandCodes(guard.session) });
    const { lines: orderLines, problems } = buildOrderLines(
      products,
      lines.map((l, i) => ({ ...l, sapItemCode: codes[i] })),
      { foc }
    );
    if (problems.length > 0) {
      return NextResponse.json({ error: "Some lines can't be ordered", problems }, { status: 400 });
    }

    const login = await findCustomerLogin(customer.sap_card_code);
    const created = await createOrdersFromLines(
      {
        companyId,
        userId: login?.id ?? null,
        sapCardCode: customer.sap_card_code,
        customerName: customer.card_name || customer.sap_card_code,
        deliveryAddress: shipping?.full_address ?? null,
        contactPhone: customer.phone?.trim() || "",
        // Phone is always the customer master's; the email defaults to it (customers.email) and staff may change it.
        contactEmail: typedEmail.value || allEmails(customer.email) || null, // empty = the customer master's
        remark: remark?.trim() || null,
        language: login?.language ?? "vi",
        createdByAdminId: session.adminId,
        warehouseCode: warehouse,
        billToCode: billing?.address_name ?? null,
        billingAddress: billing?.full_address ?? null,
        shipToCode: shipping?.address_name ?? null,
        supervisorCode: supervisorRow?.code ?? null,
        supervisorName: supervisorRow?.name ?? null,
      },
      orderLines
    );
    if (created.length > 0 && invRemark) {
      await query(
        `UPDATE orders SET inv_remark = ? WHERE company_id = ? AND id IN (${created.map(() => "?").join(",")})`,
        [invRemark, companyId, ...created.map((o) => o.orderId)]
      );
    }
    if (created.length > 0 && refNo) await setRefNo("orders", created.map((o) => o.orderId), refNo);
    // FOC order (every line free) — orders.is_foc; the push sends zero-priced lines without discounts.
    if (created.length > 0 && foc) await setOrderFoc(created.map((o) => o.orderId), true);
    // The chosen SO date (SAP DocDate on push). Before the migration only today is possible — nothing to store.
    if (created.length > 0 && (await orderDocDateReady())) {
      await query(
        `UPDATE orders SET doc_date = ? WHERE company_id = ? AND id IN (${created.map(() => "?").join(",")})`,
        [docDate, companyId, ...created.map((o) => o.orderId)]
      );
    }

    await logAuditEvent({
      actorType: "admin", actorId: session.adminId, actorLabel: session.email,
      action: "order_self_create", entityType: "order", entityId: created[0]?.orderId ?? null,
      details: {
        customer: customer.sap_card_code, warehouse, attachedToLogin: login?.id ?? null, ...(foc ? { foc: true } : {}),
        orders: created.map((o) => ({ orderId: o.orderId, orderNumber: o.orderNumber, grandTotal: o.grandTotal })),
      },
      request,
    });

    return NextResponse.json({ success: true, orders: created, attachedToLogin: !!login });
  } catch (error) {
    console.error("[Admin] Self-create order failed:", error);
    return NextResponse.json({ error: "Failed to create the order" }, { status: 500 });
  }
}

// Failed calls are written to the audit log too (successes log their own detailed entry above).
export const POST = audited({ action: "order_self_create", entityType: "order", failuresOnly: true }, POSTHandler);
