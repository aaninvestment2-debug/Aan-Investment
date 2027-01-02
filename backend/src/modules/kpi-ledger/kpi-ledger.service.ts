import { randomUUID } from "node:crypto";
import { BadRequestError, NotFoundError } from "../../common/errors";
import { findAllBorrowerIds } from "../loan-borrower/loan-borrower.repository";
import { createSignedUrl, uploadObject } from "../document-vault/utils/storage.util";
import { readLedgerWorkbook, type ParsedSheet } from "./workbook";
import { AUDIT_ENTITY } from "../audit/audit.constants";
import { recordAudit } from "../audit/audit.service";
import type { AuditActor } from "../audit/audit.types";
import { recomputeMonthsFrom } from "../ledger/ledger.service";
import { allocateLedger } from "../ledger/allocation";
import { getEntriesForLoan } from "../ledger/ledger.repository";
import { syncLoanStatusWithLedger } from "../ledger/loanStatus";
import type { RequestActor } from "../../common/http/actor";
import { registerApplier, submitChangeRequest } from "../change-request/change-request.service";
import { CHANGE_REQUEST_ENTITY } from "../change-request/change-request.constants";
import {
  assertLoanExists,
  deleteImport,
  findConflicts,
  findDuplicateImports,
  findImportFile,
  insertImports,
  listImports,
  listPaginated,
} from "./kpi-ledger.repository";
import { analyzeSheet } from "./sheet";
import type {
  ImportPreview,
  ImportSheetInput,
  LedgerImportSummary,
  PaginatedKpiLedgerRows,
} from "./kpi-ledger.types";

/** Where a loan's uploaded workbooks are kept in private storage. */
const storagePrefix = (loanId: string) => `ledger-imports/${loanId}/`;

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Reads an uploaded workbook and keeps the original in private storage. The
 * sheets come back for the user to pick from; the storage path goes with the
 * import when it is posted, so the original can be downloaded later.
 *
 * Read BEFORE storing, so a file that is not a ledger is refused without
 * leaving anything behind.
 * ponytail: a file uploaded but never posted stays in storage; sweep
 * ledger-imports/ for paths no import references if that ever adds up.
 */
export async function uploadWorkbook(
  loanId: string,
  file: { buffer: Buffer; originalname: string },
): Promise<{ fileName: string; storagePath: string; sheets: ParsedSheet[] }> {
  await assertLoanExists(loanId);
  const sheets = await readLedgerWorkbook(file.buffer);
  const storagePath = `${storagePrefix(loanId)}${randomUUID()}.xlsx`;
  await uploadObject(storagePath, file.buffer, XLSX_MIME);
  return { fileName: file.originalname.slice(0, 255), storagePath, sheets };
}

/** A short-lived link that downloads an import's original workbook under the name it was uploaded as. */
export async function getImportFileUrl(loanId: string, importId: string): Promise<{ url: string }> {
  const { storagePath, fileName } = await findImportFile(loanId, importId);
  return { url: await createSignedUrl(storagePath, 300, fileName ?? "ledger.xlsx") };
}

/** Parses an ISO date the way the ledger does — local calendar day. */
function localDate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y!, m! - 1, d!);
}

const UUID_XLSX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.xlsx$/;

/** The kept file must be one uploaded for THIS loan — never another loan's, never a path of the caller's making. */
function assertOwnFile(loanId: string, storagePath: string | null | undefined): void {
  const prefix = storagePrefix(loanId);
  if (storagePath && !(storagePath.startsWith(prefix) && UUID_XLSX.test(storagePath.slice(prefix.length)))) {
    throw new BadRequestError("The uploaded file does not belong to this loan. Upload it again.");
  }
}

/**
 * Whose ledger a history goes into: the borrower asked for, who must be on
 * the loan — or, when none is named, the loan's primary borrower.
 */
async function resolveBorrower(loanId: string, borrowerId: string | null | undefined): Promise<string> {
  const onLoan = await findAllBorrowerIds(loanId); // primary first
  if (!borrowerId) {
    if (!onLoan[0]) throw new NotFoundError(`Loan ${loanId} has no borrower, so an import cannot be attributed.`);
    return onLoan[0];
  }
  if (!onLoan.includes(borrowerId)) throw new BadRequestError("A sheet is assigned to a borrower who is not on this loan.");
  return borrowerId;
}

/**
 * What posting one history into one borrower's ledger would do: every row
 * read, its balance checked against the sheet's, anything in that borrower's
 * ledger it would clash with, and any import already posted that it would
 * duplicate. Writes nothing.
 */
export async function previewImport(loanId: string, sheet: ImportSheetInput): Promise<ImportPreview> {
  await assertLoanExists(loanId);
  assertOwnFile(loanId, sheet.storagePath);
  const borrowerId = await resolveBorrower(loanId, sheet.borrowerId);
  const analysis = analyzeSheet(sheet.rows);
  const [conflicts, duplicates] = await Promise.all([
    findConflicts(loanId, borrowerId, analysis),
    findDuplicateImports(loanId, borrowerId, analysis, sheet),
  ]);
  return {
    ...analysis,
    borrowerId,
    conflicts,
    duplicates,
    canPost: analysis.problems.length === 0 && conflicts.length === 0 && duplicates.length === 0,
  };
}

