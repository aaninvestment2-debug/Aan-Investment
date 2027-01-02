import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors";
import { AUDIT_ENTITY } from "../audit/audit.constants";
import { recordAudit } from "../audit/audit.service";
import { firstSystemAccrualMonth } from "../kpi-ledger/sheet";
import { getDailyRateFraction } from "../interest/dailyRate";
import { calculateRunningBalanceInterest } from "../interest/runningBalance";
import { getInterestConfigEffectiveOn } from "../interest/interest.repository";
import type { InterestBasis } from "../interest/interest.types";
import * as loanBorrowerRepository from "../loan-borrower/loan-borrower.repository";
import { splitByShares, splitTiesOut, type ShareHolder } from "../loan-borrower/shareSplit";
import {
  deleteManualEntry,
  getEntriesForLoan,
  getEntriesUpTo,
  getExistingAccrualMonths,
  getJournalInterestEntriesFromMonth,
  getEarliestEntryDate,
  getLoanEntryById,
  inLedgerTransaction,
  insertPaymentOrReceipt,
  insertJournalPair,
  getEntryById,
  updateEntryAmountAndRate,
  updateManualEntry,
  getHistoryCutoff,
  getLoanStatus,
  insertTransaction,
  getTransactionsForLoan,
  type LedgerEntryRow,
} from "./ledger.repository";
import {
  CreateLedgerEntryInput,
  DeleteLedgerEntryInput,
  LedgerBalanceEvent,
  MonthAccrualConfig,
  UpdateLedgerEntryInput,
} from "./ledger.types";
import { allocateLedger } from "./allocation";
import { describeEntry, diffFields, entryFields, patchFields, toRowValues } from "./entryRules";
import { syncLoanStatusWithLedger } from "./loanStatus";
import type { RequestActor } from "../../common/http/actor";
import { registerApplier, submitChangeRequest } from "../change-request/change-request.service";
import { CHANGE_REQUEST_ENTITY } from "../change-request/change-request.constants";

/**
 * What a Journal row posted before the basis was snapshotted per row reads
 * back as — the day-count this ledger accrued at then — so such rows
 * reproduce their amounts unchanged on recompute.
 */
const LEDGER_FALLBACK_BASIS: InterestBasis = "ACTUAL_365";

const LEDGER_FALLBACK_INCLUDE_OPENING_CLOSING_DAYS = false;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function lastDayOfMonth(monthStart: Date): Date {
  return new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0);
}

/**
 * Formats a Date's own calendar day (year/month/date as this process sees
 * them) as "YYYY-MM-DD" — deliberately NOT `toISOString().slice(0, 10)`,
 * which converts through UTC first and silently rolls the date back a day
 * in any positive-UTC-offset timezone (e.g. IST) for a Date built from
 * local y/m/d components, as every date in this module is.
 */
function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Parses a "YYYY-MM-DD" DB date string as a local calendar date — the mirror of toIsoDate, avoiding `new Date(string)`'s UTC-midnight parsing. */
function parseIsoDate(dateStr: string): Date {
  const parts = dateStr.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  return new Date(y, m - 1, d);
}

/** Rows → signed balance-change events. Payment/Journal-Interest increase, Receipt/Journal-TDS decrease. */
function toBalanceEvents(rows: LedgerEntryRow[]): LedgerBalanceEvent[] {
  return rows.map((row) => ({
    date: parseIsoDate(row.entryDate),
    delta: row.debit ? Number(row.debit) : -(row.credit ? Number(row.credit) : 0),
  }));
}

/**
 * Assembles the balance-change events feeding a month's running-balance
 * interest calculation. Includes every prior entry — Payment, Receipt, and
 * previously-posted Journal Interest/TDS — so unpaid interest compounds
 * into the balance later months accrue interest on, matching the source
 * Excel ledger's behavior.
 *
 * `excludeAccrualMonth` drops that month's own Journal Interest/TDS rows
 * from the walk — used when recomputing a month's own Journal pair, so its
 * stale prior amount doesn't feed into the balance being used to replace it.
 */
export async function assembleMonthBalanceEvents(
  loanId: string,
  monthEnd: string,
  excludeAccrualMonth?: string,
  borrowerId?: string
): Promise<LedgerBalanceEvent[]> {
  const rows = await getEntriesUpTo(loanId, monthEnd, borrowerId);
  const filtered = excludeAccrualMonth ? rows.filter((r) => r.accrualMonth !== excludeAccrualMonth) : rows;
  // Advance interest is not a repayment, so interest still runs on the balance without it.
  const advance = allocateLedger(filtered).advanceChanges.map((c) => ({ date: parseIsoDate(c.date), delta: c.delta }));
  return [...toBalanceEvents(filtered), ...advance];
}

/* ============================================================
   CONFIGURATION — READ, NEVER OWNED

   This ledger holds no rates or day-count settings of its own.
   Every figure it accrues comes from the Loan module and the
   Interest module's effective-dated configuration, resolved for
   the month being accrued. See resolveAccrualConfig below.
============================================================ */

