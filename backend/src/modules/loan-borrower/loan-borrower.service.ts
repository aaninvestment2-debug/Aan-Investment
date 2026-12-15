import {
    BadRequestError,
    ConflictError,
    NotFoundError,
    ValidationError,
} from "../../common/errors";
import type { RequestActor } from "../../common/http/actor";
import { db } from "../../db/index";
import { loans } from "../../db/schema";
import { eq } from "drizzle-orm";
import { AUDIT_ENTITY } from "../audit/audit.constants";
import { recordAudit } from "../audit/audit.service";
import { CHANGE_REQUEST_ENTITY } from "../change-request/change-request.constants";
import { registerApplier, submitChangeRequest } from "../change-request/change-request.service";
import { countEntriesForBorrower } from "../ledger/ledger.repository";
import * as repository from "./loan-borrower.repository";
import type { Executor } from "./loan-borrower.repository";
import { rebalanceToFull } from "./shareSplit";
import type {
    AddLoanBorrowerInput,
    BorrowerLoanParticipation,
    LoanBorrowerRosterInput,
    LoanBorrowerWithDetail,
    NewLoanBorrower,
    UpdateLoanBorrowerInput,
} from "./loan-borrower.types";

/**
 * Who is on a loan, and for what share.
 *
 * Two rules sit above everything else here, and both are enforced before any
 * write rather than discovered afterwards:
 *
 *   1. Shares total exactly 100%. Checked in whole basis points, so 33.3333
 *      three times is refused for being 99.9999 rather than quietly accepted.
 *      The database holds the same rule as a deferred constraint trigger; this
 *      check exists to answer with a readable field error first.
 *
 *   2. A borrower who has posted a ledger entry is never removed. Their rows
 *      are the record of money that actually moved, and a row whose borrower
 *      has been deleted off the loan is a row nobody can account for. They go
 *      INACTIVE instead: out of future splits and future accrual, every
 *      posted entry still theirs and still readable.
 */

/** Shares are summed as whole basis points so the comparison is exact. */
const basisPoints = (percent: number | string): number => Math.round(Number(percent) * 10_000);

const TOTAL_BASIS_POINTS = 1_000_000;

