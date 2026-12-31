"use client";

import type { ReactNode } from "react";
import { setActiveThousandSeparator } from "@/lib/numberFormat";

/** Hands the server's number format setting to the browser before anything below it renders (see the locale layout). */
export function NumberFormatProvider({ separator, children }: { separator: string; children: ReactNode }) {
  setActiveThousandSeparator(separator);
  return <>{children}</>;
}
