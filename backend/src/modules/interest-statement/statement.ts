/**
 * INDEPENDENT INTEREST CALCULATION — what the loan's own terms say interest
 * should be, worked out day by day and compared with what is in the books.
 *
 * Pure and read-only. It posts nothing and changes no figure the ledger, the
 * schedule or DPD show. It deliberately differs from the ledger's month-end
 * posting:
 *
 *   - every calendar day is charged (31-day months have 31 days);
 *   - receipts reduce principal only by the part the reader marks as repayment;
 *   - interest is simple: unpaid interest is not added to principal.
 */

import { getDailyRateFraction } from "../interest/dailyRate";
import type { InterestBasis } from "../interest/interest.types";
import type { LedgerEntryRow } from "../ledger/ledger.repository";

export type Frequency = "MONTHLY" | "QUARTERLY";
/** LOAN_BASIS: the loan's stored day-count basis. CALENDAR_MONTH: a full month is exactly one month's interest. The others apply that formula whatever the loan's basis. */
export type Method = "LOAN_BASIS" | "CALENDAR_MONTH" | "ACTUAL_365" | "ACTUAL_360" | "MONTHLY_30";

/** The basis a chosen formula applies; the other methods keep the loan's own. */
const CHOSEN_BASIS: Partial<Record<Method, InterestBasis>> = {
  ACTUAL_365: "ACTUAL_365",
  ACTUAL_360: "ACTUAL_360",
  MONTHLY_30: "MONTHLY_RATE_ACTUAL_30",
};

export interface RateRevision {
  annualRate: string | number;
  tdsRatePercent: string | number;
  interestBasis: InterestBasis;
  includeOpeningClosingDays: boolean;
  effectiveFrom: string;
  createdAt: Date | null;
}

export interface Segment {
  from: string;
  to: string;
  days: number;
  principal: number;
  annualRate: number;
  basis: InterestBasis;
  /** What one year's (LOAN_BASIS) or one month's (CALENDAR_MONTH) interest is divided by. */
  divisor: number;
  interest: number;
  formula: string;
}

export interface Period {
  label: string;
  start: string;
  end: string;
  status: "PAST" | "CURRENT" | "NEXT";
  /** PAST and NEXT: the whole period. CURRENT: accrued up to the as-of date. */
  calculated: number;
  tds: number;
  segments: Segment[];
  /** Interest journals in the books for months inside this period. */
  booked: number;
  bookedByApp: number;
  /** booked − calculated. Null unless the period is over. */
  difference: number | null;
  /** CURRENT only: the figure if nothing changes before the period ends. */
  fullPeriod: number | null;
}

export interface StatementInput {
  entries: LedgerEntryRow[];
  rates: RateRevision[];
  asOf: string;
  frequency: Frequency;
  method: Method;
  /** Receipt entry id → the part of it that repaid principal. */
  principalParts: Map<string, number>;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/* Dates are handled as UTC midnights throughout, so no timezone can move a day. */
const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const toIso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => toIso(new Date(toDate(iso).getTime() + n * 86_400_000));
const daysInMonth = (iso: string) => {
  const d = toDate(iso);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The month or Indian financial-year quarter (April–March) containing a date. */
export function periodOf(iso: string, frequency: Frequency): { label: string; start: string; end: string } {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7)) - 1;
  const first = frequency === "MONTHLY" ? month : month - (month % 3);
  const length = frequency === "MONTHLY" ? 1 : 3;
  const start = toIso(new Date(Date.UTC(year, first, 1)));
  const end = toIso(new Date(Date.UTC(year, first + length, 0)));

  if (frequency === "MONTHLY") return { label: `${MONTHS[month]} ${year}`, start, end };

  const fyStart = month >= 3 ? year : year - 1;
  const quarter = (Math.floor((month + 9) / 3) % 4) + 1;
  return {
    label: `Q${quarter} FY ${fyStart}-${String(fyStart + 1).slice(2)} (${MONTHS[first]}–${MONTHS[first + 2]})`,
    start,
    end,
  };
}

/**
 * The revisions that still count, oldest first. One replaced by a later save
 * with the same effective date is dropped: it was a correction.
 */
export function effectiveRates(rates: RateRevision[]): RateRevision[] {
  const ordered = [...rates].sort(
    (a, b) =>
      a.effectiveFrom.localeCompare(b.effectiveFrom) || (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0),
  );
  return ordered.filter((r, i) => ordered[i + 1]?.effectiveFrom !== r.effectiveFrom);
}

/** The revision in force on a day; a day before all of them takes the earliest. */
function rateOn(rates: RateRevision[], iso: string): RateRevision {
  const ordered = effectiveRates(rates);
  return ordered.filter((r) => r.effectiveFrom <= iso).pop() ?? ordered[0]!;
}

/** The number each basis divides by, as shown in the working. */
const DIVISOR: Record<InterestBasis, number> = {
  ACTUAL_365: 365,
  ACTUAL_360: 360,
  MONTHLY_RATE_ACTUAL_30: 30,
  FIXED_MONTHLY: 30,
};

const inr = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

interface Walked {
  total: number;
  tds: number;
  segments: Segment[];
}

