/**
 * System-wide number format — Settings → "Number thousand separator"
 * (sync_schedule_settings.thousand_separator, default ","). Every quantity, unit price, line /
 * total / tax amount shown by the system goes through fmtNum / fmtAmount.
 *
 * The active separator is kept on globalThis: the server sets it in getThousandSeparator()
 * (numberFormatServer.ts), the browser in NumberFormatProvider (numberFormatContext.tsx, from the
 * locale layout). On globalThis because Next bundles this file more than once per process.
 *
 * Only the thousand separator is configurable. The decimal mark is "." — or "," when the thousand
 * separator is itself "." (1.000,5).
 */

export const THOUSAND_SEPARATOR_DEFAULT = ",";

export const THOUSAND_SEPARATOR_OPTIONS: { value: string; label: string }[] = [
  { value: ",", label: "Comma ( , ) — 1,000,000" },
  { value: ".", label: "Dot ( . ) — 1.000.000" },
  { value: " ", label: "Space — 1 000 000" },
  { value: "'", label: "Apostrophe ( ' ) — 1'000'000" },
];

export const isThousandSeparator = (v: unknown): v is string => THOUSAND_SEPARATOR_OPTIONS.some((o) => o.value === v);

/** Anything that isn't one of the options (not set yet, column missing) = the default. */
export const normalizeThousandSeparator = (v: unknown): string => (isThousandSeparator(v) ? v : THOUSAND_SEPARATOR_DEFAULT);

const store = globalThis as typeof globalThis & { __thousandSeparator?: string };

export const activeThousandSeparator = (): string => store.__thousandSeparator ?? THOUSAND_SEPARATOR_DEFAULT;
export function setActiveThousandSeparator(v: unknown): void {
  store.__thousandSeparator = normalizeThousandSeparator(v);
}

const decimalMark = () => (activeThousandSeparator() === "." ? "," : ".");
/** A space is shown as a non-breaking one, so a number never wraps in the middle. */
const groupInt = (digits: string) => {
  const sep = activeThousandSeparator();
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, sep === " " ? "\u00A0" : sep);
};

/** 1234567.5 → "1,234,567.5". At most maxDecimals fraction digits, trailing zeros dropped down to minDecimals. "" when it isn't a number. */
export function fmtNum(value: number | string | null | undefined, opts: { minDecimals?: number; maxDecimals?: number } = {}): string {
  if (value === null || value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  const minD = opts.minDecimals ?? 0;
  const fixed = Math.abs(n).toFixed(Math.max(minD, opts.maxDecimals ?? 3));
  const [int, frac = ""] = fixed.split(".");
  let dec = frac;
  while (dec.length > minD && dec.endsWith("0")) dec = dec.slice(0, -1);
  return `${n < 0 && Number(fixed) !== 0 ? "-" : ""}${groupInt(int)}${dec ? decimalMark() + dec : ""}`;
}

/** A money amount in whole VND: "1,200,000". No currency sign anywhere — the system is VND only. */
export const fmtAmount = (value: number | string | null | undefined): string =>
  value === null || value === undefined || value === "" ? "" : fmtNum(Math.round(Number(value)), { maxDecimals: 0 });

/**
 * Digits typed or pasted in a number box, split at the decimal mark. More than one decimal mark can't
 * be decimals — they were meant as thousand separators ("1.500.000" with the comma setting) and are dropped.
 */
function typedParts(typed: string): string[] {
  const mark = decimalMark();
  const parts = [...typed].filter((c) => (c >= "0" && c <= "9") || c === mark).join("").split(mark);
  return parts.length > 2 ? [parts.join("")] : parts;
}

/** Text typed in an amount box → the same number with thousand separators (a decimal part is kept while typing). */
export function groupTyped(typed: string, allowNegative = false): string {
  const mark = decimalMark();
  const [int, ...rest] = typedParts(typed);
  const neg = allowNegative && typed.trim().startsWith("-") ? "-" : "";
  return `${neg}${groupInt(int.replace(/^0+(?=\d)/, ""))}${rest.length ? mark + rest.join("") : ""}`;
}

/** The number behind a groupTyped text (0 when empty). */
export function typedToNumber(typed: string): number {
  const plain = typedParts(typed).join(".");
  const n = plain === "." ? 0 : Number(plain || 0);
  return typed.trim().startsWith("-") && n !== 0 ? -n : n;
}
