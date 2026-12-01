import { isStrongPassword, WEAK_PASSWORD_ERROR } from "@/lib/passwordPolicy";
import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { query, queryOne } from "@/lib/db/connection";
import { getCompanyId } from "@/lib/config";
import { getSessionUser } from "@/lib/auth/session";
import { audited } from "@/lib/auditLog";

/**
 * POST /api/auth/me/password — self-service password change for the
 * currently logged-in customer. Body: { currentPassword, newPassword }.
 * Requires currentPassword to match — same pattern as the admin side's own
 * POST /api/admin/me/password.
 */
async function POSTHandler(request: NextRequest) {
  const user = await getSessionUser(request);
  if (!user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const { currentPassword, newPassword } = await request.json();
  if (typeof currentPassword !== "string" || typeof newPassword !== "string") {
    return NextResponse.json({ error: "currentPassword and newPassword are required" }, { status: 400 });
  }
  // At least 6 characters, letters and numbers (src/lib/passwordPolicy.ts).
  if (!isStrongPassword(newPassword)) {
    return NextResponse.json({ error: WEAK_PASSWORD_ERROR }, { status: 400 });
  }

  const companyId = getCompanyId();
  const row = await queryOne<{ password_hash: string }>(
    `SELECT password_hash FROM users WHERE company_id = ? AND id = ?`,
    [companyId, user.id]
  );
  if (!row) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  const currentValid = await bcrypt.compare(currentPassword, row.password_hash);
  if (!currentValid) {
    return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 });
  }

  const newHash = await bcrypt.hash(newPassword, 12);
  await query(`UPDATE users SET password_hash = ?, must_change_password = FALSE WHERE company_id = ? AND id = ?`, [newHash, companyId, user.id]);

  return NextResponse.json({ success: true });
}

// Every call is written to the audit log (who, role, target, request, outcome).
export const POST = audited({ action: "password_change", entityType: "user" }, POSTHandler);
