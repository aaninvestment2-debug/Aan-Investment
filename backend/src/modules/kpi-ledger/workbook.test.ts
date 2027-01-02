import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { analyzeSheet } from "./sheet";
import { readLedgerWorkbook } from "./workbook";

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** A Tally-style ledger sheet: preamble, a header with Particulars merged over two columns, then the rows. */
function addLedgerSheet(wb: ExcelJS.Workbook, name: string, period: string, rows: unknown[][]) {
  const ws = wb.addWorksheet(name);
  ws.addRow(["Aan Investment"]);
  ws.addRow(["Ramesh Traders — Loan LN-001"]);
  ws.addRow([period]);
  const header = ws.addRow(["Date", "Particulars", null, "Vch Type", "Vch No.", "Debit", "Credit", "Balance"]);
  ws.mergeCells(header.number, 2, header.number, 3);
  for (const r of rows) {
    const row = ws.addRow(r);
    // A narration line merged across the Particulars columns, as Tally exports it.
    if (r[0] === null && typeof r[1] === "string" && r[1].startsWith("Being")) ws.mergeCells(row.number, 2, row.number, 3);
  }
}

async function twoYearWorkbook(fy2Opening: number): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  addLedgerSheet(wb, "FY 2023-24", "1-Apr-2023 to 31-Mar-2024", [
    [d("2023-04-01"), "Dr", "Bank", "Payment", 1, 100000, null, 100000],
    [null, "Being loan disbursed"],
    [d("2023-04-30"), "Dr", "Interest", "Journal", 2, 1000, null, 101000],
    [d("2023-04-30"), "Cr", "TDS", "Journal", 3, null, 100, 100900],
    [d("2023-05-15"), "Cr", "Bank", "Receipt", 4, null, 50900, 50000],
    [null, null, null, null, null, 101000, 51000, null], // totals
    [null, null, "Closing Balance", null, null, null, 50000, null],
  ]);
  addLedgerSheet(wb, "FY 2024-25", "1-Apr-2024 to 31-Mar-2025", [
    [null, null, "Opening Balance", null, null, fy2Opening, null, null],
    [d("2024-04-10"), "Cr", "Bank", "Receipt", 5, null, 50000, null], // nil balance prints blank
  ]);
  wb.addWorksheet("Notes").addRow(["not a ledger"]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("readLedgerWorkbook", () => {
  it("reads every ledger sheet, skipping sheets without a ledger header", async () => {
    const sheets = await readLedgerWorkbook(await twoYearWorkbook(50000));
    expect(sheets.map((s) => s.name)).toEqual(["FY 2023-24", "FY 2024-25"]);
    expect(sheets.map((s) => s.firstDate)).toEqual(["2023-04-01", "2024-04-10"]);
    expect(sheets[0]!.meta).toContain("LN-001");

    const first = sheets[0]!.rows[0]!;
    expect(first).toMatchObject({ date: "01-Apr-2023", particulars: "Bank", drCr: "Dr", vchType: "Payment", vchNo: "1", debit: "100000" });
    // The merged narration line is read once, not repeated per merged column.
    expect(first.narration).toBe("Being loan disbursed");
  });

  it("several years posted together tie through each opening balance", async () => {
    const sheets = await readLedgerWorkbook(await twoYearWorkbook(50000));
    const analysis = analyzeSheet(sheets.flatMap((s) => s.rows));
    expect(analysis.problems).toEqual([]);
    expect(analysis.closingBalance).toBe(0);
    expect(analysis.firstEntryDate).toBe("2023-04-01");
    expect(analysis.lastEntryDate).toBe("2024-04-10");
    expect(analysis.rows.filter((r) => r.kind !== null)).toHaveLength(5);
  });

  it("a gap between years is refused at the opening balance", async () => {
    const sheets = await readLedgerWorkbook(await twoYearWorkbook(40000));
    const analysis = analyzeSheet(sheets.flatMap((s) => s.rows));
    expect(analysis.problems[0]!.message).toMatch(/opens at 40000.*close at 50000.*missing/);
  });

  it("a later year alone is refused: it opens with a balance outstanding", async () => {
    const sheets = await readLedgerWorkbook(await twoYearWorkbook(50000));
    expect(analyzeSheet(sheets[1]!.rows).problems[0]!.message).toMatch(/opening balance of 50000/);
  });

  it("an old .xls (not a zip) gets a save-as-.xlsx message", async () => {
    await expect(readLedgerWorkbook(Buffer.from("\xD0\xCF\x11\xE0 old xls", "latin1"))).rejects.toThrow(/Save As/);
  });

  it("a workbook with no ledger sheet is refused", async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Notes").addRow(["hello"]);
    await expect(readLedgerWorkbook(Buffer.from(await wb.xlsx.writeBuffer()))).rejects.toThrow(/Date and Particulars/);
  });
});
