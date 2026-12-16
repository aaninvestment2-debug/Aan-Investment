import ExcelJS from "exceljs";
import { BadRequestError } from "../../common/errors";
import { parseSheetDate, type SheetRowInput } from "./sheet";

/**
 * Reads a client's ledger workbook as exported from their accounting software
 * (the Tally "Ledger Account" layout): a few preamble lines (company, the
 * account and its loan number, the period), a header row, then one row per
 * voucher, each optionally followed by narration lines.
 *
 * Read on the SERVER, from the very file that is kept as the import's backup,
 * so the rows posted and the file anyone downloads later are the same thing.
 * Columns are found by their header names, not their position. Cells are kept
 * as the text the sheet shows — sheet.ts decides what each row means.
 */

export interface ParsedSheet {
  name: string;
  /** Everything above the header row — company, account, loan number, period — lines joined with " / ". */
  meta: string | null;
  /** The first readable date in the sheet (YYYY-MM-DD) — used to put several sheets in date order. */
  firstDate: string | null;
  rows: SheetRowInput[];
}

type Column = "date" | "particulars" | "vchType" | "vchNo" | "debit" | "credit" | "balance";

const HEADERS: Record<string, Column> = {
  date: "date",
  particulars: "particulars",
  "vch type": "vchType",
  "voucher type": "vchType",
  "vch no.": "vchNo",
  "vch no": "vchNo",
  "voucher no.": "vchNo",
  "voucher no": "vchNo",
  debit: "debit",
  credit: "credit",
  balance: "balance",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A cell as the sheet shows it, trimmed; empty is null. Dates as DD-Mon-YYYY (Excel dates are UTC midnights). */
function cellText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${String(value.getUTCDate()).padStart(2, "0")}-${MONTHS[value.getUTCMonth()]}-${value.getUTCFullYear()}`;
  }
  const text = String(value).trim();
  return text === "" ? null : text;
}

/** An exceljs cell's displayed value: formula results, rich text and links unwrapped; merged-over cells empty. */
function cellValue(cell: ExcelJS.Cell): unknown {
  // A merged range shows its value once — only the top-left cell holds it.
  if (cell.isMerged && cell.master.address !== cell.address) return null;
  const v = cell.value as unknown;
  if (v === null || v === undefined || v instanceof Date || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if ("error" in o) return null;
  if ("result" in o) return o.result instanceof Date || typeof o.result !== "object" ? o.result : null;
  if (Array.isArray(o.richText)) return (o.richText as Array<{ text?: string }>).map((t) => t.text ?? "").join("");
  if ("text" in o) return o.text;
  return null;
}

const isDrCr = (text: string | null) => text !== null && /^(dr|cr)$/i.test(text);

/** One sheet's grid of cells, read as a ledger. Null when it has no Date + Particulars header row. */
export function parseSheet(name: string, grid: unknown[][]): ParsedSheet | null {
  const headerIndex = grid.findIndex((row) => {
    const cells = row.map((c) => String(c ?? "").trim().toLowerCase());
    return cells.includes("date") && cells.includes("particulars");
  });
  if (headerIndex === -1) return null;

  const meta =
    grid
      .slice(0, headerIndex)
      .map((r) => r.map(cellText).filter((c): c is string => c !== null).join(" | "))
      .filter((line) => line !== "")
      .join("  /  ") || null;

  const header = grid[headerIndex]!.map((c) => String(c ?? "").trim().toLowerCase());
  const col: Partial<Record<Column, number>> = {};
  header.forEach((cell, i) => {
    const key = HEADERS[cell];
    if (key && col[key] === undefined) col[key] = i;
  });

  // Particulars is often a merged heading over several columns (the Dr/Cr
  // marker, the account, spare columns): read every column from it up to the
  // next named column.
  const particularsStart = col.particulars ?? 1;
  const nextNamed = Object.values(col)
    .filter((i): i is number => i !== undefined && i > particularsStart)
    .sort((a, b) => a - b)[0];
  const particularsEnd = nextNamed ?? particularsStart + 1;

  const get = (row: unknown[], key: Column) => (col[key] !== undefined ? cellText(row[col[key]!]) : null);

  const rows: SheetRowInput[] = [];
  for (let i = headerIndex + 1; i < grid.length; i++) {
    const row = grid[i] ?? [];
    if (row.every((c) => cellText(c) === null)) continue;

    const parts = row.slice(particularsStart, particularsEnd).map(cellText).filter((c): c is string => c !== null);
    const drCr = parts.find(isDrCr) ?? null;
    const words = parts.filter((p) => !isDrCr(p)).join(" ");

    const date = get(row, "date");
    const vchType = get(row, "vchType");
    const vchNo = get(row, "vchNo");
    const debit = get(row, "debit");
    const credit = get(row, "credit");
    const balance = get(row, "balance");

    const isVoucher = date !== null || vchType !== null || vchNo !== null;
    const hasAmounts = debit !== null || credit !== null || balance !== null;

    if (isVoucher || hasAmounts) {
      // A voucher row — or a dateless line carrying amounts (an opening
      // balance, the sheet's totals), kept so nothing is silently dropped.
      rows.push({ date, particulars: words, narration: null, drCr, vchType, vchNo, debit, credit, balance });
    } else if (words && rows.length > 0) {
      // A narration line under the voucher above it.
      const last = rows[rows.length - 1]!;
      last.narration = last.narration ? `${last.narration} ${words}` : words;
    }
  }

  const firstDate = rows.map((r) => parseSheetDate(r.date)).find((d) => d !== null) ?? null;
  return { name, meta, firstDate, rows };
}

/** True when the bytes are a zip container — every .xlsx is; an old binary .xls is not. */
const isZip = (buffer: Buffer) => buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;

/**
 * Every sheet in the workbook that has a ledger header row and at least one
 * row. Throws a 400 the user can act on when the file is not a readable .xlsx
 * or no sheet in it looks like a ledger.
 */
export async function readLedgerWorkbook(buffer: Buffer): Promise<ParsedSheet[]> {
  if (!isZip(buffer)) {
    throw new BadRequestError(
      "This is not an .xlsx file. If it is an older .xls file, open it in Excel, choose File → Save As → Excel Workbook (.xlsx), and upload that.",
    );
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new BadRequestError("This Excel file could not be read. Open it in Excel, save it again as .xlsx, and upload that.");
  }

  const sheets: ParsedSheet[] = [];
  workbook.eachSheet((ws) => {
    const grid: unknown[][] = [];
    for (let r = 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const cells: unknown[] = [];
      for (let c = 1; c <= ws.columnCount; c++) cells.push(cellValue(row.getCell(c)));
      grid.push(cells);
    }
    const parsed = parseSheet(ws.name, grid);
    if (parsed && parsed.rows.length > 0) sheets.push(parsed);
  });

  if (sheets.length === 0) {
    throw new BadRequestError("No sheet in this file has a header row with Date and Particulars columns.");
  }
  return sheets;
}
