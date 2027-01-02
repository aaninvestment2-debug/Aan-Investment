import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import { db } from "../../db/index";
import { borrowers, loanBorrowers, loans } from "../../db/schema";
import type {
    BorrowerLoanParticipation,
    LoanBorrower,
    LoanBorrowerWithDetail,
    NewLoanBorrower,
} from "./loan-borrower.types";
import type { ShareHolder } from "./shareSplit";

/**
 * Loan-borrower roster data access. Database concerns only. All reads exclude
 * soft-deleted associations (`deleted_at IS NULL`); a borrower taken off a
 * loan without ever having posted an entry is soft-deleted, while one who has
 * posted goes INACTIVE and stays visible.
 */

/** The Drizzle transaction handle handed to `db.transaction()`'s callback. */
type Transaction = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/** The database executor: the singleton `db`, or a transaction handle. */
export type Executor = typeof db | Transaction;

const live = isNull(loanBorrowers.deletedAt);

/**
 * The principal a borrower's share of a loan comes to, rounded to the paisa.
 *
 * What the borrower is DOWN FOR, not what they owe: their outstanding balance
 * is read off their own ledger entries and parts company with this figure the
 * moment anything is disbursed or received. Shown on the roster so an operator
 * can see the shares in rupees rather than having to do the arithmetic.
 */
const allocatedPrincipal = (sanctionedAmount: string, sharePercent: string): number =>
    Math.round(((Number(sanctionedAmount) * Number(sharePercent)) / 100) * 100) / 100;

/** PRIMARY before JOINT, then by share, largest first — how every roster reads. */
const rosterOrder = [
    sql`case when ${loanBorrowers.role} = 'PRIMARY' then 0 else 1 end`,
    sql`${loanBorrowers.sharePercent} desc`,
    asc(borrowers.name),
];

/** Every borrower on a loan, with their display fields and allocated principal. */
export const findByLoan = async (
    loanId: string,
    executor: Executor = db,
): Promise<LoanBorrowerWithDetail[]> => {
    const rows = await executor
        .select({
            id: loanBorrowers.id,
            loanId: loanBorrowers.loanId,
            borrowerId: loanBorrowers.borrowerId,
            role: loanBorrowers.role,
            sharePercent: loanBorrowers.sharePercent,
            status: loanBorrowers.status,
            notes: loanBorrowers.notes,
            borrowerName: borrowers.name,
            borrowerCode: borrowers.borrowerCode,
            borrowerType: borrowers.borrowerType,
            phone: borrowers.phone,
            email: borrowers.email,
            sanctionedAmount: loans.sanctionedAmount,
        })
        .from(loanBorrowers)
        .innerJoin(borrowers, eq(loanBorrowers.borrowerId, borrowers.id))
        .innerJoin(loans, eq(loanBorrowers.loanId, loans.id))
        .where(and(eq(loanBorrowers.loanId, loanId), live))
        .orderBy(...rosterOrder);

    return rows.map((r) => ({
        id: r.id,
        loanId: r.loanId,
        borrowerId: r.borrowerId,
        role: r.role,
        sharePercent: r.sharePercent,
        status: r.status,
        notes: r.notes,
        borrowerName: r.borrowerName,
        borrowerCode: r.borrowerCode,
        borrowerType: r.borrowerType,
        phone: r.phone,
        email: r.email,
        allocatedPrincipal: allocatedPrincipal(r.sanctionedAmount, r.sharePercent),
    }));
};

/** The rosters of several loans in one read, keyed by loan id — for list views. */
export const findByLoans = async (
    loanIds: string[],
): Promise<Map<string, LoanBorrowerWithDetail[]>> => {
    const result = new Map<string, LoanBorrowerWithDetail[]>(loanIds.map((id) => [id, []]));
    if (loanIds.length === 0) return result;

    const rows = await db
        .select({
            id: loanBorrowers.id,
            loanId: loanBorrowers.loanId,
            borrowerId: loanBorrowers.borrowerId,
            role: loanBorrowers.role,
            sharePercent: loanBorrowers.sharePercent,
            status: loanBorrowers.status,
            notes: loanBorrowers.notes,
            borrowerName: borrowers.name,
            borrowerCode: borrowers.borrowerCode,
            borrowerType: borrowers.borrowerType,
            phone: borrowers.phone,
            email: borrowers.email,
            sanctionedAmount: loans.sanctionedAmount,
        })
        .from(loanBorrowers)
        .innerJoin(borrowers, eq(loanBorrowers.borrowerId, borrowers.id))
        .innerJoin(loans, eq(loanBorrowers.loanId, loans.id))
        .where(and(inArray(loanBorrowers.loanId, loanIds), live))
        .orderBy(...rosterOrder);

    for (const r of rows) {
        result.get(r.loanId)?.push({
            id: r.id,
            loanId: r.loanId,
            borrowerId: r.borrowerId,
            role: r.role,
            sharePercent: r.sharePercent,
            status: r.status,
            notes: r.notes,
            borrowerName: r.borrowerName,
            borrowerCode: r.borrowerCode,
            borrowerType: r.borrowerType,
            phone: r.phone,
            email: r.email,
            allocatedPrincipal: allocatedPrincipal(r.sanctionedAmount, r.sharePercent),
        });
    }

    return result;
};

/**
 * The borrowers a loan-level event is split across, and the borrowers the
 * ledger accrues month-end interest for: ACTIVE associations only.
 *
 * An INACTIVE borrower keeps every entry they have, and those entries keep
 * accruing nothing new — which is exactly what deactivation is for.
 */
