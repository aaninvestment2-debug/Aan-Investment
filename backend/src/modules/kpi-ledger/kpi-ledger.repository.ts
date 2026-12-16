import { and, asc, desc, eq, gte, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { borrowers, db, kpiLedgerRows, ledgerEntries, ledgerImports, loans, users } from "../../db";
import { NotFoundError } from "../../common/errors";
import { getNextVchNo, type LedgerDbOrTx as DbOrTx } from "../ledger/ledger.repository";
import type { AnalyzedRow, SheetAnalysis } from "./sheet";
import type { ImportSheetInput, KpiLedgerRow, LedgerImportSummary } from "./kpi-ledger.types";

function toApiRow(row: typeof kpiLedgerRows.$inferSelect): KpiLedgerRow {
  return {
    id: row.id,
    rowIndex: row.rowIndex,
    importId: row.importId,
    sheetName: row.sheetName,
    date: row.entryDate,
    particulars: row.particulars,
    drCr: row.drCr,
    vchType: row.vchType,
    vchNo: row.vchNo,
    debit: row.debit,
    credit: row.credit,
    balance: row.balance,
  };
}

const notDeleted = (loanId: string) => and(eq(kpiLedgerRows.loanId, loanId), isNull(kpiLedgerRows.deletedAt));

/** The database's own clock, so a row's `locked_at` and its `created_at` can never disagree. */
const dbNow = sql`now()`;

/** Rows per INSERT: ~20 parameters a row keeps a batch near 10k parameters, far under Postgres's 65,535. */
const INSERT_BATCH = 500;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function assertLoanExists(loanId: string): Promise<void> {
  const [row] = await db
    .select({ id: loans.id })
    .from(loans)
    .where(and(eq(loans.id, loanId), isNull(loans.deletedAt)))
    .limit(1);
  if (!row) throw new NotFoundError(`Loan ${loanId} not found.`);
}

const describeEntry = (e: { entryDate: string; vchType: string; source: string }) => {
  const what = { PAYMENT: "disbursement", RECEIPT: "receipt", JOURNAL_INTEREST: "interest entry", JOURNAL_TDS: "TDS entry" }[e.vchType] ?? "entry";
  const by = { MANUAL: "recorded by hand", SYSTEM: "posted by the ledger", IMPORT: "from an earlier import" }[e.source] ?? "";
  return `A ${what} on ${e.entryDate} (${by}).`;
};

/**
 * Entries in THIS BORROWER's ledger a sheet would clash with, described for
 * the user. On a joint loan each borrower keeps their own ledger, so another
 * borrower's entries — even on the same dates — never clash. A sheet can go in
 * only where the borrower's ledger holds nothing of its own:
 *
 *   - nothing at all dated within the sheet's first and last dates;
 *   - nothing before it except earlier imported history (a manual or system
 *     entry before the sheet would sit in the middle of the history);
 *   - no month-end interest the ledger posted itself for a month the sheet
 *     already charges interest for.
 */
export async function findConflicts(loanId: string, borrowerId: string, analysis: SheetAnalysis): Promise<string[]> {
  if (!analysis.firstEntryDate || !analysis.lastEntryDate) return [];

  const clauses: SQL[] = [
    and(gte(ledgerEntries.entryDate, analysis.firstEntryDate), lte(ledgerEntries.entryDate, analysis.lastEntryDate))!,
    and(lt(ledgerEntries.entryDate, analysis.firstEntryDate), ne(ledgerEntries.source, "IMPORT"))!,
  ];
  if (analysis.lastInterestMonth) {
    clauses.push(
      and(
        eq(ledgerEntries.source, "SYSTEM"),
        eq(ledgerEntries.vchType, "JOURNAL_INTEREST"),
        lte(ledgerEntries.accrualMonth, analysis.lastInterestMonth),
      )!,
    );
  }

  const rows = await db
    .select({ entryDate: ledgerEntries.entryDate, vchType: ledgerEntries.vchType, source: ledgerEntries.source })
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.loanId, loanId), eq(ledgerEntries.borrowerId, borrowerId), or(...clauses)))
    .orderBy(asc(ledgerEntries.entryDate))
    .limit(10);

  return rows.map(describeEntry);
}

