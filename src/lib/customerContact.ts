import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { allEmails } from "@/lib/orderEmail";

export { ORDER_EMAIL_MAX, ORDER_EMAIL_EXAMPLE, firstEmail, allEmails, cleanOrderEmails } from "@/lib/orderEmail";

/**
 * The contact phone / email an order gets — from the customer master
 * (customers.phone / customers.email, synced from SAP's BP), falling back to
 * the customer's portal login. Customers can't change these themselves (not at
 * checkout, not on their order); Admin, Accountant and System Admin change
 * them on the order (Edit order). SAP's BP e-mail may hold several addresses
 * ("a@x.vn; b@x.vn") — all of them are kept, as "a@x.vn;b@x.vn" (the order
 * email is the Electronic Invoice email, U_InvEmail, which takes a ";" list).
 */
export async function getCustomerContact(sapCardCode: string | null | undefined, login?: { phone?: string | null; email?: string | null } | null): Promise<{ phone: string | null; email: string | null }> {
  const c = sapCardCode
    ? await queryOne<{ phone: string | null; email: string | null }>(
        `SELECT phone, email FROM customers WHERE company_id = ? AND sap_card_code = ? LIMIT 1`, [getCompanyId(), sapCardCode]
      )
    : null;
  return {
    phone: c?.phone?.trim() || login?.phone?.trim() || null,
    email: allEmails(c?.email) || allEmails(login?.email) || null,
  };
}

/** Staff-entered order email — see cleanOrderEmails. */
export { cleanOrderEmails as cleanStaffEmail } from "@/lib/orderEmail";