/**
 * The interest configuration a given month must accrue under: the
 * interest_configs revision in effect on that month's end date. Every loan
 * is created with one, so a loan without any is a defect, not a default.
 *
 * Resolving per month — rather than always reading the loan's current values —
 * is what gives a configuration change its effective point. A month that
 * elapsed before the change resolves the revision that governed it, so a rate
 * saved today cannot reach back into an earlier month's accrual.
 */
export async function resolveAccrualConfig(loanId: string, monthEnd: Date): Promise<MonthAccrualConfig> {
  const config = await getInterestConfigEffectiveOn(loanId, toIsoDate(monthEnd));

  if (!config) {
    throw new NotFoundError(`Loan ${loanId} has no interest configuration.`);
  }

  return {
    interestRatePercent: Number(config.annualRate),
    tdsRatePercent: Number(config.tdsRatePercent),
    interestBasis: config.interestBasis,
    includeOpeningClosingDays: config.includeOpeningClosingDays,
  };
}

/**
 * One month's Interest and TDS at a given configuration. The calculation
 * itself is the Interest module's, unchanged — the running-balance daily walk
 * over the ledger's own balance events, at the day-count fraction the basis
 * defines.
 */
async function computeMonthInterestAndTds(
  loanId: string,
  monthStart: Date,
  monthEnd: Date,
  config: MonthAccrualConfig,
  excludeAccrualMonth: string | undefined,
  borrowerId: string
): Promise<{ interestAmount: number; tdsAmount: number }> {
  const events = await assembleMonthBalanceEvents(loanId, toIsoDate(monthEnd), excludeAccrualMonth, borrowerId);
  const dailyRate = getDailyRateFraction(config.interestBasis, config.interestRatePercent);

  const interestAmount = round2(
    calculateRunningBalanceInterest({
      events,
      periodStart: monthStart,
      periodEnd: monthEnd,
      dailyRate,
      includeOpeningClosingDays: config.includeOpeningClosingDays,
    })
  );

  const tdsAmount = round2((interestAmount * config.tdsRatePercent) / 100);

  return { interestAmount, tdsAmount };
}

/**
 * Posts a month's Journal Interest/TDS pair at the configuration in effect for
 * that month, and snapshots that configuration onto the rows — so the month
 * keeps what it was calculated under no matter what the loan's configuration
 * becomes later.
 */
export async function generateMonthEndJournalPair(loanId: string, monthStart: Date, borrowerId: string) {
  const monthEnd = lastDayOfMonth(monthStart);
  const config = await resolveAccrualConfig(loanId, monthEnd);
  const { interestAmount, tdsAmount } = await computeMonthInterestAndTds(
    loanId,
    monthStart,
    monthEnd,
    config,
    undefined,
    borrowerId
  );

  return insertJournalPair({
    loanId,
    borrowerId,
    entryDate: toIsoDate(monthEnd),
    accrualMonth: toIsoDate(new Date(monthStart.getFullYear(), monthStart.getMonth(), 1)),
    interestAmount,
    interestRatePercent: config.interestRatePercent,
    tdsAmount,
    tdsRatePercent: config.tdsRatePercent,
    interestBasis: config.interestBasis,
    includeOpeningClosingDays: config.includeOpeningClosingDays,
  });
}

/**
 * Self-heal: generates any missing month-end Journal pair for every
 * calendar month between the loan's first ledger entry and the last
 * fully-elapsed month, in chronological order (each month's balance
 * depends on prior months' posted entries, so they can't be generated out
 * of order or in parallel). Silent — a failure here must never block a
 * ledger read.
 *
 * Months covered by imported history are never generated: the sheet's own
 * Interest journals stand for them, and the ledger takes over from the month
 * after the last one. A CLOSED loan accrues nothing.
 *
 * Each generated month resolves its own configuration, so back-filling a
 * stretch that spans a configuration change gives every month the values
 * that were in effect for it rather than today's.
 */
export async function syncMissingMonthEndJournals(loanId: string): Promise<void> {
  try {
    if ((await getLoanStatus(loanId)) === "CLOSED") return;

    /* Interest accrues per borrower, on each borrower's own balance. ACTIVE
       associations only: a deactivated borrower keeps every entry they have
       and accrues nothing further, which is what deactivation is for. */
    const holders = await loanBorrowerRepository.findActiveShareHolders(loanId);
    const { lastInterestMonth } = await getHistoryCutoff(loanId);
    const today = new Date();
    const lastElapsedMonthStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);

    for (const holder of holders) {
      /* Each borrower's own first entry, so one who joined the loan later
         does not accrue over months in which they had no balance. */
      const earliest = await getEarliestEntryDate(loanId, holder.borrowerId);
      if (!earliest) continue;

      const existingMonths = new Set(await getExistingAccrualMonths(loanId, holder.borrowerId));
      let cursor = parseIsoDate(firstSystemAccrualMonth(`${earliest.slice(0, 7)}-01`, lastInterestMonth));

      while (cursor.getTime() <= lastElapsedMonthStart.getTime()) {
        const monthKey = toIsoDate(cursor);
        if (!existingMonths.has(monthKey)) {
          await generateMonthEndJournalPair(loanId, cursor, holder.borrowerId);
        }
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
      }
    }
  } catch {
    // Missing prerequisites (no entries yet, etc.) — nothing to do.
  }
}