/** A date range as it reads in a message about an import. */
const describeRange = (from: string, to: string) => (from === to ? from : `${from} to ${to}`);

/**
 * Imports already posted to this loan that the sheet would duplicate,
 * described for the user. Posting needs this empty.
 *
 * Every row an import posts is locked, so nothing an import has already
 * posted can be overwritten or quietly replaced — a second upload of the same
 * history is refused outright rather than landing a second copy of it:
 *
 *   - any posted import TO THE SAME BORROWER whose date range overlaps this
 *     sheet's (on a joint loan, the other borrowers' histories cover the same
 *     months as a matter of course);
 *   - any posted import of the same file and sheet name, to anyone, whatever
 *     its dates (the same workbook re-uploaded after a few rows were appended
 *     to it, or the same sheet sent to a second borrower by mistake).
 *
 * This looks at `ledger_imports`, where `findConflicts` looks at the entries.
 * The two are complementary: an import whose entries were somehow removed
 * still blocks a re-upload here, and entries from any other source still
 * block one there.
 */
export async function findDuplicateImports(
  loanId: string,
  borrowerId: string,
  analysis: SheetAnalysis,
  sheet: ImportSheetInput,
): Promise<string[]> {
  if (!analysis.firstEntryDate || !analysis.lastEntryDate) return [];

  const overlaps = and(
    eq(ledgerImports.borrowerId, borrowerId),
    lte(ledgerImports.firstEntryDate, analysis.lastEntryDate),
    gte(ledgerImports.lastEntryDate, analysis.firstEntryDate),
  )!;

  const sameSheet =
    sheet.fileName && sheet.sheetName
      ? and(eq(ledgerImports.fileName, sheet.fileName), eq(ledgerImports.sheetName, sheet.sheetName))!
      : null;

  const rows = await db
    .select({
      fileName: ledgerImports.fileName,
      sheetName: ledgerImports.sheetName,
      rowCount: ledgerImports.rowCount,
      firstEntryDate: ledgerImports.firstEntryDate,
      lastEntryDate: ledgerImports.lastEntryDate,
      importedAt: ledgerImports.createdAt,
      isSameSheet: sameSheet ? sql<boolean>`(${sameSheet})` : sql<boolean>`false`,
    })
    .from(ledgerImports)
    .where(and(eq(ledgerImports.loanId, loanId), sameSheet ? or(overlaps, sameSheet) : overlaps))
    .orderBy(asc(ledgerImports.firstEntryDate))
    .limit(10);

  return rows.map((imp) => {
    const what = imp.isSameSheet
      ? `${imp.sheetName} in ${imp.fileName} has already been imported`
      : `An import${imp.fileName ? ` of ${imp.sheetName} in ${imp.fileName}` : ""} already covers ${describeRange(imp.firstEntryDate, imp.lastEntryDate)}`;
    const when = imp.importedAt ? ` on ${imp.importedAt.toISOString().slice(0, 10)}` : "";
    return `${what}${when} — ${imp.rowCount} rows, which are locked. Remove that import first, or import a sheet that starts after ${imp.lastEntryDate}.`;
  });
}

/**
 * Posts an analysed sheet in one transaction: the import record, the sheet's
 * rows exactly as sent, and one ledger entry per postable row with the sheet's
 * date and amount, in the sheet's order. Our own voucher numbers continue the
 * loan's sequence; the sheet's are kept beside them.
 *
 * Every ledger entry it posts is LOCKED as it is inserted — `locked_at` set by
 * the database's own clock, in the same transaction as the row itself. There
 * is no window in which an imported row exists unlocked, and no second pass
 * that could be interrupted and leave one that way. Returns the import's id
 * and how many entries it locked.
 *
 * Every row goes into ONE borrower's ledger — `borrowerId`, chosen per sheet
 * by the user (and checked to be on the loan by the service). A sheet is one
 * running account with no borrower-wise split in it to read, so it is never
 * divided between borrowers: on a joint loan each borrower's own sheet is
 * their own import.
 *
 * Runs inside the caller's transaction (`insertImports`), so the histories of
 * one upload post together or not at all.
 */
