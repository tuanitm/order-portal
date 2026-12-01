import path from "path";
import PDFDocument from "pdfkit";
import { SO_COMPANY, SO_PRINTED_BY, fmt2, fmtMoney, fmtTax, type SalesOrderPrintData } from "./data";

/**
 * The Sales Order as a PDF, drawn to the SAP layout "SAL_SO01-Sales Order"
 * (template/SAL_SO01-Sales Order.pdf): A4 landscape, Arial-metric font
 * (Liberation Sans — the standard PDF fonts have no Vietnamese letters;
 * assets/fonts, copied into the Docker image).
 */
const PAGE_W = 841.89;
const PAGE_H = 595.28;
const MARGIN = 28;
const CONTENT_W = PAGE_W - MARGIN * 2;
const FOOTER_Y = PAGE_H - MARGIN - 6;
const BODY_BOTTOM = FOOTER_Y - 14;
const FS = 7; // body font size, as in the SAP print

const FONT = (name: string) => path.join(process.cwd(), "assets", "fonts", name);

// Columns of the SAP table, measured from the template PDF and scaled to the page width.
const HEADS = ["#", "Item No.", "Item Description", "Unit", "Tax", "Quantity", "STD Price", "STD Disc.", "CT Disc.", "PRO Disc.", "Net Price", "Amount"];
const RATIOS = [30, 76, 390, 72, 62, 86, 86, 60, 60, 60, 86, 108];
const ALIGN: ("left" | "center" | "right")[] = ["center", "left", "left", "center", "center", "right", "right", "right", "right", "right", "right", "right"];
const COLS = RATIOS.map((r) => (r / RATIOS.reduce((a, b) => a + b, 0)) * CONTENT_W);
const COL_X = COLS.reduce<number[]>((acc, _w, i) => (acc.push(i === 0 ? MARGIN : acc[i - 1] + COLS[i - 1]), acc), []);

