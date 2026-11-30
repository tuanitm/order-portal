import { NextRequest, NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";

/**
 * GET /api/auth/me — Check current session and return user info
 * Returns 401 if not authenticated
 *
 * Also resolves `address` from the linked SAP customer master (`customers`,
 * by sap_card_code) — not part of SessionUser/getSessionUser, since that's
 * called on every request across the app and this is only needed here (the
 * checkout form, to prefill delivery address from BP master data).
 */
export async function GET(request: NextRequest) {
  try {
    const user = await getSessionUser(request);
    if (!user) {
      return NextResponse.json(
        { error: "Not authenticated" },
        { status: 401 }
      );
    }

    let address: string | null = null;
    let bpPhone: string | null = null;
    let bpEmail: string | null = null;
    if (user.sapCardCode) {
      const customer = await queryOne<{ address: string | null; phone: string | null; email: string | null }>(
        "SELECT address, phone, email FROM customers WHERE company_id = ? AND sap_card_code = ? LIMIT 1",
        [getCompanyId(), user.sapCardCode]
      );
      address = customer?.address ?? null;
      bpPhone = customer?.phone?.trim() || null;
      // SAP's BP e-mail field may hold several addresses ("a@x.vn; b@x.vn") — checkout takes the first.
      bpEmail = customer?.email?.split(/[;,\s]+/).map((e) => e.trim()).find((e) => e.includes("@")) || null;
    }

    // `phone` / `email` (the portal user's own login) are left as-is; `bpPhone` /
    // `bpEmail` are the customer master's (customers.phone / customers.email,
    // synced from SAP), which the checkout form prefers, falling back to the login's.
    return NextResponse.json({ user: { ...user, address, bpPhone, bpEmail } });
  } catch (error) {
    console.error("[API] Auth me error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
