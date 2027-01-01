import type { LedgerEntryRow } from "./ledger.repository";
import type { BalanceBifurcation, ReceiptAllocation } from "./ledger.types";

/**
 * Receipt appropriation for one loan's ledger: which month's interest, and
 * how much principal, each Receipt settled — and so what every running
 * balance is made of.
 *
 * The ledger is walked in its own posted order (entryDate, then sequenceNo),
 * and the balance is kept as principal plus one bucket per accrual month:
 *
 *   Payment           adds to principal.
 *   Journal Interest  opens (or adds to) its accrual month's bucket, and is
 *                     paid at once from any advance interest being held.
 *   Journal TDS       comes off that same month's bucket — the TDS is
 *                     deducted at source, so only the net is owed to us.
 *   Receipt           clears the buckets oldest-first, and whatever is left
 *                     over is held as advance interest.
 *
 * Money left over reduces principal only as far as somebody has approved it as
 * a principal repayment (receipt_splits). The rest, approved as advance
 * interest or still waiting for approval, is held and pays later interest.
 * Principal plus the buckets less the advance held always adds up to the
 * running balance, so the bifurcation shown beside a row ties to its balance.
 *
 * Pure, with no database access — the DPD grid and the Loans list both
 * appropriate receipts through this one walk, so they can never disagree
 * with the Ledger about what has been paid.
 */

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** One accrual month's interest obligation, as the walk leaves it. */
export interface InterestObligation {
  /** First of the accrual month, YYYY-MM-DD. */
  month: string;
  /** The day the month's Interest journal was posted — when it fell due. */
  dueDate: string;
  /** Gross interest posted for the month, before TDS. */
  grossAmount: number;
  /** TDS applied to this month — deducted at source, so never owed to us. */
  tdsAmount: number;
  /** Interest net of its TDS: what the borrower has to remit for the month. */
  netAmount: number;
  /** Settled out of this month by the receipts appropriated to it. */
  paidAmount: number;
  /** Still unpaid on it. */
  remaining: number;
}

export interface LedgerAllocation {
  /** What the running balance is made of immediately after each entry, by entry id. */
  bifurcationAfter: Map<string, BalanceBifurcation>;
  /** How each Receipt (and any TDS left over) was appropriated, by entry id. */
  receipts: Map<string, ReceiptAllocation>;
  /** Every movement of the advance held, dated by the entry that moved it. */
  advanceChanges: Array<{ date: string; delta: number }>;
  /** Every month's obligation after the last entry walked, oldest first. */
  obligations: InterestObligation[];
  /** What the closing balance is made of. */
  closing: BalanceBifurcation;
}

interface Bucket {
  month: string;
  dueDate: string;
  gross: number;
  tds: number;
  paid: number;
  /** The part of `paid` that came out of advance interest. */
  fromAdvance: number;
}

const remainingOf = (b: Bucket): number => round2(b.gross - b.tds - b.paid);

/** The month a journal row accrues for — its accrualMonth, or its own date's month for a row without one. */
function monthOf(entry: LedgerEntryRow): string {
  return entry.accrualMonth ?? `${entry.entryDate.slice(0, 7)}-01`;
}

/**
 * Appropriates every Receipt in `entries`, which must already be in posted
 * order (as every ledger repository read returns them).
 */
