/**
 * One stored row of a loan's imported history — every value the raw text the
 * sheet showed. Read-only: the record of what was imported.
 */
export interface KpiLedgerRow {
  id: string;
  rowIndex: number;
  importId: string | null;
  sheetName: string | null;
  date: string | null;
  particulars: string;
  drCr: string | null;
  vchType: string | null;
  vchNo: string | null;
  debit: string | null;
  credit: string | null;
  balance: string | null;
}

export interface PaginatedKpiLedger {
  rows: KpiLedgerRow[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export type ImportedKind = "PAYMENT" | "RECEIPT" | "JOURNAL_INTEREST" | "JOURNAL_TDS";

/** One sheet row as the server read it: what it becomes and whether it ties to the sheet's balance. */
export interface AnalyzedRow {
  index: number;
  entryDate: string | null;
  kind: ImportedKind | null;
  amount: number | null;
  narration: string;
  sourceVchType: string | null;
  sourceVchNo: string | null;
  sheetBalance: number | null;
  computedBalance: number;
  ties: boolean;
  problem: string | null;
}

/** What posting a sheet would do, and everything that stops it. */
export interface ImportPreview {
  /** The borrower whose ledger this history goes into. */
  borrowerId: string;
  rows: AnalyzedRow[];
  problems: Array<{ index: number; message: string }>;
  conflicts: string[];
  /**
   * Imports already posted to this loan that this sheet would duplicate, each
   * a whole sentence. Their entries are locked, so a re-upload is refused
   * rather than overwriting them.
   */
  duplicates: string[];
  canPost: boolean;
  firstEntryDate: string | null;
  lastEntryDate: string | null;
  lastInterestMonth: string | null;
  closingBalance: number;
  totals: { disbursed: number; received: number; interest: number; tds: number };
}

/** One posted import. */
export interface LedgerImportSummary {
  id: string;
  borrowerId: string;
  borrowerName: string | null;
  fileName: string | null;
  sheetName: string | null;
  meta: string | null;
  rowCount: number;
  firstEntryDate: string;
  lastEntryDate: string;
  lastInterestMonth: string | null;
  closingBalance: string;
  importedByName: string | null;
  importedAt: string | null;
  /** True when the original workbook was kept and can be downloaded. */
  hasFile: boolean;
}

/** One sheet row, every cell as the sheet shows it. */
export interface SheetRow {
  date: string | null;
  particulars: string;
  narration?: string | null;
  drCr?: string | null;
  vchType: string | null;
  vchNo: string | null;
  debit: string | null;
  credit: string | null;
  balance: string | null;
  /** The sheet the row came from, when several are posted together. */
  sheetName?: string | null;
}

/** One ledger sheet of an uploaded workbook, as the server read it. */
export interface ParsedSheet {
  name: string;
  meta: string | null;
  /** First readable date in the sheet (YYYY-MM-DD), for putting sheets in date order. */
  firstDate: string | null;
  rows: SheetRow[];
}

/** An uploaded workbook: its ledger sheets, and where the original is kept. */
export interface UploadedWorkbook {
  fileName: string;
  storagePath: string;
  sheets: ParsedSheet[];
}

/** One borrower's history: their sheet — or several years of it, in date order — as sent to preview or post. */
export interface ImportSheetPayload {
  fileName: string;
  sheetName: string;
  meta: string | null;
  storagePath: string;
  rows: SheetRow[];
  /** Whose ledger it goes into. */
  borrowerId: string;
}

/** What posting an upload did — one import per borrower. */
export interface PostedImports {
  imports: Array<{ importId: string; borrowerId: string; lockedEntryCount: number }>;
  lockedEntryCount: number;
  loanStatus: string | null;
}

/** An employee's post/remove waits for an admin; an admin's applies at once. */
export interface PendingChangeRequest {
  id: string;
}