/**
 * The configuration an already-posted Journal Interest row was calculated
 * under, read back off the row itself. Rows posted before the basis was
 * snapshotted carry null and read back as the ledger's historical defaults,
 * so their amounts reproduce exactly.
 */
function configOfPostedEntry(interestEntry: LedgerEntryRow, tdsRatePercent: number): MonthAccrualConfig {
  return {
    interestRatePercent: Number(interestEntry.ratePercent ?? 21),
    tdsRatePercent,
    interestBasis: (interestEntry.interestBasis as InterestBasis | null) ?? LEDGER_FALLBACK_BASIS,
    includeOpeningClosingDays:
      interestEntry.includeOpeningClosingDays ?? LEDGER_FALLBACK_INCLUDE_OPENING_CLOSING_DAYS,
  };
}

/**
 * Recomputes every already-posted Journal Interest/TDS pair whose accrual
 * month is on or after `fromDate`'s month, oldest first — cascading forward
 * since each month's balance (and therefore interest) depends on the ones
 * before it. Called after a backdated Payment/Receipt lands before Journal
 * entries that already exist, so the ledger stays internally consistent
 * without a manual step.
 *
 * Only the BALANCE moves here. Each month is recomputed at its own
 * snapshotted configuration — rate, TDS rate, basis and day-count
 * inclusivity all read back off the row — never at the loan's current one.
 * A configuration change alone therefore never reaches a posted month.
 */
export async function recomputeMonthsFrom(
  loanId: string,
  fromDate: Date,
  borrowerId?: string
): Promise<void> {
  const fromMonthKey = toIsoDate(new Date(fromDate.getFullYear(), fromDate.getMonth(), 1));
  const interestEntries = await getJournalInterestEntriesFromMonth(loanId, fromMonthKey, borrowerId);

  for (const interestEntry of interestEntries) {
    const accrualMonth = interestEntry.accrualMonth as string;
    const monthStart = parseIsoDate(accrualMonth);
    const monthEnd = lastDayOfMonth(monthStart);

    const tdsEntry = interestEntry.pairedEntryId ? await getEntryById(interestEntry.pairedEntryId) : null;
    const tdsRate = Number(tdsEntry?.ratePercent ?? 10);
    const config = configOfPostedEntry(interestEntry, tdsRate);

    /* Each pair is recomputed on ITS OWN borrower's balance, read off the row
       rather than from the argument — so a sweep with no borrower given
       recomputes every borrower's months correctly rather than mixing their
       balances together. */
    const { interestAmount, tdsAmount } = await computeMonthInterestAndTds(
      loanId,
      monthStart,
      monthEnd,
      config,
      accrualMonth,
      interestEntry.borrowerId
    );

    await updateEntryAmountAndRate(interestEntry.id, {
      ratePercent: config.interestRatePercent,
      debit: interestAmount,
    });

    if (tdsEntry) {
      await updateEntryAmountAndRate(tdsEntry.id, { ratePercent: tdsRate, credit: tdsAmount });
    }
  }
}

/**
 * Imported history is the record up to its last row; nothing is added — or
 * moved — by hand inside it. Applies to a new entry's date and to an edited
 * one's new date alike.
 */
async function assertDateAfterImportedHistory(loanId: string, entryDate: string): Promise<void> {
  const { lastEntryDate } = await getHistoryCutoff(loanId);
  if (lastEntryDate && entryDate <= lastEntryDate) {
    throw new BadRequestError(
      `This loan's imported history runs to ${lastEntryDate}. Entries on or before that date come from the imported sheet; record this one with a later date.`,
      { field: "entryDate" },
    );
  }
}

/**
 * The borrower an entry is posted against, checked against the loan's roster.
 *
 * A receipt belongs to whoever actually paid, so the borrower is the caller's
 * to name; what is not theirs to name is somebody who is not on this loan. An
 * entry attributed to a borrower outside the roster would be money on the loan
 * belonging to nobody on it, which no later read could make sense of.
 *
 * When no borrower is named, a single-borrower loan answers for itself: there
 * is exactly one candidate, and requiring the caller to repeat it would break
 * every existing caller for no gain. A joint loan refuses to guess.
 */
async function resolveEntryBorrower(loanId: string, borrowerId?: string): Promise<string> {
  const holders = await loanBorrowerRepository.findActiveShareHolders(loanId);

  if (holders.length === 0) {
    throw new BadRequestError(
      `Loan ${loanId} has no active borrowers, so no entry can be attributed on it.`,
      { field: "borrowerId" },
    );
  }

  if (!borrowerId) {
    if (holders.length > 1) {
      throw new BadRequestError(
        "This loan has more than one borrower, so an entry must say which of them it is for.",
        { field: "borrowerId" },
      );
    }
    return holders[0]!.borrowerId;
  }

  if (!holders.some((h) => h.borrowerId === borrowerId)) {
    throw new BadRequestError(
      "That borrower is not an active borrower on this loan, so an entry cannot be posted against them.",
      { field: "borrowerId" },
    );
  }

  return borrowerId;
}

