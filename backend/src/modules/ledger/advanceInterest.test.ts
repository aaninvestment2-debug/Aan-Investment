import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";

/**
 * Money received beyond the interest due is never taken as principal without
 * somebody approving it. The pure walk first, then the approval rules against
 * a real Postgres (src/test/testDb.ts).
 */

vi.mock("../../db", async () => {
  const { mockDbModule } = await import("../../test/testDb");
  return mockDbModule();
});

import { borrowers, changeRequests, ledgerEntries, loans } from "../../db/schema";
import { seedLoan } from "../../test/seed";
import { migrateTestDb, testDb } from "../../test/testDb";
import { approveChangeRequest } from "../change-request/change-request.service";
import { requestPostImports } from "../kpi-ledger/kpi-ledger.service";
import type { ImportSheetInput } from "../kpi-ledger/kpi-ledger.types";
import { createLoan } from "../loan/loan.service";
import { allocateLedger } from "./allocation";
import type { LedgerEntryRow } from "./ledger.repository";
import {
  getLoanLedger,
  recordPaymentOrReceipt,
  requestDeleteLedgerEntry,
  requestRecordLoanTransaction,
  requestRecordPaymentOrReceipt,
  requestUpdateLedgerEntry,
} from "./ledger.service";
import type { LedgerVchType } from "./ledger.types";
import { computeLoanSnapshot } from "./snapshot";
import { listPendingSplits, saveSplit } from "./split.service";

/* ── The pure walk ─────────────────────────────────────── */

let seq = 0;
function row(entryDate: string, vchType: LedgerVchType, amount: number, principal?: number, advance?: number): LedgerEntryRow {
  seq += 1;
  const isDebit = vchType === "PAYMENT" || vchType === "JOURNAL_INTEREST";
  return {
    id: `e${seq}`,
    loanId: "L",
    borrowerId: "B",
    entryDate,
    vchType,
    vchNo: String(seq),
    debit: isDebit ? String(amount) : null,
    credit: isDebit ? null : String(amount),
    accrualMonth: null,
    sequenceNo: seq,
    split: principal === undefined ? null : { principalAmount: String(principal), advanceAmount: String(advance) },
  } as LedgerEntryRow;
}

/** The reported example: vouchers 1 to 17, with 1 to 4 made up to reach voucher 5's figures. */
function reportedExample(): LedgerEntryRow[] {
  seq = 0;
  return [
    row("2025-12-01", "PAYMENT", 2_200_000),
    row("2025-12-31", "JOURNAL_INTEREST", 100_000),
    row("2025-12-31", "JOURNAL_INTEREST", 89_230),
    row("2025-12-31", "JOURNAL_INTEREST", 13_109),
    row("2026-01-10", "RECEIPT", 80_000),
    row("2026-01-20", "RECEIPT", 122_399),
    row("2026-02-10", "RECEIPT", 66_000),
    row("2026-03-10", "RECEIPT", 66_000),
    row("2026-03-31", "JOURNAL_INTEREST", 198_000),
    row("2026-03-31", "JOURNAL_INTEREST", 60),
    row("2026-04-10", "RECEIPT", 66_000),
    row("2026-05-10", "RECEIPT", 66_000),
    row("2026-06-30", "JOURNAL_INTEREST", 198_000),
    row("2026-07-10", "RECEIPT", 66_000),
    row("2026-09-30", "JOURNAL_INTEREST", 198_000),
    row("2026-10-10", "RECEIPT", 240_000),
    row("2026-10-20", "RECEIPT", 24_000),
  ];
}

