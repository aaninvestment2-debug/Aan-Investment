import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * A joint loan end to end, against a real Postgres migrated with the project's
 * own migrations — three borrowers at 50 / 30 / 20 on one ₹1 crore loan, which
 * is the case the brief asks for by name.
 *
 * What these tests are really holding the design to is one claim: that a
 * borrower's ledger and the loan's consolidated ledger are THE SAME ROWS read
 * two ways. Everything else follows from it — the parts sum to the whole
 * because they are the whole, no figure is stored twice, and nothing can be
 * double-counted. So most assertions below are of the form
 *
 *     Σ (each borrower's figure) === the loan's figure
 *
 * measured through the very functions the application reads them through, not
 * through arithmetic repeated in the test.
 *
 * "Today" is frozen at 15-Jun-2024, so a loan disbursed on 1-Jan-2024 has
 * January to May posted as month-end journals and June still in progress.
 */

vi.mock("../../db", async () => {
    const { mockDbModule } = await import("../../test/testDb");
    return mockDbModule();
});

import { eq } from "drizzle-orm";

import { borrowers, interestConfigs, ledgerEntries, loanBorrowers, loans, users } from "../../db/schema";
import { migrateTestDb, testDb } from "../../test/testDb";
import { createLoan } from "../loan/loan.service";
import {
    getLoanLedger,
    getLoanSchedules,
    recordLoanTransaction,
    recordPaymentOrReceipt,
} from "../ledger/ledger.service";
import { getEntriesForLoan } from "../ledger/ledger.repository";
import { getDpdGrid } from "../ledger/dpd.service";
import { computeLoanSnapshot } from "../ledger/snapshot";
import { getLoanSnapshot } from "../ledger/snapshot.service";
import * as repository from "./loan-borrower.repository";
import { addBorrower, removeBorrower, updateBorrower } from "./loan-borrower.service";

const TODAY = new Date(2024, 5, 15, 12, 0, 0);
const AS_OF = "2024-06-15";

const SANCTIONED = 10_000_000;

let userId: string;
let borrowerA: string;
let borrowerB: string;
let borrowerC: string;

let tag = 0;

/** A borrower to put on a loan. */
async function makeBorrower(name: string): Promise<string> {
    tag += 1;
    const [row] = await testDb
        .insert(borrowers)
        .values({
            borrowerType: "COMMERCIAL",
            borrowerCode: `BRW-J${String(tag).padStart(3, "0")}`,
            name,
            constitution: "PRIVATE_LIMITED",
        })
        .returning({ id: borrowers.id });
    return row!.id;
}

/** A joint loan with the given roster, created through the Loan module's own service. */
async function makeJointLoan(
    roster: { borrowerId: string; role: "PRIMARY" | "JOINT"; sharePercent: number }[],
): Promise<string> {
    tag += 1;
    const loan = await createLoan({
        loanAccountNumber: `LN-J${String(tag).padStart(3, "0")}`,
        borrowers: roster,
        loanType: "UNSECURED",
        repaymentType: "BULLET",
        sanctionedAmount: SANCTIONED,
        tenureMonths: 24,
        sanctionDate: "2024-01-01",
        maturityDate: "2026-01-01",
        interestRate: 21,
        tdsRatePercent: 10,
        interestBasis: "ACTUAL_365",
        includeOpeningClosingDays: false,
        createdBy: userId,
    } as Parameters<typeof createLoan>[0]);
    return loan.id;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The field errors a ValidationError carries, flattened — the message an
 * operator actually sees, which is where the "must total 100%" text lives
 * rather than on the exception's own `message`.
 */
async function fieldErrorsOf(work: Promise<unknown>): Promise<string> {
    try {
        await work;
    } catch (error) {
        const details = (error as { details?: { fieldErrors?: Record<string, string[]> } }).details;
        if (details?.fieldErrors) return Object.values(details.fieldErrors).flat().join(" ");
        return (error as Error).message;
    }
    throw new Error("expected the call to be refused, but it succeeded");
}

/** A borrower's own snapshot: their rows, through the same pure function the loan uses. */
async function snapshotOf(loanId: string, borrowerId: string) {
    return computeLoanSnapshot(await getEntriesForLoan(loanId, borrowerId), AS_OF);
}

beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(TODAY);
    await migrateTestDb();

    const [user] = await testDb
        .insert(users)
        .values({
            firstName: "Joint",
            lastName: "Operator",
            email: "joint-operator@example.test",
            passwordHash: "not-a-real-hash",
            isEmailVerified: true,
            isActive: true,
        })
        .returning({ id: users.id });
    userId = user!.id;

    borrowerA = await makeBorrower("Borrower A");
    borrowerB = await makeBorrower("Borrower B");
    borrowerC = await makeBorrower("Borrower C");
});

