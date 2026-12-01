import { queryHana, getHanaSchema } from "@/lib/hana/client";

/**
 * Sales Order header fields the SAP B1 client fills by Formatted Search
 * (FMS, queries "F17.*" on the Sales Order) and Service Layer therefore
 * leaves empty on a portal push. Same rules as those queries:
 *
 *  - U_FatherCard      F17.15  IFNULL(OCRD.FatherCard, CardCode)
 *  - U_CusCLDev        F17.16  DocTotal + father's Balance − father's CreditLine, when > 0 (else 0)
 *  - U_CusOverDueDebt  F17.18  father's journal lines due before the SO date, still open
 *  - U_CusOverDueDays  F17.17  0 without overdue debt, else SAP's "uf_FMS_GetOverdueDay"
 *                              (left out when the portal's HANA user may not run it)
 *  - SlpCode + U_CusSEL01..04  F17.10–F17.13: the Sales Employee's OSLP.U_SEL01..04.
 *    Each Sales Supervisor (U_SEL04) has exactly one Sales Employee in OSLP, so the
 *    portal's chosen supervisor gives the Sales Employee; without one, the BP's own
 *    Sales Employee (OCRD.SlpCode) is used, as SAP does.
 *
 * Never throws: on any failure the fields are left out (the push goes on).
 */
export async function getSoCustomerFields(input: {
  cardCode: string;
  /** SO date (DocDate), YYYY-MM-DD. */
  docDate: string;
  /** The SO's DocTotal (after discounts, incl. VAT) — estimated by the caller. */
  docTotal: number;
  /** Sales Supervisor chosen on the order (@MDM_CD_SEL04 code), if any. */
  supervisorCode: string | null;
}): Promise<Record<string, string | number>> {
  const S = `"${getHanaSchema()}"`;
  const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(input.docDate) ? input.docDate : new Date().toISOString().slice(0, 10);
  const out: Record<string, string | number> = {};
  try {
    const [bp] = await queryHana<{ FatherCard: string | null; SlpCode: number | null }>(
      `SELECT "FatherCard", "SlpCode" FROM ${S}."OCRD" WHERE "CardCode" = ${lit(input.cardCode)}`
    );
    if (!bp) return out;

    // ── Father card, credit-limit deviation, overdue debt ──
    const father = bp.FatherCard ?? input.cardCode; // '' stays '' — SAP then stores nothing
    if (father) out.U_FatherCard = father;
    const [fb] = father
      ? await queryHana<{ Balance: string | null; CreditLine: string | null }>(
          `SELECT "Balance", "CreditLine" FROM ${S}."OCRD" WHERE "CardCode" = ${lit(father)}`
        )
      : [];
    const deviation = Math.round(input.docTotal + Number(fb?.Balance ?? 0) - Number(fb?.CreditLine ?? 0));
    out.U_CusCLDev = deviation > 0 ? deviation : 0;

    if (father) {
      const [d] = await queryHana<{ debt: string | null }>(
        `SELECT SUM(CASE WHEN J."DueDate" < ${lit(date)} AND J."RefDate" <= ${lit(date)} THEN J."BalDueDeb" - J."BalDueCred" ELSE 0 END) AS "debt"
           FROM ${S}."JDT1" J WHERE J."ShortName" = ${lit(father)}`
      );
      const debt = Math.round(Number(d?.debt ?? 0));
      out.U_CusOverDueDebt = debt > 0 ? debt : 0;
      if (debt <= 0) out.U_CusOverDueDays = 0;
      else {
        const days = await queryHana<{ days: number | null }>(
          `SELECT ${S}."uf_FMS_GetOverdueDay"(${lit(father)}, ${lit(date)}) AS "days" FROM DUMMY`
        ).catch(() => null); // needs EXECUTE on the function for the portal's HANA user
        if (days && days[0]) out.U_CusOverDueDays = Number(days[0].days ?? 0);
      }
    }

    // ── Sales Employee and its sales hierarchy ──
    const slpWhere = input.supervisorCode
      ? `"U_SEL04" = ${lit(input.supervisorCode)} AND "Active" = 'Y' ORDER BY CASE WHEN "U_EmpCode" = ${lit(input.supervisorCode)} THEN 0 ELSE 1 END, "SlpCode"`
      : bp.SlpCode != null && bp.SlpCode !== -1 ? `"SlpCode" = ${Number(bp.SlpCode)}` : null;
    if (slpWhere) {
      const [slp] = await queryHana<{ SlpCode: number; U_SEL01: string | null; U_SEL02: string | null; U_SEL03: string | null; U_SEL04: string | null }>(
        `SELECT TOP 1 "SlpCode", "U_SEL01", "U_SEL02", "U_SEL03", "U_SEL04" FROM ${S}."OSLP" WHERE ${slpWhere}`
      );
      if (slp) {
        out.SlpCode = Number(slp.SlpCode);
        if (slp.U_SEL01) out.U_CusSEL01 = slp.U_SEL01;
        if (slp.U_SEL02) out.U_CusSEL02 = slp.U_SEL02;
        if (slp.U_SEL03) out.U_CusSEL03 = slp.U_SEL03;
        if (slp.U_SEL04) out.U_CusSEL04 = slp.U_SEL04;
      }
    }
  } catch (e) {
    console.warn("[SAP] SO customer fields (FMS) skipped:", e instanceof Error ? e.message : e);
  }
  return out;
}
