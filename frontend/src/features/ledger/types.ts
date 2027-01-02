import type { LoanBorrower } from "../loan-borrowers/types";

export type LedgerVchType = "PAYMENT" | "RECEIPT" | "JOURNAL_INTEREST" | "JOURNAL_TDS";

export interface LedgerEntry {
  id: string;
  loanId: string;
  /**
   * The one borrower this row is on. A borrower's ledger is these rows
   * filtered by it; the consolidated ledger is the same rows unpartitioned —
   * which is why the parts always add up to the whole.
   */
  borrowerId: string;
  /** The money event this row is part of, when it was one event split across borrowers. */
  transactionId: string | null;
  entryDate: string;
  narration: string | null;
  vchType: LedgerVchType;
  vchNo: string;
  debit: string | null;
  credit: string | null;
  pairedEntryId: string | null;
  accrualMonth: string | null;
  ratePercent: string | null;
  isSystemGenerated: boolean;
  /** Day-count basis this entry was accrued under. Null on rows posted before it was snapshotted. */
  interestBasis: string | null;
  includeOpeningClosingDays: boolean | null;
  /** MANUAL: recorded on the Ledger tab. SYSTEM: the ledger's own month-end interest/TDS. IMPORT: from an imported sheet. */
  source: "MANUAL" | "SYSTEM" | "IMPORT";
  /** The voucher type and number the imported sheet printed. Null unless imported. */
  sourceVchType: string | null;
  sourceVchNo: string | null;
  /** When the entry was locked, and null while it is not. Every imported entry is locked as it is posted. */
  lockedAt: string | null;
  /** Imported from a ledger sheet, so read-only for good. Only removing the whole import takes it out. */
  isLocked: boolean;
  /**
   * May be edited or removed: a Payment or Receipt recorded by hand. Decided
   * server-side (modules/ledger/entryRules.ts) and sent with the row, so the
   * Edit button and the API can never disagree about it.
   */
  isEditable: boolean;
  /** Why the entry cannot be changed, to show the user. Null when it can. */
  lockReason: string | null;
  /** Dated after today: shown, but counted in no figure until its date arrives. */
  isScheduled: boolean;
  /** Computed cumulative running balance, attached server-side — never independently stored. */
  balance: number;
  /** What `balance` is made of right after this entry: principal plus each month's unpaid net interest. */
  bifurcation: BalanceBifurcation;
  /** On a Receipt, how it was appropriated — interest oldest month first, then principal. Null on every other row. */
  allocation: ReceiptAllocation | null;
}

/**
 * A ledger balance split into principal and each accrual month's interest
 * (net of TDS) still unpaid. The parts always add up to the balance.
 */
export interface BalanceBifurcation {
  /** Negative only when receipts have paid back more than was lent. */
  principal: number;
  /** Oldest first; fully-paid months are left out. `month` is the first of the accrual month, YYYY-MM-DD. */
  interest: Array<{ month: string; amount: number }>;
  /** Advance interest held, which comes off the parts above. */
  advance: number;
  /** The part of `advance` nobody has approved yet. */
  advancePending: number;
}

/** What a recorded, edited or removed entry came to: done, or waiting for approval. */
export interface LedgerWriteResult {
  pendingChangeRequest: { id: string } | null;
}

/** An entry whose left-over money nobody has approved yet. */
export interface PendingSplit {
  loanId: string;
  loanAccountNumber: string;
  borrowerName: string;
  entryId: string;
  vchNo: string;
  entryDate: string;
  amount: number;
}

export interface ReceiptAllocation {
  /** `cleared` is true when this receipt finished paying off the month. */
  interest: Array<{ month: string; amount: number; cleared: boolean }>;
  /** Approved as principal repayment. */
  principal: number;
  /** Held as advance interest. */
  advance: number;
  /** Where the money left over stands. Null when nothing was left over. */
  approval: "PENDING" | "APPROVED" | null;
}

/**
 * The interest configuration this ledger is accruing at, read from the Loan
 * module. Display only — there is no write path back from the Ledger.
 */
export interface LedgerSettings {
  loanId: string;
  /** The rates and day-count actually in effect today, from the current interest configuration. */
  currentInterestRatePercent: string;
  currentTdsRatePercent: string;
  interestBasis: string;
  includeOpeningClosingDays: boolean;
}

/**
 * One money event on a loan, recorded once and split across its borrowers.
 * Its entries always add up to `totalAmount` exactly — checked before any of
 * them is written, so a split can never be saved a paisa out.
 */