afterAll(() => {
    vi.useRealTimers();
});

/* ============================================================
   1. CREATION AND ALLOCATION
============================================================ */

describe("creating a joint loan", () => {
    let loanId: string;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 20 },
        ]);
    });

    it("records one roster row per borrower, primary first", async () => {
        const roster = await repository.findByLoan(loanId);
        expect(roster.map((r) => [r.borrowerName, r.role, r.sharePercent])).toEqual([
            ["Borrower A", "PRIMARY", "50.0000"],
            ["Borrower B", "JOINT", "30.0000"],
            ["Borrower C", "JOINT", "20.0000"],
        ]);
    });

    it("works out each borrower's allocated principal from their share", async () => {
        const roster = await repository.findByLoan(loanId);
        expect(roster.map((r) => r.allocatedPrincipal)).toEqual([5_000_000, 3_000_000, 2_000_000]);
        expect(roster.reduce((sum, r) => sum + r.allocatedPrincipal, 0)).toBe(SANCTIONED);
    });

    it("points loans.borrower_id at the primary borrower", async () => {
        const [row] = await testDb
            .select({ borrowerId: loans.borrowerId })
            .from(loans)
            .where(eq(loans.id, loanId));
        expect(row!.borrowerId).toBe(borrowerA);
    });

    it("refuses an allocation that does not total 100%", async () => {
        const message = await fieldErrorsOf(
            makeJointLoan([
                { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
                { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            ]),
        );
        expect(message).toMatch(/incomplete/);
        expect(message).toMatch(/80%/);
    });

    it("refuses an allocation over 100%", async () => {
        const message = await fieldErrorsOf(
            makeJointLoan([
                { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 60 },
                { borrowerId: borrowerB, role: "JOINT", sharePercent: 50 },
            ]),
        );
        expect(message).toMatch(/exceeds 100%/);
        expect(message).toMatch(/110%/);
    });

    it("refuses the same borrower twice on one loan", async () => {
        await expect(
            makeJointLoan([
                { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
                { borrowerId: borrowerA, role: "JOINT", sharePercent: 50 },
            ]),
        ).rejects.toThrow();
    });

    it("refuses a loan with no primary borrower", async () => {
        await expect(
            makeJointLoan([
                { borrowerId: borrowerA, role: "JOINT", sharePercent: 50 },
                { borrowerId: borrowerB, role: "JOINT", sharePercent: 50 },
            ]),
        ).rejects.toThrow();
    });

    it("refuses two primary borrowers", async () => {
        await expect(
            makeJointLoan([
                { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
                { borrowerId: borrowerB, role: "PRIMARY", sharePercent: 50 },
            ]),
        ).rejects.toThrow();
    });
});

/* ============================================================
   2. DISBURSEMENT, SPLIT AND RECONCILED
============================================================ */

describe("a ₹1 crore disbursement on a 50/30/20 loan", () => {
    let loanId: string;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 20 },
        ]);
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: SANCTIONED,
            narration: "Disbursement",
        });
    });

    it("splits it by the configured shares", async () => {
        const entries = await getEntriesForLoan(loanId);
        const payments = entries.filter((e) => e.vchType === "PAYMENT");
        expect(
            payments.map((e) => [e.borrowerId, e.debit]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        ).toEqual(
            [
                [borrowerA, "5000000.00"],
                [borrowerB, "3000000.00"],
                [borrowerC, "2000000.00"],
            ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        );
    });

    it("ties the parts back to the whole, to the paisa", async () => {
        const entries = await getEntriesForLoan(loanId);
        const total = entries
            .filter((e) => e.vchType === "PAYMENT")
            .reduce((sum, e) => sum + Math.round(Number(e.debit) * 100), 0);
        expect(total).toBe(SANCTIONED * 100);
    });

    it("records the event once, as one transaction over several entries", async () => {
        const ledger = await getLoanLedger(loanId);
        expect(ledger.transactions).toHaveLength(1);
        expect(Number(ledger.transactions[0]!.totalAmount)).toBe(SANCTIONED);

        const paymentEntries = ledger.entries.filter((e) => e.vchType === "PAYMENT");
        expect(paymentEntries).toHaveLength(3);
        expect(new Set(paymentEntries.map((e) => e.transactionId)).size).toBe(1);
    });

    it("shows each borrower only their own disbursement", async () => {
        const a = await getLoanLedger(loanId, borrowerA);
        expect(a.entries.filter((e) => e.vchType === "PAYMENT")).toHaveLength(1);
        expect(a.entries.filter((e) => e.vchType === "PAYMENT")[0]!.debit).toBe("5000000.00");
    });

    it("gives each borrower a principal outstanding equal to their share", async () => {
        expect((await snapshotOf(loanId, borrowerA)).principalOutstanding).toBe(5_000_000);
        expect((await snapshotOf(loanId, borrowerB)).principalOutstanding).toBe(3_000_000);
        expect((await snapshotOf(loanId, borrowerC)).principalOutstanding).toBe(2_000_000);
    });

    it("splits an amount that does not divide evenly without losing a paisa", async () => {
        const odd = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 33.3333 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 33.3333 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 33.3334 },
        ]);
        await recordLoanTransaction({
            loanId: odd,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: 100_000.01,
        });

        const entries = await getEntriesForLoan(odd);
        const paise = entries
            .filter((e) => e.vchType === "PAYMENT")
            .reduce((sum, e) => sum + Math.round(Number(e.debit) * 100), 0);
        expect(paise).toBe(10_000_001);
    });

    it("accepts an explicit split that ties out, in place of the shares", async () => {
        const custom = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 50 },
        ]);
        await recordLoanTransaction({
            loanId: custom,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: 1_000_000,
            splits: [
                { borrowerId: borrowerA, amount: 900_000 },
                { borrowerId: borrowerB, amount: 100_000 },
            ],
        });
        expect((await snapshotOf(custom, borrowerA)).principalOutstanding).toBe(900_000);
        expect((await snapshotOf(custom, borrowerB)).principalOutstanding).toBe(100_000);
    });

    it("refuses a split that does not tie out, writing nothing", async () => {
        const bad = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 50 },
        ]);
        await expect(
            recordLoanTransaction({
                loanId: bad,
                txnDate: "2024-01-01",
                txnType: "PAYMENT",
                totalAmount: 1_000_000,
                splits: [
                    { borrowerId: borrowerA, amount: 500_000 },
                    { borrowerId: borrowerB, amount: 499_999.99 },
                ],
            }),
        ).rejects.toThrow(/equal to the paisa/);

        expect(await getEntriesForLoan(bad)).toHaveLength(0);
    });

    it("refuses a disbursement to somebody who is not on the loan", async () => {
        const other = await makeBorrower("Outsider");
        await expect(
            recordPaymentOrReceipt({
                loanId,
                borrowerId: other,
                entryDate: "2024-02-01",
                vchType: "PAYMENT",
                amount: 1,
            }),
        ).rejects.toThrow(/not an active borrower/);
    });

    it("supports a disbursement made to one borrower alone", async () => {
        const single = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 50 },
        ]);
        await recordPaymentOrReceipt({
            loanId: single,
            borrowerId: borrowerB,
            entryDate: "2024-01-01",
            vchType: "PAYMENT",
            amount: 250_000,
        });
        expect((await snapshotOf(single, borrowerB)).principalOutstanding).toBe(250_000);
        expect((await snapshotOf(single, borrowerA)).principalOutstanding).toBe(0);
    });

    it("will not guess the borrower on a joint loan", async () => {
        await expect(
            recordPaymentOrReceipt({
                loanId,
                entryDate: "2024-02-01",
                vchType: "PAYMENT",
                amount: 1,
            }),
        ).rejects.toThrow(/must say which/);
    });
});