async function insertImport(
  tx: DbOrTx,
  input: {
    loanId: string;
    borrowerId: string;
    sheet: ImportSheetInput;
    analysis: SheetAnalysis;
    importedBy: string;
    /** Runs inside the transaction — see kpi-ledger.service.ts. */
    onPosted?: (posted: { importId: string; lockedEntryCount: number }, tx: DbOrTx) => Promise<void>;
  },
): Promise<{ importId: string; lockedEntryCount: number }> {
  const { loanId, borrowerId, sheet, analysis } = input;
  {
    const [created] = await tx
      .insert(ledgerImports)
      .values({
        loanId,
        borrowerId,
        fileName: sheet.fileName ?? null,
        sheetName: sheet.sheetName ?? null,
        meta: sheet.meta ?? null,
        storagePath: sheet.storagePath ?? null,
        rowCount: analysis.rows.length,
        firstEntryDate: analysis.firstEntryDate!,
        lastEntryDate: analysis.lastEntryDate!,
        lastInterestMonth: analysis.lastInterestMonth,
        closingBalance: analysis.closingBalance.toFixed(2),
        importedBy: input.importedBy,
      })
      .returning({ id: ledgerImports.id });
    const importId = created!.id;

    // The raw rows, every one exactly as the sheet showed it.
    const [maxRow] = await tx
      .select({ maxIndex: sql<number | null>`max(${kpiLedgerRows.rowIndex})` })
      .from(kpiLedgerRows)
      .where(eq(kpiLedgerRows.loanId, loanId));
    let rowIndex = (maxRow?.maxIndex ?? -1) + 1;

    // Batched: one round trip per INSERT_BATCH rows instead of per row (a big
    // sheet row-by-row outlasts the gateway timeout), and each statement stays
    // well under Postgres's 65,535 bound-parameter limit.
    const rawRows = sheet.rows.map((r) => ({
      loanId,
      importId,
      rowIndex: rowIndex++,
      sheetName: r.sheetName ?? sheet.sheetName ?? null,
      entryDate: r.date,
      particulars: [r.particulars, r.narration].filter(Boolean).join(" — "),
      drCr: r.drCr ?? null,
      vchType: r.vchType,
      vchNo: r.vchNo,
      debit: r.debit,
      credit: r.credit,
      balance: r.balance,
      sourceFileName: sheet.fileName ?? null,
      sourceMeta: sheet.meta ?? null,
      importedBy: input.importedBy,
    }));
    for (const batch of chunks(rawRows, INSERT_BATCH)) await tx.insert(kpiLedgerRows).values(batch);

    // The ledger entries, in sheet order. Rows of a multi-row INSERT take their
    // sequence_no in VALUES order, so the insert order is still the same-day order.
    let vchNo = Number(await getNextVchNo(loanId, tx));
    const postable = analysis.rows.filter((r): r is AnalyzedRow & { kind: NonNullable<AnalyzedRow["kind"]> } => r.kind !== null);
    const entries = postable.map((r) => {
      const isDebit = r.kind === "PAYMENT" || r.kind === "JOURNAL_INTEREST";
      const isJournal = r.kind === "JOURNAL_INTEREST" || r.kind === "JOURNAL_TDS";
      return {
        loanId,
        borrowerId,
        entryDate: r.entryDate!,
        narration: r.narration,
        vchType: r.kind,
        vchNo: String(vchNo++),
        debit: isDebit ? r.amount!.toFixed(2) : null,
        credit: isDebit ? null : r.amount!.toFixed(2),
        accrualMonth: isJournal ? `${r.entryDate!.slice(0, 7)}-01` : null,
        isSystemGenerated: false,
        source: "IMPORT" as const,
        importId,
        sourceVchType: r.sourceVchType,
        sourceVchNo: r.sourceVchNo,
        // Imported, therefore locked — in the same statement that posts it.
        lockedAt: dbNow,
      };
    });
    for (const batch of chunks(entries, INSERT_BATCH)) await tx.insert(ledgerEntries).values(batch);

    const posted = { importId, lockedEntryCount: postable.length };
    // The audit row goes in here, so a committed import is always a recorded one.
    await input.onPosted?.(posted, tx);

    return posted;
  }
}

