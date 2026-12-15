/**
 * A loan's borrower roster — who carries the loan, and for what share.
 *
 * Mirrors backend/src/modules/loan-borrower/loan-borrower.types.ts. Nothing
 * here is computed in the browser: the share, the role and the allocated
 * principal all arrive from the server, so this screen and the ledger can
 * never disagree about who is on a loan.
 */

export type LoanBorrowerRole = "PRIMARY" | "JOINT";

export interface LoanBorrower {
  id: string;
  loanId: string;
  borrowerId: string;
  role: LoanBorrowerRole;
  /** Percentage of the loan, as a decimal string with up to 4 places. */
  sharePercent: string;
  status: "ACTIVE" | "INACTIVE";
  notes: string | null;
  borrowerName: string;
  borrowerCode: string;
  borrowerType: string;
  phone: string | null;
  email: string | null;
  /**
   * Sanctioned amount × share — what this borrower is down for. It is NOT
   * their outstanding balance, which is read off their own ledger entries.
   */
  allocatedPrincipal: number;
}

/** A loan a borrower is party to — the Borrower page's own read. */
export interface BorrowerLoanParticipation {
  loanId: string;
  loanAccountNumber: string;
  loanStatus: string | null;
  role: LoanBorrowerRole;
  sharePercent: string;
  status: "ACTIVE" | "INACTIVE";
  sanctionedAmount: string;
  allocatedPrincipal: number;
}

/**
 * What a roster write answers with: the roster as it now stands, plus the
 * change request raised instead when the user may not apply it themselves.
 * `pendingChangeRequest` non-null means nothing changed yet — it is waiting
 * for approval, and `roster` is still the old one.
 */
export interface RosterChangeResult {
  roster: LoanBorrower[];
  pendingChangeRequest: { id: string; status: string } | null;
}

export interface AddLoanBorrowerInput {
  borrowerId: string;
  sharePercent: number;
  notes?: string;
  /** The shares the borrowers already on the loan move to, keyed by borrower id. */
  rebalance?: Record<string, number>;
}

export interface UpdateLoanBorrowerInput {
  sharePercent?: number;
  status?: "ACTIVE" | "INACTIVE";
  notes?: string | null;
  rebalance?: Record<string, number>;
}

/* ------------------------------------------------------------------ */
/* Roster as the loan form holds it                                    */
/*                                                                     */
/* Shares are carried as strings like every other form field, so a     */
/* half-typed "3." is not thrown away mid-keystroke. They are turned   */
/* into numbers once, on submit.                                       */
/* ------------------------------------------------------------------ */

export interface RosterDraftRow {
  borrowerId: string;
  role: LoanBorrowerRole;
  sharePercent: string;
}

export const SINGLE_BORROWER_DRAFT: RosterDraftRow[] = [
  { borrowerId: "", role: "PRIMARY", sharePercent: "100" },
];

/** Shares compared as whole basis points, exactly as the API validates them. */
const basisPoints = (percent: string): number => Math.round((Number(percent) || 0) * 10_000);

const TOTAL_BASIS_POINTS = 1_000_000;

export interface RosterCheck {
  totalPercent: number;
  isExact: boolean;
  /** What is wrong with the roster, in the operator's words. Null when nothing is. */
  problem: string | null;
}

/**
 * The same three rules the API enforces, checked here so the form can say so
 * before it is submitted: exactly one primary, no borrower twice, shares
 * totalling exactly 100%. The server checks them again regardless — this is
 * for the user, not for safety.
 */
export function checkRoster(rows: RosterDraftRow[]): RosterCheck {
  const totalBp = rows.reduce((sum, r) => sum + basisPoints(r.sharePercent), 0);
  const totalPercent = totalBp / 10_000;
  const isExact = totalBp === TOTAL_BASIS_POINTS;

  const asPercent = `${Number(totalPercent.toFixed(4))}%`;
  let problem: string | null = null;

  if (rows.length === 0) {
    problem = "A loan must have at least one borrower.";
  } else if (rows.some((r) => !r.borrowerId)) {
    problem = "Every row must name a borrower.";
  } else if (new Set(rows.map((r) => r.borrowerId)).size !== rows.length) {
    problem = "The same borrower is on the loan twice.";
  } else if (rows.filter((r) => r.role === "PRIMARY").length !== 1) {
    problem = "Exactly one borrower must be the primary borrower.";
  } else if (totalBp < TOTAL_BASIS_POINTS) {
    problem = `Allocation totals ${asPercent}, which is incomplete — it must total exactly 100%.`;
  } else if (totalBp > TOTAL_BASIS_POINTS) {
    problem = `Allocation totals ${asPercent}, which exceeds 100% — it must total exactly 100%.`;
  }

  return { totalPercent, isExact, problem };
}

/**
 * Restates the given shares so they total exactly 100%, keeping the ratio they
 * already stand in — the browser-side twin of shareSplit.ts's rebalanceToFull,
 * used to propose the other borrowers' new shares when one is added or
 * removed. Nothing is written until the user submits it.
 */
export function rebalanceToFull(rows: { borrowerId: string; sharePercent: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  if (rows.length === 0) return out;

  const total = rows.reduce((sum, r) => sum + r.sharePercent, 0);

  // Nobody holds anything: spread it evenly rather than divide by zero.
  if (total <= 0) {
    const each = Math.floor(1_000_000 / rows.length);
    let left = 1_000_000 - each * rows.length;
    for (const row of rows) {
      const bp = each + (left > 0 ? 1 : 0);
      if (left > 0) left -= 1;
      out[row.borrowerId] = bp / 10_000;
    }
    return out;
  }

  // Scale to basis points, then hand the rounding remainder to the largest
  // holders, so the restated shares total exactly 100 and nobody's relative
  // position moves.
  const scaled = rows.map((r) => {
    const exact = (r.sharePercent / total) * 1_000_000;
    return { borrowerId: r.borrowerId, floor: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let left = 1_000_000 - scaled.reduce((sum, s) => sum + s.floor, 0);
  const order = [...scaled].sort((a, b) => b.remainder - a.remainder || a.borrowerId.localeCompare(b.borrowerId));
  const bonus = new Set<string>();
  for (const s of order) {
    if (left <= 0) break;
    bonus.add(s.borrowerId);
    left -= 1;
  }

  for (const s of scaled) out[s.borrowerId] = (s.floor + (bonus.has(s.borrowerId) ? 1 : 0)) / 10_000;
  return out;
}