/* ============================================================
   3. INTEREST, TDS AND RECONCILIATION
============================================================ */

describe("interest and TDS on a joint loan", () => {
    let loanId: string;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 20 },
        ]);
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: SANCTIONED,
        });
        // Posts the elapsed months' journals for every borrower.
        await getLoanLedger(loanId);
    });

    it("posts one Interest and one TDS journal per borrower per month", async () => {
        const entries = await getEntriesForLoan(loanId);
        const interest = entries.filter((e) => e.vchType === "JOURNAL_INTEREST");
        const tds = entries.filter((e) => e.vchType === "JOURNAL_TDS");

        // January to May inclusive, for three borrowers.
        expect(interest).toHaveLength(15);
        expect(tds).toHaveLength(15);

        for (const borrowerId of [borrowerA, borrowerB, borrowerC]) {
            const months = interest.filter((e) => e.borrowerId === borrowerId).map((e) => e.accrualMonth).sort();
            expect(months).toEqual([
                "2024-01-01",
                "2024-02-01",
                "2024-03-01",
                "2024-04-01",
                "2024-05-01",
            ]);
        }
    });

    it("accrues each borrower on their own balance, in share proportion", async () => {
        const entries = await getEntriesForLoan(loanId);
        const january = (borrowerId: string) =>
            Number(
                entries.find(
                    (e) =>
                        e.vchType === "JOURNAL_INTEREST" &&
                        e.borrowerId === borrowerId &&
                        e.accrualMonth === "2024-01-01",
                )!.debit,
            );

        const a = january(borrowerA);
        const b = january(borrowerB);
        const c = january(borrowerC);

        // 50 / 30 / 20 of the same month at the same rate.
        expect(round2(b / a)).toBe(0.6);
        expect(round2(c / a)).toBe(0.4);
    });

    it("uses the loan's own rate and TDS rate for every borrower", async () => {
        const entries = await getEntriesForLoan(loanId);
        const rates = new Set(
            entries.filter((e) => e.vchType === "JOURNAL_INTEREST").map((e) => e.ratePercent),
        );
        expect([...rates]).toEqual(["21.00"]);

        const tdsRates = new Set(
            entries.filter((e) => e.vchType === "JOURNAL_TDS").map((e) => e.ratePercent),
        );
        expect([...tdsRates]).toEqual(["10.00"]);
    });

    it("snapshots the basis on every borrower's journal, as before", async () => {
        const entries = await getEntriesForLoan(loanId);
        for (const e of entries.filter((e) => e.vchType === "JOURNAL_INTEREST")) {
            expect(e.interestBasis).toBe("ACTUAL_365");
            expect(e.includeOpeningClosingDays).toBe(false);
        }
    });

    it("reconciles every figure: the parts sum to the whole", async () => {
        const consolidated = await getLoanSnapshot(loanId, AS_OF);
        const parts = [
            await snapshotOf(loanId, borrowerA),
            await snapshotOf(loanId, borrowerB),
            await snapshotOf(loanId, borrowerC),
        ];

        const sum = (pick: (s: (typeof parts)[number]) => number) =>
            round2(parts.reduce((total, p) => total + pick(p), 0));

        expect(sum((s) => s.totalDisbursed)).toBe(consolidated.totalDisbursed);
        expect(sum((s) => s.totalInterest)).toBe(consolidated.totalInterest);
        expect(sum((s) => s.totalTds)).toBe(consolidated.totalTds);
        expect(sum((s) => s.totalReceived)).toBe(consolidated.totalReceived);
        expect(sum((s) => s.principalOutstanding)).toBe(consolidated.principalOutstanding);
        expect(sum((s) => s.interestOutstanding)).toBe(consolidated.interestOutstanding);
        expect(sum((s) => s.totalPayable)).toBe(consolidated.totalPayable);
        expect(sum((s) => s.closingBalance)).toBe(consolidated.closingBalance);
    });

    it("counts every entry exactly once in the consolidated ledger", async () => {
        const all = await getEntriesForLoan(loanId);
        const perBorrower = [
            await getEntriesForLoan(loanId, borrowerA),
            await getEntriesForLoan(loanId, borrowerB),
            await getEntriesForLoan(loanId, borrowerC),
        ];

        expect(perBorrower.reduce((n, rows) => n + rows.length, 0)).toBe(all.length);

        // Not merely the same count: the same rows, each in exactly one place.
        const ids = new Set(all.map((e) => e.id));
        const partIds = perBorrower.flat().map((e) => e.id);
        expect(new Set(partIds).size).toBe(partIds.length);
        expect(new Set(partIds)).toEqual(ids);
    });
});

