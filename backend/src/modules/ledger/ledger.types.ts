import type { LoanClassification } from "./dpd";
import type { InterestBasis } from "../interest/interest.types";
import type { AuditActor } from "../audit";
import type { EntryPatch } from "./entryRules";

export type LedgerVchType = "PAYMENT" | "RECEIPT" | "JOURNAL_INTEREST" | "JOURNAL_TDS";

export interface CreateLedgerEntryInput {
  loanId: string;
  /**
   * Whose entry it is. A receipt belongs to the borrower who actually paid,
   * so the caller names them. Omitted on a loan with one borrower, which has
   * only one possible answer; required on a joint loan, which will not guess.
   */
  borrowerId?: string;
  entryDate: string;
  vchType: "PAYMENT" | "RECEIPT";
  amount: number;
  narration?: string;
}

/**
 * An edit to one hand-recorded entry. `patch` carries only the fields being
 * changed; `actor` is who is changing them, for the audit trail.
 */
export interface UpdateLedgerEntryInput {
  loanId: string;
  entryId: string;
  patch: EntryPatch;
  actor: AuditActor & { userId: string };
}

export interface DeleteLedgerEntryInput {
  loanId: string;
  entryId: string;
  actor: AuditActor & { userId: string };
}

/**
 * The interest configuration one month accrues under, resolved from the Loan
 * module and its effective-dated interest configuration. The ledger reads
 * this; it never writes any part of it.
 */
export interface MonthAccrualConfig {
  interestRatePercent: number;
  tdsRatePercent: number;
  /** Day-count basis, e.g. ACTUAL_365. Only bases with a daily-rate concept reach here. */
  interestBasis: InterestBasis;
  includeOpeningClosingDays: boolean;
}

/** A single balance-changing event on the loan's ledger timeline, used by the Running Balance Method. */
export interface LedgerBalanceEvent {
  date: Date;
  /** Positive for Payment/Journal-Interest, negative for Receipt/Journal-TDS. */
  delta: number;
}

/* ============================================================
   BALANCE BIFURCATION

   What a ledger balance is made of: principal, plus each accrual
   month's interest (net of TDS) still unpaid. See allocation.ts.
============================================================ */

export interface BalanceBifurcation {
  /** Principal outstanding. Negative only when more has been approved as repaid than was lent. */
  principal: number;
  /** Unpaid net interest per accrual month, oldest first. Months fully paid are left out. */
  interest: Array<{
    /** First of the accrual month, YYYY-MM-DD. */
    month: string;
    amount: number;
  }>;
  /** Advance interest held, approved or awaiting approval. Comes off the parts above to give the balance. */
  advance: number;
  /** The part of `advance` nobody has approved yet. Approved money is counted as used first. */
  advancePending: number;
}

/**
 * How one Receipt was appropriated: interest oldest month first, and whatever
 * is left held as advance interest unless approved as principal.
 */
export interface ReceiptAllocation {
  interest: Array<{
    month: string;
    amount: number;
    /** True when this receipt finished paying off the month. */
    cleared: boolean;
  }>;
  /** Approved as principal repayment. */
  principal: number;
  /** Held as advance interest. */
  advance: number;
  /** Where the money left over stands. Null when nothing was left over. */
  approval: "PENDING" | "APPROVED" | null;
}

/* ============================================================
   DPD HISTORY

   The Ledger's month-by-month Days Past Due grid for one loan,
   measured against the ledger's own month-end Interest journals.
   Each month carries the MAXIMUM DPD it reached on any day, not
   its DPD at month-end, so an overdue cleared later in the month
   still shows. A null month is "X" - before the loan's first
   entry, or not yet reached - which is not the same as a month
   with nothing overdue (0).
============================================================ */

export interface DpdMonth {
  /**
   * The highest days past due the ledger reached on any day of this month —
   * the Maximum DPD. Interest due on 30 June and paid on 4 July reads 0 for
   * June and 4 for July: settling it later in the month does not erase the
   * days it ran late. A part-paid obligation counts in proportion to what is
   * still unpaid on it. See dpd.service.ts.
   */
  dpd: number;
  /** RBI asset classification for that DPD: STD, SMA-0, SMA-1, SMA-2 or NPA. */
  classification: LoanClassification;
  /** The day in the month the DPD peaked, or null when nothing was past due in it. */
  peakDate: string | null;
  /**
   * Balance: net interest still unpaid at the month's close (at today, for
   * the month in progress), in rupees. Measured at the month's end, not at
   * the peak, so it stays the true receivable — a month can read 4 DPD with
   * nothing overdue, which is precisely the case of interest paid four days
   * late.
   */
  amountOverdue: number;
  /** True for the month still in progress, whose figure is still moving. */
  isCurrentMonth: boolean;
}

export interface DpdYearRow {
  year: number;
  /** Twelve entries, Jan..Dec. Null renders as "X". */
  months: Array<DpdMonth | null>;
}

export interface DpdGrid {
  loanId: string;
  /** Whose grid this is, or null for the loan as a whole. */
  borrowerId?: string | null;
  /** One row per year from the loan's first ledger entry to its maturity. Empty when the ledger is. */
  years: DpdYearRow[];
  /**
   * The month in progress: the same cell the grid shows for it, so there is
   * one DPD figure and not a separate live one. Null when the ledger has no
   * entries yet.
   */
  current: {
    /** Highest DPD reached so far this month. */
    dpd: number;
    classification: LoanClassification;
    /** The day this month it peaked, or null when nothing was past due. */
    peakDate: string | null;
    /** Still overdue as at today, in rupees. */
    amountOverdue: number;
    oldestOverdueDueDate: string | null;
  } | null;
  /** Highest DPD on the grid — the worst any month ever reached. */
  worstDpd: number;
}