/** One upload's histories — one per borrower — each previewed as `previewImport` does. */
export async function previewImports(loanId: string, histories: ImportSheetInput[]): Promise<ImportPreview[]> {
  const previews = await Promise.all(histories.map((h) => previewImport(loanId, h)));
  if (new Set(previews.map((p) => p.borrowerId)).size !== previews.length) {
    throw new BadRequestError("Two histories go to the same borrower. A borrower's sheets are posted together as one history.");
  }
  return previews;
}

/**
 * Posts an upload's histories — one per borrower; on an individual loan, one —
 * only when every history is clean: every row reads and ties out to the
 * sheet's own balance, nothing in that borrower's ledger clashes with it, and
 * no import already posted covers the same history. All of them post in ONE
 * transaction, or none do.
 *
 * Every entry posted is LOCKED: imported figures are the client's own record
 * and are read-only from then on, through the UI and through the API alike
 * (see modules/ledger/entryRules.ts). Each import is recorded in the audit
 * trail inside that same transaction, so a committed import always has a trail
 * entry naming the file, the borrower, the user, and the rows it locked.
 *
 * Afterwards, the ledger's own month-end interest for months after the
 * history is recalculated, since the balance it accrued on now starts from
 * the imported history. The imported entries themselves are never
 * recalculated. The loan then closes if the history paid it off.
 */
export async function postImports(
  loanId: string,
  histories: ImportSheetInput[],
  actor: AuditActor & { userId: string },
): Promise<{
  imports: Array<{ importId: string; borrowerId: string; lockedEntryCount: number }>;
  lockedEntryCount: number;
  previews: ImportPreview[];
  loanStatus: string | null;
}> {
  const previews = await previewImports(loanId, histories);
  if (previews.some((p) => !p.canPost)) {
    throw new BadRequestError("These sheets cannot be posted until every problem is fixed.", {
      problems: previews.flatMap((p) => p.problems),
      conflicts: previews.flatMap((p) => p.conflicts),
      duplicates: previews.flatMap((p) => p.duplicates),
    });
  }

  const imports = await insertImports(
    histories.map((sheet, i) => {
      const preview = previews[i]!;
      return {
        loanId,
        borrowerId: preview.borrowerId,
        sheet,
        analysis: preview,
        importedBy: actor.userId,
        onPosted: async (posted: { importId: string; lockedEntryCount: number }, tx: Parameters<typeof recordAudit>[1]) => {
          await recordAudit(
            {
              actor,
              action: "CREATE",
              entityType: AUDIT_ENTITY.LEDGER_IMPORT,
              entityId: posted.importId,
              newValues: {
                loanId,
                borrowerId: preview.borrowerId,
                fileName: sheet.fileName ?? null,
                sheetName: sheet.sheetName ?? null,
                rowCount: preview.rows.length,
                firstEntryDate: preview.firstEntryDate,
                lastEntryDate: preview.lastEntryDate,
                lastInterestMonth: preview.lastInterestMonth,
                closingBalance: preview.closingBalance,
                // The rows themselves are the ledger entries carrying this import_id.
                lockedEntryCount: posted.lockedEntryCount,
                locked: true,
              },
            },
            tx,
          );
        },
      };
    }),
  );

  const earliest = previews.map((p) => p.firstEntryDate!).sort()[0]!;
  await recomputeMonthsFrom(loanId, localDate(earliest));
  const loanStatus = await syncLoanStatusWithLedger(loanId);

  return { imports, lockedEntryCount: imports.reduce((n, i) => n + i.lockedEntryCount, 0), previews, loanStatus };
}

/** One history into the loan's primary (or named) borrower's ledger — `postImports` with one history. */
export async function postImport(
  loanId: string,
  sheet: ImportSheetInput,
  actor: AuditActor & { userId: string },
): Promise<{ importId: string; lockedEntryCount: number; preview: ImportPreview; loanStatus: string | null }> {
  const { imports, previews, loanStatus } = await postImports(loanId, [sheet], actor);
  return { importId: imports[0]!.importId, lockedEntryCount: imports[0]!.lockedEntryCount, preview: previews[0]!, loanStatus };
}

/**
 * Removes an import and everything it posted — the only thing that takes
 * locked rows out of a ledger — then recalculates the ledger's own month-end
 * interest from where the history began and re-checks whether the loan is
 * still closed.
 */
export async function removeImport(
  loanId: string,
  importId: string,
  actor: AuditActor,
): Promise<{ loanStatus: string | null }> {
  await assertLoanExists(loanId);
  const removed = await deleteImport(loanId, importId, async (imp, tx) => {
    await recordAudit(
      {
        actor,
        action: "DELETE",
        entityType: AUDIT_ENTITY.LEDGER_IMPORT,
        entityId: importId,
        oldValues: {
          loanId,
          fileName: imp.fileName,
          sheetName: imp.sheetName,
          rowCount: imp.rowCount,
          firstEntryDate: imp.firstEntryDate,
          lastEntryDate: imp.lastEntryDate,
          closingBalance: imp.closingBalance,
        },
      },
      tx,
    );
  });
  await recomputeMonthsFrom(loanId, localDate(removed.firstEntryDate));
  const loanStatus = await syncLoanStatusWithLedger(loanId);
  return { loanStatus };
}