/* ============================================================
   4. RECEIPTS BELONG TO WHOEVER PAID
============================================================ */

describe("a receipt from one borrower", () => {
    let loanId: string;
    let beforeB: Awaited<ReturnType<typeof snapshotOf>>;
    let beforeC: Awaited<ReturnType<typeof snapshotOf>>;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 20 },
        ]);
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: SANCTIONED,
        });
        await getLoanLedger(loanId);

        beforeB = await snapshotOf(loanId, borrowerB);
        beforeC = await snapshotOf(loanId, borrowerC);

        await recordPaymentOrReceipt({
            loanId,
            borrowerId: borrowerA,
            entryDate: "2024-06-10",
            vchType: "RECEIPT",
            amount: 100_000,
        });
    });

    it("appears in the paying borrower's ledger", async () => {
        const a = await getLoanLedger(loanId, borrowerA);
        expect(a.entries.filter((e) => e.vchType === "RECEIPT")).toHaveLength(1);
    });

    it("appears exactly once in the consolidated ledger", async () => {
        const all = await getEntriesForLoan(loanId);
        expect(all.filter((e) => e.vchType === "RECEIPT")).toHaveLength(1);
    });

    it("appears in no other borrower's ledger", async () => {
        expect(await getEntriesForLoan(loanId, borrowerB).then((r) => r.filter((e) => e.vchType === "RECEIPT"))).toHaveLength(0);
        expect(await getEntriesForLoan(loanId, borrowerC).then((r) => r.filter((e) => e.vchType === "RECEIPT"))).toHaveLength(0);
    });

    it("reduces the paying borrower's outstanding and nobody else's", async () => {
        const afterB = await snapshotOf(loanId, borrowerB);
        const afterC = await snapshotOf(loanId, borrowerC);

        expect(afterB.totalPayable).toBe(beforeB.totalPayable);
        expect(afterC.totalPayable).toBe(beforeC.totalPayable);
        expect(afterB.interestOutstanding).toBe(beforeB.interestOutstanding);
    });

    it("is appropriated to interest first, then principal, as before", async () => {
        const a = await getLoanLedger(loanId, borrowerA);
        const receipt = a.entries.find((e) => e.vchType === "RECEIPT")!;
        expect(receipt.allocation).not.toBeNull();
        // The oldest month's interest is settled before any principal is touched.
        expect(receipt.allocation!.interest[0]!.month).toBe("2024-01-01");
    });

    it("still reconciles with the consolidated loan afterwards", async () => {
        const consolidated = await getLoanSnapshot(loanId, AS_OF);
        const parts = [
            await snapshotOf(loanId, borrowerA),
            await snapshotOf(loanId, borrowerB),
            await snapshotOf(loanId, borrowerC),
        ];
        expect(round2(parts.reduce((t, p) => t + p.totalPayable, 0))).toBe(consolidated.totalPayable);
        expect(round2(parts.reduce((t, p) => t + p.totalReceived, 0))).toBe(consolidated.totalReceived);
    });
});

