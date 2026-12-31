import { fmtAmount } from "@/lib/numberFormat";
import { getThousandSeparator } from "@/lib/numberFormatServer";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { getSapSoHeaders } from "@/lib/soApproval/sapData";

/**
 * Portal order total vs the SAP Sales Order it was pushed to (both before VAT).
 *
 * Portal: Σ round(unit_price × confirm_qty) of the lines that were sent (not gift lines, not
 * customer-rejected, qty > 0; FOC lines are 0 on both sides). SAP: ORDR.DocTotal − VatSum,
 * read live from HANA. They should agree to within rounding — SAP rounds each discount line,
 * so up to ~1 VND per unit is tolerated. A bigger gap means SAP priced the order differently
 * from what the order page shows (e.g. another promotion program — SO-GTCB0101-261207-697).
 */
export interface SapTotalCheck {
  portal: number;
  sap: number;
  /** sap − portal */
  diff: number;
  matches: boolean;
  sapDocNum: number;
}

export async function checkSapTotal(orderId: number): Promise<SapTotalCheck | null> {
  await getThousandSeparator(); // for sapTotalMismatchMessage
  const companyId = getCompanyId();
  const order = await queryOne<{ sap_doc_entry: number | null; status: string }>(
    `SELECT sap_doc_entry, status FROM orders WHERE company_id = ? AND id = ?`,
    [companyId, orderId]
  );
  // Only a real Sales Order (ORDR) — a Draft lives in ODRF and has no final totals yet.
  if (!order?.sap_doc_entry || order.status === "sap_draft_created") return null;
  const head = (await getSapSoHeaders([order.sap_doc_entry])).get(order.sap_doc_entry);
  if (!head || head.cancelled) return null;
  const lines = await query<{ unit_price: string; confirm_qty: number }[]>(
    `SELECT unit_price, confirm_qty FROM order_lines
      WHERE company_id = ? AND order_id = ? AND is_gift_line = 0
        AND confirm_qty > 0 AND (customer_confirm_status IS NULL OR customer_confirm_status != 'rejected')`,
    [companyId, orderId]
  );
  if (lines.length === 0) return null;
  const portal = lines.reduce((t, l) => t + Math.round(Number(l.unit_price) * Number(l.confirm_qty)), 0);
  const sap = Math.round(head.totalExclTax);
  const tolerance = Math.max(10, lines.reduce((t, l) => t + Number(l.confirm_qty), 0));
  return { portal, sap, diff: sap - portal, matches: Math.abs(sap - portal) <= tolerance, sapDocNum: head.docNum };
}

/** checkSapTotal that never throws (HANA down etc. → null). */
export async function checkSapTotalSafely(orderId: number): Promise<SapTotalCheck | null> {
  try {
    return await checkSapTotal(orderId);
  } catch (e) {
    console.warn(`[SapTotal] order ${orderId}: SAP total could not be checked:`, e instanceof Error ? e.message : e);
    return null;
  }
}

const vnd = (n: number) => fmtAmount(n);

export function sapTotalMismatchMessage(c: SapTotalCheck): string {
  return `SAP Sales Order ${c.sapDocNum} total (before VAT) is ${vnd(c.sap)}, but this portal order is ${vnd(c.portal)} `
    + `(difference ${c.diff > 0 ? "+" : ""}${vnd(c.diff)}). SAP priced it differently — check the discount / promotion lines in SAP before approving.`;
}