export interface LedgerTransaction {
  id: string;
  loanId: string;
  txnDate: string;
  txnType: "PAYMENT" | "RECEIPT";
  totalAmount: string;
  narration: string | null;
  createdBy: string | null;
  createdAt: string | null;
}

export interface LoanLedger {
  entries: LedgerEntry[];
  settings: LedgerSettings;
  /** Who is on the loan, so the borrower selector needs no second request. */
  borrowers: LoanBorrower[];
  /** The borrower whose ledger this is, or null for the loan's consolidated ledger. */
  scope: string | null;
  transactions: LedgerTransaction[];
}

export interface CreateEntryInput {
  entryDate: string;
  vchType: "PAYMENT" | "RECEIPT";
  amount: number;
  narration?: string;
  /**
   * Whose entry this is. A receipt belongs to the borrower who actually paid,
   * so it is named rather than divided. A loan with one borrower may leave it
   * out, there being only one possible answer.
   */
  borrowerId?: string;
}

/**
 * A loan-level money event, split across the loan's borrowers.
 *
 * `splits` omitted: the roster's own shares decide. Given: used verbatim, and
 * it must add up to `totalAmount` to the paisa — the API refuses anything
 * else, so the consolidated figure and its parts cannot drift.
 */
export interface CreateTransactionInput {
  txnDate: string;
  txnType: "PAYMENT" | "RECEIPT";
  totalAmount: number;
  narration?: string;
  splits?: Array<{ borrowerId: string; amount: number }>;
}

export interface RecordTransactionResult {
  transaction: { transactionId: string; totalAmount: number; entries: LedgerEntry[] } | null;
  /** Non-null means nothing was recorded yet — it is held for approval. */
  pendingChangeRequest: { id: string; status: string } | null;
}

/* ------------------------------------------------------------------ */
/* Borrower-wise obligations                                           */
/*                                                                     */
/* What each borrower owes month by month. There is no stored          */
/* schedule: a month's obligation IS its month-end interest journal,   */
/* net of TDS, and the backend reads how receipts were appropriated    */
/* against those months with the same walk the ledger and DPD use.     */
/* Nothing is duplicated, so nothing can drift.                        */
/* ------------------------------------------------------------------ */

export interface BorrowerInstallment {
  /** First of the accrual month, YYYY-MM-DD. */
  month: string;
  /** The day the month's interest journal posted — when it fell due. */
  dueDate: string;
  grossInterest: number;
  tds: number;
  /** What has to be remitted for the month: interest net of TDS. */
  amountDue: number;
  amountPaid: number;
  amountRemaining: number;
  status: "PAID" | "PART_PAID" | "UNPAID";
  isOverdue: boolean;
}

export interface BorrowerSchedule {
  borrowerId: string;
  installments: BorrowerInstallment[];
  totalDue: number;
  totalPaid: number;
  totalRemaining: number;
}

export interface LoanSchedules {
  asOf: string;
  /** The loan as a whole. Its totals are the sum of the borrowers' — the same rows, unpartitioned. */
  consolidated: BorrowerSchedule;
  borrowers: BorrowerSchedule[];
}

/**
 * An edit to a hand-recorded Payment or Receipt. Only these four fields may
 * change; everything else on an entry is derived or system-managed, and the
 * backend accepts no other key. Send only what changed.
 */
export interface UpdateEntryInput {
  entryDate?: string;
  vchType?: "PAYMENT" | "RECEIPT";
  amount?: number;
  /** Empty or null clears the narration. */
  narration?: string | null;
}

/* ------------------------------------------------------------------ */
/* DPD history                                                         */
/*                                                                     */
/* Month-by-month Days Past Due for one loan. A null month is "X" -    */
/* outside the loan's life, which is not the same as a month with      */
/* nothing overdue (0).                                                */
/* ------------------------------------------------------------------ */

/** RBI asset classification, derived from DPD: STD 0, SMA-0 1-30, SMA-1 31-60, SMA-2 61-90, NPA 90+. */
export type DpdClassification = "STD" | "SMA-0" | "SMA-1" | "SMA-2" | "NPA";

export interface DpdMonth {
  /**
   * The highest days past due reached on any day of this month - the Maximum
   * DPD. Interest due 30 June and paid 4 July reads 0 for June and 4 for
   * July. Part-payments count proportionally.
   */
  dpd: number;
  classification: DpdClassification;
  /** The day in the month the DPD peaked, or null when nothing was past due in it. */
  peakDate: string | null;
  /** Balance: net interest still unpaid at the month's close (at today, for the month in progress), in rupees. */
  amountOverdue: number;
  /** The month still in progress - its figure is still moving. */
  isCurrentMonth: boolean;
}