describe("advance interest in the ledger walk", () => {
  it("the reported example: principal stays 22,00,000 and no past interest is outstanding", () => {
    const entries = reportedExample();
    const snapshot = computeLoanSnapshot(entries, "2026-12-30");

    expect(snapshot.principalOutstanding).toBe(2_200_000);
    expect(snapshot.interestOutstanding).toBe(0);
    expect(snapshot.advanceHeld).toBe(0);
    expect(snapshot.amountOverdue).toBe(0);
    expect(snapshot.dpd).toBe(0);
    const pending = [...allocateLedger(entries).receipts].filter(([, a]) => a.approval === "PENDING");
    expect(pending.map(([id, a]) => [id, a.advance])).toEqual([
      ["e6", 60],
      ["e7", 66_000],
      ["e8", 66_000],
      ["e12", 66_000],
    ]);
  });

  it("holds money paid early and uses it when the journal is posted", () => {
    const entries = [row("2024-01-01", "PAYMENT", 1_000_000), row("2024-01-10", "RECEIPT", 30_000)];
    expect(allocateLedger(entries).closing).toEqual({ principal: 1_000_000, interest: [], advance: 30_000, advancePending: 30_000 });

    entries.push(row("2024-01-31", "JOURNAL_INTEREST", 20_000));
    expect(allocateLedger(entries).closing).toEqual({ principal: 1_000_000, interest: [], advance: 10_000, advancePending: 10_000 });
  });

  it("reduces principal only by what was approved as repayment", () => {
    const build = (principal: number, advance: number) =>
      computeLoanSnapshot(
        [row("2024-01-01", "PAYMENT", 1_000_000), row("2024-01-10", "RECEIPT", 50_000, principal, advance)],
        "2024-01-15",
      );

    expect(build(50_000, 0)).toMatchObject({ principalOutstanding: 950_000, advanceHeld: 0 });
    expect(build(30_000, 20_000)).toMatchObject({ principalOutstanding: 970_000, advanceHeld: 20_000 });
    expect(build(0, 50_000)).toMatchObject({ principalOutstanding: 1_000_000, advanceHeld: 50_000 });
    // An approval that no longer adds up to the money left over is not applied.
    expect(build(30_000, 0)).toMatchObject({ principalOutstanding: 1_000_000, advanceHeld: 50_000 });
  });

  it("a part payment of interest leaves the rest outstanding with nothing to approve", () => {
    const entries = [
      row("2024-01-01", "PAYMENT", 1_000_000),
      row("2024-01-31", "JOURNAL_INTEREST", 20_000),
      row("2024-02-05", "RECEIPT", 5_000),
    ];
    const { closing, receipts } = allocateLedger(entries);
    expect(closing).toEqual({ principal: 1_000_000, interest: [{ month: "2024-01-01", amount: 15_000 }], advance: 0, advancePending: 0 });
    expect([...receipts.values()][0]!.approval).toBeNull();
  });

  it("TDS posted after advance covered the month hands the advance back, asking for nothing new", () => {
    const entries = [
      row("2024-01-01", "PAYMENT", 1_000_000),
      row("2024-01-10", "RECEIPT", 25_000),
      row("2024-01-31", "JOURNAL_INTEREST", 20_000),
      row("2024-01-31", "JOURNAL_TDS", 2_000),
    ];
    const { closing, receipts } = allocateLedger(entries);
    expect(closing).toEqual({ principal: 1_000_000, interest: [], advance: 7_000, advancePending: 7_000 });
    expect(receipts.size).toBe(1);
  });

  it("holds TDS that nothing is owed against, rather than taking it off principal", () => {
    const entries = [
      row("2024-01-01", "PAYMENT", 1_000_000),
      row("2024-01-31", "JOURNAL_INTEREST", 20_000),
      row("2024-02-05", "RECEIPT", 20_000),
      row("2024-02-06", "JOURNAL_TDS", 2_000),
    ];
    entries[3]!.accrualMonth = "2024-01-01";
    expect(allocateLedger(entries).closing).toEqual({ principal: 1_000_000, interest: [], advance: 2_000, advancePending: 2_000 });
  });
});

/* ── The approval rules, on a database ─────────────────── */

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2024, 5, 15, 12, 0, 0));
  await migrateTestDb();
});

afterAll(() => {
  vi.useRealTimers();
});

const admin = (userId: string) => ({ userId, isAdmin: true });
const employee = (userId: string) => ({ userId, isAdmin: false });

async function entriesOf(loanId: string) {
  return testDb
    .select()
    .from(ledgerEntries)
    .where(eq(ledgerEntries.loanId, loanId))
    .orderBy(asc(ledgerEntries.entryDate), asc(ledgerEntries.sequenceNo));
}

const snapshotOf = async (loanId: string) => computeLoanSnapshot((await getLoanLedger(loanId)).entries, "2024-06-15");

