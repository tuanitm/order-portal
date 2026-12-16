import { sortOrderLines } from "@/lib/orderLineSort";
import { byPriority } from "@/lib/pricing/productPricing";
import { queryHana, getHanaSchema } from "@/lib/hana/client";
import { getSapCredentialStatus, ensureUserSapSession, sapRequestAsUser, SapPasswordInvalidError } from "@/lib/sap-b1/userCredentials";
import { getSoApprovalRequests, progressFromRequest } from "@/lib/soApproval/sapApprovalRequests";
import { templatesForPush } from "@/lib/soApproval/sapProcedure";
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId, isFillOwnerEnabled, loadConfig } from "@/lib/config";
import { requireAdminPermission } from "@/lib/auth/adminSession";
import { getSapClient } from "@/lib/sap-b1/client";
import { recordOrderStatus, notifyCustomerOfStatusChange } from "@/lib/orderHistory";
import { getLiveAvailabilityForOrder } from "@/lib/orderStock";
import { getAllowSellingExpired, isExpiredShelfLife, EXPIRED_SHELF_LIFE_FROM } from "@/lib/sellExpired";
import { getBasePriceListNum } from "@/lib/sap-b1/sync";
import { isOrderInAdminScope } from "@/lib/adminScope";
import { getAdminWarehouseCodes } from "@/lib/adminWarehouses";
import { audited, logAuditEvent } from "@/lib/auditLog";
import { recalculateOrderTotals } from "@/lib/orderTotals";
import { notifyApprovalNeeded, notifySafely } from "@/lib/staffNotifications";
import { canEditOrders, canEditSapOrders, NON_EDITABLE_STATUSES, resolveSapOrderTarget, committedBySalesOrder, type SapOrderTarget, sapSourcedEditLock, assignUpdateLineNums } from "@/lib/orderSapUpdate";
import { sapOrderSourceReady } from "@/lib/sapOrderImport";
import { forgetApprovalChecks } from "@/lib/soApproval/service";
import { getAllowBackDate, getOrderDocDate } from "@/lib/backDate";
import { getOrderInvRemark } from "@/lib/orderInvRemark";
import { getRefNo } from "@/lib/refNo";
import { isFocReason, orderLineReasonReady, focLineTotalFor } from "@/lib/orderReasons";
import { orderFocReady } from "@/lib/orderFoc";
import { getVatRates } from "@/lib/vatRates";
import { getSoCustomerFields } from "@/lib/sap-b1/soCustomerFields";
import { checkSapTotalSafely, sapTotalMismatchMessage } from "@/lib/orderSapTotal";

interface OrderRow {
  id: number;
  order_number: string;
  status: string;
  sap_doc_num: number | null;
  remark: string | null;
  sap_doc_entry: number | null;
  /** FOC order (orders.is_foc): every line pushed at price 0, no discount lines — null before scripts/migrate_order_foc.mjs. */
  is_foc?: number | null;
  sap_card_code: string | null;
  sap_price_list_num: number | null;
  sap_cus_grp01: string | null;
  sap_cus_grp02: string | null;
  sap_cus_grp03: string | null;
  /** Set only on admin-created ("Self create") orders — see schema.sql. */
  bill_to_code: string | null;
  ship_to_code: string | null;
  supervisor_code: string | null;
  /** Invoice UDFs (U_InvName / U_InvTaxNo / U_InvAddress / U_BPPhone) — see the SAP payload below. */
  customer_name: string | null;
  contact_phone: string | null;
  /** Order email(s), "a@x.vn;b@y.vn" → U_InvEmail (Electronic Invoice email). */
  contact_email: string | null;
  billing_address: string | null;
  bill_to_full_address: string | null;
  customer_mst_code: string | null;
}

/**
 * Live SAP documents of a portal order, found by U_RelDocs (= order number)
 * via HANA — read as the report user, so SAP Data Ownership of the pushing
 * user doesn't hide them: Sales Orders not cancelled, and open SO drafts.
 * Null when HANA can't be reached (the push then goes ahead unchecked).
 */
async function findSapDocsForOrder(orderNumber: string): Promise<{ kind: "order" | "draft"; DocEntry: number; DocNum: number }[] | null> {
  const s = `"${getHanaSchema()}"`;
  const no = `'${orderNumber.replace(/'/g, "''")}'`;
  try {
    const rows = await queryHana<{ kind: "order" | "draft"; DocEntry: number; DocNum: number }>(
      `SELECT 'order' AS "kind", "DocEntry", "DocNum" FROM ${s}."ORDR" WHERE "U_RelDocs" = ${no} AND "CANCELED" = 'N'
       UNION ALL
       SELECT 'draft' AS "kind", "DocEntry", "DocNum" FROM ${s}."ODRF" WHERE "U_RelDocs" = ${no} AND "ObjType" = '17' AND "DocStatus" = 'O'
       ORDER BY 2`
    );
    return rows.map((r) => ({ kind: r.kind, DocEntry: Number(r.DocEntry), DocNum: Number(r.DocNum) }));
  } catch (err) {
    console.warn(`[Admin] Could not check SAP for existing documents of ${orderNumber}:`, err);
    return null;
  }
}

/** Appended to a free (gift) item's U_INVDesc on the SAP line. */
const FREE_ITEM_SUFFIX = " - HÀNG KHUYẾN MÃI KHÔNG THU TIỀN";

interface OrderLineRow {
  id: number;
  sap_item_code: string;
  item_name: string;
  /** The percent-discount program this line was priced with (chosen by the customer / staff, or the auto-best one). */
  promotion_code: string | null;
  /** The buy-X-get-Y program the customer chose for this buy line (set at checkout / Self create). */
  giveaway_promotion_code: string | null;
  giveaway_promotion_name: string | null;
  /** The SAP item master name (OITM.ItemName) — what SAP puts in the line's Dscription. */
  sap_item_name: string;
  quantity: number;
  confirm_qty: number;
  customer_confirm_status: "pending" | "accepted" | "rejected";
  base_unit_price: string;
  is_gift_line: number;
  source_line_id: number | null;
  promo_buy_qty: number | null;
  promo_give_qty: number | null;
  brand_code: string | null;
  vat_group: string | null;
  item_tax_class: string | null;
  item_cat01: string | null;
  item_cat02: string | null;
  item_cat03: string | null;
  item_cat04: string | null;
  item_cat05: string | null;
  item_cat06: string | null;
  /** SAP line Reason (U_Reason) and FOC value (U_FOCPrice / U_FOCLineTotal) — null before scripts/migrate_order_line_reason.mjs. */
  reason_code?: string | null;
  foc_price?: string | null;
  foc_line_total?: string | null;
}

interface ContractDiscountRow {
  u_code_cust: string | null;
  u_code_item: string | null;
  u_base_disc_pct: string;
}

interface PromotionDiscountRow {
  bp_type: string | null;
  bp_code: string | null;
  it_type: string | null;
  selling_item_code: string | null;
  promotion_code: string | null;
  disc_pct: string;
  selling_qty: string | null;
  promotion_name: string | null;
  priority: number | null;
  /** Set = Item Promotion Group / Item group line: its minimum counts the group's lines together. */
  selling_grp_code: string | null;
}

interface GiveawayPromotionRow {
  bp_type: string | null;
  bp_code: string | null;
  it_type: string | null;
  selling_item_code: string | null;
  giving_item_code: string | null;
  promotion_code: string | null;
  promotion_name: string | null;
  priority: number | null;
  /** Set = the buy quantity counts the group's lines together (see allocateFreeQty). */
  selling_grp_code: string | null;
}

/** "Period Management" add-on UDF, same pattern style as a real posted
 * order's own value (e.g. "8B6F852D16EC3200F00000031DA12500") — a GUID
 * with the dashes stripped and uppercased. One generated per buy/
 * inventory line, shared across every Contract/Promotion Discount and
 * free-item line derived from it. */
function generatePmGuid(): string {
  return randomUUID().replace(/-/g, "").toUpperCase();
}

/** Specificity score for a promotion_discount row's authoritative bp_type/
 * it_type columns — exact BP/item beats group level 3 beats 2 beats 1,
 * same weights as the storefront's own promotionMatchSql in
 * src/app/api/products/route.ts (kept in sync by hand, not shared code,
 * since this one matches in JS against a pre-fetched row set instead of
 * a SQL LATERAL join — see buildContractAndPromotionLines below for why). */
function promoBpScore(bpType: string | null): number {
  return bpType === "2" ? 600 : bpType === "CG3" ? 300 : bpType === "CG2" ? 200 : bpType === "CG1" ? 100 : 0;
}
function promoItemScore(itType: string | null): number {
  return itType === "4" ? 600
    : itType === "IC6" ? 60 : itType === "IC5" ? 50 : itType === "IC4" ? 40
    : itType === "IC3" ? 30 : itType === "IC2" ? 20 : itType === "IC1" ? 10 : 0;
}
interface PromoMatchRow {
  bp_type: string | null;
  bp_code: string | null;
  it_type: string | null;
  selling_item_code: string | null;
}
function promoMatchesBp(row: PromoMatchRow, cardCode: string, grp01: string | null, grp02: string | null, grp03: string | null): boolean {
  if (row.bp_type === "2") return row.bp_code === cardCode;
  if (row.bp_type === "CG1") return row.bp_code === grp01;
  if (row.bp_type === "CG2") return row.bp_code === grp02;
  if (row.bp_type === "CG3") return row.bp_code === grp03;
  return row.bp_type === null && row.bp_code === null;
}
function promoMatchesItem(row: PromoMatchRow, line: OrderLineRow): boolean {
  switch (row.it_type) {
    case "4": return row.selling_item_code === line.sap_item_code;
    case "IC1": return row.selling_item_code === line.item_cat01;
    case "IC2": return row.selling_item_code === line.item_cat02;
    case "IC3": return row.selling_item_code === line.item_cat03;
    case "IC4": return row.selling_item_code === line.item_cat04;
    case "IC5": return row.selling_item_code === line.item_cat05;
    case "IC6": return row.selling_item_code === line.item_cat06;
    default: return false;
  }
}

/** Specificity score for a contract_discount row — unlike promotion_discount
 * it has no type column (see contract_discount's own schema comment), so
 * which level matched is inferred by equality against each level in turn,
 * same scoring shape as the storefront's own cd_best ORDER BY CASE. */
function contractItemScore(row: ContractDiscountRow, line: OrderLineRow): number {
  if (row.u_code_item === line.sap_item_code) return 600;
  if (row.u_code_item === line.item_cat06) return 60;
  if (row.u_code_item === line.item_cat05) return 50;
  if (row.u_code_item === line.item_cat04) return 40;
  if (row.u_code_item === line.item_cat03) return 30;
  if (row.u_code_item === line.item_cat02) return 20;
  if (row.u_code_item === line.item_cat01) return 10;
  return -1;
}
function contractCustScore(row: ContractDiscountRow, cardCode: string, grp01: string | null, grp02: string | null, grp03: string | null): number {
  if (row.u_code_cust === cardCode) return 600;
  if (row.u_code_cust === grp03) return 300;
  if (row.u_code_cust === grp02) return 200;
  if (row.u_code_cust === grp01) return 100;
  return -1;
}

/** The fixed fallback for the header's U_ProdBrand when an order's lines
 * span more than one brand ("Inventory Brand" — see cost_centers,
 * dimension 1, for the full brand code list this is drawn from). */
const MULTI_BRAND_FALLBACK_CODE = "TODO_SET_ME"; // TODO: awaiting the real code from the user

