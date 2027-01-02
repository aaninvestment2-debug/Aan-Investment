import { describe, expect, it, vi } from "vitest";
import type { LedgerEntryRow } from "../ledger/ledger.repository";
import { computeStatement, effectiveRates, periodOf, type RateRevision, type StatementInput } from "./statement";

const row = (id: string, entryDate: string, vchType: string, amount: number, extra = {}) =>
  ({
    id, entryDate, vchType, source: "IMPORT", accrualMonth: null, narration: null,
    debit: vchType === "PAYMENT" || vchType === "JOURNAL_INTEREST" ? String(amount) : null,
    credit: vchType === "RECEIPT" || vchType === "JOURNAL_TDS" ? String(amount) : null,
    ...extra,
  }) as unknown as LedgerEntryRow;

const rate: RateRevision = {
  annualRate: "36", tdsRatePercent: "10", interestBasis: "MONTHLY_RATE_ACTUAL_30",
  includeOpeningClosingDays: false, effectiveFrom: "2025-09-30", createdAt: null,
};

const run = (over: Partial<StatementInput> = {}) =>
  computeStatement({
    entries: [row("p", "2025-09-19", "PAYMENT", 2_200_000)],
    rates: [rate], asOf: "2026-12-30", frequency: "MONTHLY", method: "LOAN_BASIS",
    principalParts: new Map(), ...over,
  });

const month = (s: ReturnType<typeof run>, label: string) => s.periods.find((p) => p.label === label)!;

describe("independent interest calculation", () => {
  it("charges every calendar day on the loan's basis", () => {
    const s = run();
    expect(month(s, "Jan 2026").calculated).toBe(68_200);
    expect(month(s, "Feb 2026").calculated).toBe(61_600);
    expect(month(s, "Apr 2026").calculated).toBe(66_000);
  });

  it("charges exactly one month's interest per full month on the calendar-month method", () => {
    const s = run({ method: "CALENDAR_MONTH" });
    for (const label of ["Jan 2026", "Feb 2026", "Apr 2026"]) expect(month(s, label).calculated).toBe(66_000);
  });

  it("charges actual days over 365 when asked, whatever the loan's basis", () => {
    const s = run({ method: "ACTUAL_365" });
    expect(month(s, "Jan 2026").calculated).toBe(67_265.75);
    expect(month(s, "Feb 2026").calculated).toBe(60_756.16);
    expect(month(s, "Jan 2026").segments[0]!.formula).toContain("31 days ÷ 365");
  });

  it("starts the day after disbursement unless both end days count", () => {
    expect(month(run(), "Sep 2025").segments[0]).toMatchObject({ days: 1, principal: 0 });
    expect(month(run(), "Sep 2025").calculated).toBe(2_200_000 * 0.001 * 11);
    const inclusive = run({ rates: [{ ...rate, includeOpeningClosingDays: true }] });
    expect(month(inclusive, "Sep 2025").calculated).toBe(2_200_000 * 0.001 * 12);
  });

  it("counts the leap day", () => {
    const s = run({ asOf: "2028-04-01" });
    expect(month(s, "Feb 2028").segments.reduce((n, x) => n + x.days, 0)).toBe(29);
  });

  it("keeps principal unchanged by receipts unless marked as repayment", () => {
    const entries = [row("p", "2025-09-19", "PAYMENT", 2_200_000), row("r", "2026-01-15", "RECEIPT", 200_000)];
    expect(run({ entries }).principal).toBe(2_200_000);
    const marked = run({ entries, principalParts: new Map([["r", 100_000]]) });
    expect(marked.principal).toBe(2_100_000);
    expect(marked.totals.interestReceived).toBe(100_000);
    expect(month(marked, "Jan 2026").segments.map((x) => x.days)).toEqual([15, 16]);
  });

  it("reports interest received in advance as a negative outstanding", () => {
    const entries = [row("p", "2026-03-31", "PAYMENT", 2_200_000), row("r", "2026-04-01", "RECEIPT", 200_000)];
    const s = run({ entries, asOf: "2026-04-10" });
    expect(s.totals.outstanding).toBe(22_000 - 200_000);
  });

  it("compares the books with the calculation", () => {
    const entries = [
      row("p", "2025-09-19", "PAYMENT", 2_200_000),
      row("j", "2026-03-31", "JOURNAL_INTEREST", 198_000),
    ];
    const q = run({ entries, frequency: "QUARTERLY" }).periods.find((p) => p.start === "2026-01-01")!;
    expect(q).toMatchObject({ booked: 198_000, calculated: 198_000, difference: 0 });
  });

  it("applies a rate change from its effective date", () => {
    const s = run({ rates: [rate, { ...rate, annualRate: "24", effectiveFrom: "2026-01-16" }] });
    // 15 days at 36% (₹2,200 a day), then 16 days at 24%.
    expect(month(s, "Jan 2026").calculated).toBe(56_466.67);
  });

  it("names Indian financial-year quarters", () => {
    expect(periodOf("2026-04-01", "QUARTERLY").label).toBe("Q1 FY 2026-27 (Apr–Jun)");
    expect(periodOf("2026-02-10", "QUARTERLY").label).toBe("Q4 FY 2025-26 (Jan–Mar)");
  });

  it("ends the list with one upcoming period", () => {
    expect(run().periods.slice(-2).map((p) => p.status)).toEqual(["CURRENT", "NEXT"]);
  });
});

describe("request limits", () => {
  it("refuses an as-of date far enough off to stall the server", async () => {
    vi.mock("../../db", () => ({}));
    vi.mock("../auth/auth.middleware", () => ({ authenticate: () => {} }));
    const { querySchema } = await import("./statement.routes");
    expect(querySchema.safeParse({ asOf: "9999-12-31" }).success).toBe(false);
    expect(querySchema.safeParse({ asOf: "2027-03-31" }).success).toBe(true);
  });
});

describe("choosing a formula", () => {
  it("applies it whatever the loan's own basis", () => {
    expect(month(run({ method: "ACTUAL_360" }), "Jan 2026").calculated).toBe(68_200);
    const yearly: RateRevision = { ...rate, interestBasis: "ACTUAL_365" };
    expect(month(run({ rates: [yearly], method: "MONTHLY_30" }), "Feb 2026").calculated).toBe(61_600);
    expect(month(run({ rates: [yearly], method: "MONTHLY_30" }), "Feb 2026").segments[0]!.formula).toContain("÷ 30");
  });
});

describe("replaced settings", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 0, n));
  const fixed = (n: number): RateRevision => ({ ...rate, interestBasis: "FIXED_MONTHLY", createdAt: at(n) });
  const monthly = (n: number): RateRevision => ({ ...rate, createdAt: at(n) });

  it("ignores a Fixed Monthly setting replaced from the same date, also for earlier days", () => {
    const rates = [monthly(2), fixed(1)];
    expect(effectiveRates(rates)).toEqual([monthly(2)]);
    // The payment predates the effective date of 30 Sept 2025.
    expect(month(run({ rates }), "Sep 2025").calculated).toBe(2_200_000 * 0.001 * 11);
  });

  it("keeps it when it was switched back to, or still covers an earlier date", () => {
    expect(effectiveRates([fixed(1), monthly(2), fixed(3)])).toEqual([fixed(3)]);
    const earlier = { ...fixed(1), effectiveFrom: "2025-01-01" };
    expect(effectiveRates([monthly(2), earlier]).map((r) => r.interestBasis)).toContain("FIXED_MONTHLY");
  });
});
