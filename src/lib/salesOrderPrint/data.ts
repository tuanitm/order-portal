import { fmtAmount, fmtNum } from "@/lib/numberFormat";
import { getThousandSeparator } from "@/lib/numberFormatServer";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { getVatRates } from "@/lib/vatRates";
import { sortOrderLines } from "@/lib/orderLineSort";
import { VN_TIME_ZONE } from "@/lib/vnTime";

/**
 * The printed Sales Order — the SAP layout "SAL_SO01-Sales Order" (samples in
 * template/: the Crystal report .rpt and its PDF / Excel exports). Built from
 * the portal order, so it can be printed before and after the SAP push.
 */

/** Fixed letterhead text of the SAL_SO01 layout. */
export const SO_COMPANY = {
  name: "INTERNATIONAL MINH VIET JOINT STOCK COMPANY",
  address: "Address: Tan Phu Trung Industrial Zone, Tram Bom Hamlet, Cu Chi District, Ho Chi Minh City, Vietnam",
  taxCode: "Tax Code: 0300721002",
};
export const SO_PRINTED_BY = "Printed by IMV Order Portal";

export interface SalesOrderPrintLine {
  itemCode: string;
  description: string;
  unit: string;
  /** VAT %, e.g. 8; null = unknown. */
  taxRate: number | null;
  quantity: number;
  /** Price before the discounts (SAP "STD Price"). */
  stdPrice: number;
  /** Each discount as the share PAID, as SAP prints it: 100 = no discount, 90 = 10% off. */
  stdDisc: number;
  ctDisc: number;
  proDisc: number;
  netPrice: number;
  amount: number;
}

export interface SalesOrderPrintData {
  /** SAP Sales Order number (U_DocNo) once it exists, else the portal order number. */
  docNo: string;
  /** dd/MM/yyyy (Vietnam date the order was placed). */
  date: string;
  customer: string;
  address: string;
  shipTo: string;
  warehouse: string;
  remarks: string;
  lines: SalesOrderPrintLine[];
  totalQty: number;
  subtotal: number;
  tax: number;
  total: number;
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
/** A waterfall discount % → the share paid (SAP prints 100 − %). */
const paid = (pct: unknown) => Math.round((100 - num(pct)) * 100) / 100;

function vnDate(d: Date | string | null): string {
  const date = d ? new Date(d) : new Date();
  return new Intl.DateTimeFormat("en-GB", { timeZone: VN_TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric" }).format(date);
}

export async function loadSalesOrderPrintData(orderId: number): Promise<SalesOrderPrintData | null> {
  await getThousandSeparator(); // for fmtMoney / fmt2 in the PDF
  const companyId = getCompanyId();
  const o = await queryOne<{
    order_number: string; sap_so_number: string | null; sap_doc_entry: number | null; created_at: Date | string | null;
    sap_card_code: string | null; card_name: string | null; customer_name: string | null;
    billing_address: string | null; customer_address: string | null; delivery_address: string | null;
    warehouse_code: string | null; warehouse_name: string | null; remark: string | null;
  }>(
    `SELECT o.order_number, o.sap_so_number, o.sap_doc_entry, o.created_at,
            COALESCE(o.sap_card_code, u.sap_card_code) AS sap_card_code, c.card_name, o.customer_name,
            o.billing_address, c.address AS customer_address, o.delivery_address,
            o.warehouse_code, w.warehouse_name, o.remark
       FROM orders o
       LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
       LEFT JOIN customers c ON c.company_id = o.company_id AND c.sap_card_code = COALESCE(o.sap_card_code, u.sap_card_code)
       LEFT JOIN warehouses w ON w.company_id = o.company_id AND w.sap_warehouse_code = o.warehouse_code
      WHERE o.company_id = ? AND o.id = ?`,
    [companyId, orderId]
  );
  if (!o) return null;

  const [rawLines, vatRates] = await Promise.all([
    query<{
      id: number; sap_item_code: string; item_name: string | null; uom: string | null; quantity: number; confirm_qty: number;
      base_unit_price: string; unit_price: string; line_total: string; is_gift_line: number; source_line_id: number | null;
      period_disc_pct: string | null; contract_disc_pct: string | null; promo_disc_pct: string | null; vat_group: string | null;
    }[]>(
      `SELECT ol.*, i.vat_group
         FROM order_lines ol
         LEFT JOIN items i ON i.company_id = ol.company_id AND i.sap_item_code = ol.sap_item_code
        WHERE ol.company_id = ? AND ol.order_id = ?`,
      [companyId, orderId]
    ),
    getVatRates(),
  ]);

  // In SAP, the quantity is what was pushed (confirm_qty); before that, what was ordered.
  const inSap = !!o.sap_doc_entry;
  const lines: SalesOrderPrintLine[] = sortOrderLines(rawLines).map((l) => {
    const quantity = inSap ? num(l.confirm_qty) : num(l.quantity);
    const netPrice = num(l.unit_price);
    const amount = quantity === num(l.quantity) ? num(l.line_total) : Math.round(netPrice * quantity);
    const gift = !!l.is_gift_line;
    return {
      itemCode: l.sap_item_code,
      description: l.item_name || l.sap_item_code,
      unit: l.uom || "",
      taxRate: l.vat_group ? vatRates.get(l.vat_group) ?? null : null,
      quantity,
      stdPrice: gift ? 0 : num(l.base_unit_price) || netPrice,
      stdDisc: gift ? 100 : paid(l.period_disc_pct),
      ctDisc: gift ? 100 : paid(l.contract_disc_pct),
      proDisc: gift ? 100 : paid(l.promo_disc_pct),
      netPrice,
      amount,
    };
  });

  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  // VAT per line, rounded per line — the same rule as the order pages.
  const tax = lines.reduce((s, l) => s + (l.taxRate == null ? 0 : Math.round((l.amount * l.taxRate) / 100)), 0);
  const code = o.sap_card_code || "";
  const name = o.card_name || o.customer_name || "";

  return {
    docNo: o.sap_so_number || o.order_number,
    date: vnDate(o.created_at),
    customer: [code, name].filter(Boolean).join(" - "),
    address: o.billing_address || o.customer_address || "",
    shipTo: o.delivery_address || "",
    warehouse: [o.warehouse_code, o.warehouse_name].filter(Boolean).join(" - "),
    remarks: o.remark || "",
    lines,
    totalQty: lines.reduce((s, l) => s + l.quantity, 0),
    subtotal,
    tax,
    total: subtotal + tax,
  };
}

export const fmtMoney = (n: number) => fmtAmount(n);
export const fmt2 = (n: number) => fmtNum(n, { minDecimals: 2, maxDecimals: 2 });
export const fmtTax = (r: number | null) => (r == null ? "" : `${r}%`);