/* ============================================================
   5. BORROWER-WISE SCHEDULE
============================================================ */

describe("borrower-wise repayment obligations", () => {
    let loanId: string;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 20 },
        ]);
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: SANCTIONED,
        });
        await getLoanLedger(loanId);
        // Borrower B pays part of what they owe; A and C pay nothing.
        await recordPaymentOrReceipt({
            loanId,
            borrowerId: borrowerB,
            entryDate: "2024-06-10",
            vchType: "RECEIPT",
            amount: 20_000,
        });
    });

    it("gives every borrower their own installments", async () => {
        const { borrowers: schedules } = await getLoanSchedules(loanId);
        expect(schedules).toHaveLength(3);
        for (const schedule of schedules) {
            expect(schedule.installments).toHaveLength(5);
        }
    });

    it("shows a part payment as part-paid, not as paid", async () => {
        const { borrowers: schedules } = await getLoanSchedules(loanId);
        const b = schedules.find((s) => s.borrowerId === borrowerB)!;
        expect(b.installments[0]!.status).toBe("PART_PAID");
        expect(b.installments[0]!.amountPaid).toBeGreaterThan(0);
        expect(b.installments[0]!.amountRemaining).toBeGreaterThan(0);
    });

    it("does not mark one borrower paid because another paid", async () => {
        const { borrowers: schedules } = await getLoanSchedules(loanId);
        for (const borrowerId of [borrowerA, borrowerC]) {
            const schedule = schedules.find((s) => s.borrowerId === borrowerId)!;
            expect(schedule.totalPaid).toBe(0);
            expect(schedule.installments.every((i) => i.status === "UNPAID")).toBe(true);
        }
    });

    it("reconciles each borrower's obligations with the consolidated schedule", async () => {
        const { consolidated, borrowers: schedules } = await getLoanSchedules(loanId);
        const sum = (pick: (s: (typeof schedules)[number]) => number) =>
            round2(schedules.reduce((total, s) => total + pick(s), 0));

        expect(sum((s) => s.totalDue)).toBe(consolidated.totalDue);
        expect(sum((s) => s.totalPaid)).toBe(consolidated.totalPaid);
        expect(sum((s) => s.totalRemaining)).toBe(consolidated.totalRemaining);
    });
});

/* ============================================================
   6. DPD, PER BORROWER
============================================================ */

