import { getEntriesForLoan, getLoanMaturityDate } from "./ledger.repository";
import { syncMissingMonthEndJournals } from "./ledger.service";
import type { DpdGrid, DpdMonth, DpdYearRow } from "./ledger.types";
import { computeDpdAsOf, computeMaxDpd } from "./dpd";

/**
 * The Ledger's month-by-month DPD History grid. The DPD figure itself is
 * computed in dpd.ts (pure); this module only reads the ledger and lays the
 * figure out month by month.
 *
 * Each cell is the MAXIMUM DPD the ledger reached on any day of that month,
 * not its DPD at month-end. Interest due on 30 June and paid on 4 July was
 * four days late, so June reads 0 and July reads 4 — clearing the overdue
 * later in the month does not erase it. Month-end sampling used to.
 *
 * There is one DPD figure, not a live one and a historical one. `current` is
 * the month-in-progress cell, computed the same way, and the loan snapshot
 * (snapshot.ts) reports that same maximum, so the Loans list, the dashboard
 * and this grid cannot disagree.
 *
 * A cell's Balance stays the amount actually still overdue at the month's
 * close (at today, for the month in progress). Taking a maximum changes the
 * days, never the rupees.
 *
 * Nothing is stored. The ledger is the record, and it recomputes its own
 * month-end journals when a backdated entry lands, so any copy of the answer
 * taken earlier would silently drift from it.
 */

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseIsoDate(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y!, m! - 1, d!);
}

function firstOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function lastDayOfMonth(monthStart: Date): Date {
  return new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0);
}

function nextMonth(monthStart: Date): Date {
  return new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 1);
}

/**
 * The DPD History grid for one loan — or, given a borrower, for that borrower
 * alone: one row per year of the loan's life, one cell per month.
 *
 * The grid runs from the month of the loan's first ledger entry to the month
 * it matures — or to the current month, if it has run past maturity. Months
 * outside that span are not shown at all; months inside it that have not yet
 * arrived render as "X", as does any month before the first entry. Each
 * elapsed month reports its own highest DPD; the month in progress reports
 * the highest reached so far and is marked as such.
 */
export async function getDpdGrid(loanId: string, borrowerId?: string): Promise<DpdGrid> {
  // Idempotent. The Ledger read does this too, but the two are fetched
  // side by side, and a month with no Interest journal has no obligation.
  await syncMissingMonthEndJournals(loanId);

  const maturityDate = await getLoanMaturityDate(loanId);

  // One borrower's grid is their own obligations against their own receipts;
  // the loan's grid is every row unpartitioned, exactly as before. The
  // measurement itself (dpd.ts) is the same walk either way — it is handed a
  // narrower list, not a different rule — so a loan with one borrower reads
  // identically whichever way it is asked for.
  const entries = await getEntriesForLoan(loanId, borrowerId);

  if (entries.length === 0) {
    return { loanId, borrowerId: borrowerId ?? null, years: [], current: null, worstDpd: 0 };
  }

  const today = new Date();
  const todayIso = toIsoDate(today);
  const currentMonth = firstOfMonth(today);
  const firstMonth = firstOfMonth(parseIsoDate(entries[0]!.entryDate));

  const maturityMonth = maturityDate ? firstOfMonth(parseIsoDate(maturityDate)) : currentMonth;
  const lastMonth = maturityMonth.getTime() > currentMonth.getTime() ? maturityMonth : currentMonth;

  const byMonth = new Map<string, DpdMonth>();
  for (let cursor = firstMonth; cursor.getTime() <= currentMonth.getTime(); cursor = nextMonth(cursor)) {
    const isCurrentMonth = cursor.getTime() === currentMonth.getTime();
    const monthStart = toIsoDate(cursor);
    const asOf = isCurrentMonth ? todayIso : toIsoDate(lastDayOfMonth(cursor));

    // Days: the highest the month ever reached. Rupees: what was genuinely
    // still overdue when it closed. The two answer different questions and
    // are deliberately measured at different moments.
    const { dpdDays, classification, peakDate } = computeMaxDpd(entries, monthStart, asOf);
    const { amountOverdue } = computeDpdAsOf(entries, asOf);

    byMonth.set(monthStart, { dpd: dpdDays, classification, peakDate, amountOverdue, isCurrentMonth });
  }

  const years: DpdYearRow[] = [];
  for (let year = firstMonth.getFullYear(); year <= lastMonth.getFullYear(); year++) {
    years.push({
      year,
      months: Array.from({ length: 12 }, (_, i) => {
        const key = `${year}-${String(i + 1).padStart(2, "0")}-01`;
        return byMonth.get(key) ?? null;
      }),
    });
  }

  // The headline is the month-in-progress cell itself, so the one number
  // shown here is the one number shown on the grid and on the Loans list.
  const thisMonth = byMonth.get(toIsoDate(currentMonth));
  const live = computeDpdAsOf(entries, todayIso);

  return {
    loanId,
    borrowerId: borrowerId ?? null,
    years,
    current: {
      dpd: thisMonth?.dpd ?? 0,
      classification: thisMonth?.classification ?? "STD",
      peakDate: thisMonth?.peakDate ?? null,
      amountOverdue: live.amountOverdue,
      oldestOverdueDueDate: live.oldestOverdueDueDate,
    },
    worstDpd: [...byMonth.values()].reduce((max, m) => Math.max(max, m.dpd), 0),
  };
}