export function allocateLedger(entries: LedgerEntryRow[]): LedgerAllocation {
  let principal = 0;
  const buckets = new Map<string, Bucket>();
  const bifurcationAfter = new Map<string, BalanceBifurcation>();
  const receipts = new Map<string, ReceiptAllocation>();
  const advanceChanges: LedgerAllocation["advanceChanges"] = [];
  let advance = 0;
  let addedPending = 0;

  const sortedBuckets = (): Bucket[] => [...buckets.values()].sort((a, b) => (a.month < b.month ? -1 : 1));

  const snapshot = (): BalanceBifurcation => ({
    principal: round2(principal),
    interest: sortedBuckets()
      .map((b) => ({ month: b.month, amount: remainingOf(b) }))
      .filter((b) => b.amount !== 0),
    advance: round2(advance),
    advancePending: round2(Math.max(Math.min(advance, addedPending), 0)),
  });

  const moveAdvance = (date: string, delta: number): void => {
    if (delta === 0) return;
    advance = round2(advance + delta);
    advanceChanges.push({ date, delta });
  };

  /*
   * Money beyond the interest due. It comes off principal only by the amount
   * approved for that; an approval that no longer adds up to the money left
   * over (an earlier entry changed) is ignored and asked for again.
   */
  const takeSurplus = (entry: LedgerEntryRow, surplus: number, allocation: ReceiptAllocation): void => {
    if (surplus <= 0) return;

    const split = entry.split;
    const approved =
      split != null && round2(Number(split.principalAmount) + Number(split.advanceAmount)) === surplus;
    const toPrincipal = approved ? Number(split.principalAmount) : 0;

    principal = round2(principal - toPrincipal);
    allocation.principal = toPrincipal;
    allocation.advance = round2(surplus - toPrincipal);
    allocation.approval = approved ? "APPROVED" : "PENDING";
    if (!approved) addedPending = round2(addedPending + allocation.advance);
    moveAdvance(entry.entryDate, allocation.advance);
  };

  for (const entry of entries) {
    const debit = Number(entry.debit ?? 0);
    const credit = Number(entry.credit ?? 0);

    switch (entry.vchType) {
      case "PAYMENT":
        principal = round2(principal + debit);
        break;

      case "JOURNAL_INTEREST": {
        const month = monthOf(entry);
        const bucket = buckets.get(month);
        if (bucket) bucket.gross = round2(bucket.gross + debit);
        else buckets.set(month, { month, dueDate: entry.entryDate, gross: debit, tds: 0, paid: 0, fromAdvance: 0 });

        for (const open of sortedBuckets()) {
          const used = round2(Math.max(Math.min(advance, remainingOf(open)), 0));
          open.paid = round2(open.paid + used);
          open.fromAdvance = round2(open.fromAdvance + used);
          moveAdvance(entry.entryDate, -used);
        }
        break;
      }

      case "JOURNAL_TDS": {
        const bucket = buckets.get(monthOf(entry));
        let applied = bucket ? Math.max(Math.min(credit, remainingOf(bucket)), 0) : 0;
        if (bucket) {
          bucket.tds = round2(bucket.tds + applied);
          // Advance interest that had covered the part TDS now covers goes
          // back to being held.
          const released = round2(Math.max(Math.min(credit - applied, bucket.fromAdvance), 0));
          bucket.tds = round2(bucket.tds + released);
          bucket.paid = round2(bucket.paid - released);
          bucket.fromAdvance = round2(bucket.fromAdvance - released);
          moveAdvance(entry.entryDate, released);
          applied = round2(applied + released);
        }
        // TDS beyond even that is money over, like any other.
        const surplus = round2(credit - applied);
        if (surplus > 0) {
          const allocation: ReceiptAllocation = { interest: [], principal: 0, advance: 0, approval: null };
          takeSurplus(entry, surplus, allocation);
          receipts.set(entry.id, allocation);
        }
        break;
      }

      case "RECEIPT": {
        let left = credit;
        const allocation: ReceiptAllocation = { interest: [], principal: 0, advance: 0, approval: null };

        for (const bucket of sortedBuckets()) {
          if (left <= 0) break;
          const owed = remainingOf(bucket);
          if (owed <= 0) continue;

          const applied = round2(Math.min(left, owed));
          bucket.paid = round2(bucket.paid + applied);
          left = round2(left - applied);
          allocation.interest.push({ month: bucket.month, amount: applied, cleared: remainingOf(bucket) <= 0 });
        }

        takeSurplus(entry, left, allocation);
        receipts.set(entry.id, allocation);
        break;
      }
    }

    bifurcationAfter.set(entry.id, snapshot());
  }

  const obligations = sortedBuckets().map((b) => ({
    month: b.month,
    dueDate: b.dueDate,
    grossAmount: round2(b.gross),
    tdsAmount: round2(b.tds),
    netAmount: round2(b.gross - b.tds),
    paidAmount: round2(b.paid),
    remaining: remainingOf(b),
  }));

  return { bifurcationAfter, receipts, advanceChanges, obligations, closing: snapshot() };
}
