/** Shared bits of the Return Request screens. */
export const RR_STATUS: Record<string, { label: string; tone: "success" | "warning" | "error" | "neutral"; hint: string }> = {
  draft: { label: "Draft", tone: "neutral", hint: "Being prepared — can still be changed" },
  submitted: { label: "Submitted", tone: "success", hint: "Added to SAP as a Return Request — locked (change or cancel it in SAP)" },
  cancelled: { label: "Cancelled", tone: "error", hint: "Cancelled" },
};

/** Common return reasons (free text is allowed too). */
export const RR_REASONS = [
  "Hàng lỗi / Damaged",
  "Hết hạn / Expired",
  "Cận date / Near expiry",
  "Giao sai hàng / Wrong item",
  "Giao dư / Over-delivered",
  "Khách đổi ý / Customer changed mind",
  "Khác / Other",
];