export async function recordPaymentOrReceipt(input: CreateLedgerEntryInput): Promise<LedgerEntryRow> {
  await assertDateAfterImportedHistory(input.loanId, input.entryDate);
  const borrowerId = await resolveEntryBorrower(input.loanId, input.borrowerId);

  const created = await insertPaymentOrReceipt({
    loanId: input.loanId,
    borrowerId,
    entryDate: input.entryDate,
    vchType: input.vchType,
    amount: input.amount,
    narration: input.narration,
  });

  // Only this borrower's months move: nobody else's balance changed.
  await recomputeMonthsFrom(input.loanId, parseIsoDate(input.entryDate), borrowerId);

  return created;
}

/* ============================================================
   A LOAN-LEVEL EVENT, SPLIT ACROSS ITS BORROWERS

   One disbursement of a crore on a loan held 50/30/20 is ONE
   event and THREE entries. The split is by the roster's shares
   unless the caller gives its own, and it is held to the only
   rule that matters: the parts add up to the whole, to the
   paisa (shareSplit.ts), checked again here before anything is
   written.

   The transaction row and its entries commit together, so a
   half-posted split cannot exist — and because the entries ARE
   the loan's rows, the consolidated ledger shows the event once,
   as its parts, with nothing double-counted and nothing stored
   twice.
============================================================ */

export interface LoanTransactionSplitInput {
  borrowerId: string;
  amount: number;
}

export interface RecordLoanTransactionInput {
  loanId: string;
  txnDate: string;
  txnType: "PAYMENT" | "RECEIPT";
  totalAmount: number;
  narration?: string;
  /** Given: the split to use verbatim. Omitted: the roster's own shares. */
  splits?: LoanTransactionSplitInput[];
  createdBy?: string | null;
}

export interface RecordLoanTransactionResult {
  transactionId: string;
  totalAmount: number;
  entries: LedgerEntryRow[];
}

/** The parts a loan-level event posts as — checked before anything is written or queued. */
async function resolveSplits(input: RecordLoanTransactionInput): Promise<LoanTransactionSplitInput[]> {
  await assertDateAfterImportedHistory(input.loanId, input.txnDate);

  const holders: ShareHolder[] = await loanBorrowerRepository.findActiveShareHolders(input.loanId);
  if (holders.length === 0) {
    throw new BadRequestError(
      `Loan ${input.loanId} has no active borrowers, so nothing can be split across them.`,
      { field: "loanId" },
    );
  }

  let splits: LoanTransactionSplitInput[];
  if (input.splits && input.splits.length > 0) {
    for (const split of input.splits) {
      if (!holders.some((h) => h.borrowerId === split.borrowerId)) {
        throw new BadRequestError(
          "A split names a borrower who is not an active borrower on this loan.",
          { field: "splits" },
        );
      }
    }
    splits = input.splits;
  } else {
    splits = splitByShares(input.totalAmount, holders);
  }

  /* The invariant, checked before a single row is written. A split that does
     not tie out is a defect in the caller, not something to be absorbed by
     rounding one of the parts. */
  if (!splitTiesOut(input.totalAmount, splits)) {
    const partsTotal = splits.reduce((sum, s) => sum + s.amount, 0);
    throw new BadRequestError(
      `The split comes to ${partsTotal.toFixed(2)} but the transaction is for ${input.totalAmount.toFixed(2)}; they must be equal to the paisa.`,
      { field: "splits" },
    );
  }

  return splits;
}

export async function recordLoanTransaction(
  input: RecordLoanTransactionInput,
): Promise<RecordLoanTransactionResult> {
  const splits = await resolveSplits(input);

  const posted = splits.filter((s) => s.amount > 0);

  const result = await inLedgerTransaction(async (tx) => {
    const txn = await insertTransaction(
      {
        loanId: input.loanId,
        txnDate: input.txnDate,
        txnType: input.txnType,
        totalAmount: input.totalAmount,
        narration: input.narration ?? null,
        createdBy: input.createdBy ?? null,
      },
      tx,
    );

    const entries: LedgerEntryRow[] = [];
    for (const split of posted) {
      entries.push(
        await insertPaymentOrReceipt(
          {
            loanId: input.loanId,
            borrowerId: split.borrowerId,
            entryDate: input.txnDate,
            vchType: input.txnType,
            amount: split.amount,
            narration: input.narration,
            transactionId: txn.id,
          },
          tx,
        ),
      );
    }

    return { transactionId: txn.id, totalAmount: Number(txn.totalAmount), entries };
  });

  /* Every borrower the split touched accrues afresh from that date. */
  for (const split of posted) {
    await recomputeMonthsFrom(input.loanId, parseIsoDate(input.txnDate), split.borrowerId);
  }

  return result;
}

