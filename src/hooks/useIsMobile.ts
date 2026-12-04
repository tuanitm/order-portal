"use client";

import { useEffect, useState } from "react";

/** Phone-width breakpoint for the staff portals (Admin / Sales / Account) — matches the `.staff-*` rules in globals.css. */
export const STAFF_MOBILE_QUERY = "(max-width: 768px)";

/**
 * True on a phone-sized screen (≤ 768 px wide), live as the window resizes / rotates.
 * False on the server and on the first render, so desktop markup never changes.
 */
export function useIsMobile(query: string = STAFF_MOBILE_QUERY): boolean {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, [query]);
  return isMobile;
}
