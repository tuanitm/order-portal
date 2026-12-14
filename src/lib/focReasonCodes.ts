/**
 * FOC (free of charge) line reasons — SAP "@MDM_GE_REASON" codes that make a
 * Sales Order line free: Base Price / Unit Price 0, the line's value in
 * U_FOCPrice (= the Base Price by default) / U_FOCLineTotal.
 *   301001 BÁN HÀNG GIFT · 302001 FOC · 302002 FOC (Non-price) GWP · 302003 FOC (Non-price) PWP
 * Client-safe (no server imports) — shared by the create / edit dialog, the
 * order page and the server (src/lib/orderReasons.ts re-exports it).
 */
export const FOC_REASON_CODES = ["301001", "302001", "302002", "302003"] as const;
export const isFocReason = (code: string | null | undefined): boolean =>
  !!code && (FOC_REASON_CODES as readonly string[]).includes(code);