/* ============================================================
   EDITING AND REMOVING A HAND-RECORDED ENTRY

   Only a MANUAL Payment/Receipt can be changed, and only its
   date, side, amount and narration — entryRules.ts is the one
   place that decides, and the repository's own WHERE clauses
   are the floor under it.

   An IMPORTED row is LOCKED: it is refused here, so a request
   straight at the API is refused exactly as the UI's missing
   Edit button implies. Nothing is written on the way to that
   refusal.

   What a permitted change moves, and what it must not:

     - the row's own four columns, in one transaction with its
       audit-trail entry;
     - the ledger's own month-end Interest/TDS pairs from the
       earlier of the old and new dates onward, through
       recomputeMonthsFrom — each at the configuration IT was
       posted under, read back off the row. Rates, bases,
       day-count inclusivity and TDS snapshots are therefore
       preserved exactly; only the balance each month accrued on
       moves. Imported journals are never in that set.
     - nothing else. Running balances, bifurcation, receipt
       appropriation, DPD and every loan figure are computed on
       read from these rows (allocation.ts, snapshot.ts,
       dpd.service.ts), so they follow the edit with nothing
       stored to go stale.

   No journal is created here, and none is duplicated: the edit
   paths only UPDATE existing pairs. A month that genuinely has
   none is filled by the usual self-heal, which is idempotent
   against `ledger_accrual_month_idx`.
============================================================ */

/** The entry, if it exists on that loan and may be changed. Throws the reason if not. */
async function loadEditableEntry(loanId: string, entryId: string): Promise<LedgerEntryRow> {
  const entry = await getLoanEntryById(loanId, entryId);
  if (!entry) {
    throw new NotFoundError(`Ledger entry ${entryId} was not found on loan ${loanId}.`);
  }

  const permissions = describeEntry(entry);
  if (!permissions.isEditable) {
    throw new ForbiddenError(permissions.lockReason!, {
      entryId,
      isLocked: permissions.isLocked,
      source: entry.source,
    });
  }

  return entry;
}

/**
 * Applies an edit to one hand-recorded Payment/Receipt and brings everything
 * that depends on it back into step. Returns the row unchanged — writing
 * nothing — when the patch asks for nothing the row does not already say.
 */
export async function updateLedgerEntry(input: UpdateLedgerEntryInput): Promise<LedgerEntryRow> {
  const entry = await loadEditableEntry(input.loanId, input.entryId);

  const before = entryFields(entry);
  const after = patchFields(before, input.patch);
  const diff = diffFields(before, after);
  if (!diff) return entry;

  if (after.entryDate !== before.entryDate) {
    await assertDateAfterImportedHistory(input.loanId, after.entryDate);
  }

  const updated = await inLedgerTransaction(async (tx) => {
    const row = await updateManualEntry(input.entryId, toRowValues(after), tx);
    // Matched nothing: the row stopped being editable between the check above
    // and here — an import landing concurrently. The transaction is abandoned,
    // so nothing is written and nothing is logged.
    if (!row) {
      throw new ForbiddenError("This entry was locked while the change was being made, so nothing was changed.", {
        entryId: input.entryId,
      });
    }

    await recordAudit(
      {
        actor: input.actor,
        action: "UPDATE",
        entityType: AUDIT_ENTITY.LEDGER_ENTRY,
        entityId: input.entryId,
        oldValues: { loanId: input.loanId, vchNo: entry.vchNo, ...diff.before },
        newValues: diff.after,
      },
      tx,
    );

    return row;
  });

  // From the earlier of the two dates: moving an entry backwards changes the
  // balance every month from its new date on, forwards from its old one.
  const earliest = after.entryDate < before.entryDate ? after.entryDate : before.entryDate;
  await recomputeMonthsFrom(input.loanId, parseIsoDate(earliest));

  return updated;
}

/**
 * Removes one hand-recorded Payment/Receipt, then recalculates the ledger's
 * own month-end interest from its date onward. A locked (imported) row is
 * refused: the only thing that removes imported rows is removing the import.
 */
export async function deleteLedgerEntry(input: DeleteLedgerEntryInput): Promise<LedgerEntryRow> {
  const entry = await loadEditableEntry(input.loanId, input.entryId);
  const fields = entryFields(entry);

  const removed = await inLedgerTransaction(async (tx) => {
    const row = await deleteManualEntry(input.entryId, tx);
    if (!row) {
      throw new ForbiddenError("This entry was locked while it was being removed, so nothing was removed.", {
        entryId: input.entryId,
      });
    }

    await recordAudit(
      {
        actor: input.actor,
        action: "DELETE",
        entityType: AUDIT_ENTITY.LEDGER_ENTRY,
        entityId: input.entryId,
        oldValues: { loanId: input.loanId, vchNo: entry.vchNo, ...fields },
      },
      tx,
    );

    return row;
  });

  await recomputeMonthsFrom(input.loanId, parseIsoDate(fields.entryDate));

  return removed;
}

/* ────────────────────────────────────────────────────────
   APPROVAL GATE

   A Payment or Receipt entry *is* the money movement — there's
   no split: an employee's request is held whole as a PENDING
   change request; an admin's applies immediately, including the
   loan-status sync a real post always triggers — unless it
   changes the principal, which waits for approval whoever asks,
   and which any signed-in user may approve.

   `updateLedgerEntry`/`deleteLedgerEntry` already write their own
   audit entry (above); the generic change-request approval would
   otherwise log the same action a second time, so their appliers
   are registered with `selfAudits: true`.
──────────────────────────────────────────────────────── */