describe("changes of principal wait for approval", () => {
  it("a disbursement is queued even for an admin, and any employee can approve it", async () => {
    const { loanId, userId } = await seedLoan();
    const result = await requestRecordPaymentOrReceipt(
      { loanId, entryDate: "2024-06-01", vchType: "PAYMENT", amount: 500_000 },
      admin(userId),
    );
    expect(result.entry).toBeNull();
    expect(await entriesOf(loanId)).toHaveLength(0);

    await approveChangeRequest(result.pendingChangeRequest!.id, employee(userId));
    expect((await snapshotOf(loanId)).principalOutstanding).toBe(500_000);
  });

  it("editing or removing a disbursement is queued", async () => {
    const { loanId, userId } = await seedLoan();
    const entry = await recordPaymentOrReceipt({ loanId, entryDate: "2024-06-01", vchType: "PAYMENT", amount: 500_000 });

    expect((await requestUpdateLedgerEntry(loanId, entry.id, { amount: 600_000 }, admin(userId))).entry).toBeNull();
    expect((await requestDeleteLedgerEntry(loanId, entry.id, admin(userId))).deleted).toBe(false);
    expect((await snapshotOf(loanId)).principalOutstanding).toBe(500_000);
  });

  it("an employee cannot approve a request that leaves principal alone", async () => {
    const { loanId, userId } = await seedLoan();
    await recordPaymentOrReceipt({ loanId, entryDate: "2024-01-01", vchType: "PAYMENT", amount: 1_000_000 });
    const result = await requestRecordPaymentOrReceipt(
      { loanId, entryDate: "2024-06-01", vchType: "RECEIPT", amount: 100 },
      employee(userId),
    );

    await expect(approveChangeRequest(result.pendingChangeRequest!.id, employee(userId))).rejects.toThrow(/admin/i);
    await approveChangeRequest(result.pendingChangeRequest!.id, admin(userId));
  });
});

describe("approving what a receipt left over", () => {
  it("lists it, takes a split that adds up, and closes nothing while money is held", async () => {
    const { loanId, userId } = await seedLoan();
    await recordPaymentOrReceipt({ loanId, entryDate: "2024-06-01", vchType: "PAYMENT", amount: 100_000 });
    const receipt = await requestRecordPaymentOrReceipt(
      { loanId, entryDate: "2024-06-10", vchType: "RECEIPT", amount: 100_000 },
      admin(userId),
    );
    const entryId = receipt.entry!.id;
    const status = async () => (await testDb.select().from(loans).where(eq(loans.id, loanId)))[0]!.status;

    expect((await listPendingSplits()).find((p) => p.entryId === entryId)?.amount).toBe(100_000);
    expect(await status()).toBe("ACTIVE");
    expect((await snapshotOf(loanId)).principalOutstanding).toBe(100_000);

    await expect(
      saveSplit({ loanId, entryId, principalAmount: 60_000, advanceAmount: 0 }, employee(userId)),
    ).rejects.toThrow(/add up/);

    await saveSplit({ loanId, entryId, principalAmount: 60_000, advanceAmount: 40_000 }, employee(userId));
    expect(await snapshotOf(loanId)).toMatchObject({ principalOutstanding: 40_000, advanceHeld: 40_000 });
    expect((await listPendingSplits()).some((p) => p.entryId === entryId)).toBe(false);

    await saveSplit({ loanId, entryId, principalAmount: 100_000, advanceAmount: 0 }, employee(userId));
    expect(await snapshotOf(loanId)).toMatchObject({ principalOutstanding: 0, advanceHeld: 0 });
    expect(await status()).toBe("CLOSED");
  });

  it("does not lower the interest charged until it is approved as repayment", async () => {
    const { loanId, userId } = await seedLoan({ tdsRatePercent: "0.00" });
    await recordPaymentOrReceipt({ loanId, entryDate: "2024-01-01", vchType: "PAYMENT", amount: 1_000_000 });
    const receipt = await recordPaymentOrReceipt({ loanId, entryDate: "2024-02-10", vchType: "RECEIPT", amount: 500_000 });
    const february = async () =>
      Number((await getLoanLedger(loanId)).entries.find((e) => e.accrualMonth === "2024-02-01")!.debit);

    // 28 charged days on the full 10,00,000 at 21% (16,109.59), plus January's
    // unpaid 17,260.27 for the 8 days until the receipt cleared it (79.44).
    const onFullPrincipal = await february();
    expect(onFullPrincipal).toBe(16_189.03);

    const left = (await listPendingSplits()).find((p) => p.entryId === receipt.id)!.amount;
    await saveSplit({ loanId, entryId: receipt.id, principalAmount: left, advanceAmount: 0 }, employee(userId));
    expect(await february()).toBeLessThan(onFullPrincipal - 4_000);
  });

  it("covers old imported entries without writing to them", async () => {
    const { loanId, userId } = await seedLoan({ tdsRatePercent: "0.00" });
    const line = (date: string, vchType: string, debit: string | null, credit: string | null, balance: string) => ({
      date, particulars: "Dummy", vchType, vchNo: "1", debit, credit, balance,
    });
    const sheet: ImportSheetInput = {
      fileName: "old.xlsx",
      rows: [
        line("01-Jan-2024", "Payment", "1000000", null, "1000000"),
        line("10-Jan-2024", "Receipt", null, "30000", "970000"),
        line("31-Jan-2024", "Journal", "17260.27", null, "987260.27"),
      ],
    };

    const queued = await requestPostImports(loanId, [sheet], admin(userId));
    expect(queued.result).toBeNull();
    await approveChangeRequest(queued.pendingChangeRequest!.id, employee(userId));
    const before = await entriesOf(loanId);

    const pending = (await listPendingSplits()).filter((p) => p.loanId === loanId);
    expect(pending.map((p) => p.amount)).toEqual([30_000]);
    await saveSplit(
      { loanId, entryId: pending[0]!.entryId, principalAmount: 0, advanceAmount: 30_000 },
      employee(userId),
    );

    const after = await entriesOf(loanId);
    expect(after.filter((e) => e.source === "IMPORT")).toEqual(before.filter((e) => e.source === "IMPORT"));
    const requests = await testDb
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.loanId, loanId), eq(changeRequests.status, "APPROVED")));
    expect(requests).toHaveLength(1);
  });
});

