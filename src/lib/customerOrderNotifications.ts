import { fmtAmount } from "@/lib/numberFormat";
import { getThousandSeparator } from "@/lib/numberFormatServer";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { hasPermission, homePathForKind, loadStaffSession, type RoleKind } from "@/lib/auth/adminSession";
import { getAllowedBrandCodes, isOrderInAdminScope } from "@/lib/adminScope";
import { notifySafely } from "@/lib/staffNotifications";

/**
 * Staff notifications for what a CUSTOMER does with an order on the storefront — only customers
 * with a login (customer code) in this portal, i.e. the D1 / N1 customers (GTCT, GTMK, GTNO, GTSE,
 * GTSO, GTSS); A1 / A2 orders are entered by the Salesmen themselves. Sent to the Admin users in
 * charge: every active Admin-role user (role kind "admin", with the Orders permission) whose data
 * visibility covers the order — its customer's Channel / Customer Group (isOrderInAdminScope) and
 * its brand (role Brands). E.g. GTNO1402's orders → admin2 (Admin GTNO).
 *
 * Shown in the staff bell like the SO Approval ones; opening the order marks them read, and the
 * Orders list shows NEW on it (both by order_id). An unread notification of the same kind for
 * the same order isn't repeated (e.g. several edits in a row = one "edited" until it's opened).
 */
export type CustomerOrderEvent =
  | "order_created" | "order_edited" | "order_cancelled" | "order_qty_confirmed" | "order_remark_edited" | "order_message";

/** Admin users in charge of an order (see the file comment). */
export async function adminsInChargeOf(orderId: number): Promise<{ id: number; kind: RoleKind }[]> {
  const companyId = getCompanyId();
  const [admins, brand] = await Promise.all([
    query<{ id: number; kind: RoleKind }[]>(
      `SELECT a.id, r.kind FROM admin_users a JOIN admin_roles r ON r.id = a.role_id AND r.company_id = a.company_id
        WHERE a.company_id = ? AND a.is_active = 1 AND r.kind = 'admin'`,
      [companyId]
    ),
    queryOne<{ b: string | null }>(
      `SELECT i.brand_code AS b FROM order_lines ol JOIN items i ON i.company_id = ol.company_id AND i.sap_item_code = ol.sap_item_code
        WHERE ol.company_id = ? AND ol.order_id = ? AND ol.is_gift_line = 0 AND i.brand_code IS NOT NULL ORDER BY ol.id LIMIT 1`,
      [companyId, orderId]
    ),
  ]);
  const out: { id: number; kind: RoleKind }[] = [];
  for (const a of admins) {
    const session = await loadStaffSession(a.id);
    if (!session || !hasPermission(session, "orders")) continue;
    if (!(await isOrderInAdminScope(session, orderId))) continue;
    const brands = getAllowedBrandCodes(session);
    if (brand?.b && brands && !brands.has(brand.b)) continue;
    out.push({ id: a.id, kind: a.kind });
  }
  return out;
}

const vnd = (n: unknown) => fmtAmount(Number(n) || 0);

/** Notify the order's Admins in charge of one customer action. Returns how many were notified. */
export async function notifyCustomerOrderEvent(orderId: number, kind: CustomerOrderEvent, opts: { actor?: string | null; detail?: string | null } = {}): Promise<number> {
  await getThousandSeparator();
  const companyId = getCompanyId();
  const order = await queryOne<{ order_number: string; card: string | null; customer_name: string | null; grand_total: string | null }>(
    `SELECT o.order_number, COALESCE(o.sap_card_code, u.sap_card_code) AS card, o.customer_name, o.grand_total
       FROM orders o LEFT JOIN users u ON u.company_id = o.company_id AND u.id = o.user_id
      WHERE o.company_id = ? AND o.id = ?`,
    [companyId, orderId]
  );
  if (!order) return 0;
  const recipients = await adminsInChargeOf(orderId);
  if (recipients.length === 0) return 0;

  const who = [order.card, order.customer_name].filter(Boolean).join(" – ");
  const title = {
    order_created: `🛒 New order ${order.order_number} from ${order.card ?? "a customer"}`,
    order_edited: `✎ Order ${order.order_number} edited by the customer`,
    order_cancelled: `✕ Order ${order.order_number} cancelled by the customer`,
    order_qty_confirmed: `Order ${order.order_number}: the customer answered an adjusted quantity`,
    order_remark_edited: `✎ Order ${order.order_number}: the customer changed the remark`,
    order_message: `💬 Message on order ${order.order_number}`,
  }[kind];
  const body = [who, kind === "order_created" || kind === "order_edited" ? `Total ${vnd(order.grand_total)} (excl. VAT)` : null, opts.detail]
    .filter(Boolean).join(" · ");

  let count = 0;
  for (const { id, kind: roleKind } of recipients) {
    const dup = await queryOne<{ id: number }>(
      `SELECT id FROM staff_notifications WHERE company_id = ? AND admin_user_id = ? AND order_id = ? AND kind = ? AND read_at IS NULL LIMIT 1`,
      [companyId, id, orderId, kind]
    );
    if (dup) continue;
    await query(
      `INSERT INTO staff_notifications (company_id, admin_user_id, kind, title, body, url, order_id, actor_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [companyId, id, kind, title.slice(0, 255), body.slice(0, 1000) || null, `${homePathForKind(roleKind)}/orders/${orderId}`, orderId, opts.actor?.slice(0, 255) ?? null]
    );
    count++;
  }
  return count;
}

/** Best effort — never fails or slows the customer's action. */
export function notifyCustomerOrder(orderId: number, kind: CustomerOrderEvent, opts: { actor?: string | null; detail?: string | null } = {}): void {
  notifySafely(`customer ${kind} order ${orderId}`, () => notifyCustomerOrderEvent(orderId, kind, opts));
}