export async function buildSalesOrderPdf(d: SalesOrderPrintData): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", layout: "landscape", margins: { top: MARGIN, bottom: 0, left: MARGIN, right: MARGIN }, bufferPages: true, font: FONT("LiberationSans-Regular.ttf") });
  doc.registerFont("R", FONT("LiberationSans-Regular.ttf"));
  doc.registerFont("B", FONT("LiberationSans-Bold.ttf"));
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const PAD = 3;
  const textH = (text: string, w: number, font = "R", size = FS) => {
    doc.font(font).fontSize(size);
    return doc.heightOfString(text || " ", { width: w - PAD * 2 });
  };
  const cell = (x: number, y: number, w: number, h: number, text: string, o: { font?: string; align?: "left" | "center" | "right"; border?: boolean; justify?: boolean } = {}) => {
    if (o.border !== false) doc.lineWidth(0.5).strokeColor("#000").rect(x, y, w, h).stroke();
    doc.font(o.font || "R").fontSize(FS).fillColor("#000");
    const th = doc.heightOfString(text || " ", { width: w - PAD * 2 });
    doc.text(text, x + PAD, y + Math.max(1.5, (h - th) / 2), { width: w - PAD * 2, align: o.justify ? "justify" : o.align || "left" });
  };
  /** "Label: value" with the value in bold, on one line. */
  const labelled = (x: number, y: number, label: string, value: string, bold = true, width = CONTENT_W) => {
    doc.font("R").fontSize(FS).fillColor("#000").text(label, x, y, { continued: true, width });
    doc.font(bold ? "B" : "R").text(value, { width });
  };

  // ── Letterhead (first page) ──
  let y = MARGIN;
  doc.font("B").fontSize(13).fillColor("#000").text(SO_COMPANY.name, MARGIN, y, { width: CONTENT_W * 0.7 });
  y += 22;
  doc.font("R").fontSize(FS).text(SO_COMPANY.address, MARGIN, y, { width: CONTENT_W * 0.75 });
  doc.font("R").fontSize(FS);
  const noW = doc.widthOfString("No: ") + doc.font("B").widthOfString(d.docNo);
  labelled(PAGE_W - MARGIN - noW - 1, y, "No: ", d.docNo, true, noW + 2);
  y += 13;
  doc.font("R").fontSize(FS).text(SO_COMPANY.taxCode, MARGIN, y, { width: CONTENT_W * 0.5 });
  doc.font("R").fontSize(FS);
  const dateW = doc.widthOfString("Date: ") + doc.font("B").widthOfString(d.date);
  labelled(PAGE_W - MARGIN - dateW - 1, y, "Date: ", d.date, true, dateW + 2);
  y += 18;
  doc.font("B").fontSize(15).text("SALES ORDER", MARGIN, y, { width: CONTENT_W, align: "center" });
  y += 32;

  // ── Customer block ──
  const block: [string, string, boolean][] = [
    ["Customer: ", d.customer, true],
    ["Address: ", d.address, false],
    ["Ship to: ", d.shipTo, true],
    ["Warehouse: ", d.warehouse, true],
  ];
  for (const [label, value, bold] of block) {
    labelled(MARGIN, y, label, value, bold);
    y = Math.max(y + 13, doc.y + 4);
  }
  y += 4;

  // ── Item table ──
  const drawHead = () => {
    const h = 16;
    HEADS.forEach((t, i) => cell(COL_X[i], y, COLS[i], h, t, { font: "B", align: "center" }));
    y += h;
  };
  drawHead();
  d.lines.forEach((l, idx) => {
    const cells = [
      String(idx + 1), l.itemCode, l.description, l.unit, fmtTax(l.taxRate), fmtMoney(l.quantity),
      fmt2(l.stdPrice), fmt2(l.stdDisc), fmt2(l.ctDisc), fmt2(l.proDisc), fmtMoney(l.netPrice), fmtMoney(l.amount),
    ];
    const h = Math.max(14, ...cells.map((c, i) => textH(c, COLS[i]) + 5));
    if (y + h > BODY_BOTTOM) {
      doc.addPage();
      y = MARGIN;
      drawHead();
    }
    cells.forEach((c, i) => cell(COL_X[i], y, COLS[i], h, c, { align: ALIGN[i], justify: i === 2 && textH(c, COLS[i]) > FS + 3 }));
    y += h;
  });

  // ── Remarks + totals ──
  y += 8;
  const remarksW = COL_X[4] - MARGIN - 20;
  const remarksH = d.remarks ? textH(d.remarks, remarksW) : 0;
  const totalsH = 3 * 16;
  if (y + Math.max(totalsH, 20 + remarksH) + 40 > BODY_BOTTOM) { doc.addPage(); y = MARGIN; }
  doc.font("B").fontSize(FS).fillColor("#000").text("Remarks:", MARGIN, y + 4, { width: remarksW });
  if (d.remarks) doc.font("R").fontSize(FS).text(d.remarks, MARGIN, y + 20, { width: remarksW });

  const labelX = COL_X[4];
  const labelW = COLS[4];
  const valueX = COL_X[5];
  const valueW = PAGE_W - MARGIN - valueX;
  const totals: [string, string][] = [["Subtotal:", fmtMoney(d.subtotal)], ["Tax:", fmtMoney(d.tax)], ["Total:", fmtMoney(d.total)]];
  totals.forEach(([label, value], i) => {
    const ty = y + i * 16;
    cell(labelX, ty, labelW, 16, label, { font: "B", align: "right" });
    cell(valueX, ty, valueW, 16, value, { font: "B", align: "right" });
    if (i === 0) cell(valueX, ty, COLS[5], 16, fmtMoney(d.totalQty), { font: "B", align: "right", border: false });
  });
  y += Math.max(totalsH, 20 + remarksH) + 24;

  // ── Signatures ──
  const third = CONTENT_W / 3;
  ["Prepared by", "Checked by", "Approved by"].forEach((t, i) => {
    doc.font("B").fontSize(FS).fillColor("#000").text(t, MARGIN + third * i, y, { width: third, align: "center" });
  });

  // ── Footer on every page ──
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const page = `${i + 1}/${range.count}`;
    doc.font("R").fontSize(FS);
    const pageW = doc.widthOfString(page) + 2;
    doc.text(page, PAGE_W - MARGIN - pageW, FOOTER_Y, { width: pageW, lineBreak: false });
    doc.font("B").fontSize(FS);
    const byW = doc.widthOfString(SO_PRINTED_BY) + 2;
    doc.text(SO_PRINTED_BY, PAGE_W - MARGIN - pageW - 24 - byW, FOOTER_Y, { width: byW, lineBreak: false });
  }

  doc.end();
  return done;
}
