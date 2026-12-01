/**
 * Password rule for a user changing their own password (customer Change
 * Password, staff My Profile, Forgot password reset): at least 6 characters,
 * with both letters and numbers — e.g. "Minhviet2026" or "Minhviet@2026".
 * Shared by the pages (instant message) and the API routes (the real check).
 */
export const PASSWORD_MIN_LENGTH = 6;

/** The message for a password that doesn't meet the rule (localizeError has its Vietnamese). */
export const WEAK_PASSWORD_ERROR = "Password must be at least 6 characters and include both letters and numbers (e.g. Minhviet2026)";

/** True when the password meets the rule. */
export function isStrongPassword(password: string): boolean {
  return password.length >= PASSWORD_MIN_LENGTH && /\p{L}/u.test(password) && /\p{Nd}/u.test(password);
}