describe("DPD measured per borrower", () => {
    let loanId: string;
    /** B's overdue amount before B paid anything — what the part payment is measured against. */
    let overdueBBefore: number;
    let dpdBBefore: number;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 50 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 30 },
            { borrowerId: borrowerC, role: "JOINT", sharePercent: 20 },
        ]);
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: SANCTIONED,
        });
        await getLoanLedger(loanId);

        // A clears everything owed; B pays a fraction; C pays nothing.
        const a = await snapshotOf(loanId, borrowerA);
        await recordPaymentOrReceipt({
            loanId,
            borrowerId: borrowerA,
            entryDate: "2024-06-01",
            vchType: "RECEIPT",
            amount: a.interestOutstanding,
        });
        const bBefore = await getDpdGrid(loanId, borrowerB);
        overdueBBefore = bBefore.current!.amountOverdue;
        dpdBBefore = bBefore.current!.dpd;

        await recordPaymentOrReceipt({
            loanId,
            borrowerId: borrowerB,
            entryDate: "2024-06-01",
            vchType: "RECEIPT",
            amount: 10_000,
        });
    });

    it("finds the borrower who has paid up, and still records how late they were", async () => {
        const grid = await getDpdGrid(loanId, borrowerA);
        // A owes nothing: the rupees say so, as at today.
        expect(grid.current!.amountOverdue).toBe(0);
        // But A settled January to May on 1 June, 122 days after the oldest of
        // them fell due, and June is measured at its maximum — so the days it
        // ran late survive the payment that cleared them. This is the whole
        // point of Maximum DPD: paying late is not the same as paying on time.
        expect(grid.current!.dpd).toBe(122);
        expect(grid.current!.peakDate).toBe("2024-06-01");
        expect(grid.current!.classification).toBe("NPA");
    });

    it("measures a part-paying borrower on what is still unpaid", async () => {
        const grid = await getDpdGrid(loanId, borrowerB);
        expect(grid.current!.dpd).toBeGreaterThan(0);
        expect(grid.current!.amountOverdue).toBeGreaterThan(0);
    });

    it("does not reset a part-payer's DPD", async () => {
        const b = await getDpdGrid(loanId, borrowerB);
        // The payment reduced what B owes...
        expect(b.current!.amountOverdue).toBeLessThan(overdueBBefore);
        expect(b.current!.amountOverdue).toBeGreaterThan(0);
        // ...but B is still past due on their oldest uncleared month, so the
        // DPD does not go back to zero. It only falls in proportion to what
        // was settled, which is the existing part-payment rule in dpd.ts.
        expect(b.current!.dpd).toBeGreaterThan(0);
        expect(b.current!.dpd).toBeLessThanOrEqual(dpdBBefore);
    });

    it("keeps one borrower's DPD independent of another's", async () => {
        const a = await getDpdGrid(loanId, borrowerA);
        const c = await getDpdGrid(loanId, borrowerC);
        // A stopped the clock on 1 June by paying; C never paid, so C's count
        // has gone on climbing to today and is the higher of the two.
        expect(a.current!.peakDate).toBe("2024-06-01");
        expect(c.current!.peakDate).toBe(AS_OF);
        expect(c.current!.dpd).toBeGreaterThan(a.current!.dpd);
        // And only C still owes anything.
        expect(a.current!.amountOverdue).toBe(0);
        expect(c.current!.amountOverdue).toBeGreaterThan(0);
    });

    it("still reports a consolidated DPD for the loan", async () => {
        const grid = await getDpdGrid(loanId);
        expect(grid.borrowerId).toBeNull();
        expect(grid.current!.dpd).toBeGreaterThan(0);
    });

    it("reconciles the consolidated overdue amount with the borrowers'", async () => {
        const loanGrid = await getDpdGrid(loanId);
        const parts = [
            await getDpdGrid(loanId, borrowerA),
            await getDpdGrid(loanId, borrowerB),
            await getDpdGrid(loanId, borrowerC),
        ];
        const sum = round2(parts.reduce((t, g) => t + g.current!.amountOverdue, 0));
        expect(sum).toBeCloseTo(loanGrid.current!.amountOverdue, 2);
    });

    it("keeps each month's historical cell measured within that month alone", async () => {
        const grid = await getDpdGrid(loanId, borrowerC);
        const year = grid.years.find((y) => y.year === 2024)!;
        // February (index 1) is the highest DPD reached in February, measured
        // from the entries dated before each of its days, so a June receipt
        // can never reach back into it — and C's was unpaid then either way.
        expect(year.months[1]).not.toBeNull();
        expect(year.months[1]!.isCurrentMonth).toBe(false);
    });
});

/* ============================================================
   7. ROSTER CHANGES
============================================================ */