describe("joint loans", () => {
  it("one borrower's early money never pays another's interest, and the parts add up to the loan", () => {
    const of = (borrowerId: string, entry: LedgerEntryRow) => ({ ...entry, borrowerId });
    const entries = [
      of("A", row("2024-01-01", "PAYMENT", 600_000)),
      of("B", row("2024-01-01", "PAYMENT", 400_000)),
      of("A", row("2024-01-10", "RECEIPT", 30_000)),
      of("A", row("2024-01-31", "JOURNAL_INTEREST", 12_000)),
      of("B", row("2024-01-31", "JOURNAL_INTEREST", 8_000)),
    ];
    const loan = computeLoanSnapshot(entries, "2024-02-15");
    const a = computeLoanSnapshot(entries.filter((e) => e.borrowerId === "A"), "2024-02-15");
    const b = computeLoanSnapshot(entries.filter((e) => e.borrowerId === "B"), "2024-02-15");

    expect(a).toMatchObject({ principalOutstanding: 600_000, interestOutstanding: 0, advanceHeld: 18_000 });
    expect(b).toMatchObject({ principalOutstanding: 400_000, interestOutstanding: 8_000, advanceHeld: 0 });
    expect(loan).toMatchObject({ principalOutstanding: 1_000_000, interestOutstanding: 8_000, advanceHeld: 18_000 });
  });

  it("a split disbursement waits for approval even for an admin, and a split receipt does not", async () => {
    const { userId } = await seedLoan();
    const made = await testDb
      .insert(borrowers)
      .values(
        ["JA", "JB"].map((code) => ({
          borrowerType: "COMMERCIAL" as const,
          borrowerCode: `BRW-${code}`,
          name: `Joint ${code}`,
          constitution: "PRIVATE_LIMITED" as const,
        })),
      )
      .returning({ id: borrowers.id });
    const [first, second] = [made[0]!.id, made[1]!.id];
    const { id: loanId } = await createLoan({
      loanAccountNumber: "LN-JOINT-ADV",
      borrowers: [
        { borrowerId: first, role: "PRIMARY", sharePercent: 60 },
        { borrowerId: second, role: "JOINT", sharePercent: 40 },
      ],
      loanType: "UNSECURED",
      repaymentType: "BULLET",
      sanctionedAmount: 1_000_000,
      tenureMonths: 24,
      sanctionDate: "2024-01-01",
      maturityDate: "2026-01-01",
      interestRate: 21,
      tdsRatePercent: 10,
      interestBasis: "ACTUAL_365",
      includeOpeningClosingDays: false,
      createdBy: userId,
    } as Parameters<typeof createLoan>[0]);

    const paid = await requestRecordLoanTransaction(
      { loanId, txnDate: "2024-06-01", txnType: "PAYMENT", totalAmount: 1_000_000 },
      admin(userId),
    );
    expect(paid.transaction).toBeNull();
    expect(await entriesOf(loanId)).toHaveLength(0);
    await approveChangeRequest(paid.pendingChangeRequest!.id, employee(userId));
    expect((await snapshotOf(loanId)).principalOutstanding).toBe(1_000_000);

    const received = await requestRecordLoanTransaction(
      { loanId, txnDate: "2024-06-10", txnType: "RECEIPT", totalAmount: 50_000 },
      admin(userId),
    );
    expect(received.transaction!.entries).toHaveLength(2);
    expect((await snapshotOf(loanId)).principalOutstanding).toBe(1_000_000);

    const pending = (await listPendingSplits()).filter((p) => p.loanId === loanId);
    expect(pending.map((p) => [p.borrowerName, p.amount])).toEqual([
      ["Joint JA", 30_000],
      ["Joint JB", 20_000],
    ]);
  });
});
