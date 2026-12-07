/** The portal's time zone (GMT+7) — every date/time on screen is shown in it, whatever the viewer's device uses. */
export const VN_TIME_ZONE = "Asia/Ho_Chi_Minh";

/** Today's date in Vietnam as "YYYY-MM-DD". */
export function vnToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: VN_TIME_ZONE }).format(new Date());
}

/**
 * A stored timestamp (UTC ISO string / Date from the API) as "YYYY-MM-DD HH:mm" in Vietnam time.
 * Not for date-only values (e.g. SAP DocDate "2026-12-07T00:00:00") — those would shift to 07:00.
 */
export function vnDateTime(v: string | Date | null | undefined): string {
  if (!v) return "";
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: VN_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