/* ────────────────────────────────────────────────────────
   APPROVAL GATE

   Posting or removing an import moves a whole block of ledger
   history — there's no split: an employee's request is held
   whole as a PENDING change request; an admin's applies
   immediately unless it changes the principal, which waits for
   approval by any signed-in user. `postImport`/`removeImport` already
   write their own audit entry (above), so their appliers are
   registered with `selfAudits: true` to avoid logging twice.
──────────────────────────────────────────────────────── */

const postingChangesPrincipal = (histories: ImportSheetInput[]): boolean =>
  histories.some((h) => analyzeSheet(h.rows).totals.disbursed > 0);

async function removalChangesPrincipal(loanId: string, importId: string): Promise<boolean> {
  const entries = await getEntriesForLoan(loanId);
  const remaining = entries.filter((e) => e.importId !== importId);
  return allocateLedger(remaining).closing.principal !== allocateLedger(entries).closing.principal;
}

export interface RequestPostImportResult {
  result: Awaited<ReturnType<typeof postImports>> | null;
  pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

/**
 * An admin's upload posts at once. An employee's is held WHOLE as one pending
 * change request — every borrower's history in it — and an admin's approval
 * posts them all together. It is checked first, so an admin is never asked to
 * approve sheets that cannot post.
 */
export async function requestPostImports(
  loanId: string,
  histories: ImportSheetInput[],
  actor: RequestActor,
): Promise<RequestPostImportResult> {
  const changesPrincipal = postingChangesPrincipal(histories);
  if (actor.isAdmin && !changesPrincipal) {
    const result = await postImports(loanId, histories, actor);
    return { result, pendingChangeRequest: null };
  }
  const previews = await previewImports(loanId, histories);
  if (previews.some((p) => !p.canPost)) {
    throw new BadRequestError("These sheets cannot be sent for approval until every problem is fixed.");
  }

  const pendingChangeRequest = await submitChangeRequest({
    entityType: CHANGE_REQUEST_ENTITY.LEDGER_IMPORT,
    entityId: null,
    action: "CREATE",
    payload: { loanId, histories, requestedBy: actor.userId },
    loanId,
    requestedBy: actor.userId,
  });

  return { result: null, pendingChangeRequest };
}

export interface RequestRemoveImportResult {
  removed: boolean;
  pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

export async function requestRemoveImport(
  loanId: string,
  importId: string,
  actor: RequestActor,
): Promise<RequestRemoveImportResult> {
  if (actor.isAdmin && !(await removalChangesPrincipal(loanId, importId))) {
    await removeImport(loanId, importId, actor);
    return { removed: true, pendingChangeRequest: null };
  }

  const pendingChangeRequest = await submitChangeRequest({
    entityType: CHANGE_REQUEST_ENTITY.LEDGER_IMPORT,
    entityId: importId,
    action: "DELETE",
    payload: { loanId, requestedBy: actor.userId },
    loanId,
    requestedBy: actor.userId,
  });

  return { removed: false, pendingChangeRequest };
}

// Approving a pending LEDGER_IMPORT change calls the exact same functions
// an admin's own direct action would — registered once, at module load, so
// the generic change-request module never has to import this one.
registerApplier(
  CHANGE_REQUEST_ENTITY.LEDGER_IMPORT,
  "CREATE",
  async (payload) => {
    // `sheet`: a request made before joint-loan imports (one history, primary borrower).
    const { loanId, histories, sheet, requestedBy } = payload as {
      loanId: string;
      histories?: ImportSheetInput[];
      sheet?: ImportSheetInput;
      requestedBy: string;
    };
    const result = await postImports(loanId, histories ?? [sheet!], { userId: requestedBy });
    return { id: result.imports[0]!.importId, ...result };
  },
  {
    selfAudits: true,
    anyUserMayReview: async (payload) => {
      const { histories, sheet } = payload as { histories?: ImportSheetInput[]; sheet?: ImportSheetInput };
      return postingChangesPrincipal(histories ?? [sheet!]);
    },
  },
);
registerApplier(
  CHANGE_REQUEST_ENTITY.LEDGER_IMPORT,
  "DELETE",
  async (payload, entityId) => {
    const { loanId, requestedBy } = payload as { loanId: string; requestedBy: string };
    return removeImport(loanId, entityId!, { userId: requestedBy });
  },
  {
    selfAudits: true,
    anyUserMayReview: (payload, entityId) => removalChangesPrincipal((payload as { loanId: string }).loanId, entityId!),
  },
);

export async function getImports(loanId: string): Promise<LedgerImportSummary[]> {
  await assertLoanExists(loanId);
  return listImports(loanId);
}

export async function getLedgerPage(loanId: string, page: number, limit: number): Promise<PaginatedKpiLedgerRows> {
  await assertLoanExists(loanId);
  const { rows, total } = await listPaginated(loanId, page, limit);
  return { rows, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}
