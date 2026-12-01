import ExcelJS from "exceljs";
import { SO_COMPANY, SO_PRINTED_BY, type SalesOrderPrintData } from "./data";

/**
 * The Sales Order as an Excel workbook in the SAP layout "SAL_SO01-Sales Order"
 * (template/SAL_SO01-Sales Order.xlsx is SAP's Crystal export of it — a
 * non-standard file that can't be filled in, so the same layout is built here:
 * letterhead, customer block, the 12-column item table, remarks, totals and
 * signatures; A4 landscape, Arial 8). Amounts are real numbers, not text.
 */
const FONT = "Arial";
const SIZE = 8;
const LAST_COL = 12; // A..L
const WIDTHS = [4, 11, 50, 9, 6, 9, 11, 8, 8, 8, 11, 13];
const HEADS = ["#", "Item No.", "Item Description", "Unit", "Tax", "Quantity", "STD Price", "STD Disc.", "CT Disc.", "PRO Disc.", "Net Price", "Amount"];

const thin: Partial<ExcelJS.Border> = { style: "thin", color: { argb: "FF000000" } };
const BOX: Partial<ExcelJS.Borders> = { top: thin, left: thin, bottom: thin, right: thin };

export async function buildSalesOrderXlsx(d: SalesOrderPrintData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "IMV Order Portal";
  const ws = wb.addWorksheet("Sales Order", {
    views: [{ showGridLines: false }],
    pageSetup: {
      paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      margins: { left: 0.25, right: 0.4, top: 0.3, bottom: 0.4, header: 0.1, footer: 0.2 },
    },
    headerFooter: { oddFooter: `&R&8&B${SO_PRINTED_BY}&B     &P/&N` },
  });
  ws.columns = WIDTHS.map((width) => ({ width }));
  const font = (bold = false, size = SIZE): Partial<ExcelJS.Font> => ({ name: FONT, size, bold });
  const rich = (label: string, value: string, bold = true): ExcelJS.CellRichTextValue => ({
    richText: [{ text: label, font: font() }, { text: value, font: font(bold) }],
  });
  const merge = (r: number, c1: number, c2: number) => { if (c2 > c1) ws.mergeCells(r, c1, r, c2); };
  /** Row height for wrapped text in a column `width` characters wide. */
  const wrapHeight = (text: string, width: number, base = 12) =>
    Math.max(base, Math.ceil((text || " ").length / Math.max(1, width * 1.15)) * 11 + 2);

  let r = 1;
  // ── Letterhead ──
  ws.getCell(r, 1).value = SO_COMPANY.name;
  ws.getCell(r, 1).font = font(true, 14);
  merge(r, 1, 9);
  ws.getRow(r).height = 22;
  r++;
  ws.getCell(r, 1).value = SO_COMPANY.address;
  ws.getCell(r, 1).font = font();
  merge(r, 1, 9);
  ws.getCell(r, 10).value = rich("No: ", d.docNo);
  ws.getCell(r, 10).alignment = { horizontal: "right" };
  merge(r, 10, LAST_COL);
  r++;
  ws.getCell(r, 1).value = SO_COMPANY.taxCode;
  ws.getCell(r, 1).font = font();
  merge(r, 1, 9);
  ws.getCell(r, 10).value = rich("Date: ", d.date);
  ws.getCell(r, 10).alignment = { horizontal: "right" };
  merge(r, 10, LAST_COL);
  r += 2;
  ws.getCell(r, 1).value = "SALES ORDER";
  ws.getCell(r, 1).font = font(true, 16);
  ws.getCell(r, 1).alignment = { horizontal: "center", vertical: "middle" };
  merge(r, 1, LAST_COL);
  ws.getRow(r).height = 26;
  r += 2;

  // ── Customer block ──
  const block: [string, string, boolean][] = [
    ["Customer: ", d.customer, true],
    ["Address: ", d.address, false],
    ["Ship to: ", d.shipTo, true],
    ["Warehouse: ", d.warehouse, true],
  ];
  for (const [label, value, bold] of block) {
    ws.getCell(r, 1).value = rich(label, value, bold);
    ws.getCell(r, 1).alignment = { vertical: "middle", wrapText: true };
    merge(r, 1, LAST_COL);
    ws.getRow(r).height = wrapHeight(label + value, WIDTHS.reduce((a, b) => a + b, 0), 14);
    r++;
  }
  r++;

  // ── Item table ──
  const headRow = r;
  HEADS.forEach((h, i) => {
    const c = ws.getCell(r, i + 1);
    c.value = h;
    c.font = font(true);
    c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    c.border = BOX;
  });
  ws.getRow(r).height = 16;
  r++;
  d.lines.forEach((l, idx) => {
    const values: (string | number | null)[] = [
      idx + 1, l.itemCode, l.description, l.unit, l.taxRate == null ? null : l.taxRate / 100, l.quantity,
      l.stdPrice, l.stdDisc, l.ctDisc, l.proDisc, l.netPrice, l.amount,
    ];
    const fmts = [null, null, null, null, "0%", "#,##0", "#,##0.00", "0.00", "0.00", "0.00", "#,##0", "#,##0"];
    const align: ExcelJS.Alignment["horizontal"][] = ["center", "left", "left", "center", "center", "right", "right", "right", "right", "right", "right", "right"];
    values.forEach((v, i) => {
      const c = ws.getCell(r, i + 1);
      c.value = v;
      c.font = font();
      c.border = BOX;
      c.alignment = { horizontal: align[i], vertical: "middle", wrapText: i === 2 };
      if (fmts[i]) c.numFmt = fmts[i]!;
    });
    ws.getRow(r).height = wrapHeight(l.description, WIDTHS[2], 14);
    r++;
  });
  // The table header repeats on every printed page.
  ws.pageSetup.printTitlesRow = `${headRow}:${headRow}`;
  r++;

  // ── Remarks (left) + totals (right) ──
  const totalsRow = r;
  ws.getCell(r, 1).value = "Remarks:";
  ws.getCell(r, 1).font = font(true);
  merge(r, 1, 3);
  if (d.remarks) {
    const c = ws.getCell(r + 1, 1);
    c.value = d.remarks;
    c.font = font();
    c.alignment = { vertical: "top", wrapText: true };
    ws.mergeCells(r + 1, 1, r + 2, 3);
  }
  const totals: [string, number][] = [["Subtotal:", d.subtotal], ["Tax:", d.tax], ["Total:", d.total]];
  totals.forEach(([label, value], i) => {
    const row = totalsRow + i;
    const lc = ws.getCell(row, 5);
    lc.value = label;
    lc.font = font(true);
    lc.alignment = { horizontal: "right", vertical: "middle" };
    lc.border = BOX;
    if (i === 0) {
      const q = ws.getCell(row, 6);
      q.value = d.totalQty;
      q.numFmt = "#,##0";
      q.font = font(true);
      q.alignment = { horizontal: "right", vertical: "middle" };
      q.border = { top: thin, bottom: thin, left: thin };
    }
    const vc = ws.getCell(row, i === 0 ? 7 : 6);
    vc.value = value;
    vc.numFmt = "#,##0";
    vc.font = font(true);
    vc.alignment = { horizontal: "right", vertical: "middle" };
    vc.border = i === 0 ? { top: thin, bottom: thin, right: thin } : BOX;
    merge(row, i === 0 ? 7 : 6, LAST_COL);
    ws.getRow(row).height = 15;
  });
  if (d.remarks) ws.getRow(totalsRow + 1).height = Math.max(15, wrapHeight(d.remarks, WIDTHS[0] + WIDTHS[1] + WIDTHS[2]) / 2);
  r = totalsRow + 5;

  // ── Signatures ──
  const sig: [string, number, number][] = [["Prepared by", 1, 3], ["Checked by", 4, 8], ["Approved by", 9, LAST_COL]];
  for (const [t, c1, c2] of sig) {
    const c = ws.getCell(r, c1);
    c.value = t;
    c.font = font(true);
    c.alignment = { horizontal: "center" };
    merge(r, c1, c2);
  }
  ws.pageSetup.printArea = `A1:L${r + 6}`;

  return Buffer.from(await wb.xlsx.writeBuffer());
}