export interface DpdYearRow {
  year: number;
  /** Twelve entries, Jan..Dec. Null renders as "X". */
  months: Array<DpdMonth | null>;
}

export interface DpdGrid {
  loanId: string;
  /** Whose DPD this is, or null for the loan's consolidated DPD. */
  borrowerId?: string | null;
  /** One row per year from the loan's first ledger entry to its maturity. Empty when the ledger is. */
  years: DpdYearRow[];
  /** The month in progress - the same cell the grid shows for it, not a separate live figure. */
  current: {
    dpd: number;
    classification: DpdClassification;
    peakDate: string | null;
    amountOverdue: number;
    oldestOverdueDueDate: string | null;
  } | null;
  /** The worst DPD any month on the grid ever reached. */
  worstDpd: number;
}

/* ------------------------------------------------------------------ */
/* Loan snapshot - every money figure about a loan as at one date,     */
/* read off its ledger. The backend computes it once (ledger/          */
/* snapshot.ts); every screen shows these figures, never its own.      */
/* ------------------------------------------------------------------ */

export interface LoanSnapshot {
  asOf: string;
  hasEntries: boolean;
  bifurcation: BalanceBifurcation;
  principalOutstanding: number;
  /** Interest posted (net of TDS) and not yet received. */
  interestOutstanding: number;
  /** Advance interest held, approved or awaiting approval. */
  advanceHeld: number;
  /** Principal plus unpaid interest less advance held - always equals the ledger balance. */
  totalPayable: number;
  closingBalance: number;
  amountOverdue: number;
  dpd: number;
  classification: DpdClassification;
  oldestOverdueDueDate: string | null;
  nextDueDate: string | null;
  totalDisbursed: number;
  totalReceived: number;
  totalInterest: number;
  totalTds: number;
  firstDisbursementDate: string | null;
  lastReceiptDate: string | null;
}

/* ------------------------------------------------------------------ */
/* Interest accrued till today                                         */
/*                                                                     */
/* Interest the loan has earned through the as-of date, posted and     */
/* not yet posted together. The ledger posts interest only at          */
/* month-end, so on any other day part of what has been earned has no  */
/* Journal row yet; the backend walks it with the same interest engine */
/* a real posting uses (modules/ledger/accrual.ts) and sends the       */
/* figure here. Nothing is recalculated in the browser.                */
/*                                                                     */
/* Three different figures, never to be read as one:                   */
/*   accrued - earned through today, posted or not.                    */
/*   due     - posted, net of TDS, and still unpaid.                   */
/*   overdue - due, and already past its due date.                     */
/* ------------------------------------------------------------------ */

/** One month with no interest journal yet, as the backend accrued it. */
export interface UnpostedAccrualMonth {
  /** First of the accrual month, YYYY-MM-DD. */
  month: string;
  /** Where the accrual stops: the month's end, or the as-of date for the month in progress. */
  accruedThrough: string;
  interestAmount: number;
  tdsAmount: number;
  interestRatePercent: number;
  interestBasis: string;
  includeOpeningClosingDays: boolean;
  /** False for the month in progress, whose figure is still moving. */
  isComplete: boolean;
}

export interface InterestAccrual {
  asOf: string;
  /** First day of the earliest month the loan accrues for. Null while there is nothing to accrue on. */
  accrualStartDate: string | null;
  /** Interest earned through `asOf`, gross of TDS. */
  interestAccruedTillToday: number;
  /** The part of it carried by posted Journal Interest rows. */
  postedInterest: number;
  /** The part accrued since the last posted month, with no journal yet. */
  unpostedInterest: number;
  unpostedTds: number;
  /** First day of the unposted stretch. Null when nothing is accruing beyond what is posted. */
  unpostedFrom: string | null;
  unpostedMonths: UnpostedAccrualMonth[];
  /** Entry date of the latest interest journal posted on or before `asOf`. */
  lastPostedAccrualDate: string | null;
  lastPostedAccrualMonth: string | null;
  /** TDS deducted at source on accrued interest. */
  tdsAdjusted: number;
  /** Interest settled by receipts, as the appropriation waterfall allocated them. */
  interestPaid: number;
  /** Posted interest, net of TDS, still unpaid — the snapshot's `interestOutstanding`. */
  interestDue: number;
  /** Of `interestDue`, the part already past its due date. */
  interestOverdue: number;
  /** The rate and day-count the accrual ran at. Null when the loan has never accrued and is not accruing. */
  interestRatePercent: number | null;
  interestBasis: string | null;
  includeOpeningClosingDays: boolean | null;
}