describe("changing a loan's roster", () => {
    let loanId: string;

    beforeAll(async () => {
        loanId = await makeJointLoan([
            { borrowerId: borrowerA, role: "PRIMARY", sharePercent: 60 },
            { borrowerId: borrowerB, role: "JOINT", sharePercent: 40 },
        ]);
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-01-01",
            txnType: "PAYMENT",
            totalAmount: 1_000_000,
        });
    });

    it("adds a joint borrower when the shares are restated to 100", async () => {
        const roster = await addBorrower(loanId, {
            borrowerId: borrowerC,
            role: "JOINT",
            sharePercent: 20,
            rebalance: { [borrowerA]: 50, [borrowerB]: 30 },
        });
        expect(roster.map((r) => r.sharePercent)).toEqual(["50.0000", "30.0000", "20.0000"]);
    });

    it("leaves every already-posted entry exactly as it was", async () => {
        const entries = await getEntriesForLoan(loanId);
        const payments = entries.filter((e) => e.vchType === "PAYMENT");
        // Still the original 60/40 split: a share change is forward-looking.
        expect(
            payments.map((e) => [e.borrowerId, e.debit]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
        ).toEqual(
            [
                [borrowerA, "600000.00"],
                [borrowerB, "400000.00"],
            ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
        );
    });

    it("applies the new shares to the next disbursement only", async () => {
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-02-01",
            txnType: "PAYMENT",
            totalAmount: 1_000_000,
        });
        const entries = await getEntriesForLoan(loanId);
        const second = entries.filter((e) => e.vchType === "PAYMENT" && e.entryDate === "2024-02-01");
        expect(
            second.map((e) => [e.borrowerId, e.debit]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
        ).toEqual(
            [
                [borrowerA, "500000.00"],
                [borrowerB, "300000.00"],
                [borrowerC, "200000.00"],
            ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
        );
    });

    it("refuses a rebalance that does not total 100", async () => {
        const message = await fieldErrorsOf(updateBorrower(loanId, borrowerB, { sharePercent: 35 }));
        expect(message).toMatch(/must total exactly 100%/);
    });

    it("refuses to remove a borrower who has ledger entries", async () => {
        await expect(removeBorrower(loanId, borrowerC)).rejects.toThrow(/must stay attributable/);
    });

    it("deactivates a borrower instead, keeping their entries", async () => {
        const before = await getEntriesForLoan(loanId, borrowerC);
        const roster = await updateBorrower(loanId, borrowerC, {
            status: "INACTIVE",
            sharePercent: 0,
            rebalance: { [borrowerA]: 60, [borrowerB]: 40 },
        });
        expect(roster.find((r) => r.borrowerId === borrowerC)!.status).toBe("INACTIVE");
        expect(await getEntriesForLoan(loanId, borrowerC)).toHaveLength(before.length);
    });

    it("leaves a deactivated borrower out of the next split", async () => {
        await recordLoanTransaction({
            loanId,
            txnDate: "2024-03-01",
            txnType: "PAYMENT",
            totalAmount: 1_000_000,
        });
        const entries = await getEntriesForLoan(loanId);
        const third = entries.filter((e) => e.vchType === "PAYMENT" && e.entryDate === "2024-03-01");
        expect(third.map((e) => e.borrowerId).sort()).toEqual([borrowerA, borrowerB].sort());
    });

    it("refuses to remove or deactivate the primary borrower", async () => {
        await expect(removeBorrower(loanId, borrowerA)).rejects.toThrow(/primary borrower cannot be removed/);
        await expect(
            updateBorrower(loanId, borrowerA, { status: "INACTIVE" }),
        ).rejects.toThrow(/cannot be deactivated/);
    });

    it("removes a borrower who has posted nothing", async () => {
        const fresh = await makeBorrower("Never Posted");
        await addBorrower(loanId, {
            borrowerId: fresh,
            role: "JOINT",
            sharePercent: 10,
            rebalance: { [borrowerA]: 55, [borrowerB]: 35 },
        });
        const roster = await removeBorrower(loanId, fresh);
        expect(roster.map((r) => r.borrowerId)).not.toContain(fresh);
    });
});

/* ============================================================
   8. AN INDIVIDUAL LOAN IS UNCHANGED
============================================================ */