/** Charges every day from `from` to `to`, grouped into stretches where nothing changes. */
function walk(input: StatementInput, principalOn: (day: string) => number, from: string, to: string): Walked {
  const stretches: (Omit<Segment, "interest" | "formula"> & { raw: number; tdsRate: number; key: string })[] = [];

  for (let day = from; day <= to; day = addDays(day, 1)) {
    const rate = rateOn(input.rates, day);
    const annualRate = Number(rate.annualRate);
    const principal = principalOn(day);
    const calendar = input.method === "CALENDAR_MONTH";
    const basis = CHOSEN_BASIS[input.method] ?? rate.interestBasis;
    const divisor = calendar ? daysInMonth(day) : DIVISOR[basis];
    const daily = calendar ? annualRate / 12 / 100 / divisor : getDailyRateFraction(basis, annualRate);
    const tdsRate = Number(rate.tdsRatePercent);
    const key = [principal, annualRate, basis, divisor, tdsRate, calendar ? day.slice(0, 7) : ""].join("|");

    const last = stretches[stretches.length - 1];
    if (last && last.key === key) {
      last.to = day;
      last.days += 1;
      last.raw += principal * daily;
    } else {
      stretches.push({
        key, from: day, to: day, days: 1, principal, annualRate,
        basis, divisor, raw: principal * daily, tdsRate,
      });
    }
  }

  const segments = stretches.map(({ key: _key, raw, tdsRate: _tds, ...s }) => {
    const divisorText =
      input.method === "CALENDAR_MONTH"
        ? `12 months × ${s.days} days ÷ ${s.divisor} days in the month`
        : s.basis === "MONTHLY_RATE_ACTUAL_30"
          ? `12 months × ${s.days} days ÷ 30`
          : `${s.days} days ÷ ${s.divisor}`;
    const over = input.method === "CALENDAR_MONTH" || s.basis === "MONTHLY_RATE_ACTUAL_30" ? " ÷ " : " × ";
    return {
      ...s,
      interest: round2(raw),
      formula: `₹${inr(s.principal)} × ${s.annualRate}%${over}${divisorText} = ₹${inr(round2(raw))}`,
    };
  });

  return {
    total: round2(stretches.reduce((sum, s) => sum + s.raw, 0)),
    tds: round2(stretches.reduce((sum, s) => sum + (s.raw * s.tdsRate) / 100, 0)),
    segments,
  };
}

export function computeStatement(input: StatementInput) {
  const { asOf, frequency, principalParts } = input;
  // A scheduled entry dated after the as-of date has not happened yet.
  const entries = input.entries.filter((e) => e.entryDate <= asOf);
  const payments = entries.filter((e) => e.vchType === "PAYMENT");
  const receipts = entries.filter((e) => e.vchType === "RECEIPT");
  const journals = entries.filter((e) => e.vchType === "JOURNAL_INTEREST");

  const receiptRows = receipts.map((e) => ({
    id: e.id,
    date: e.entryDate,
    amount: round2(Number(e.credit ?? 0)),
    narration: e.narration ?? null,
    principalPart: principalParts.get(e.id) ?? 0,
  }));

  /* The day money goes out is charged only when the loan counts both end days.
     The day a repayment arrives is still charged; the reduction starts next day. */
  const principalOn = (day: string) => {
    const inclusive = rateOn(input.rates, day).includeOpeningClosingDays;
    let principal = 0;
    for (const p of payments) {
      if (inclusive ? p.entryDate <= day : p.entryDate < day) principal += Number(p.debit ?? 0);
    }
    for (const r of receiptRows) if (r.date < day) principal -= r.principalPart;
    return Math.max(round2(principal), 0);
  };

  const periods: Period[] = [];
  const firstPayment = payments[0]?.entryDate;

  if (firstPayment) {
    let cursor = periodOf(firstPayment, frequency);
    for (;;) {
      const status = cursor.end < asOf ? "PAST" : cursor.start <= asOf ? "CURRENT" : "NEXT";
      const from = cursor.start < firstPayment ? firstPayment : cursor.start;
      const result = walk(input, principalOn, from, status === "CURRENT" ? asOf : cursor.end);
      const inPeriod = journals.filter((j) => {
        const month = j.accrualMonth ?? `${j.entryDate.slice(0, 7)}-01`;
        return month >= cursor.start && month <= cursor.end;
      });
      const booked = round2(inPeriod.reduce((sum, j) => sum + Number(j.debit ?? 0), 0));

      periods.push({
        ...cursor,
        status,
        calculated: result.total,
        tds: result.tds,
        segments: result.segments,
        booked,
        bookedByApp: round2(
          inPeriod.filter((j) => j.source === "SYSTEM").reduce((sum, j) => sum + Number(j.debit ?? 0), 0),
        ),
        difference: status === "PAST" ? round2(booked - result.total) : null,
        fullPeriod: status === "CURRENT" ? walk(input, principalOn, from, cursor.end).total : null,
      });

      if (status === "NEXT") break;
      cursor = periodOf(addDays(cursor.end, 1), frequency);
    }
  }

  const sum = (values: number[]) => round2(values.reduce((a, b) => a + b, 0));
  const toDatePeriods = periods.filter((p) => p.status !== "NEXT");
  const calculatedToDate = sum(toDatePeriods.map((p) => p.calculated));
  const tdsPerTerms = sum(toDatePeriods.map((p) => p.tds));
  const tdsBooked = sum(entries.filter((e) => e.vchType === "JOURNAL_TDS").map((e) => Number(e.credit ?? 0)));
  const received = sum(receiptRows.map((r) => r.amount));
  const principalRepaid = sum(receiptRows.map((r) => r.principalPart));
  const interestReceived = round2(received - principalRepaid);

  return {
    asOf,
    frequency,
    method: input.method,
    principal: firstPayment ? principalOn(addDays(asOf, 1)) : 0,
    disbursements: payments.map((p) => ({ date: p.entryDate, amount: round2(Number(p.debit ?? 0)) })),
    receipts: receiptRows,
    periods,
    totals: {
      calculatedToDate,
      tdsPerTerms,
      tdsBooked,
      received,
      principalRepaid,
      interestReceived,
      /** Negative means interest has been received in advance. */
      outstanding: round2(calculatedToDate - tdsBooked - interestReceived),
    },
  };
}
