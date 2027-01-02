import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Importing history into a JOINT loan, against a real Postgres migrated with
 * the project's own migrations — using GAF.xlsx's two sheets (the fixture):
 * Sheet1 is Gubba Cold Storage's own ledger, Sheet2 Gubba Agro Fresh's, both
 * on one loan and covering the same months. Each must land in its own
 * borrower's ledger; the upload posts whole or not at all; and an employee's
 * upload waits, whole, for an admin.
 */

vi.mock("../../db", async () => {
  const { mockDbModule } = await import("../../test/testDb");
  return mockDbModule();
});

import { borrowers, changeRequests, ledgerEntries, ledgerImports, loanBorrowers } from "../../db/schema";
import { seedLoan } from "../../test/seed";
import { migrateTestDb, testDb } from "../../test/testDb";
import { postImports, previewImports, requestPostImports } from "./kpi-ledger.service";
import { listImports } from "./kpi-ledger.repository";
import type { ImportSheetInput } from "./kpi-ledger.types";
import type { SheetRowInput } from "./sheet";
import sheets from "./gaf-sheets.fixture.json";

const GAF = sheets as Record<"sheetA" | "sheetB", SheetRowInput[]>;
const ACTOR = { ipAddress: "10.0.0.1", userAgent: "vitest" };

const history = (sheetName: string, rows: SheetRowInput[], borrowerId: string): ImportSheetInput => ({
  fileName: "GAF.xlsx",
  sheetName,
  meta: null,
  rows,
  borrowerId,
});

/** A loan held by two borrowers, 50/50 — the roster a joint loan is created with. */
async function seedJointLoan() {
  const seeded = await seedLoan({ effectiveFrom: "2025-05-01" });
  const [second] = await testDb
    .insert(borrowers)
    .values({ borrowerType: "COMMERCIAL", borrowerCode: `BRW-J-${seeded.loanId.slice(0, 8)}`, name: "Gubba Agro Fresh Private Limited", constitution: "PRIVATE_LIMITED" })
    .returning({ id: borrowers.id });
  // Shares must sum to 100 at commit — change both in one transaction.
  await testDb.transaction(async (tx) => {
    await tx.update(loanBorrowers).set({ sharePercent: "50" }).where(eq(loanBorrowers.loanId, seeded.loanId));
    await tx.insert(loanBorrowers).values({ loanId: seeded.loanId, borrowerId: second!.id, role: "JOINT", sharePercent: "50", status: "ACTIVE" });
  });
  return { ...seeded, coldStorage: seeded.borrowerId, agroFresh: second!.id };
}

beforeAll(async () => {
  await migrateTestDb();
});

describe("a joint loan: each borrower's sheet into their own ledger", () => {
  let loan: Awaited<ReturnType<typeof seedJointLoan>>;

  beforeAll(async () => {
    loan = await seedJointLoan();
  });

  it("both sheets check clean, though their months overlap", async () => {
    const previews = await previewImports(loan.loanId, [
      history("Sheet1", GAF.sheetA, loan.coldStorage),
      history("Sheet2", GAF.sheetB, loan.agroFresh),
    ]);
    expect(previews.map((p) => [p.borrowerId, p.canPost, p.problems.length])).toEqual([
      [loan.coldStorage, true, 0],
      [loan.agroFresh, true, 0],
    ]);
  });

  it("posts each into its own borrower's ledger, as two imports", async () => {
    const result = await postImports(
      loan.loanId,
      [history("Sheet1", GAF.sheetA, loan.coldStorage), history("Sheet2", GAF.sheetB, loan.agroFresh)],
      { ...ACTOR, userId: loan.userId },
    );
    expect(result.imports.map((i) => i.borrowerId)).toEqual([loan.coldStorage, loan.agroFresh]);

    for (const imp of result.imports) {
      const entries = await testDb
        .select({ borrowerId: ledgerEntries.borrowerId })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.importId, imp.importId));
      expect(entries).toHaveLength(imp.lockedEntryCount);
      expect(entries.every((e) => e.borrowerId === imp.borrowerId)).toBe(true);
    }

    const listed = await listImports(loan.loanId);
    expect(listed.map((i) => i.borrowerId).sort()).toEqual([loan.coldStorage, loan.agroFresh].sort());
    expect(listed.find((i) => i.borrowerId === loan.agroFresh)!.borrowerName).toBe("Gubba Agro Fresh Private Limited");
  });

  it("the same sheets again are refused as already imported", async () => {
    const previews = await previewImports(loan.loanId, [history("Sheet1", GAF.sheetA, loan.coldStorage)]);
    expect(previews[0]!.canPost).toBe(false);
    expect(previews[0]!.duplicates.join(" ")).toMatch(/already been imported/);
  });
});

describe("what a joint upload refuses", () => {
  it("both borrowers' sheets run together as one borrower's history: out of date order, refused", async () => {
    const loan = await seedJointLoan();
    const [preview] = await previewImports(loan.loanId, [
      history("Sheet2, Sheet1", [...GAF.sheetB, ...GAF.sheetA], loan.coldStorage),
    ]);
    expect(preview!.canPost).toBe(false);
    expect(preview!.problems.map((p) => p.message).join(" ")).toMatch(/date order/);
  });

  it("a sheet assigned to a borrower who is not on the loan", async () => {
    const loan = await seedJointLoan();
    const other = await seedLoan();
    await expect(previewImports(loan.loanId, [history("Sheet1", GAF.sheetA, other.borrowerId)])).rejects.toThrow(/not on this loan/);
  });

  it("all or nothing: one borrower's broken sheet stops the other's clean one", async () => {
    const loan = await seedJointLoan();
    const broken = GAF.sheetB.map((r, i) => (i === 0 ? { ...r, balance: "1" } : r));
    await expect(
      postImports(
        loan.loanId,
        [history("Sheet1", GAF.sheetA, loan.coldStorage), history("Sheet2", broken, loan.agroFresh)],
        { ...ACTOR, userId: loan.userId },
      ),
    ).rejects.toThrow(/cannot be posted/);
    expect(await testDb.select().from(ledgerImports).where(eq(ledgerImports.loanId, loan.loanId))).toHaveLength(0);
  });

  it("an employee's upload waits, whole, as one approval request; nothing is posted yet", async () => {
    const loan = await seedJointLoan();
    const histories = [history("Sheet1", GAF.sheetA, loan.coldStorage), history("Sheet2", GAF.sheetB, loan.agroFresh)];
    const { result, pendingChangeRequest } = await requestPostImports(loan.loanId, histories, {
      ...ACTOR,
      userId: loan.userId,
      isAdmin: false,
    });
    expect(result).toBeNull();
    const [request] = await testDb.select().from(changeRequests).where(and(eq(changeRequests.id, pendingChangeRequest!.id)));
    expect((request!.payload as { histories: unknown[] }).histories).toHaveLength(2);
    expect(await testDb.select().from(ledgerImports).where(eq(ledgerImports.loanId, loan.loanId))).toHaveLength(0);
  });
});