const asPercentText = (points: number): string =>
    (points / 10_000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");

/**
 * Holds a set of shares to the 100% rule, naming what they actually came to.
 * `field` is where the error is reported, so the form can mark the right input.
 */
const assertSharesTotal100 = (
    shares: { sharePercent: number | string }[],
    field = "borrowers",
): void => {
    const total = shares.reduce((sum, s) => sum + basisPoints(s.sharePercent), 0);
    if (total === TOTAL_BASIS_POINTS) return;

    throw new ValidationError("Validation failed", {
        fieldErrors: {
            [field]: [
                total < TOTAL_BASIS_POINTS
                    ? `Allocation totals ${asPercentText(total)}%, which is incomplete — it must total exactly 100%.`
                    : `Allocation totals ${asPercentText(total)}%, which exceeds 100% — it must total exactly 100%.`,
            ],
        },
    });
};

/** Every borrower named must exist; a roster pointing at a deleted borrower is not a roster. */
const assertBorrowersExist = async (
    borrowerIds: string[],
    executor: Executor = db,
): Promise<void> => {
    for (const id of borrowerIds) {
        if (!(await repository.borrowerExists(id, executor))) {
            throw new BadRequestError(`borrowerId '${id}' does not reference an existing borrower`, {
                field: "borrowers",
            });
        }
    }
};

/**
 * Writes a loan's whole roster and points `loans.borrower_id` at its primary,
 * inside the caller's transaction — so the roster, the loan row and the loan's
 * first interest configuration all commit together or not at all, and the two
 * records of "who is the primary borrower" can never disagree.
 */
export const createRoster = async (
    loanId: string,
    roster: LoanBorrowerRosterInput,
    executor: Executor,
): Promise<void> => {
    assertSharesTotal100(roster);
    await assertBorrowersExist(
        roster.map((r) => r.borrowerId),
        executor,
    );

    const rows: NewLoanBorrower[] = roster.map((r) => ({
        loanId,
        borrowerId: r.borrowerId,
        role: r.role,
        sharePercent: r.sharePercent.toFixed(4),
        status: "ACTIVE" as const,
        ...(r.notes !== undefined ? { notes: r.notes } : {}),
    }));

    await repository.insertMany(rows, executor);

    const primary = roster.find((r) => r.role === "PRIMARY")!;
    await executor
        .update(loans)
        .set({ borrowerId: primary.borrowerId, updatedAt: new Date() })
        .where(eq(loans.id, loanId));
};

/** A loan's borrowers, primary first, each with their share and allocated principal. */
export const getRoster = async (loanId: string): Promise<LoanBorrowerWithDetail[]> =>
    repository.findByLoan(loanId);

/** Every loan a borrower is party to, and in what role. */
export const getLoansForBorrower = async (
    borrowerId: string,
): Promise<BorrowerLoanParticipation[]> => repository.findLoansForBorrower(borrowerId);

/**
 * Applies a rebalance — the new shares for the borrowers already on the loan —
 * and returns the roster as it will stand, for the 100% check.
 */
const applyRebalance = (
    current: { borrowerId: string; sharePercent: string }[],
    rebalance: Record<string, number> | undefined,
): { borrowerId: string; sharePercent: number }[] =>
    current.map((row) => ({
        borrowerId: row.borrowerId,
        sharePercent: rebalance?.[row.borrowerId] ?? Number(row.sharePercent),
    }));

/**
 * Adds a borrower to a loan that already has one, restating the other shares
 * so the roster still totals 100.
 *
 * Promoting the newcomer to PRIMARY is refused: the primary borrower is fixed
 * when the loan is created, because it is what every other module's join to
 * `loans.borrower_id` means, and moving it would re-attribute a loan's whole
 * history to somebody else.
 */
export const addBorrower = async (
    loanId: string,
    input: AddLoanBorrowerInput,
): Promise<LoanBorrowerWithDetail[]> => {
    if (input.role === "PRIMARY") {
        throw new BadRequestError(
            "A loan's primary borrower is set when the loan is created and cannot be changed here. Add this borrower as a joint borrower instead.",
            { field: "role" },
        );
    }

    const existing = await repository.findByLoan(loanId);
    if (existing.length === 0) {
        throw new NotFoundError(`Loan '${loanId}' has no borrowers, so it may not exist`);
    }
    if (existing.some((r) => r.borrowerId === input.borrowerId)) {
        throw new ConflictError("This borrower is already on the loan", { field: "borrowerId" });
    }
    if (!(await repository.borrowerExists(input.borrowerId))) {
        throw new BadRequestError("borrowerId does not reference an existing borrower", {
            field: "borrowerId",
        });
    }

    const rebalanced = applyRebalance(existing, input.rebalance);
    assertSharesTotal100([...rebalanced, { sharePercent: input.sharePercent }]);

    await db.transaction(async (tx) => {
        for (const row of rebalanced) {
            await repository.setShare(loanId, row.borrowerId, row.sharePercent.toFixed(4), tx);
        }
        await repository.insertMany(
            [
                {
                    loanId,
                    borrowerId: input.borrowerId,
                    role: "JOINT",
                    sharePercent: input.sharePercent.toFixed(4),
                    status: "ACTIVE",
                    ...(input.notes !== undefined ? { notes: input.notes } : {}),
                },
            ],
            tx,
        );
    });

    return repository.findByLoan(loanId);
};

/**
 * Changes one association: its share, its notes, or whether it is active.
 *
 * A share change is forward-looking only. Nothing already posted is touched —
 * not a disbursement already split, not a month already accrued — exactly as
 * an interest_configs revision never rewrites a month that has elapsed. The
 * new share governs the next loan-level event and nothing before it.
 */
export const updateBorrower = async (
    loanId: string,
    borrowerId: string,
    input: UpdateLoanBorrowerInput,
): Promise<LoanBorrowerWithDetail[]> => {
    const existing = await repository.findByLoan(loanId);
    const target = existing.find((r) => r.borrowerId === borrowerId);
    if (!target) {
        throw new NotFoundError(`Borrower '${borrowerId}' is not on loan '${loanId}'`);
    }

    if (input.status === "INACTIVE" && target.role === "PRIMARY") {
        throw new BadRequestError(
            "The primary borrower cannot be deactivated — a loan must always have an active primary borrower.",
            { field: "status" },
        );
    }

    if (input.sharePercent !== undefined) {
        const next = applyRebalance(existing, {
            ...input.rebalance,
            [borrowerId]: input.sharePercent,
        });
        assertSharesTotal100(next);
    }

    await db.transaction(async (tx) => {
        if (input.rebalance) {
            for (const [id, share] of Object.entries(input.rebalance)) {
                if (id === borrowerId) continue;
                await repository.setShare(loanId, id, share.toFixed(4), tx);
            }
        }

        const patch: Partial<NewLoanBorrower> = {};
        if (input.sharePercent !== undefined) patch.sharePercent = input.sharePercent.toFixed(4);
        if (input.status !== undefined) patch.status = input.status;
        if (input.notes !== undefined) patch.notes = input.notes;

        const found = await repository.update(loanId, borrowerId, patch, tx);
        if (!found) throw new NotFoundError(`Borrower '${borrowerId}' is not on loan '${loanId}'`);
    });

    return repository.findByLoan(loanId);
};

/**
 * Takes a borrower off a loan — only ever one that has posted nothing.
 *
 * A borrower with entries is refused, with the reason and what to do instead.
 * This is the one rule in the module that cannot be relaxed by an admin: it is
 * not a permission question but an accounting one. Every rupee on this loan has
 * to stay attributable to somebody.
 */
export const removeBorrower = async (
    loanId: string,
    borrowerId: string,
): Promise<LoanBorrowerWithDetail[]> => {
    const existing = await repository.findByLoan(loanId);
    const target = existing.find((r) => r.borrowerId === borrowerId);
    if (!target) {
        throw new NotFoundError(`Borrower '${borrowerId}' is not on loan '${loanId}'`);
    }
    if (target.role === "PRIMARY") {
        throw new BadRequestError(
            "The primary borrower cannot be removed from a loan.",
            { field: "borrowerId" },
        );
    }

    const entryCount = await countEntriesForBorrower(loanId, borrowerId);
    if (entryCount > 0) {
        throw new ConflictError(
            `${target.borrowerName} has ${entryCount} ledger ${entryCount === 1 ? "entry" : "entries"} on this loan, which are the record of money that actually moved and must stay attributable. Deactivate them instead: they will take no part in future disbursements or interest, and their ledger stays readable.`,
            { field: "borrowerId", entryCount, remedy: "DEACTIVATE" },
        );
    }

    /* The share they held has to go back to the others, in the ratio they
       already stood in — the one answer that invents nothing. Done here rather
       than asked of the caller, because a removal that left the roster short
       of 100% would be refused by the database and the operator would be
       holding a loan it cannot save. */
    const remaining = existing.filter((r) => r.borrowerId !== borrowerId);
    if (remaining.length === 0) {
        throw new BadRequestError("A loan must keep at least one borrower.", { field: "borrowerId" });
    }

    const active = remaining.filter((r) => r.status === "ACTIVE");
    const rebalanced = rebalanceToFull(
        active.map((r) => ({ borrowerId: r.borrowerId, sharePercent: Number(r.sharePercent) })),
    );
    assertSharesTotal100([
        ...rebalanced,
        ...remaining.filter((r) => r.status !== "ACTIVE").map((r) => ({ sharePercent: r.sharePercent })),
    ]);

    await db.transaction(async (tx) => {
        await repository.softDelete(loanId, borrowerId, tx);
        for (const row of rebalanced) {
            await repository.setShare(loanId, row.borrowerId, row.sharePercent.toFixed(4), tx);
        }
    });

    return repository.findByLoan(loanId);
};

/* ────────────────────────────────────────────────────────
   APPROVAL GATE

   Who carries a loan, and for how much of it, decides where
   every future disbursement and every future month's interest
   lands. An employee's change to the roster is therefore held
   as a PENDING change request, exactly as a change to the
   sanctioned amount or the interest rate is; an admin's applies
   immediately.

   Deactivating a borrower is gated too — it stops their accrual.
   Removing one that has posted nothing is not: there is no
   money in it, and the alternative is leaving a mistyped row on
   the loan until somebody with more access logs in.
──────────────────────────────────────────────────────── */

export interface RosterChangeResult {
    roster: LoanBorrowerWithDetail[];
    pendingChangeRequest: Awaited<ReturnType<typeof submitChangeRequest>> | null;
}

const rosterSnapshot = (roster: LoanBorrowerWithDetail[]): Record<string, unknown> => ({
    borrowers: roster.map((r) => ({
        borrowerId: r.borrowerId,
        borrowerName: r.borrowerName,
        role: r.role,
        sharePercent: r.sharePercent,
        status: r.status,
    })),
});

export const requestAddBorrower = async (
    loanId: string,
    input: AddLoanBorrowerInput,
    actor: RequestActor,
): Promise<RosterChangeResult> => {
    const before = await repository.findByLoan(loanId);

    if (actor.isAdmin) {
        const roster = await addBorrower(loanId, input);
        await recordAudit({
            actor,
            action: "CREATE",
            entityType: AUDIT_ENTITY.LOAN_BORROWER,
            entityId: loanId,
            oldValues: rosterSnapshot(before),
            newValues: rosterSnapshot(roster),
        });
        return { roster, pendingChangeRequest: null };
    }

    const pendingChangeRequest = await submitChangeRequest({
        entityType: CHANGE_REQUEST_ENTITY.LOAN_BORROWER,
        entityId: loanId,
        action: "CREATE",
        payload: input,
        previousValues: rosterSnapshot(before),
        loanId,
        requestedBy: actor.userId,
    });

    return { roster: before, pendingChangeRequest };
};

export const requestUpdateBorrower = async (
    loanId: string,
    borrowerId: string,
    input: UpdateLoanBorrowerInput,
    actor: RequestActor,
): Promise<RosterChangeResult> => {
    const before = await repository.findByLoan(loanId);

    /* Notes alone move no money and no accrual, so they are not gated. */
    const movesMoney = input.sharePercent !== undefined || input.status !== undefined;

    if (actor.isAdmin || !movesMoney) {
        const roster = await updateBorrower(loanId, borrowerId, input);
        await recordAudit({
            actor,
            action: "UPDATE",
            entityType: AUDIT_ENTITY.LOAN_BORROWER,
            entityId: loanId,
            oldValues: rosterSnapshot(before),
            newValues: rosterSnapshot(roster),
        });
        return { roster, pendingChangeRequest: null };
    }

    const pendingChangeRequest = await submitChangeRequest({
        entityType: CHANGE_REQUEST_ENTITY.LOAN_BORROWER,
        entityId: loanId,
        action: "UPDATE",
        payload: { borrowerId, ...input },
        previousValues: rosterSnapshot(before),
        loanId,
        requestedBy: actor.userId,
    });

    return { roster: before, pendingChangeRequest };
};

export const requestRemoveBorrower = async (
    loanId: string,
    borrowerId: string,
    actor: RequestActor,
): Promise<RosterChangeResult> => {
    const before = await repository.findByLoan(loanId);
    const roster = await removeBorrower(loanId, borrowerId);
    await recordAudit({
        actor,
        action: "DELETE",
        entityType: AUDIT_ENTITY.LOAN_BORROWER,
        entityId: loanId,
        oldValues: rosterSnapshot(before),
        newValues: rosterSnapshot(roster),
    });
    return { roster, pendingChangeRequest: null };
};

// Approving a pending roster change calls the very same functions an admin's
// own edit would — registered at module load, so the generic change-request
// module never imports this one.
registerApplier(CHANGE_REQUEST_ENTITY.LOAN_BORROWER, "CREATE", (payload, entityId) =>
    addBorrower(entityId!, payload as AddLoanBorrowerInput),
);
registerApplier(CHANGE_REQUEST_ENTITY.LOAN_BORROWER, "UPDATE", (payload, entityId) => {
    const { borrowerId, ...input } = payload as UpdateLoanBorrowerInput & { borrowerId: string };
    return updateBorrower(entityId!, borrowerId, input);
});