type LedgerChange =
  | { action: "CREATE"; input: CreateLedgerEntryInput }
  | { action: "UPDATE"; loanId: string; entryId: string; patch: UpdateLedgerEntryInput["patch"] }
  | { action: "DELETE"; loanId: string; entryId: string };

/** Whether making this change would move the loan's principal. */
async function changesPrincipal(change: LedgerChange): Promise<boolean> {
  const loanId = change.action === "CREATE" ? change.input.loanId : change.loanId;
  const before = await getEntriesForLoan(loanId);

  let after: LedgerEntryRow[];
  if (change.action === "CREATE") {
    const { entryDate, vchType, amount } = change.input;
    const added = {
      id: "new",
      ...toRowValues({ entryDate, vchType, amount, narration: null }),
      borrowerId: change.input.borrowerId,
      accrualMonth: null,
      sequenceNo: Number.MAX_SAFE_INTEGER,
    };
    after = [...before, added as unknown as LedgerEntryRow];
  } else if (change.action === "DELETE") {
    after = before.filter((e) => e.id !== change.entryId);
  } else {
    after = before.map((e) =>
      e.id === change.entryId ? { ...e, ...toRowValues(patchFields(entryFields(e), change.patch)) } : e,
    );
  }
  after.sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.sequenceNo - b.sequenceNo);

  return allocateLedger(after).closing.principal !== allocateLedger(before).closing.principal;
}