export const findActiveShareHolders = async (
    loanId: string,
    executor: Executor = db,
): Promise<ShareHolder[]> => {
    const rows = await executor
        .select({
            borrowerId: loanBorrowers.borrowerId,
            sharePercent: loanBorrowers.sharePercent,
            role: loanBorrowers.role,
        })
        .from(loanBorrowers)
        .where(
            and(eq(loanBorrowers.loanId, loanId), eq(loanBorrowers.status, "ACTIVE"), live),
        )
        .orderBy(sql`case when ${loanBorrowers.role} = 'PRIMARY' then 0 else 1 end`, asc(loanBorrowers.borrowerId));

    return rows.map((r) => ({ borrowerId: r.borrowerId, sharePercent: Number(r.sharePercent) }));
};

/**
 * Every borrower who has ever been on a loan, active or not — whose ledgers
 * the loan can show. Deliberately wider than `findActiveShareHolders`: a
 * deactivated borrower's ledger must stay readable.
 */
export const findAllBorrowerIds = async (
    loanId: string,
    executor: Executor = db,
): Promise<string[]> => {
    const rows = await executor
        .select({ borrowerId: loanBorrowers.borrowerId })
        .from(loanBorrowers)
        .where(and(eq(loanBorrowers.loanId, loanId), live))
        .orderBy(sql`case when ${loanBorrowers.role} = 'PRIMARY' then 0 else 1 end`, asc(loanBorrowers.borrowerId));

    return rows.map((r) => r.borrowerId);
};

/** One association, or undefined when the borrower is not on the loan. */
export const findOne = async (
    loanId: string,
    borrowerId: string,
    executor: Executor = db,
): Promise<LoanBorrower | undefined> => {
    const [row] = await executor
        .select()
        .from(loanBorrowers)
        .where(
            and(eq(loanBorrowers.loanId, loanId), eq(loanBorrowers.borrowerId, borrowerId), live),
        )
        .limit(1);

    return row;
};

/** The loan's primary borrower id — what `loans.borrower_id` is kept equal to. */
export const findPrimaryBorrowerId = async (
    loanId: string,
    executor: Executor = db,
): Promise<string | undefined> => {
    const [row] = await executor
        .select({ borrowerId: loanBorrowers.borrowerId })
        .from(loanBorrowers)
        .where(and(eq(loanBorrowers.loanId, loanId), eq(loanBorrowers.role, "PRIMARY"), live))
        .limit(1);

    return row?.borrowerId;
};

/** Insert a whole roster at once. Must run inside a transaction with the loan's own insert. */
export const insertMany = async (
    rows: NewLoanBorrower[],
    executor: Executor = db,
): Promise<void> => {
    if (rows.length === 0) return;
    await executor.insert(loanBorrowers).values(rows);
};

/** Apply a patch to one association. */
export const update = async (
    loanId: string,
    borrowerId: string,
    patch: Partial<NewLoanBorrower>,
    executor: Executor = db,
): Promise<boolean> => {
    const [row] = await executor
        .update(loanBorrowers)
        .set({ ...patch, updatedAt: new Date() })
        .where(
            and(eq(loanBorrowers.loanId, loanId), eq(loanBorrowers.borrowerId, borrowerId), live),
        )
        .returning({ id: loanBorrowers.id });

    return Boolean(row);
};

/** Set one borrower's share. Used when rebalancing the rest of a roster. */
export const setShare = async (
    loanId: string,
    borrowerId: string,
    sharePercent: string,
    executor: Executor = db,
): Promise<void> => {
    await executor
        .update(loanBorrowers)
        .set({ sharePercent, updatedAt: new Date() })
        .where(
            and(eq(loanBorrowers.loanId, loanId), eq(loanBorrowers.borrowerId, borrowerId), live),
        );
};

/**
 * Soft-delete an association. Only ever called for a borrower with no ledger
 * entries — the service checks first, because a borrower who has posted is
 * deactivated instead and their rows must stay attributable.
 */
export const softDelete = async (
    loanId: string,
    borrowerId: string,
    executor: Executor = db,
): Promise<boolean> => {
    const [row] = await executor
        .update(loanBorrowers)
        .set({ deletedAt: new Date() })
        .where(
            and(eq(loanBorrowers.loanId, loanId), eq(loanBorrowers.borrowerId, borrowerId), live),
        )
        .returning({ id: loanBorrowers.id });

    return Boolean(row);
};

/** Every loan a borrower is party to, whatever role — the Borrower page's read. */
export const findLoansForBorrower = async (
    borrowerId: string,
): Promise<BorrowerLoanParticipation[]> => {
    const rows = await db
        .select({
            loanId: loans.id,
            loanAccountNumber: loans.loanAccountNumber,
            loanStatus: loans.status,
            role: loanBorrowers.role,
            sharePercent: loanBorrowers.sharePercent,
            status: loanBorrowers.status,
            sanctionedAmount: loans.sanctionedAmount,
        })
        .from(loanBorrowers)
        .innerJoin(loans, eq(loanBorrowers.loanId, loans.id))
        .where(
            and(eq(loanBorrowers.borrowerId, borrowerId), live, isNull(loans.deletedAt)),
        )
        .orderBy(asc(loans.loanAccountNumber));

    return rows.map((r) => ({
        ...r,
        allocatedPrincipal: allocatedPrincipal(r.sanctionedAmount, r.sharePercent),
    }));
};

/** True if a non-deleted borrower exists with this id. */
export const borrowerExists = async (
    id: string,
    executor: Executor = db,
): Promise<boolean> => {
    const [row] = await executor
        .select({ id: borrowers.id })
        .from(borrowers)
        .where(and(eq(borrowers.id, id), isNull(borrowers.deletedAt)))
        .limit(1);

    return Boolean(row);
};
