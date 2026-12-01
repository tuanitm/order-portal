"use client";

import { useEffect, useState } from "react";

/** Today as YYYY-MM-DD in Vietnam time (until the server answers). */
function vnTodayLocal(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
}

/**
 * Settings → "SO AR RR back date" for date pickers: `minDate` is today when
 * back dates are not allowed (default), undefined when they are. The server
 * re-checks on save (src/lib/backDate.ts).
 */
export function useBackDate(): { allowBackDate: boolean; today: string; minDate: string | undefined } {
  const [state, setState] = useState({ allowBackDate: false, today: vnTodayLocal() });
  useEffect(() => {
    let alive = true;
    fetch("/api/admin/back-date", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d) setState({ allowBackDate: !!d.allowBackDate, today: d.today || vnTodayLocal() }); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);
  return { ...state, minDate: state.allowBackDate ? undefined : state.today };
}