export interface RequestRecordPaymentOrReceiptResult {
  entry: LedgerEntryRow | null;
  pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

export async function requestRecordPaymentOrReceipt(
  input: CreateLedgerEntryInput,
  actor: RequestActor,
): Promise<RequestRecordPaymentOrReceiptResult> {
  if (actor.isAdmin && !(await changesPrincipal({ action: "CREATE", input }))) {
    const entry = await recordPaymentOrReceipt(input);
    await recordAudit({
      actor: { userId: actor.userId, ipAddress: actor.ipAddress, userAgent: actor.userAgent },
      action: "CREATE",
      entityType: AUDIT_ENTITY.LEDGER_ENTRY,
      entityId: entry.id,
      newValues: input,
    });
    await syncLoanStatusWithLedger(input.loanId);
    return { entry, pendingChangeRequest: null };
  }

  // Refused now rather than when somebody comes to approve it.
  await assertDateAfterImportedHistory(input.loanId, input.entryDate);
  await resolveEntryBorrower(input.loanId, input.borrowerId);

  const pendingChangeRequest = await submitChangeRequest({
    entityType: CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
    entityId: null,
    action: "CREATE",
    payload: input,
    loanId: input.loanId,
    requestedBy: actor.userId,
  });

  return { entry: null, pendingChangeRequest };
}

export interface RequestRecordLoanTransactionResult {
  transaction: RecordLoanTransactionResult | null;
  pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

/**
 * The gated entry point for a split money event. A disbursement IS money
 * moving, so it is held whole for an employee exactly as a single Payment or
 * Receipt entry is — there is nothing in it to apply partly.
 */
export async function requestRecordLoanTransaction(
  input: RecordLoanTransactionInput,
  actor: RequestActor,
): Promise<RequestRecordLoanTransactionResult> {
  // A disbursement raises principal, so it waits for approval whoever records it.
  if (actor.isAdmin && input.txnType !== "PAYMENT") {
    const transaction = await recordLoanTransaction({ ...input, createdBy: actor.userId });
    await recordAudit({
      actor: { userId: actor.userId, ipAddress: actor.ipAddress, userAgent: actor.userAgent },
      action: "CREATE",
      entityType: AUDIT_ENTITY.LEDGER_TRANSACTION,
      entityId: transaction.transactionId,
      newValues: {
        ...input,
        entries: transaction.entries.map((e) => ({
          borrowerId: e.borrowerId,
          vchNo: e.vchNo,
          debit: e.debit,
          credit: e.credit,
        })),
      },
    });
    await syncLoanStatusWithLedger(input.loanId);
    return { transaction, pendingChangeRequest: null };
  }

  // Refused now rather than when somebody comes to approve it.
  await assertDateAfterImportedHistory(input.loanId, input.txnDate);
  await resolveSplits(input);

  const pendingChangeRequest = await submitChangeRequest({
    entityType: CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
    entityId: null,
    action: "CREATE",
    payload: { kind: "TRANSACTION", ...input, createdBy: actor.userId },
    loanId: input.loanId,
    requestedBy: actor.userId,
  });

  return { transaction: null, pendingChangeRequest };
}

export interface RequestUpdateLedgerEntryResult {
  entry: LedgerEntryRow | null;
  pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

export async function requestUpdateLedgerEntry(
  loanId: string,
  entryId: string,
  patch: UpdateLedgerEntryInput["patch"],
  actor: RequestActor,
): Promise<RequestUpdateLedgerEntryResult> {
  // A locked or system-posted entry is refused now rather than queued.
  await loadEditableEntry(loanId, entryId);

  if (actor.isAdmin && !(await changesPrincipal({ action: "UPDATE", loanId, entryId, patch }))) {
    const entry = await updateLedgerEntry({ loanId, entryId, patch, actor });
    await syncLoanStatusWithLedger(loanId);
    return { entry, pendingChangeRequest: null };
  }

  const pendingChangeRequest = await submitChangeRequest({
    entityType: CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
    entityId: entryId,
    action: "UPDATE",
    payload: { loanId, patch, requestedBy: actor.userId },
    loanId,
    requestedBy: actor.userId,
  });

  return { entry: null, pendingChangeRequest };
}

export interface RequestDeleteLedgerEntryResult {
  deleted: boolean;
  pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

export async function requestDeleteLedgerEntry(
  loanId: string,
  entryId: string,
  actor: RequestActor,
): Promise<RequestDeleteLedgerEntryResult> {
  await loadEditableEntry(loanId, entryId);

  if (actor.isAdmin && !(await changesPrincipal({ action: "DELETE", loanId, entryId }))) {
    await deleteLedgerEntry({ loanId, entryId, actor });
    await syncLoanStatusWithLedger(loanId);
    return { deleted: true, pendingChangeRequest: null };
  }

  const pendingChangeRequest = await submitChangeRequest({
    entityType: CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
    entityId: entryId,
    action: "DELETE",
    payload: { loanId, requestedBy: actor.userId },
    loanId,
    requestedBy: actor.userId,
  });

  return { deleted: false, pendingChangeRequest };
}

// Approving a pending LEDGER_ENTRY change calls the exact same functions an
// admin's own direct edit would — registered once, at module load, so the
// generic change-request module never has to import this one.
registerApplier(
  CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
  "CREATE",
  async (payload) => {
    /* Two shapes are filed under LEDGER_ENTRY:CREATE — one entry against one
       borrower, and a loan-level event split across several. The split carries
       a `kind` so approving one applies the same way it would have been posted,
       rather than collapsing into a single entry attributed to nobody in
       particular. */
    const candidate = payload as { kind?: string };
    if (candidate.kind === "TRANSACTION") {
      const { kind: _kind, ...input } = payload as RecordLoanTransactionInput & { kind: string };
      const transaction = await recordLoanTransaction(input);
      await syncLoanStatusWithLedger(input.loanId);
      return transaction;
    }

    const input = payload as CreateLedgerEntryInput;
    const entry = await recordPaymentOrReceipt(input);
    await syncLoanStatusWithLedger(input.loanId);
    return entry;
  },
  {
    anyUserMayReview: async (payload) => {
      const candidate = payload as { kind?: string; txnType?: string };
      // A split receipt never moves principal by itself; a split disbursement always does.
      if (candidate.kind === "TRANSACTION") return candidate.txnType === "PAYMENT";
      return changesPrincipal({ action: "CREATE", input: payload as CreateLedgerEntryInput });
    },
  },
);
registerApplier(
  CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
  "UPDATE",
  async (payload, entityId) => {
    const { loanId, patch, requestedBy } = payload as { loanId: string; patch: UpdateLedgerEntryInput["patch"]; requestedBy: string };
    const entry = await updateLedgerEntry({ loanId, entryId: entityId!, patch, actor: { userId: requestedBy } });
    await syncLoanStatusWithLedger(loanId);
    return entry;
  },
  {
    selfAudits: true,
    anyUserMayReview: (payload, entityId) => {
      const { loanId, patch } = payload as { loanId: string; patch: UpdateLedgerEntryInput["patch"] };
      return changesPrincipal({ action: "UPDATE", loanId, entryId: entityId!, patch });
    },
  },
);
registerApplier(
  CHANGE_REQUEST_ENTITY.LEDGER_ENTRY,
  "DELETE",
  async (payload, entityId) => {
    const { loanId, requestedBy } = payload as { loanId: string; requestedBy: string };
    const entry = await deleteLedgerEntry({ loanId, entryId: entityId!, actor: { userId: requestedBy } });
    await syncLoanStatusWithLedger(loanId);
    return entry;
  },
  {
    selfAudits: true,
    anyUserMayReview: (payload, entityId) => {
      const { loanId } = payload as { loanId: string };
      return changesPrincipal({ action: "DELETE", loanId, entryId: entityId! });
    },
  },
);

/**
 * The configuration this ledger is currently accruing at, for display only.
 * Read-only by design: rates and day-count are edited in the Loan module,
 * which is the source of the current configuration, and this ledger has no
 * write path back to them.
 */
export async function getSettings(loanId: string) {
  const config = await resolveAccrualConfig(loanId, new Date());

  return {
    loanId,
    currentInterestRatePercent: String(config.interestRatePercent),
    currentTdsRatePercent: String(config.tdsRatePercent),
    interestBasis: config.interestBasis,
    includeOpeningClosingDays: config.includeOpeningClosingDays,
  };
}

/**
 * Full ledger for a loan: self-heals missing month-end journals, then returns
 * entries with a computed running balance, what that balance is made of,
 * — on Receipts — how the receipt was appropriated, and whether each row may
 * be changed.
 *
 * The lock state travels with the row rather than being worked out again in
 * the browser: the Edit button a user sees and the answer the edit route
 * gives both come from entryRules.ts, so they cannot disagree.
 */
export async function getLoanLedger(loanId: string, borrowerId?: string) {
  await syncMissingMonthEndJournals(loanId);

  const rows = await getEntriesForLoan(loanId, borrowerId);
  const allocation = allocateLedger(rows);

  // Entries dated after today are scheduled: they sort after every posted
  // entry, so posted balances are untouched by them, and theirs is projected.
  const today = toIsoDate(new Date());
  let balance = 0;
  const entries = rows.map((row) => {
    balance += row.debit ? Number(row.debit) : 0;
    balance -= row.credit ? Number(row.credit) : 0;
    return {
      ...row,
      ...describeEntry(row),
      isScheduled: row.entryDate > today,
      balance,
      bifurcation: allocation.bifurcationAfter.get(row.id)!,
      allocation: allocation.receipts.get(row.id) ?? null,
    };
  });

  const settings = await getSettings(loanId);

  /* Who the loan is held by, so the Ledger tab can offer the borrower
     selector without a second round trip, and `scope` so it knows which view
     it is looking at. */
  const borrowers = await loanBorrowerRepository.findByLoan(loanId);

  return {
    entries,
    settings,
    borrowers,
    scope: borrowerId ?? null,
    transactions: await getTransactionsForLoan(loanId),
  };
}

/* ============================================================
   WHAT EACH BORROWER OWES, MONTH BY MONTH

   The brief's "borrower-wise repayment schedule". There is no
   separate schedule table on this branch — the Repayment Schedule
   Engine was removed when the ledger became the single record —
   and inventing one would be a second source of truth for money
   that the ledger already states. The obligation a borrower has
   in a month IS the month-end Interest journal posted on their
   balance, net of its TDS, and `allocateLedger` already works out
   how receipts were appropriated against those months.

   So the schedule is read, not stored: the same appropriation
   walk the Ledger page and the DPD grid use, per borrower, laid
   out as installments. Nothing is duplicated and nothing can
   drift, because there is nothing kept.
============================================================ */

export interface BorrowerInstallment {
  /** First of the accrual month, YYYY-MM-DD. */
  month: string;
  /** The day the month's Interest journal posted — when it fell due. */
  dueDate: string;
  grossInterest: number;
  tds: number;
  /** What the borrower actually has to remit for the month: interest net of TDS. */
  amountDue: number;
  amountPaid: number;
  amountRemaining: number;
  status: "PAID" | "PART_PAID" | "UNPAID";
  /** True once the due date has passed with something still unpaid. */
  isOverdue: boolean;
}

export interface BorrowerSchedule {
  borrowerId: string;
  installments: BorrowerInstallment[];
  totalDue: number;
  totalPaid: number;
  totalRemaining: number;
}

/** A tolerance below which a remainder is rounding, not money owed. */
const SETTLED_PAISA = 0.005;

function toSchedule(borrowerId: string, rows: LedgerEntryRow[], asOf: string): BorrowerSchedule {
  const { obligations } = allocateLedger(rows.filter((e) => e.entryDate <= asOf));

  const installments = obligations
    .filter((o) => o.netAmount > 0)
    .map((o) => ({
      month: o.month,
      dueDate: o.dueDate,
      grossInterest: o.grossAmount,
      tds: o.tdsAmount,
      amountDue: o.netAmount,
      amountPaid: o.paidAmount,
      amountRemaining: o.remaining,
      status:
        o.remaining <= SETTLED_PAISA
          ? ("PAID" as const)
          : o.paidAmount > 0
            ? ("PART_PAID" as const)
            : ("UNPAID" as const),
      isOverdue: o.remaining > SETTLED_PAISA && o.dueDate < asOf,
    }));

  return {
    borrowerId,
    installments,
    totalDue: round2(installments.reduce((sum, i) => sum + i.amountDue, 0)),
    totalPaid: round2(installments.reduce((sum, i) => sum + i.amountPaid, 0)),
    totalRemaining: round2(installments.reduce((sum, i) => sum + i.amountRemaining, 0)),
  };
}

/**
 * One schedule per borrower on the loan, plus the consolidated one — the
 * combined obligation, read off the same rows unpartitioned.
 *
 * A borrower is never shown as having paid because somebody else did: each
 * schedule is built from that borrower's own entries, and a receipt sits in
 * exactly one of them.
 */
export async function getLoanSchedules(loanId: string): Promise<{
  asOf: string;
  consolidated: BorrowerSchedule;
  borrowers: BorrowerSchedule[];
}> {
  await syncMissingMonthEndJournals(loanId);

  const asOf = toIsoDate(new Date());
  const all = await getEntriesForLoan(loanId);
  const borrowerIds = await loanBorrowerRepository.findAllBorrowerIds(loanId);

  const byBorrower = new Map<string, LedgerEntryRow[]>(borrowerIds.map((id) => [id, []]));
  for (const row of all) byBorrower.get(row.borrowerId)?.push(row);

  return {
    asOf,
    consolidated: toSchedule("CONSOLIDATED", all, asOf),
    borrowers: borrowerIds.map((id) => toSchedule(id, byBorrower.get(id) ?? [], asOf)),
  };
}