/**
 * Posts one upload's histories — one per borrower — in ONE transaction: a
 * joint loan's import never lands half done. Each is posted, locked and
 * audited exactly as `insertImport` describes.
 */
export async function insertImports(
  items: Array<Parameters<typeof insertImport>[1]>,
): Promise<Array<{ importId: string; lockedEntryCount: number; borrowerId: string }>> {
  return db.transaction(async (tx) => {
    const out: Array<{ importId: string; lockedEntryCount: number; borrowerId: string }> = [];
    for (const item of items) out.push({ ...(await insertImport(tx, item)), borrowerId: item.borrowerId });
    return out;
  });
}

export async function listImports(loanId: string): Promise<LedgerImportSummary[]> {
  const rows = await db
    .select({
      id: ledgerImports.id,
      borrowerId: ledgerImports.borrowerId,
      borrowerName: borrowers.name,
      fileName: ledgerImports.fileName,
      sheetName: ledgerImports.sheetName,
      meta: ledgerImports.meta,
      rowCount: ledgerImports.rowCount,
      firstEntryDate: ledgerImports.firstEntryDate,
      lastEntryDate: ledgerImports.lastEntryDate,
      lastInterestMonth: ledgerImports.lastInterestMonth,
      closingBalance: ledgerImports.closingBalance,
      importedByName: sql<string | null>`case when ${users.id} is null then null else trim(concat(${users.firstName}, ' ', coalesce(${users.lastName}, ''))) end`,
      importedAt: ledgerImports.createdAt,
      hasFile: sql<boolean>`${ledgerImports.storagePath} is not null`,
    })
    .from(ledgerImports)
    .leftJoin(users, eq(ledgerImports.importedBy, users.id))
    .leftJoin(borrowers, eq(ledgerImports.borrowerId, borrowers.id))
    .where(eq(ledgerImports.loanId, loanId))
    .orderBy(desc(ledgerImports.firstEntryDate));
  return rows;
}

/** Where an import's original workbook is kept, with the name it was uploaded as. 404 when the import or its file is missing. */
export async function findImportFile(loanId: string, importId: string): Promise<{ storagePath: string; fileName: string | null }> {
  const [row] = await db
    .select({ storagePath: ledgerImports.storagePath, fileName: ledgerImports.fileName })
    .from(ledgerImports)
    .where(and(eq(ledgerImports.id, importId), eq(ledgerImports.loanId, loanId)))
    .limit(1);
  if (!row) throw new NotFoundError(`Import ${importId} not found for loan ${loanId}.`);
  if (!row.storagePath) throw new NotFoundError("This import was posted before original files were kept, so there is no file to download.");
  return { storagePath: row.storagePath, fileName: row.fileName };
}

/**
 * Removes an import and — by cascade — every ledger entry and raw row it
 * posted. This is the one path that takes locked entries out of a ledger:
 * they go as a whole import, never one row at a time.
 *
 * `onDeleted` runs inside the same transaction (the audit row — see
 * kpi-ledger.service.ts), so the removal and its trail entry commit together.
 */
export async function deleteImport(
  loanId: string,
  importId: string,
  onDeleted?: (removed: typeof ledgerImports.$inferSelect, tx: DbOrTx) => Promise<void>,
): Promise<typeof ledgerImports.$inferSelect> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .delete(ledgerImports)
      .where(and(eq(ledgerImports.id, importId), eq(ledgerImports.loanId, loanId)))
      .returning();
    if (!row) throw new NotFoundError(`Import ${importId} not found for loan ${loanId}.`);

    await onDeleted?.(row, tx);
    return row;
  });
}

/** Page through one loan's imported rows in sheet order. */
export async function listPaginated(
  loanId: string,
  page: number,
  limit: number,
): Promise<{ rows: KpiLedgerRow[]; total: number }> {
  const rows = await db
    .select()
    .from(kpiLedgerRows)
    .where(notDeleted(loanId))
    .orderBy(asc(kpiLedgerRows.rowIndex))
    .limit(limit)
    .offset((page - 1) * limit);

  const [countRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(kpiLedgerRows)
    .where(notDeleted(loanId));

  return { rows: rows.map(toApiRow), total: countRow?.total ?? 0 };
}