/**
 * POST /api/admin/orders/[id]/confirm?warehouseCode=XXXX — admin confirms
 * a submitted order, pushing it to SAP B1 as a Draft Sales Order. This is
 * the only place the SAP push happens — POST /api/orders only ever writes
 * to MySQL, so nothing reaches SAP until an admin explicitly confirms it
 * here. warehouseCode is required and stamped onto every DocumentLine —
 * it's the same warehouse the admin picked on this page to check live
 * "Avail Qty" against, so the draft order fulfills from the warehouse
 * that was actually verified to have stock, not whatever SAP would have
 * defaulted to on its own.
 */
async function POSTHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdminPermission(request, "orders");
  if (guard.response) return guard.response;

  const { id } = await params;
  const orderId = parseInt(id, 10);
  if (isNaN(orderId)) {
    return NextResponse.json({ error: "Invalid order ID" }, { status: 400 });
  }

  // ?mode=update — "Update SAP": the order is already in SAP and was edited in the
  // portal (Edit order); the same document is rebuilt from the order and PATCHed
  // onto the existing SAP Sales Order / Draft instead of creating a new one.
  // Admin, Accountant, System Admin and Sales (see canEditSapOrders); AR Approved orders are refused below.
  const isUpdate = new URL(request.url).searchParams.get("mode") === "update";
  if (isUpdate && !canEditSapOrders(guard.session)) {
    return NextResponse.json({ error: "Only Admin, Accountant, System Admin and Sales users can update orders in SAP" }, { status: 403 });
  }

  // Who the Sales Order is created / updated as in SAP: an Admin / Sales user
  // with a SAP account saved (My Profile → SAP account) pushes as THEIR OWN
  // SAP user, so SAP's creator (UserSign), last updater (UserSign2) and the
  // approval originator are the real person. Super Admin, and anyone without
  // a saved SAP account, push with the portal's integration login (config
  // sapb1.userId, admin02). A saved login that SAP refuses stops the push
  // (update it in My Profile) rather than silently switching to admin02.
  let pushAsUser = false;
  if (!guard.session.isSuperAdmin && guard.session.adminId) {
    const cred = await getSapCredentialStatus(guard.session.adminId);
    pushAsUser = !!cred.sapUserCode && cred.hasPassword;
  }

  const warehouseCode = new URL(request.url).searchParams.get("warehouseCode")?.trim();
  if (!warehouseCode) {
    return NextResponse.json({ error: "warehouseCode query param is required — select a warehouse on this page first" }, { status: 400 });
  }
  if (!(await getAdminWarehouseCodes(guard.session)).includes(warehouseCode)) {
    return NextResponse.json({ error: `Warehouse ${warehouseCode} is not one of your warehouses (Admin Users → Warehouse)` }, { status: 403 });
  }

  const companyId = getCompanyId();
  const order = await queryOne<OrderRow>(
    // The order's own customer (orders.sap_card_code, always set for admin-
    // created orders); pricing data from the login if there is one, else from
    // the SAP customer record — an admin-created order may have no login.
    `SELECT o.id, o.order_number, o.status, o.sap_doc_num, o.remark, o.sap_doc_entry,
            ${(await orderFocReady()) ? "o.is_foc," : ""}
            COALESCE(o.sap_card_code, u.sap_card_code) AS sap_card_code,
            COALESCE(u.sap_price_list_num, c.price_list_num) AS sap_price_list_num,
            COALESCE(u.sap_cus_grp01, c.cus_grp01) AS sap_cus_grp01,
            COALESCE(u.sap_cus_grp02, c.cus_grp02) AS sap_cus_grp02,
            COALESCE(u.sap_cus_grp03, c.cus_grp03) AS sap_cus_grp03,
            o.bill_to_code, o.ship_to_code, o.supervisor_code,
            o.customer_name, o.contact_phone, o.contact_email, o.billing_address,
            ca.full_address AS bill_to_full_address, COALESCE(c.mst_code, u.mst_code) AS customer_mst_code
     FROM orders o
     LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
     LEFT JOIN customers c ON c.company_id = o.company_id AND c.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
     LEFT JOIN customer_addresses ca ON ca.company_id = o.company_id AND ca.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
                                    AND ca.address_type = 'bill_to' AND ca.address_name = o.bill_to_code
     WHERE o.company_id = ? AND o.id = ?`,
    [companyId, orderId]
  );
  if (!order) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }
  if (!(await isOrderInAdminScope(guard.session, orderId))) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }
  // Update: the SAP document this order lives in now, checked still changeable.
  let target: SapOrderTarget | null = null;
  if (isUpdate) {
    if (NON_EDITABLE_STATUSES.includes(order.status)) {
      return NextResponse.json({ error: `A ${order.status} order can't be updated in SAP` }, { status: 409 });
    }
    const ar = await queryOne<{ ar_status: string | null }>(`SELECT ar_status FROM orders WHERE company_id = ? AND id = ?`, [companyId, orderId]);
    if (ar?.ar_status === "approved") {
      return NextResponse.json({ error: "This order is AR Approved — it can't be updated in SAP" }, { status: 409 });
    }
    try {
      const src = (await sapOrderSourceReady())
        ? (await queryOne<{ source: string }>(`SELECT source FROM orders WHERE company_id = ? AND id = ?`, [companyId, orderId]))?.source ?? null
        : null;
      const sapLock = await sapSourcedEditLock({ source: src, sap_doc_entry: order.sap_doc_entry });
      if (sapLock) return NextResponse.json({ error: sapLock }, { status: 409 });
      target = await resolveSapOrderTarget(order);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 409 });
    }
  } else if (order.sap_doc_entry) {
    return NextResponse.json(
      { error: `Order already pushed to SAP as DocEntry ${order.sap_doc_entry}` },
      { status: 409 }
    );
  }
  if (!order.sap_card_code) {
    return NextResponse.json(
      { error: "This customer has no linked SAP BP code (sap_card_code) — cannot push to SAP" },
      { status: 400 }
    );
  }
  // TS can't carry the above null-check's narrowing of `order` into the
  // line-building closures defined much further down — capture it once
  // here instead of writing `order.order_number` (and `!`-asserting) everywhere.
  const orderNumber = order.order_number;
  // FOC order (orders.is_foc): every line free — price 0, no Contract / Promotion Discount line,
  // no program key; only a line with a FOC Reason carries U_FOCPrice / U_FOCLineTotal (SO SOO261027032).
  const focOrder = !!order.is_foc;
  const isFreeLine = (l: { reason_code?: string | null }) => focOrder || isFocReason(l.reason_code);

  const allLines = sortOrderLines(await query<OrderLineRow[]>(
    `SELECT ol.id, ol.sap_item_code, ol.item_name, COALESCE(NULLIF(i.item_name_vi, ''), ol.item_name) AS sap_item_name,
            ol.promotion_code, ol.giveaway_promotion_code, ol.giveaway_promotion_name, ol.quantity, ol.confirm_qty, ol.customer_confirm_status, ol.base_unit_price,
            ol.is_gift_line, ol.source_line_id, ol.promo_buy_qty, ol.promo_give_qty, i.brand_code, i.vat_group, i.item_tax_class,
            i.item_cat01, i.item_cat02, i.item_cat03, i.item_cat04, i.item_cat05, i.item_cat06
            ${(await orderLineReasonReady()) ? ", ol.reason_code, ol.foc_price, ol.foc_line_total" : ""}
     FROM order_lines ol
     LEFT JOIN items i ON i.company_id = ol.company_id AND i.sap_item_code = ol.sap_item_code
     WHERE ol.company_id = ? AND ol.order_id = ?`,
    [companyId, orderId]
  ));
  if (allLines.length === 0) {
    return NextResponse.json({ error: "Order has no lines" }, { status: 400 });
  }

  // Period Discount — SAP B1's own "Period and Volume Discount" feature
  // (Special Prices scoped to the whole price list, CardCode='*{num}' —
  // see period_discount in schema.sql / syncPeriodDiscounts). Re-checked
  // fresh right now (not whatever was true at checkout), same price list
  // resolution as the storefront's own price calc (src/app/api/products/
  // route.ts) — the customer's channel list, falling back to the base list.
  //
  // How this actually gets applied in SAP (confirmed empirically by
  // creating and reading back a real test line): sending UnitPrice = the
  // line's pre-discount price and DiscountPercent = the discount % is all
  // that's needed — SAP's own engine computes Price (the net per-unit
  // price), LineTotal, GrossPrice, etc. from those two itself. There is no
  // separate field to set for "price before discount" or "discount
  // percent" under the names a raw RDR1 column read would suggest
  // (DiscPrcnt/PriceBefDi don't exist in the Service Layer JSON at all —
  // see CostingCode/COGSCostingCode's own history of this exact mistake).
  const priceListNum = order.sap_price_list_num ?? (await getBasePriceListNum());
  const periodDiscountRows = await query<{
    sap_item_code: string;
    base_price: string | null;
    discount_percent: string;
    special_price: string;
    date_from: string | null;
  }[]>(
    `SELECT sap_item_code, base_price, discount_percent, special_price, date_from
     FROM period_discount
     WHERE company_id = ?
       AND price_list_num = ?
       AND sap_item_code IN (${allLines.map(() => "?").join(",")})
       AND (date_from IS NULL OR date_from <= CURDATE())
       AND (date_to IS NULL OR date_to >= CURDATE())
     ORDER BY date_from DESC`,
    [companyId, priceListNum, ...allLines.map((l) => l.sap_item_code)]
  );
  // First row per item wins (rows already ordered by date_from DESC above),
  // same "most recent currently-valid tier" pick as the storefront's own
  // LATERAL JOIN ... ORDER BY date_from DESC LIMIT 1.
  const periodDiscountByItem = new Map<string, { basePrice: number | null; discountPercent: number; netPrice: number }>();
  for (const r of periodDiscountRows) {
    if (periodDiscountByItem.has(r.sap_item_code)) continue;
    periodDiscountByItem.set(r.sap_item_code, {
      basePrice: r.base_price !== null ? Number(r.base_price) : null,
      discountPercent: Number(r.discount_percent),
      netPrice: Number(r.special_price),
    });
  }

  /** The price Contract/Promotion Discount lines compute their own amount
   * off — the item's Period-Discounted net price if one applies, else its
   * plain undiscounted channel price. Confirmed empirically: a real
   * posted order with BOTH a Period Discount (117273 -> 93818) and a 10%
   * Contract Discount produced a discount line of 9382 = 93818 x 10%, NOT
   * 117273 x 10% — Contract/Promotion chain AFTER Period Discount, but
   * (per the earlier example) do NOT chain after each other; each is
   * independently pct% of this same effective price. */
  function effectiveDiscountBasePrice(line: OrderLineRow): number {
    return periodDiscountByItem.get(line.sap_item_code)?.netPrice ?? Number(line.base_unit_price);
  }

  // This admin's own Department Code (dimension 2) — posted onto every
  // line as CostingCode2/COGSCostingCode2. Omitted cleanly (not blocked)
  // if the confirming admin hasn't had one set yet on the Admin Users page.
  // owner_code (resolved to DocumentsOwner/U_OwnerName further below, once
  // `sap` exists) follows the same "set it on Admin Users, or it's skipped
  // cleanly" rule.
  const admin = await queryOne<{ department_code: string | null; owner_code: string | null }>(
    `SELECT department_code, owner_code FROM admin_users WHERE company_id = ? AND id = ?`,
    [companyId, guard.session.adminId]
  );
  const departmentCode = admin?.department_code || undefined;

  // This customer's own dimension-3 cost center (CenterCode == CardCode,
  // 1:1 — see cost_centers' own comment) — posted onto every line as
  // CostingCode3/COGSCostingCode3. Validated against the synced list
  // first (not just assumed from the CardCode itself) so an unmapped
  // customer omits the field cleanly instead of SAP rejecting the whole
  // push over an invalid distribution code.
  const customerCostCenter = await queryOne<{ ocr_code: string }>(
    `SELECT ocr_code FROM cost_centers WHERE company_id = ? AND dimension = 3 AND ocr_code = ?`,
    [companyId, order.sap_card_code]
  );
  const customerCostCenterCode = customerCostCenter?.ocr_code || undefined;

  // Contract Discount / Promotion Discount — SAP doesn't apply these to
  // the real inventory line's own price at all (unlike Period Discount
  // above); instead each qualifying inventory line generates its own
  // separate NEGATIVE-quantity line, one for each discount type that
  // applies, carrying that discount's $ amount as a flat per-unit price —
  // confirmed by reading a real posted order's raw lines (item CK99999998
  // for contract, CK99999999 for promotion; see the comment on
  // buildDiscountLines below for the exact math). Both are computed
  // independently off each line's own undiscounted base_unit_price (NOT
  // chained the way the storefront's own displayed net price is), per the
  // real example.
  const candidateItemCodes = new Set<string>();
  for (const l of allLines) {
    candidateItemCodes.add(l.sap_item_code);
    for (const cat of [l.item_cat01, l.item_cat02, l.item_cat03, l.item_cat04, l.item_cat05, l.item_cat06]) {
      if (cat) candidateItemCodes.add(cat);
    }
  }
  const itemCodeList = [...candidateItemCodes];
  const custCode = order.sap_card_code;
  const grp01 = order.sap_cus_grp01;
  const grp02 = order.sap_cus_grp02;
  const grp03 = order.sap_cus_grp03;

  const contractDiscountCandidates = itemCodeList.length === 0 ? [] : await query<ContractDiscountRow[]>(
    `SELECT u_code_cust, u_code_item, u_base_disc_pct
     FROM contract_discount
     WHERE company_id = ?
       AND (canceled IS NULL OR canceled != 'Y')
       AND u_code_cust IN (?, ?, ?, ?)
       AND u_code_item IN (${itemCodeList.map(() => "?").join(",")})
       AND (u_valid_from IS NULL OR u_valid_from <= CURDATE())
       AND (u_valid_to IS NULL OR u_valid_to >= CURDATE())`,
    [companyId, custCode, grp01, grp02, grp03, ...itemCodeList]
  );
  const promotionDiscountCandidates = itemCodeList.length === 0 ? [] : await query<PromotionDiscountRow[]>(
    `SELECT bp_type, bp_code, it_type, selling_item_code, promotion_code, disc_pct, selling_qty, promotion_name, priority, selling_grp_code
     FROM promotion_discount
     WHERE company_id = ?
       AND disc_pct IS NOT NULL
       AND giving_item_code IS NULL
       AND selling_item_code IN (${itemCodeList.map(() => "?").join(",")})
       AND (begin_date IS NULL OR begin_date <= CURDATE())
       AND (end_date IS NULL OR end_date >= CURDATE())
       AND (
         (bp_type = '2' AND bp_code = ?) OR (bp_type = 'CG1' AND bp_code = ?)
         OR (bp_type = 'CG2' AND bp_code = ?) OR (bp_type = 'CG3' AND bp_code = ?)
         OR (bp_type IS NULL AND bp_code IS NULL)
       )`,
    [companyId, ...itemCodeList, custCode, grp01, grp02, grp03]
  );

  // Buy-give (free item) promotion rows for this order's items — used only
  // to look up the promotion's own NAME for a gift line's U_CTKM_NAME (the
  // gift linkage itself — which buy line earned which gift, at what ratio —
  // already comes from order_lines.promo_buy_qty/promo_give_qty/
  // source_line_id, set at checkout; this is purely for that one display field).
  const giveawayPromotionCandidates = itemCodeList.length === 0 ? [] : await query<GiveawayPromotionRow[]>(
    `SELECT bp_type, bp_code, it_type, selling_item_code, giving_item_code, promotion_code, promotion_name, priority, selling_grp_code
     FROM promotion_discount
     WHERE company_id = ?
       AND giving_item_code IS NOT NULL
       AND selling_item_code IN (${itemCodeList.map(() => "?").join(",")})
       AND (begin_date IS NULL OR begin_date <= CURDATE())
       AND (end_date IS NULL OR end_date >= CURDATE())
       AND (
         (bp_type = '2' AND bp_code = ?) OR (bp_type = 'CG1' AND bp_code = ?)
         OR (bp_type = 'CG2' AND bp_code = ?) OR (bp_type = 'CG3' AND bp_code = ?)
         OR (bp_type IS NULL AND bp_code IS NULL)
       )`,
    [companyId, ...itemCodeList, custCode, grp01, grp02, grp03]
  );

  /** Best-matching contract discount % for one line, or null if none applies —
   * most specific (customer x item) match wins, same tie-break order as the
   * storefront's own cd_best: item specificity + customer specificity DESC,
   * then the discount % itself DESC. */
  function bestContractDiscountPct(line: OrderLineRow): number | null {
    let best: { score: number; pct: number } | null = null;
    for (const row of contractDiscountCandidates) {
      const itemScore = contractItemScore(row, line);
      const custScore = contractCustScore(row, custCode, grp01, grp02, grp03);
      if (itemScore < 0 || custScore < 0) continue;
      const score = itemScore + custScore;
      const pct = Number(row.u_base_disc_pct);
      if (!best || score > best.score || (score === best.score && pct > best.pct)) {
        best = { score, pct };
      }
    }
    return best?.pct ?? null;
  }

  /** Best-matching promotion discount for one line (percent-type only, not
   * a giveaway row), honoring quantity-break tiers (selling_qty) against
   * this line's own confirm_qty — unlike the storefront's own displayed
   * price, which skips any selling_qty > 1 since it doesn't know the final
   * quantity before checkout. We do, at this point. */
  function bestPromotionDiscount(line: OrderLineRow, confirmQty: number): { pct: number; name: string | null; code: string | null } | null {
    // The program the line was priced with in the portal wins while it is still valid for this
    // customer/item/qty — so SAP gets the same % the order shows (and the customer agreed to).
    // Only when it has ended (or the line has none) does the auto-best pick below apply.
    if (line.promotion_code) {
      const chosen = pickPromotion(line, confirmQty, line.promotion_code);
      if (chosen) return chosen;
    }
    return pickPromotion(line, confirmQty, null);
  }

  /**
   * The quantity a program line's minimum counts (SAP "Item type"): an Item line — this line only;
   * an Item Promotion Group / Item group line (selling_grp_code) — Σ confirmed quantity of every
   * (non-gift, non-FOC) line of the order in that group of that program.
   */
  function programQty(row: PromotionDiscountRow, thisQty: number, thisLine: OrderLineRow): number {
    if (!row.promotion_code || !row.selling_grp_code) return thisQty;
    let total = 0;
    for (const l of lines) {
      if (l.is_gift_line || isFocReason(l.reason_code)) continue;
      const covered = promotionDiscountCandidates.some((r) => r.promotion_code === row.promotion_code && r.selling_grp_code === row.selling_grp_code
        && promoMatchesBp(r, custCode, grp01, grp02, grp03) && promoMatchesItem(r, l));
      if (covered) total += l.id === thisLine.id ? thisQty : Number(l.confirm_qty) || 0;
    }
    return total;
  }

  function pickPromotion(line: OrderLineRow, confirmQty: number, onlyCode: string | null): { pct: number; name: string | null; code: string | null } | null {
    let best: { priority: number | null; score: number; sellingQty: number; pct: number; name: string | null; code: string | null } | null = null;
    for (const row of promotionDiscountCandidates) {
      if (onlyCode !== null && row.promotion_code !== onlyCode) continue;
      if (!promoMatchesBp(row, custCode, grp01, grp02, grp03)) continue;
      if (!promoMatchesItem(row, line)) continue;
      const sellingQty = row.selling_qty !== null ? Number(row.selling_qty) : 0;
      // A minimum quantity counts every line of the order the program covers (its selling
      // group — e.g. GT261200032 32 % from 500: MINI 13 BLUE 250 + PURPLE 250), not one line.
      if (sellingQty > 1 ? sellingQty > programQty(row, confirmQty, line) : sellingQty > confirmQty) continue;
      const score = promoBpScore(row.bp_type) + promoItemScore(row.it_type);
      const pct = Number(row.disc_pct);
      // Program priority (Admin → Promotion Program) first, as on the storefront.
      const prio = byPriority({ priority: row.priority }, { priority: best?.priority ?? null });
      if (best && prio > 0) continue;
      if (
        !best ||
        prio < 0 ||
        score > best.score ||
        (score === best.score && sellingQty > best.sellingQty) ||
        (score === best.score && sellingQty === best.sellingQty && pct > best.pct)
      ) {
        best = { priority: row.priority, score, sellingQty, pct, name: row.promotion_name, code: row.promotion_code };
      }
    }
    return best ? { pct: best.pct, name: best.name, code: best.code } : null;
  }

  /** The giveaway promotion's own name tying a gift line to its buy line —
   * see giveawayPromotionCandidates' own comment for why this is the only
   * thing looked up here (the gift linkage itself is already known). */
  function bestGiveawayPromotion(buyLine: OrderLineRow, giftItemCode: string): { code: string | null; name: string | null } | null {
    let best: { priority: number | null; score: number; code: string | null; name: string | null } | null = null;
    for (const row of giveawayPromotionCandidates) {
      if (row.giving_item_code !== giftItemCode) continue;
      if (!promoMatchesBp(row, custCode, grp01, grp02, grp03)) continue;
      if (!promoMatchesItem(row, buyLine)) continue;
      const score = promoBpScore(row.bp_type) + promoItemScore(row.it_type);
      const prio = best ? byPriority({ priority: row.priority }, { priority: best.priority }) : -1;
      if (prio < 0 || (prio === 0 && score > best!.score)) best = { priority: row.priority, score, code: row.promotion_code, name: row.promotion_name };
    }
    return best ? { code: best.code, name: best.name } : null;
  }

  // Final safety cap: re-check LIVE available qty (same computation as
  // the "Avail Qty" column — see getLiveAvailabilityForOrder) right before
  // pushing, in case stock moved since the admin last reviewed this order
  // (sold elsewhere, a shelf-life batch expired, ...). Confirm Qty is
  // already supposed to reflect what's available, but this is the last
  // checkpoint before SAP actually gets it — a line is never SENT above
  // what's truly available right now, whatever Confirm Qty says.
  let availabilityByItem: Map<string, number>;
  // This (customer, item) pair's required shelf-life % range (see
  // customer_require_shelflife / getLiveAvailabilityForOrder) — posted
  // onto the line as U_ReqSLFrom/U_ReqSLTo below, independent of the
  // live-stock cap above (a line can still have a requirement even once
  // it's confirmed to actually meet it).
  let requiredShelfLifeByItem: Map<string, { from: number | null; to: number | null }>;
  try {
    const allowExpired = await getAllowSellingExpired();
    const availability = await getLiveAvailabilityForOrder(orderId, warehouseCode);
    availabilityByItem = new Map(availability.map((a) => [a.sapItemCode, a.availableQty]));
    // Updating a Sales Order: its own open lines are part of "committed" — add them back.
    if (target?.kind === "order") {
      for (const [item, q] of await committedBySalesOrder(target.docEntry, warehouseCode)) {
        availabilityByItem.set(item, (availabilityByItem.get(item) ?? 0) + q);
      }
    }
    // Settings → Allow Selling Expired — ONLY for a (customer, item) with no Customer Required
    // Shelf-life rule (default range 0–100 %): an item with an expired batch here (remaining shelf
    // life 0 %) goes with U_ReqSLFrom = -100, as SAP users enter it (e.g. SO 11976) — else SAP
    // refuses it (181001701). A customer with a rule (e.g. 70–100 %) keeps that range: never expired stock.
    requiredShelfLifeByItem = new Map(
      availability.map((a) => {
        const hasRule = a.requiredShelfLifeFrom !== null || a.requiredShelfLifeTo !== null;
        const sellExpired = allowExpired && !hasRule && isExpiredShelfLife(a.shelfLifePct);
        return [a.sapItemCode, { from: sellExpired ? EXPIRED_SHELF_LIFE_FROM : a.requiredShelfLifeFrom, to: a.requiredShelfLifeTo }];
      })
    );
  } catch (error) {
    console.error("[Admin] Pre-confirm live availability check failed:", error);
    return NextResponse.json(
      { error: "Failed to verify live stock before confirming", message: error instanceof Error ? error.message : String(error) },
      { status: 502 }
    );
  }

  /** U_AvailQty for a goods line: this warehouse's live available qty (never below 0). */
  const availQtyFor = (itemCode: string) => Math.max(0, Math.round((availabilityByItem.get(itemCode) ?? 0) * 1e6) / 1e6);

  const adjustments: { sapItemCode: string; from: number; to: number }[] = [];
  const cappedLines = allLines.map((l) => {
    const availableQty = availabilityByItem.get(l.sap_item_code) ?? 0;
    const cappedQty = Math.max(0, Math.min(l.confirm_qty, availableQty));
    const changed = cappedQty !== l.confirm_qty;
    if (changed) {
      adjustments.push({ sapItemCode: l.sap_item_code, from: l.confirm_qty, to: cappedQty });
    }
    return {
      ...l,
      confirm_qty: cappedQty,
      // A cap applied right now hasn't been seen by the customer yet, so it
      // needs their fresh Accept/Reject even if they already accepted some
      // earlier value — same rule the PATCH endpoint applies to any admin edit.
      customer_confirm_status: changed
        ? ((cappedQty === l.quantity ? "accepted" : "pending") as OrderLineRow["customer_confirm_status"])
        : l.customer_confirm_status,
    };
  });

  await Promise.all(
    cappedLines
      .filter((l, i) => l.confirm_qty !== allLines[i].confirm_qty)
      .map((l) =>
        query(
          `UPDATE order_lines SET confirm_qty = ?, customer_confirm_status = ? WHERE company_id = ? AND id = ?`,
          [l.confirm_qty, l.confirm_qty === l.quantity ? "accepted" : "pending", companyId, l.id]
        )
      )
  );

  // Pass 2: a buy line's linked gift line was JUST capped above by its
  // OWN live availability (same as any other line), but the promo ratio
  // could still allow MORE gift units than that — e.g. the buy line kept
  // its full qty but the gift item itself ran short elsewhere — or FEWER,
  // if the buy line itself got capped in pass 1. Reconcile by taking the
  // stricter of (a) the ratio applied to this buy line's now-capped
  // confirm_qty and (b) whatever pass 1 already capped the gift line to.
  // A buy line can have two gift lines (promotion "case c"); each uses its own
  // ratio when stored on the gift line, else the buy line's.
  for (const buyLine of cappedLines) {
    for (const giftLine of cappedLines.filter((l) => l.is_gift_line && l.source_line_id === buyLine.id)) {
    const buyQty = Number(giftLine.promo_buy_qty || buyLine.promo_buy_qty);
    const giveQty = Number(giftLine.promo_give_qty || buyLine.promo_give_qty);
    if (!buyQty || !giveQty) continue;

    // A group gift program (Item Promotion Group / Item group) counts every buy line of its group
    // together — the free quantity sits on the group's biggest line (allocateFreeQty).
    const giftCode = giftLine.giveaway_promotion_code || buyLine.giveaway_promotion_code;
    const groupRow = giftCode ? giveawayPromotionCandidates.find((r) => r.promotion_code === giftCode && r.selling_grp_code
      && r.giving_item_code === giftLine.sap_item_code && promoMatchesBp(r, custCode, grp01, grp02, grp03) && promoMatchesItem(r, buyLine)) : undefined;
    const buyBase = groupRow
      ? cappedLines.filter((l) => !l.is_gift_line && !isFocReason(l.reason_code) && giveawayPromotionCandidates.some((r) =>
          r.promotion_code === giftCode && r.selling_grp_code === groupRow.selling_grp_code && promoMatchesBp(r, custCode, grp01, grp02, grp03) && promoMatchesItem(r, l)))
        .reduce((t, l) => t + (Number(l.confirm_qty) || 0), 0)
      : buyLine.confirm_qty;
    const ratioBased = Math.floor(buyBase / buyQty) * giveQty;
    const finalGiftQty = Math.max(0, Math.min(giftLine.confirm_qty, ratioBased));
    if (finalGiftQty !== giftLine.confirm_qty) {
      adjustments.push({ sapItemCode: giftLine.sap_item_code, from: giftLine.confirm_qty, to: finalGiftQty });
      giftLine.confirm_qty = finalGiftQty;
      giftLine.customer_confirm_status = finalGiftQty === giftLine.quantity ? "accepted" : "pending";
      await query(
        `UPDATE order_lines SET confirm_qty = ?, customer_confirm_status = ? WHERE company_id = ? AND id = ?`,
        [finalGiftQty, giftLine.customer_confirm_status, companyId, giftLine.id]
      );
    }
    }
  }

  // Any cap above changed Cfm Qty — keep line totals and the order total in step.
  if (adjustments.length > 0 || cappedLines.some((l, i) => l.confirm_qty !== allLines[i].confirm_qty)) {
    await recalculateOrderTotals(orderId);
  }

  // Gate the actual SAP push on every still-relevant line (0-qty lines are
  // dropped below, not pushed, so their status doesn't matter) having been
  // explicitly resolved — either it still matches what the customer
  // originally ordered, or the customer themselves responded (see
  // .../lines/[lineId]/confirm). Any adjustment made just now by the
  // live-stock cap or the gift-ratio reconciliation above is persisted
  // either way, but it's a fresh change the customer hasn't seen yet, so
  // it blocks the push until they respond — "pending" ONLY: a line the
  // customer already explicitly Rejected isn't a fresh change needing a
  // response, it's a resolved decision, so it doesn't block the order —
  // see rejectedLines below, which drops just that line instead.
  const pendingLines = cappedLines.filter((l) => l.confirm_qty > 0 && l.customer_confirm_status === "pending");
  if (pendingLines.length > 0) {
    return NextResponse.json(
      {
        error: `Cannot push to SAP — ${pendingLines.length} line(s) are pending customer confirmation: ${pendingLines.map((l) => l.sap_item_code).join(", ")}. Ask the customer to Accept/Reject the adjusted quantity on their order page, or set the quantity with Edit order.`,
        pendingItems: pendingLines.map((l) => l.sap_item_code),
        adjustments,
      },
      { status: 409 }
    );
  }

  // A line the customer explicitly Rejected is dropped from the push
  // entirely — it's not shipped, not invoiced, nothing — while the REST
  // of the order still goes through. This is the one case that doesn't
  // block the order; it just removes that one line from it.
  const rejectedLines = cappedLines.filter((l) => l.confirm_qty > 0 && l.customer_confirm_status === "rejected");

  // A line at 0 (whether the admin already zeroed it out, or it was just
  // capped to 0 by the live check above) is dropped the same way, and so
  // is any gift line whose own BUY line didn't make it into this list for
  // either reason — a gift never ships without the purchase that earned
  // it, regardless of the gift line's own status.
  const keptIds = new Set(
    cappedLines.filter((l) => l.confirm_qty > 0 && l.customer_confirm_status !== "rejected").map((l) => l.id)
  );
  const lines = cappedLines.filter(
    (l) => keptIds.has(l.id) && (!l.source_line_id || keptIds.has(l.source_line_id))
  );
  if (lines.length === 0) {
    return NextResponse.json(
      { error: "Nothing left to push to SAP — every line is either 0 qty or was rejected by the customer" },
      { status: 400 }
    );
  }

  // Posting date, header delivery date, and each line's own ship date are
  // all the same day — the admin is confirming and pushing to SAP right
  // now, not scheduling a future delivery, so there's no real lead time to
  // reflect here. Vietnam local date (UTC+7), same convention as the order
  // number's own date stamp in POST /api/orders.
  // Never later than SAP's own date: SAP refuses a posting date after its
  // system date (error 10000104), and the SAP server's clock can lag the
  // portal's (seen: ~4.5 min) — a push just after midnight would fail.
  const portalToday = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const sapToday = await queryHana<{ d: string }>(`SELECT TO_VARCHAR(CURRENT_DATE, 'YYYY-MM-DD') AS "d" FROM DUMMY`)
    .then((r) => (/^\d{4}-\d{2}-\d{2}$/.test(String(r[0]?.d)) ? String(r[0].d) : null))
    .catch(() => null);
  const today = sapToday && sapToday < portalToday ? sapToday : portalToday;
  // SO date (SAP DocDate): the date chosen when the order was created (Admin / Sales "create order"),
  // else today. With Settings → "SO AR RR back date" off, a chosen date that has passed by the time
  // the order is pushed becomes today — no back-dated Sales Order.
  const chosenDate = await getOrderDocDate(orderId);
  const vnToday = chosenDate && (chosenDate >= today || (await getAllowBackDate())) ? chosenDate : today;
  // Lines' U_SODate: the Sales Order's own date — the SO date on a push, the SO's DocDate on an update.
  const soDate = target?.kind === "order" && target.docDate ? target.docDate : vnToday;

  // Header U_ProdBrand: the one brand every pushed line shares, or the
  // fixed "Inventory Brand" fallback if they don't all agree (a line with
  // no brand_code at all — item never synced one — doesn't count as its
  // own value, it's just absent from this set).
  const distinctBrands = new Set(lines.map((l) => l.brand_code).filter((b): b is string => !!b));
  const headerBrand = distinctBrands.size === 1 ? [...distinctBrands][0] : MULTI_BRAND_FALLBACK_CODE;

  // Lines are sent to SAP in 4 fixed groups, not interleaved by item (the
  // admin's own instruction): (a) every real inventory line, (b) one
  // Contract Discount line (CK99999998) per inventory line that has one,
  // (c) one Promotion Discount line (CK99999999) per inventory line that
  // has one, (d) every free/gift item line (buy-X-get-Y). Discount lines
  // are never generated for gift lines themselves — a free item has
  // nothing left to discount.
  const inventoryLines = lines.filter((l) => !l.is_gift_line);
  const giftLines = lines.filter((l) => l.is_gift_line);

  // Per-inventory-line metadata shared across everything derived from it
  // (its own Contract/Promotion Discount lines, and any gift line tied to
  // it via source_line_id): `index` is this line's 0-based position among
  // inventoryLines — used both as its own U_PM_BaseLine's LineNum portion
  // AND as U_SortField's zero-padded segment, confirmed against 3 real
  // example orders to be the BASE item's position, not each derived
  // line's own actual (later, shifted-by-earlier-groups) DocumentLines
  // index.
  const lineMetaById = new Map<number, { index: number }>();
  inventoryLines.forEach((l, index) => lineMetaById.set(l.id, { index }));

  // U_PM_GUID — ONE per order (per DocEntry), not one per base item.
  // Confirmed against example file 3 (9 inventory items, 25 derived
  // lines): every single CK99999998/CK99999999/free-item line in that
  // whole order shares the exact same GUID, regardless of which base item
  // it's tied to. Real inventory lines never get one.
  const pmGuid = generatePmGuid();

  const sortFieldPrefix = (index: number, baseItemCode: string) =>
    `${orderNumber}_${String(index).padStart(4, "0")}_${baseItemCode}`;

  /**
   * UnitPrice / DiscountPercent for an item line. SAP keeps prices with 0
   * decimals and percentages with 4 (OADM PriceDec 0, PercentDec 4): with a
   * Period Discount like 147,222 − 20.0003 % SAP's net price is 117,777.158 —
   * Price shows 117,777 but LineTotal is built from the unrounded price, so
   * Quantity × Price − LineTotal grows with the quantity (≈19 VND at 120 pcs).
   * IMV's SAP rule 131001720 ("Quantity * Price mismatch Line Total") refuses a
   * line past a few VND (the largest gap SAP holds is 5). Past
   * MAX_LINE_TOTAL_GAP the line is sent the way SAP users enter it: UnitPrice
   * = the net period-discount price, no DiscountPercent — same amount, no gap.
   */
  const MAX_LINE_TOTAL_GAP = 2;
  function inventoryLinePrice(l: typeof lines[number]): { unitPrice: number; discountPercent: number | undefined } {
    // FOC line (FOC Reason, or any line of a FOC order): free of charge — a FOC Reason's value is in U_FOCPrice / U_FOCLineTotal.
    if (isFreeLine(l)) return { unitPrice: 0, discountPercent: undefined };
    const pd = periodDiscountByItem.get(l.sap_item_code);
    const base = pd?.basePrice ?? Number(l.base_unit_price);
    const pct = pd?.discountPercent;
    if (!pd || !pct) return { unitPrice: base, discountPercent: pct };
    const pct4 = Math.round(pct * 10000) / 10000; // as SAP stores it
    const raw = base * (1 - pct4 / 100);
    const qty = Number(l.confirm_qty);
    const gap = Math.abs(Math.round(qty * raw) - qty * Math.round(raw));
    if (gap <= MAX_LINE_TOTAL_GAP) return { unitPrice: base, discountPercent: pct };
    return { unitPrice: Math.round(raw), discountPercent: undefined };
  }

  // One real inventory line. Fields NOT set here (U_PM_BaseItem, U_PM_Type,
  // U_PM_HavingSetupPrrt, U_CTKM, U_CTKM_NAME, U_PM_FreeQty,
  // U_PM_DiscPercent, U_PM_DiscAmount, U_PM_DiscPrice, U_PM_PriceBefFix,
  // U_PM_FixPrice, U_PM_GUID, U_PM_PrrtPMApplied) are deliberately left
  // unset — the admin's own spec calls for NULL on all of these for a real
  // inventory line, only the synthetic/free lines below carry them.
  function buildInventoryLine(l: typeof lines[number]) {
    const meta = lineMetaById.get(l.id)!;
    const price = inventoryLinePrice(l);
    return {
      ItemCode: l.sap_item_code,
      // confirm_qty, NOT the originally-ordered quantity — defaults to it,
      // but the admin may have lowered it on the Order Review page
      // (insufficient live stock, shelf-life gate, ...) before confirming.
      Quantity: l.confirm_qty,
      // UnitPrice is the PRE-discount channel price — not the net unit_price
      // (which already has contract/promo discounts folded in for the
      // customer-facing price shown at checkout). When this item has an
      // active Period Discount, DiscountPercent is set alongside it and SAP
      // computes the net Price/LineTotal itself — except where that would
      // break IMV's "Quantity * Price = Line Total" check (see inventoryLinePrice).
      UnitPrice: price.unitPrice,
      DiscountPercent: price.discountPercent,
      WarehouseCode: warehouseCode,
      // Only for an item whose SAP master has no default Sales UoM (see uomEntryByItem) — SAP
      // can't default the line's UoM then and refuses it (1470000315 "specify a UoM code").
      UoMEntry: uomEntryByItem.get(l.sap_item_code),
      ShipDate: vnToday,
      // Distribution Rule dimension 1 (Brand) — from the item itself.
      CostingCode: l.brand_code || undefined,
      COGSCostingCode: l.brand_code || undefined,
      // Distribution Rule dimension 2 (Department) — from the confirming admin.
      CostingCode2: departmentCode,
      COGSCostingCode2: departmentCode,
      // Distribution Rule dimension 3 (Customer) — from the order's own BP.
      CostingCode3: customerCostCenterCode,
      COGSCostingCode3: customerCostCenterCode,
      // Required remaining shelf-life % range for this (customer, item) —
      // see customer_require_shelflife. Omitted on either side the same
      // way the other fields are when there's nothing applicable.
      // No rule for this (customer, item) → 0–100 (any batch), as the SAP client fills it.
      // Left out, Service Layer stores 0–0 and SAP's stock check (181001701 "Insufficient
      // stock at lines") finds no batch within that range.
      U_ReqSLFrom: requiredShelfLifeByItem.get(l.sap_item_code)?.from ?? 0,
      U_ReqSLTo: requiredShelfLifeByItem.get(l.sap_item_code)?.to ?? 100,
      // Live available qty (the same number the push was just capped to), as the SAP
      // client fills it — SAP's stock check (181001701) compares Quantity against it.
      U_AvailQty: availQtyFor(l.sap_item_code),
      VatGroup: l.vat_group || undefined,
      // U_SONo deliberately omitted — it mirrors the header's own U_DocNo
      // (see createDraftSalesOrder's call below), which SAP generates
      // server-side via SBO_SP_TransactionNotification AFTER this Sales
      // Order is added, so there's nothing for this client to set here.
      U_SODate: soDate,
      // Not on a FOC line — SAP's FOC lines never carry it (no program applies).
      U_PM_BaseLine: isFreeLine(l) ? undefined : `${meta.index}-${l.sap_item_code}`,
      // Same as the line's Dscription (the SAP item name).
      ItemDescription: l.sap_item_name,
      U_INVDesc: l.sap_item_name,
      U_SortField: `${sortFieldPrefix(meta.index, l.sap_item_code)}_00`,
      U_ItemTaxClass: l.item_tax_class || undefined,
      // Line Reason ("@MDM_GE_REASON"); a FOC reason also carries the line's value (as SO SOO261130038).
      U_Reason: l.reason_code || undefined,
      U_FOCPrice: isFocReason(l.reason_code) ? Math.round(Number(l.foc_price ?? 0)) : undefined,
      U_FOCLineTotal: isFocReason(l.reason_code) ? focLineTotalOf(l) : undefined,
    };
  }

  // One synthetic discount line — a NEGATIVE-quantity line carrying the
  // discount's flat $ amount per unit (effectiveDiscountBasePrice * pct /
  // 100, rounded to whole VND same as every other money value in this
  // app), inheriting its SOURCE inventory line's own Costing codes/
  // warehouse/VatGroup so it nets against the same distribution rule and
  // taxes correctly (confirmed CK99999998/CK99999999's OWN item masters
  // default to a DIFFERENT VatGroup than a real item — "S10" vs "S08" —
  // so this override is required, not just belt-and-suspenders). No
  // DiscountPercent here — it's already a flat amount, not a %-off.
  // ctkmCode is only ever passed for the Promotion line (pmType "20");
  // Contract Discount (pmType "98") gets neither U_CTKM nor U_CTKM_NAME.
  function buildDiscountLine(
    sourceLine: typeof lines[number],
    itemCode: string,
    description: string,
    pct: number,
    pmType: "98" | "20",
    sortSuffix: "11" | "12",
    ctkmCode: string | undefined,
    ctkmName: string | undefined,
    prrtPMApplied: number
  ) {
    const meta = lineMetaById.get(sourceLine.id)!;
    const discountPerUnit = Math.round((effectiveDiscountBasePrice(sourceLine) * pct) / 100);
    return {
      ItemCode: itemCode,
      ItemDescription: description,
      Quantity: -sourceLine.confirm_qty,
      UnitPrice: discountPerUnit,
      WarehouseCode: warehouseCode,
      ShipDate: vnToday,
      CostingCode: sourceLine.brand_code || undefined,
      COGSCostingCode: sourceLine.brand_code || undefined,
      CostingCode2: departmentCode,
      COGSCostingCode2: departmentCode,
      CostingCode3: customerCostCenterCode,
      COGSCostingCode3: customerCostCenterCode,
      VatGroup: sourceLine.vat_group || undefined,
      // Fixed per the admin's own spec — not looked up from
      // customer_require_shelflife like a real goods line.
      U_ReqSLFrom: 0,
      U_ReqSLTo: 100,
      // U_SONo deliberately omitted — it mirrors the header's own U_DocNo
      // (see createDraftSalesOrder's call below), which SAP generates
      // server-side via SBO_SP_TransactionNotification AFTER this Sales
      // Order is added, so there's nothing for this client to set here.
      U_SODate: soDate,
      U_PM_BaseItem: sourceLine.sap_item_code,
      U_PM_BaseLine: `${meta.index}-${sourceLine.sap_item_code}`,
      U_INVDesc: description,
      U_SortField: `${sortFieldPrefix(meta.index, sourceLine.sap_item_code)}_${sortSuffix}`,
      U_PM_Type: pmType,
      U_PM_HavingSetupPrrt: "N",
      U_CTKM: ctkmCode,
      U_CTKM_NAME: ctkmName,
      U_PM_FreeQty: 0,
      U_PM_DiscPercent: pct,
      U_PM_DiscAmount: 0,
      U_PM_DiscPrice: 0,
      U_PM_PriceBefFix: 0,
      U_PM_FixPrice: 0,
      U_PM_GUID: pmGuid,
      U_PM_PrrtPMApplied: prrtPMApplied,
    };
  }

  // One free/gift item line (buy-X-get-Y) — the linkage to its buy line
  // (source_line_id) already exists from checkout; this only adds the PM
  // bookkeeping fields and looks up the giveaway promotion's own NAME for
  // U_CTKM / U_CTKM_NAME (the gift program's code and name). Unlike discount
  // lines, a gift line's VatGroup/U_ItemTaxClass/U_ReqSLFrom-To come from
  // the FREE ITEM's own master data, not the buy line's.
  function buildGiftLine(l: typeof lines[number]) {
    const buyLine = l.source_line_id ? lines.find((x) => x.id === l.source_line_id) : undefined;
    const meta = buyLine ? lineMetaById.get(buyLine.id) : undefined;
    // The gift's program: saved on the gift line itself (newer orders), else the
    // one chosen on the buy line, else today's best match.
    const savedCode = l.giveaway_promotion_code || buyLine?.giveaway_promotion_code;
    const best = buyLine && !savedCode ? bestGiveawayPromotion(buyLine, l.sap_item_code) : null;
    const ctkmCode = savedCode || best?.code || null;
    const ctkmName = (l.giveaway_promotion_code ? l.giveaway_promotion_name : buyLine?.giveaway_promotion_name) || best?.name || null;
    // _31 for a buy line's first gift, _32 for a second one (promotion "case c":
    // the bought item's own free qty first — lines come from sortOrderLines).
    const giftIndex = buyLine ? lines.filter((x) => x.is_gift_line && x.source_line_id === buyLine.id).findIndex((x) => x.id === l.id) : 0;
    return {
      ItemCode: l.sap_item_code,
      Quantity: l.confirm_qty,
      UoMEntry: uomEntryByItem.get(l.sap_item_code),
      UnitPrice: 0,
      WarehouseCode: warehouseCode,
      ShipDate: vnToday,
      CostingCode: l.brand_code || undefined,
      COGSCostingCode: l.brand_code || undefined,
      CostingCode2: departmentCode,
      COGSCostingCode2: departmentCode,
      CostingCode3: customerCostCenterCode,
      COGSCostingCode3: customerCostCenterCode,
      // No rule for this (customer, item) → 0–100 (any batch), as the SAP client fills it.
      // Left out, Service Layer stores 0–0 and SAP's stock check (181001701 "Insufficient
      // stock at lines") finds no batch within that range.
      U_ReqSLFrom: requiredShelfLifeByItem.get(l.sap_item_code)?.from ?? 0,
      U_ReqSLTo: requiredShelfLifeByItem.get(l.sap_item_code)?.to ?? 100,
      // Live available qty (the same number the push was just capped to), as the SAP
      // client fills it — SAP's stock check (181001701) compares Quantity against it.
      U_AvailQty: availQtyFor(l.sap_item_code),
      VatGroup: l.vat_group || undefined,
      // U_SONo deliberately omitted — it mirrors the header's own U_DocNo
      // (see createDraftSalesOrder's call below), which SAP generates
      // server-side via SBO_SP_TransactionNotification AFTER this Sales
      // Order is added, so there's nothing for this client to set here.
      U_SODate: soDate,
      U_PM_BaseItem: buyLine?.sap_item_code,
      U_PM_BaseLine: meta && buyLine ? `${meta.index}-${buyLine.sap_item_code}` : undefined,
      // Dscription stays the item name; the invoice text marks it as a free promotional item.
      ItemDescription: l.sap_item_name,
      // U_INVDesc is 254 chars max — trim the name, never the suffix.
      U_INVDesc: `${l.sap_item_name.slice(0, 254 - FREE_ITEM_SUFFIX.length)}${FREE_ITEM_SUFFIX}`,
      U_SortField: meta && buyLine ? `${sortFieldPrefix(meta.index, buyLine.sap_item_code)}_${31 + Math.max(0, giftIndex)}` : undefined,
      U_PM_Type: "31",
      U_PM_HavingSetupPrrt: "N",
      U_CTKM: ctkmCode || undefined,
      U_CTKM_NAME: ctkmName || undefined,
      U_PM_FreeQty: l.confirm_qty,
      U_PM_DiscPercent: 0,
      U_PM_DiscAmount: 0,
      U_PM_DiscPrice: 0,
      U_PM_PriceBefFix: 0,
      U_PM_FixPrice: 0,
      U_PM_GUID: pmGuid,
      U_PM_PrrtPMApplied: l.confirm_qty,
      U_ItemTaxClass: l.item_tax_class || undefined,
    };
  }

  // ── FOC totals ── U_FOCLineTotal per FOC line for the quantity pushed; the header's
  // U_FOCbefTax / U_FOCTax / U_FOCTotal sum them, the tax rounded per line by the
  // item's VAT group (SOO261130038: 17,176,666 + 1,374,134 = 18,550,800).
  function focLineTotalOf(l: typeof lines[number]): number {
    return focLineTotalFor({ foc_price: l.foc_price ?? null, foc_line_total: l.foc_line_total ?? null, quantity: l.quantity }, l.confirm_qty);
  }
  const focLines = inventoryLines.filter((l) => isFocReason(l.reason_code));
  const focHeader = focLines.length > 0 ? await (async () => {
    const rates = await getVatRates();
    const befTax = focLines.reduce((t, l) => t + focLineTotalOf(l), 0);
    const tax = focLines.reduce((t, l) => t + Math.round((focLineTotalOf(l) * (l.vat_group ? rates.get(l.vat_group) ?? 0 : 0)) / 100), 0);
    return { U_FOCbefTax: befTax, U_FOCTax: tax, U_FOCTotal: befTax + tax };
  })() : null;

  const contractLines = inventoryLines
    .filter((l) => !isFreeLine(l)) // a FOC line has nothing to discount
    .map((l) => {
      const pct = bestContractDiscountPct(l);
      if (pct === null) return null;
      return buildDiscountLine(
        l, "CK99999998", `Chiết khấu nền ${pct.toFixed(1)}% - ${l.item_name}`, pct,
        "98", "11", undefined, undefined, 0
      );
    })
    .filter((l): l is NonNullable<typeof l> => l !== null);

  const promotionLines = inventoryLines
    .filter((l) => !isFreeLine(l))
    .map((l) => {
      const match = bestPromotionDiscount(l, l.confirm_qty);
      if (!match) return null;
      const name = match.name || "PROMOTION DISCOUNT";
      return buildDiscountLine(
        l, "CK99999999", name, match.pct,
        "20", "12", match.code || undefined, name, 52
      );
    })
    .filter((l): l is NonNullable<typeof l> => l !== null);

  // "Update SAP" replaces the lines by POSITION (lines past the first changed item get fresh
  // LineNums — assignUpdateLineNums — so this now matters only for kept lines): Service Layer reuses the existing line at
  // each index and only overwrites the fields sent, so a line that was a discount line and
  // now carries an item kept that discount line's U_PM_* / U_CTKM / U_CTKM_NAME — and SAP
  // shows U_CTKM_NAME as the item's description (SO 12554 line 2 "CHUONG TRINH MINI
  // 13-CK32%" on A211A1103, SO 12606 line 3). So on an update every line also sends, for
  // every field another line kind uses, the value a freshly added line of its own kind has.
  const freshLine = new Map<string, Record<string, unknown>>();
  if (isUpdate) {
    const pm = {
      U_PM_Type: null, U_PM_HavingSetupPrrt: null, U_CTKM: null, U_CTKM_NAME: null, U_PM_BaseItem: null,
      U_PM_GUID: null, U_PM_FreeQty: 0, U_PM_DiscPercent: 0, U_PM_DiscAmount: 0, U_PM_DiscPrice: 0,
      U_PM_PriceBefFix: 0, U_PM_FixPrice: 0, U_PM_PrrtPMApplied: 0,
    };
    const itemOnly = { U_Reason: null, U_FOCPrice: null, U_FOCLineTotal: null, U_AvailQty: null, U_ItemTaxClass: null };
    freshLine.set("item", { ...pm, U_Reason: null, U_FOCPrice: 0, U_FOCLineTotal: 0 });
    freshLine.set("discount", itemOnly);
    freshLine.set("gift", { ...pm, U_Reason: null, U_FOCPrice: null, U_FOCLineTotal: null, U_PM_BaseLine: null, U_SortField: null, U_PM_Type: "31" });
  }
  // Items with NO default Sales UoM in SAP (OITM.SUoMEntry empty — e.g. A21161102/3, 10 items on
  // 2026-12-16): SAP can't default the line's UoM and refuses the document with 1470000315
  // "specify a UoM code". The SAP client makes the user pick one; existing SOs for these items
  // carry the inventory UoM (UomEntry = OITM.IUoMEntry, "PCS"), so that is what the push sends.
  // Items with a default Sales UoM send nothing — SAP defaults it exactly as before.
  const uomEntryByItem = new Map<string, number>();
  {
    const codes = [...new Set(allLines.map((l) => l.sap_item_code))];
    try {
      const rows = await queryHana<{ ItemCode: string; SUoMEntry: number | null; IUoMEntry: number | null }>(
        `SELECT "ItemCode", "SUoMEntry", "IUoMEntry" FROM "${getHanaSchema()}"."OITM" WHERE "ItemCode" IN (${codes.map((c) => `'${c.replace(/'/g, "''")}'`).join(", ")})`);
      for (const r of rows) {
        if ((r.SUoMEntry === null || r.SUoMEntry === undefined) && r.IUoMEntry) uomEntryByItem.set(r.ItemCode, Number(r.IUoMEntry));
      }
      if (uomEntryByItem.size) console.info(`[Admin] order ${orderNumber}: no default Sales UoM in SAP, sending the inventory UoM — ${[...uomEntryByItem.keys()].join(", ")}`);
    } catch (e) {
      console.warn(`[Admin] order ${orderNumber}: item UoM defaults not read (SAP decides the UoM):`, e instanceof Error ? e.message : e);
    }
  }
  // Foreign description (OITM.FrgnName) — SAP fills it only when a line is added, so an
  // update sends it for every line (the portal has no English names of its own).
  const frgnNames = new Map<string, string>();
  if (isUpdate) {
    const codes = [...new Set([...allLines.map((l) => l.sap_item_code), "CK99999998", "CK99999999"])];
    try {
      const rows = await queryHana<{ ItemCode: string; FrgnName: string | null }>(
        `SELECT "ItemCode", "FrgnName" FROM "${getHanaSchema()}"."OITM" WHERE "ItemCode" IN (${codes.map((c) => `'${c.replace(/'/g, "''")}'`).join(", ")})`);
      for (const r of rows) if (r.FrgnName) frgnNames.set(r.ItemCode, r.FrgnName);
    } catch (e) {
      console.warn(`[Admin] order ${orderNumber}: item foreign names not read:`, e instanceof Error ? e.message : e);
    }
  }
  const cleanFor = (kind: "item" | "discount" | "gift") => <T extends object>(dl: T): T => {
    if (!isUpdate) return dl;
    const out = { ...dl } as Record<string, unknown>;
    for (const [k, v] of Object.entries(freshLine.get(kind) ?? {})) if (out[k] === undefined) out[k] = v;
    const frgn = frgnNames.get(String(out.ItemCode));
    if (frgn) out.U_FrgnDscription = frgn;
    return out as unknown as T;
  };

  const documentLines = [
    ...inventoryLines.map(buildInventoryLine).map(cleanFor("item")),
    ...contractLines.map(cleanFor("discount")),
    ...promotionLines.map(cleanFor("discount")),
    ...giftLines.map(buildGiftLine).map(cleanFor("gift")),
  ].map((dl) => ({
    ...dl,
    // Every line always carries a shelf-life range: the customer's Required Shelf Life when one
    // applies (set above), else 0–100 (any batch), as the SAP client fills it. Left out, Service
    // Layer stores 0–0 and SAP's stock check rejects the line (181001701 "Insufficient stock at lines").
    U_ReqSLFrom: typeof dl.U_ReqSLFrom === "number" ? dl.U_ReqSLFrom : 0,
    U_ReqSLTo: typeof dl.U_ReqSLTo === "number" ? dl.U_ReqSLTo : 100,
  }));

  const sap = getSapClient();

  // Invoice-related header fields (from the customer BusinessPartner) and
  // who this order's DocumentsOwner/U_OwnerName should be (see
  // resolveOrderOwner's own docstring) — two independent SAP lookups, run
  // concurrently rather than back-to-back. Neither blocks the push on
  // failure: getBusinessPartner already catches its own errors into null,
  // and resolveOrderOwner never throws either — a failure/no-match on
  // either side just leaves its own header fields unset.
  // When fillOwner is disabled (config.json sapb1.fillOwner != "Yes"),
  // skip the resolveOrderOwner round-trip entirely and leave owner fields
  // out of the SAP payload so all SAP users can see every order.
  const fillOwner = isFillOwnerEnabled();
  const [businessPartner, orderOwner] = await Promise.all([
    sap.getBusinessPartner(order.sap_card_code),
    // An update keeps the SO's Owner as it is.
    fillOwner && !isUpdate ? sap.resolveOrderOwner(admin?.owner_code || null) : Promise.resolve(null),
  ]);

  // Read the Post SO Mode setting — determines whether to push as SAP Draft or
  // a confirmed SAP Sales Order. Defaults to 'draft' if the row is missing.
  const settingsRow = await queryOne<{ post_so_mode: string }>(
    `SELECT post_so_mode FROM sync_schedule_settings WHERE company_id = ?`,
    [companyId]
  );
  const postSoMode: "draft" | "sales_order" =
    settingsRow?.post_so_mode === "sales_order" ? "sales_order" : "draft";

  // Header fields the SAP client fills by Formatted Search (F17.*): Father Card, credit-limit
  // deviation, overdue debt / days, Sales Employee + its SEL01..04. DocTotal estimated from the
  // lines being pushed (Quantity x UnitPrice less DiscountPercent, plus the VAT group's rate).
  const soCustomerFields = await (async () => {
    const rates = await getVatRates().catch(() => new Map<string, number>());
    const docTotal = documentLines.reduce((t, dl) => {
      const d = dl as { Quantity?: number; UnitPrice?: number; DiscountPercent?: number; VatGroup?: string };
      const net = Number(d.Quantity ?? 0) * Number(d.UnitPrice ?? 0) * (1 - Number(d.DiscountPercent ?? 0) / 100);
      return t + net * (1 + (d.VatGroup ? rates.get(d.VatGroup) ?? 0 : 0) / 100);
    }, 0);
    return getSoCustomerFields({ cardCode: order.sap_card_code ?? "", docDate: soDate, docTotal, supervisorCode: order.supervisor_code || null });
  })();

  // "Invoice notes" (orders.inv_remark) → U_InvNotes "Notes (Invoice)" (SAP size 100).
  const invRemark = await getOrderInvRemark(orderId);
  // "Reference" (orders.ref_no) → U_NumAtCard "Reference No." (SAP size 50); empty leaves SAP's value alone.
  const refNo = await getRefNo("orders", orderId);
  const sapPayload = {
    CardCode: order.sap_card_code,
    Comments: order.remark || undefined,
    U_InvNotes: invRemark?.slice(0, 100) || undefined,
    U_NumAtCard: refNo?.slice(0, 50) || undefined,
    DocDate: vnToday,
    DocDueDate: vnToday,
    U_ProdBrand: headerBrand,
    // Portal order number stamped onto the SAP header so it's visible in SAP B1.
    U_RelDocs: orderNumber,
    // "Y" only if at least one Promotion Discount line is actually
    // being pushed — left unset otherwise, not forced to "N".
    U_GetPMStatus: promotionLines.length > 0 ? "Y" : undefined,
    // FOC lines' value (U_FOCbefTax / U_FOCTax / U_FOCTotal) — only when the order has FOC lines.
    ...(focHeader ?? {}),
    // Electronic Invoice email(s): the order's own email — one or more
    // addresses separated by ";" (SAP field size 100) — else the BP's.
    U_InvEmail: (order.contact_email?.trim() || businessPartner?.EmailAddress?.trim() || "").slice(0, 100) || undefined,
    U_BPPaymentMethod: "TM/CK",
    // Invoice fields from the ORDER's own data (falling back to the SAP BP
    // master when the order has none). Sizes from /UserFieldsMD on ORDR:
    // InvName 200, InvTaxNo 20, InvAddress 200, BPPhone 50 — truncated so an
    // unusually long value never gets the whole document rejected.
    //  - U_InvName: the order's customer name;
    //  - U_InvTaxNo: the order customer's tax code (MST);
    //  - U_InvAddress: the order's bill-to (invoice) address;
    //  - U_BPPhone: the order's contact phone.
    U_InvName: (order.customer_name?.trim() || businessPartner?.CardName || "").slice(0, 200) || undefined,
    U_InvTaxNo: (order.customer_mst_code?.trim() || businessPartner?.FederalTaxID || "").slice(0, 20) || undefined,
    U_InvAddress: (order.billing_address?.trim() || order.bill_to_full_address?.trim() || businessPartner?.Address || "").slice(0, 200) || undefined,
    U_BPPhone: order.contact_phone?.trim().slice(0, 50) || undefined,
    // Chosen at checkout or in the admin "Self create" dialog; unset on older
    // orders, where SAP fills the customer's own defaults.
    PayToCode: order.bill_to_code || undefined,
    ShipToCode: order.ship_to_code || undefined,
    U_CusSEL04: order.supervisor_code || undefined,
    // SlpCode, U_CusSEL01..04, U_FatherCard, U_CusCLDev, U_CusOverDueDebt, U_CusOverDueDays (see above).
    ...soCustomerFields,
    // Real Sales Orders only, never a Draft: created as I (In-Progress), then
    // set to C (Completed) by a separate update once the order exists — see below.
    // An update of a Sales Order starts a new approval round the same way (back to I).
    ...((isUpdate ? target?.kind === "order" && postSoMode === "sales_order" : postSoMode === "sales_order") ? { U_DataStatus: "I" } : {}),
    // DocumentsOwner (SAP B1's "Owner" authorization field) / U_OwnerName —
    // see resolveOrderOwner. Only set when fillOwner is enabled in config;
    // omitted entirely when disabled so all SAP users can see every order.
    // Also omitted if no Employee could be resolved at all, same "set it up,
    // or it's skipped cleanly" rule as departmentCode above.
    ...(fillOwner && orderOwner ? { DocumentsOwner: orderOwner.employeeId, U_OwnerName: orderOwner.ownerName } : {}),
    // U_DocNo omitted — it's generated server-side by SAP's own
    // SBO_SP_TransactionNotification trigger after this Sales Order is
    // added (format SOO+YYMMDD+3-digit running number), not something
    // this client sets on create.
    DocumentLines: documentLines,
  };

  let sapResult: { DocEntry: number; DocNum: number };
  let pushedAs: string = loadConfig().sapb1.userId;
  /** Set when the POST errored but SAP had created the document anyway (see the duplicate guard). */
  let createdDespiteError: string | null = null;

  if (isUpdate && target) {
    return finishUpdate(target);
  }

  /**
   * "Update SAP": PATCH the rebuilt document onto the existing SAP Sales Order
   * / Draft — its lines are REPLACED by the new set (B1S-ReplaceCollectionsOnPatch);
   * customer, dates and Owner stay as they are. A Sales Order then gets a new
   * approval round, the same rule as a push: earlier decisions are superseded,
   * the SAP Approval Templates are checked again with the updating SAP user as
   * the originator — one applies → stays I and waits in SO Approval (approvers
   * notified); none → C.
   */
  async function finishUpdate(t: SapOrderTarget) {
    const staff = guard.session!;
    const { CardCode: _card, DocDate: _date, DocDueDate: _due, ...rest } = sapPayload;
    void _card; void _date; void _due;
    // Explicit LineNums so no existing SAP line is switched to another item (see assignUpdateLineNums).
    const numbered = await assignUpdateLineNums(t, rest.DocumentLines);
    const body = { ...rest, DocumentLines: numbered ?? rest.DocumentLines, U_RelDocs: orderNumber };
    const entity = t.kind === "order" ? "Orders" : "Drafts";
    const docNum = t.docNum ?? order!.sap_doc_num ?? t.docEntry;
    try {
      if (pushAsUser) {
        const session = await ensureUserSapSession(staff.adminId!);
        if (!session) throw new SapPasswordInvalidError("No SAP user and password saved — set them in My Profile");
        pushedAs = session.sapUser;
        await sapRequestAsUser(staff.adminId!, "PATCH", `/${entity}(${t.docEntry})`, body, { "B1S-ReplaceCollectionsOnPatch": "true" });
      } else {
        await sap.updateDocument(entity, t.docEntry, body);
      }
    } catch (error) {
      if (error instanceof SapPasswordInvalidError) {
        return NextResponse.json({ error: error.message, code: "sap_password_invalid" }, { status: 428 });
      }
      console.error(`[Admin] Failed to update SAP ${entity} ${t.docEntry} for order ${orderNumber}:`, error);
      return NextResponse.json(
        { error: `Failed to update SAP ${t.kind === "order" ? "Sales Order" : "Draft"} ${docNum}`, message: error instanceof Error ? error.message : String(error) },
        { status: 502 }
      );
    }

    await query(
      `UPDATE orders SET warehouse_code = ?, sap_outdated_at = NULL, sap_updated_at = NOW(), sap_updated_by_admin_id = ? WHERE company_id = ? AND id = ?`,
      [warehouseCode, staff.adminId ?? null, companyId, orderId]
    );
    for (const [sapItemCode, availQty] of availabilityByItem.entries()) {
      await query(`UPDATE order_lines SET avail_qty = ? WHERE company_id = ? AND order_id = ? AND sap_item_code = ?`, [availQty, companyId, orderId, sapItemCode]);
    }

    let dataStatusWarning: string | null = null;
    let sapApproval: { requestNo: number | null; template: string | null; waitingFor: string[]; portal: boolean } | null = null;
    if (t.kind === "order" && postSoMode === "sales_order") {
      // The content changed: earlier approvals no longer count.
      await query(`UPDATE so_approvals SET superseded = 1 WHERE company_id = ? AND sap_doc_entry = ? AND superseded = 0`, [companyId, t.docEntry]);
      let needsApproval: { codes: number[]; names: string[]; waitingFor: string[] } | null = null;
      let matchError: unknown = null;
      try {
        const { templates, warnings } = await templatesForPush(t.docEntry, pushedAs);
        if (warnings.length) console.warn(`[Admin] SO ${docNum} (update) approval-condition warnings:`, warnings);
        if (templates.length) {
          needsApproval = {
            codes: templates.map((x) => x.wtmCode), names: templates.map((x) => x.name),
            waitingFor: [...new Set(templates.flatMap((x) => [...x.stages].sort((a, b) => a.sortId - b.sortId)[0]?.authorizers.map((a) => a.userCode) ?? []))],
          };
        }
      } catch (err) {
        matchError = err;
      }
      if (matchError) {
        console.error(`[Admin] SO ${docNum} (update): approval templates could not be checked:`, matchError);
        await query(`UPDATE orders SET ar_status = NULL, ar_decided_at = NULL, ar_decided_by = NULL, sap_approval_templates = NULL WHERE company_id = ? AND id = ?`, [companyId, orderId]);
        dataStatusWarning = `Sales Order ${docNum} was updated and set back to U_DataStatus = I, but its SAP approval templates could not be checked, so it was NOT released (C). Check it in SAP. (${matchError instanceof Error ? matchError.message : String(matchError)})`;
      } else if (needsApproval) {
        await query(
          `UPDATE orders SET ar_status = 'pending', ar_decided_at = NULL, ar_decided_by = NULL, sap_approval_templates = ? WHERE company_id = ? AND id = ?`,
          [JSON.stringify(needsApproval.codes), companyId, orderId]
        );
        sapApproval = { requestNo: null, template: needsApproval.names.join(", "), waitingFor: needsApproval.waitingFor, portal: true };
      } else {
        try {
          if (pushAsUser) await sapRequestAsUser(staff.adminId!, "PATCH", `/Orders(${t.docEntry})`, { U_DataStatus: "C" });
          else await sap.updateSalesOrderDataStatus(t.docEntry, "C");
          await query(`UPDATE orders SET ar_status = NULL, ar_decided_at = NULL, ar_decided_by = NULL, sap_approval_templates = NULL WHERE company_id = ? AND id = ?`, [companyId, orderId]);
        } catch (err) {
          console.error(`[Admin] SO ${docNum} updated but U_DataStatus could not be set to C:`, err);
          dataStatusWarning = `Sales Order ${docNum} was updated, but U_DataStatus could not be set to C — it is still I. Please update it in SAP. (${err instanceof Error ? err.message : String(err)})`;
        }
      }
      forgetApprovalChecks(t.docEntry);
      if (sapApproval?.waitingFor.length) {
        const approval = sapApproval;
        notifySafely(`update of SO ${docNum}`, () => notifyApprovalNeeded(t.docEntry, approval.waitingFor, {
          actor: `${staff.userid || staff.email} (SAP ${pushedAs})`,
          reason: `Updated in the portal${approval.template ? ` — approval template ${approval.template}` : ""}`,
        }));
      }
    }

    // SAP's own total vs the portal's — flags any pricing difference right away.
    const totalCheck = t.kind === "order" ? await checkSapTotalSafely(orderId) : null;
    const totalMismatch = totalCheck && !totalCheck.matches ? sapTotalMismatchMessage(totalCheck) : null;
    if (totalMismatch) console.warn(`[Admin] Order ${orderNumber} (update): ${totalMismatch}`);

    await logAuditEvent({
      actorType: "admin", actorId: staff.adminId, actorLabel: staff.email,
      action: "order_sap_update", entityType: "order", entityId: orderId,
      details: { orderNumber, warehouseCode, target: t.kind, sapDocEntry: t.docEntry, sapDocNum: docNum, dataStatusWarning, sapApproval, pushedAsSapUser: pushedAs, lines: documentLines.length, totalCheck },
      request,
    });

    return NextResponse.json({
      success: true, updated: true, target: t.kind,
      sapDocEntry: t.docEntry, sapDocNum: docNum,
      dataStatusWarning, sapApproval, pushedAsSapUser: pushedAs, totalMismatch,
      adjustments, rejectedItems: rejectedLines.map((l) => l.sap_item_code),
    });
  }

  // Duplicate guard: an earlier push may have created the SAP document even
  // though the portal got an error back (e.g. SAP Data Ownership — the
  // pushing SAP user may ADD the SO but not READ it, so the Service Layer
  // fails its read-back with 404 "No matching records found (ODBC -2028)").
  // Every retry then created another SO. Refuse while one exists.
  const existingDocs = await findSapDocsForOrder(orderNumber);
  if (existingDocs && existingDocs.length > 0) {
    const list = existingDocs.map((d) => `${d.kind === "draft" ? "Draft" : "SO"} ${d.DocNum}`).join(", ");
    return NextResponse.json({
      error: `This order is already in SAP: ${list} (U_RelDocs = ${orderNumber}). It was not pushed again, to avoid a duplicate. Keep one document in SAP, cancel the others, then link the portal order to it.`,
      code: "already_in_sap", existing: existingDocs,
    }, { status: 409 });
  }

  try {
    if (pushAsUser) {
      // As the admin's own SAP user (same payloads as SapB1Client.createSalesOrder / createDraftSalesOrder).
      const session = await ensureUserSapSession(guard.session.adminId!);
      if (!session) throw new SapPasswordInvalidError("No SAP user and password saved — set them in My Profile");
      pushedAs = session.sapUser;
      sapResult = postSoMode === "sales_order"
        ? await sapRequestAsUser<{ DocEntry: number; DocNum: number }>(guard.session.adminId!, "POST", "/Orders", sapPayload)
        : await sapRequestAsUser<{ DocEntry: number; DocNum: number }>(guard.session.adminId!, "POST", "/Drafts", { DocObjectCode: "oOrders", ...sapPayload });
    } else {
      sapResult = postSoMode === "sales_order"
        ? await sap.createSalesOrder(sapPayload)
        : await sap.createDraftSalesOrder(sapPayload);
    }
  } catch (error) {
    if (error instanceof SapPasswordInvalidError) {
      return NextResponse.json({ error: error.message, code: "sap_password_invalid" }, { status: 428 });
    }
    console.error("[Admin] Failed to push order to SAP B1:", error);
    // Did SAP save it anyway (error came from the read-back, not the insert)?
    const created = existingDocs ? (await findSapDocsForOrder(orderNumber))?.filter((d) => d.kind === (postSoMode === "sales_order" ? "order" : "draft")) ?? [] : [];
    if (created.length === 1) {
      sapResult = { DocEntry: created[0].DocEntry, DocNum: created[0].DocNum };
      createdDespiteError = `SAP returned an error (${error instanceof Error ? error.message : String(error)}), but the document WAS created (${created[0].kind === "draft" ? "Draft" : "SO"} ${created[0].DocNum}) and is now linked to this order. SAP user ${pushedAs} probably can't read documents owned by this SO's Owner (SAP Data Ownership) — check its U_DataStatus in SAP.`;
      console.warn(`[Admin] Order ${orderNumber}: ${createdDespiteError}`);
    } else {
      const label = postSoMode === "sales_order" ? "SAP B1 sales order" : "SAP B1 draft order";
      return NextResponse.json(
        { error: `Failed to create ${label}`, message: error instanceof Error ? error.message : String(error) },
        { status: 502 }
      );
    }
  }

  // Portal status: draft mode → 'sap_draft_created'; direct SO mode → 'approved'
  // (SAP will immediately process it as a real order, so 'approved' is accurate)
  const newPortalStatus = postSoMode === "sales_order" ? "approved" : "sap_draft_created";

  await query(
    `UPDATE orders SET status = ?, sap_doc_entry = ?, sap_doc_num = ?, warehouse_code = ?, sap_pushed_by_admin_id = ? WHERE company_id = ? AND id = ?`,
    [newPortalStatus, sapResult.DocEntry, sapResult.DocNum, warehouseCode, guard.session.adminId ?? null, companyId, orderId]
  );
  await recordOrderStatus(orderId, newPortalStatus);
  await notifyCustomerOfStatusChange(orderId, newPortalStatus);

  // Persist live availability snapshot on order lines at confirm
  for (const [sapItemCode, availQty] of availabilityByItem.entries()) {
    await query(
      `UPDATE order_lines SET avail_qty = ? WHERE company_id = ? AND order_id = ? AND sap_item_code = ?`,
      [availQty, companyId, orderId, sapItemCode]
    );
  }

  // ── Direct Sales Order: read back U_DocNo (e.g. SOO261016001) immediately ──
  // When posting as a confirmed SO, the DocEntry we just got back IS the real
  // Sales Order DocEntry (not a Draft), so /Orders(docEntry) will find it.
  // U_DocNo is filled by SAP's SBO_SP_TransactionNotification trigger during
  // the INSERT, so it should already be present on a GET right after create.
  let sapSoNumber: string | null = null;
  // Set when the follow-up U_DataStatus update fails. The Sales Order already
  // exists by then, so this is reported, never treated as a failed push
  // (a retry of the push would create a duplicate order).
  let dataStatusWarning: string | null = createdDespiteError;
  // SAP approval, run by the portal (SAP doesn't raise approval requests for
  // Service Layer updates with query-based templates): the SO is created with
  // U_DataStatus = I; when an SAP Approval Template applies — its condition is
  // TRUE for this SO and the pushing SAP user is one of its originators — the
  // SO STAYS at I and waits in SO Approval for the template's stage
  // authorizers (C is set when the last stage approves). Otherwise it's
  // updated to C right away, as SAP would.
  let sapApproval: { requestNo: number | null; template: string | null; waitingFor: string[]; portal: boolean } | null = null;
  if (postSoMode === "sales_order") {
    let needsApproval: { codes: number[]; names: string[]; waitingFor: string[] } | null = null;
    let matchError: unknown = null;
    try {
      const { templates, warnings } = await templatesForPush(sapResult.DocEntry, pushedAs);
      if (warnings.length) console.warn(`[Admin] SO ${sapResult.DocNum} approval-condition warnings:`, warnings);
      if (templates.length) {
        needsApproval = {
          codes: templates.map((t) => t.wtmCode), names: templates.map((t) => t.name),
          waitingFor: [...new Set(templates.flatMap((t) => [...t.stages].sort((a, b) => a.sortId - b.sortId)[0]?.authorizers.map((a) => a.userCode) ?? []))],
        };
      }
    } catch (err) {
      matchError = err;
    }

    if (matchError) {
      // Can't tell whether approval is needed — leave it at I rather than release it unchecked.
      console.error(`[Admin] SO ${sapResult.DocNum}: approval templates could not be checked:`, matchError);
      dataStatusWarning = `Sales Order ${sapResult.DocNum} was created with U_DataStatus = I, but its SAP approval templates could not be checked, so it was NOT released (C). Check it in SAP. (${matchError instanceof Error ? matchError.message : String(matchError)})`;
    } else if (needsApproval) {
      await query(
        `UPDATE orders SET ar_status = 'pending', ar_decided_at = NULL, ar_decided_by = NULL, sap_approval_templates = ? WHERE company_id = ? AND id = ?`,
        [JSON.stringify(needsApproval.codes), companyId, orderId]
      );
      sapApproval = { requestNo: null, template: needsApproval.names.join(", "), waitingFor: needsApproval.waitingFor, portal: true };
    } else {
      try {
        if (pushAsUser) await sapRequestAsUser(guard.session.adminId!, "PATCH", `/Orders(${sapResult.DocEntry})`, { U_DataStatus: "C" });
        else await sap.updateSalesOrderDataStatus(sapResult.DocEntry, "C");
        await query(`UPDATE orders SET ar_status = NULL, sap_approval_templates = NULL WHERE company_id = ? AND id = ?`, [companyId, orderId]);
      } catch (err) {
        console.error(`[Admin] SO ${sapResult.DocNum} created but U_DataStatus could not be set to C:`, err);
        dataStatusWarning = `Sales Order ${sapResult.DocNum} was created, but U_DataStatus could not be set to C — it is still I. Please update it in SAP. (${err instanceof Error ? err.message : String(err)})`;
      }
      // Should SAP itself have opened an approval request on that update, follow it.
      try {
        const req = (await getSoApprovalRequests([sapResult.DocEntry])).get(sapResult.DocEntry);
        if (req && req.status === "W") {
          sapApproval = { requestNo: req.wddCode, template: req.templateName, waitingFor: progressFromRequest(req).waitingFor, portal: false };
          await query(`UPDATE orders SET ar_status = 'pending', ar_decided_at = NULL, ar_decided_by = NULL WHERE company_id = ? AND id = ?`, [companyId, orderId]);
          dataStatusWarning = null;
        }
      } catch (err) {
        console.warn(`[Admin] Could not read the SAP approval request of SO ${sapResult.DocNum}:`, err);
      }
    }

    try {
      const soStatus = await sap.getSalesOrderStatus(sapResult.DocEntry, orderNumber);
      sapSoNumber = soStatus?.U_DocNo || null;
      if (sapSoNumber) {
        await query(
          `UPDATE orders SET sap_so_number = ? WHERE company_id = ? AND id = ?`,
          [sapSoNumber, companyId, orderId]
        );
        console.log(`[Admin] SO created — U_DocNo=${sapSoNumber} written to sap_so_number for order ${orderId}`);
      }
    } catch (err) {
      // Non-fatal: the scheduled sync will pick it up later
      console.warn(`[Admin] Could not read back U_DocNo after SO create:`, err);
    }
  }

  // Notify the approvers the SO now waits for (inbox bell + NEW marker in their SO Approval).
  if (sapApproval?.waitingFor.length) {
    const approval = sapApproval;
    notifySafely(`push of SO ${sapResult.DocNum}`, () => notifyApprovalNeeded(sapResult.DocEntry, approval.waitingFor, {
      actor: `${guard.session.userid || guard.session.email} (SAP ${pushedAs})`,
      reason: approval.template ? `Approval template ${approval.template}` : undefined,
    }));
  }

  // SAP's own total vs the portal's — flags any pricing difference right away.
  const totalCheck = postSoMode === "sales_order" ? await checkSapTotalSafely(orderId) : null;
  const totalMismatch = totalCheck && !totalCheck.matches ? sapTotalMismatchMessage(totalCheck) : null;
  if (totalMismatch) console.warn(`[Admin] Order ${orderNumber}: ${totalMismatch}`);

  await logAuditEvent({
    actorType: "admin", actorId: guard.session.adminId, actorLabel: guard.session.email,
    action: "order_confirm", entityType: "order", entityId: orderId,
    details: {
      orderNumber, warehouseCode, postSoMode,
      sapDocEntry: sapResult.DocEntry, sapDocNum: sapResult.DocNum, sapSoNumber, dataStatusWarning, sapApproval, pushedAsSapUser: pushedAs, totalCheck,
    },
    request,
  });

  return NextResponse.json({
    success: true,
    sapDocEntry: sapResult.DocEntry,
    sapDocNum: sapResult.DocNum,
    sapSoNumber,
    dataStatusWarning,
    // SAP's total differs from the portal's (null = matches / not checked).
    totalMismatch,
    // SAP approval request opened by the C update (null = no approval needed in SAP).
    sapApproval,
    // The SAP user the Sales Order was created and updated as.
    pushedAsSapUser: pushedAs,
    // Any line the live pre-confirm check capped below its last saved
    // Confirm Qty — empty on the common path where nothing changed.
    adjustments,
    // Lines the customer explicitly Rejected — not sent to SAP at all,
    // dropped from this order silently from SAP's point of view, but
    // flagged here so the admin sees what got left out.
    rejectedItems: rejectedLines.map((l) => l.sap_item_code),
  });
}

// Failed calls are written to the audit log too (successes log their own detailed entry above).
export const POST = audited({ action: "order_confirm", entityType: "order", entityParam: "id", failuresOnly: true }, POSTHandler);
