import { describe, expect, it } from "vitest";

import type { LedgerEntryRow } from "./ledger.repository";
import type { LedgerVchType } from "./ledger.types";
import { computeDpdAsOf, computeDpdOnDay, computeMaxDpd } from "./dpd";
import { computeLoanSnapshot } from "./snapshot";

/**
 * MAXIMUM DPD — the figure every screen shows.
 *
 * A month reports the highest DPD its ledger reached on any day of it, not
 * its DPD at month end. Interest due on 30 June and settled on 4 July ran
 * four days late, so June reads 0 and July reads 4, and settling it does not
 * erase those days.
 */

let seq = 0;
function row(entryDate: string, vchType: LedgerVchType, debit: number | null, credit: number | null): LedgerEntryRow {
  seq += 1;
  return {
    id: `e${seq}`,
    loanId: "L",
    entryDate,
    narration: null,
    vchType,
    vchNo: String(seq),
    debit: debit === null ? null : String(debit),
    credit: credit === null ? null : String(credit),
    pairedEntryId: null,
    accrualMonth: null,
    ratePercent: null,
    interestBasis: null,
    includeOpeningClosingDays: null,
    isSystemGenerated: false,
    sequenceNo: seq,
    createdAt: null,
    updatedAt: null,
    deletedAt: null,
  } as LedgerEntryRow;
}

/** The month's maximum, the way the grid asks for it. */
const monthMax = (entries: LedgerEntryRow[], month: string, lastDay: string) =>
  computeMaxDpd(entries, `${month}-01`, `${month}-${lastDay}`);

describe("interest due 30 June, paid 4 July", () => {
  const entries = [
    row("2026-06-01", "PAYMENT", 100_000, null),
    row("2026-06-30", "JOURNAL_INTEREST", 1_000, null),
    row("2026-07-04", "RECEIPT", null, 1_000),
  ];

  it("leaves June at 0 — the obligation had no day in June to be paid in", () => {
    const june = monthMax(entries, "2026-06", "30");
    expect(june.dpdDays).toBe(0);
    expect(june.peakDate).toBeNull();
  });

  it("reads July as 4, the days it actually ran late", () => {
    const july = monthMax(entries, "2026-07", "31");
    expect(july.dpdDays).toBe(4);
    expect(july.peakDate).toBe("2026-07-04");
    expect(july.oldestOverdueDueDate).toBe("2026-06-30");
  });

  it("does not let the receipt erase the days, which month-end sampling did", () => {
    // What the grid used to show for July: nothing, because by 31 July the
    // receipt had cleared it.
    expect(computeDpdAsOf(entries, "2026-07-31").dpdDays).toBe(0);
    expect(monthMax(entries, "2026-07", "31").dpdDays).toBe(4);
  });

  it("goes back to 0 in August, once the month has nothing late in it", () => {
    expect(monthMax(entries, "2026-08", "31").dpdDays).toBe(0);
  });
});

describe("interest due 30 September, paid 12 October", () => {
  const entries = [
    row("2026-09-01", "PAYMENT", 100_000, null),
    row("2026-09-30", "JOURNAL_INTEREST", 1_000, null),
    row("2026-10-12", "RECEIPT", null, 1_000),
  ];

  it("leaves September at 0 and reads October as 12", () => {
    expect(monthMax(entries, "2026-09", "30").dpdDays).toBe(0);
    const october = monthMax(entries, "2026-10", "31");
    expect(october.dpdDays).toBe(12);
    expect(october.peakDate).toBe("2026-10-12");
  });
});

describe("computeDpdOnDay", () => {
  const entries = [
    row("2026-06-30", "JOURNAL_INTEREST", 1_000, null),
    row("2026-07-04", "RECEIPT", null, 1_000),
  ];

  it("counts the day of settlement as a day late, not as settled", () => {
    expect(computeDpdOnDay(entries, "2026-07-04").dpdDays).toBe(4);
    // The day after, the receipt is in and nothing is late.
    expect(computeDpdOnDay(entries, "2026-07-05").dpdDays).toBe(0);
  });

  it("treats the day an obligation falls due as not yet overdue", () => {
    expect(computeDpdOnDay(entries, "2026-06-30").dpdDays).toBe(0);
    expect(computeDpdOnDay(entries, "2026-07-01").dpdDays).toBe(1);
  });
});

describe("a month that is never paid", () => {
  const entries = [
    row("2026-06-01", "PAYMENT", 100_000, null),
    row("2026-06-30", "JOURNAL_INTEREST", 1_000, null),
    row("2026-07-31", "JOURNAL_INTEREST", 1_000, null),
  ];

  it("keeps accumulating month on month", () => {
    // 30 Jun -> 31 Jul is 31 days, and the July journal is not overdue on the
    // day it posts.
    expect(monthMax(entries, "2026-07", "31").dpdDays).toBe(31);
    // August adds June's next stretch plus all of July's: 31 + 31.
    expect(monthMax(entries, "2026-08", "31").dpdDays).toBe(62);
  });
});

describe("a part payment", () => {
  const entries = [
    row("2026-06-01", "PAYMENT", 100_000, null),
    row("2026-06-30", "JOURNAL_INTEREST", 1_000, null),
    row("2026-07-20", "RECEIPT", null, 300),
  ];

  it("carries the unpaid share on, and peaks wherever that lands highest", () => {
    // On the morning of 20 July the whole 1,000 had been late 20 days: 20.
    expect(computeDpdOnDay(entries, "2026-07-20").dpdDays).toBe(20);
    // By 31 July only 700 is left, but it has aged 31 days: 31 x 0.7 = 21.7
    // -> 22. A part payment slows the count down; it does not cap it, so the
    // month's peak is the later day, not the day of the receipt.
    expect(computeDpdOnDay(entries, "2026-07-31").dpdDays).toBe(22);

    const july = monthMax(entries, "2026-07", "31");
    expect(july.dpdDays).toBe(22);
    expect(july.peakDate).toBe("2026-07-31");
    expect(july.amountOverdueAtPeak).toBe(700);

    // 700 of 1,000 still left: 30 Jun -> 31 Aug is 62 days x 0.7 = 43.4 -> 44.
    expect(monthMax(entries, "2026-08", "31").dpdDays).toBe(44);
  });
});

describe("the snapshot and the grid agree", () => {
  const entries = [
    row("2026-06-01", "PAYMENT", 100_000, null),
    row("2026-06-30", "JOURNAL_INTEREST", 1_000, null),
    row("2026-07-04", "RECEIPT", null, 1_000),
  ];

  it("reports the month's maximum as the loan's DPD, with the money as at the date", () => {
    const snapshot = computeLoanSnapshot(entries, "2026-07-31");
    expect(snapshot.dpd).toBe(4);
    expect(snapshot.classification).toBe("SMA-0");
    // Nothing is actually outstanding any more, and the rupees say so.
    expect(snapshot.amountOverdue).toBe(0);
  });
});

describe("an empty window", () => {
  it("is zero, never negative or missing", () => {
    expect(computeMaxDpd([], "2026-07-01", "2026-07-31").dpdDays).toBe(0);
    expect(computeMaxDpd([], "2026-07-31", "2026-07-01").peakDate).toBeNull();
  });
});
