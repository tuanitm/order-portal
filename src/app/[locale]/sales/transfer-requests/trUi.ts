/** Shared bits of the Transfer Request screens. */
export const TR_STATUS: Record<string, { label: string; tone: "success" | "warning" | "error" | "neutral"; hint: string }> = {
  draft: { label: "Draft", tone: "neutral", hint: "Being prepared — can still be changed" },
  submitted: { label: "Submitted", tone: "success", hint: "Added to SAP as an Inventory Transfer Request — locked (change or cancel it in SAP)" },
  cancelled: { label: "Cancelled", tone: "error", hint: "Cancelled" },
};