describe("an individual loan", () => {
    let loanId: string;

    beforeAll(async () => {
        const solo = await makeBorrower("Solo Borrower");
        tag += 1;
        const loan = await createLoan({
            loanAccountNumber: `LN-SOLO-${tag}`,
            borrowerId: solo,
            loanType: "UNSECURED",
            repaymentType: "BULLET",
            sanctionedAmount: SANCTIONED,
            tenureMonths: 24,
            sanctionDate: "2024-01-01",
            maturityDate: "2026-01-01",
            interestRate: 21,
            tdsRatePercent: 10,
            interestBasis: "ACTUAL_365",
            includeOpeningClosingDays: false,
            createdBy: userId,
        } as Parameters<typeof createLoan>[0]);
        loanId = loan.id;

        // No borrower named: a loan with one borrower has only one answer.
        await recordPaymentOrReceipt({
            loanId,
            entryDate: "2024-01-01",
            vchType: "PAYMENT",
            amount: 1_000_000,
        });
        await getLoanLedger(loanId);
    });

    it("is created as a roster of one, PRIMARY at 100%", async () => {
        const roster = await repository.findByLoan(loanId);
        expect(roster).toHaveLength(1);
        expect(roster[0]!.role).toBe("PRIMARY");
        expect(roster[0]!.sharePercent).toBe("100.0000");
    });

    it("reads identically whether asked for as a loan or as its borrower", async () => {
        const borrowerId = (await repository.findByLoan(loanId))[0]!.borrowerId;
        const loanRows = await getEntriesForLoan(loanId);
        const borrowerRows = await getEntriesForLoan(loanId, borrowerId);
        expect(borrowerRows.map((r) => r.id)).toEqual(loanRows.map((r) => r.id));

        const loanSnapshot = computeLoanSnapshot(loanRows, AS_OF);
        const borrowerSnapshot = computeLoanSnapshot(borrowerRows, AS_OF);
        expect(borrowerSnapshot).toEqual(loanSnapshot);
    });

    it("has the same DPD either way", async () => {
        const borrowerId = (await repository.findByLoan(loanId))[0]!.borrowerId;
        const loanGrid = await getDpdGrid(loanId);
        const borrowerGrid = await getDpdGrid(loanId, borrowerId);
        expect(borrowerGrid.years).toEqual(loanGrid.years);
        expect(borrowerGrid.current).toEqual(loanGrid.current);
    });

    it("posts one journal pair a month, as it always did", async () => {
        const entries = await getEntriesForLoan(loanId);
        expect(entries.filter((e) => e.vchType === "JOURNAL_INTEREST")).toHaveLength(5);
        expect(entries.filter((e) => e.vchType === "JOURNAL_TDS")).toHaveLength(5);
    });
});

/* ============================================================
   9. MIGRATED LOANS — THE PRE-EXISTING SHAPE
============================================================ */

describe("a loan in the shape migration 0006 leaves behind", () => {
    it("posts, accrues and reports exactly as a loan created today does", async () => {
        // Built the way a pre-0006 loan looks once migrated: loans.borrower_id
        // set, one PRIMARY roster row at 100%, entries attributed to them.
        const legacyBorrower = await makeBorrower("Legacy Borrower");
        tag += 1;
        const [loan] = await testDb
            .insert(loans)
            .values({
                loanAccountNumber: `LN-LEGACY-${tag}`,
                borrowerId: legacyBorrower,
                loanType: "UNSECURED",
                repaymentType: "BULLET",
                sanctionedAmount: "10000000.00",
                tenureMonths: 24,
                sanctionDate: "2024-01-01",
                maturityDate: "2026-01-01",
                status: "ACTIVE",
                createdBy: userId,
            })
            .returning({ id: loans.id });

        await testDb.insert(loanBorrowers).values({
            loanId: loan!.id,
            borrowerId: legacyBorrower,
            role: "PRIMARY",
            sharePercent: "100",
            status: "ACTIVE",
        });
        await testDb.insert(interestConfigs).values({
            loanId: loan!.id,
            annualRate: "21.0000",
            tdsRatePercent: "10.00",
            interestBasis: "ACTUAL_365",
            effectiveFrom: "2024-01-01",
            isCurrent: true,
            includeOpeningClosingDays: false,
        });
        await testDb.insert(ledgerEntries).values({
            loanId: loan!.id,
            borrowerId: legacyBorrower,
            entryDate: "2024-01-01",
            vchType: "PAYMENT",
            vchNo: "1",
            debit: "1000000.00",
            narration: "Pre-existing disbursement",
            isSystemGenerated: false,
            source: "MANUAL",
        });

        await getLoanLedger(loan!.id);

        const entries = await getEntriesForLoan(loan!.id);
        expect(entries.filter((e) => e.vchType === "JOURNAL_INTEREST")).toHaveLength(5);

        const snapshot = await getLoanSnapshot(loan!.id, AS_OF);
        const borrowerSnapshot = computeLoanSnapshot(
            await getEntriesForLoan(loan!.id, legacyBorrower),
            AS_OF,
        );
        expect(borrowerSnapshot).toEqual(snapshot);
    });
});
