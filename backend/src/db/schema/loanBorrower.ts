import {
    pgTable,
    uuid,
    text,
    numeric,
    index,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import {
    entityStatusEnum,
    loanBorrowerRoleEnum,
    timestamps,
} from "./shared";

import { loans } from "./loan";
import { borrowers } from "./borrower";

/* ============================================================
   LOAN BORROWERS

   Who is party to a loan, and for what share of it. One row per
   borrower on the loan: exactly one PRIMARY, and a JOINT row for
   every borrower alongside them. An individual loan is simply one
   with a PRIMARY row and nothing else — there is no separate
   "individual vs joint" flag on the loan, because the roster is
   the fact and a flag beside it could only ever disagree with it.

   `loans.borrower_id` is kept pointing at the PRIMARY borrower.
   It is not redundant bookkeeping to be tidied away later: every
   existing read (reports, dashboard, notifications, lookup,
   document-vault) joins through it, and the two are written in
   one transaction so they cannot drift.

   ── share_percent ──

   The share is the DEFAULT SPLIT for loan-level events — what a
   disbursement recorded against the whole loan is divided by. It
   is not a claim over rows already posted: changing it never
   rewrites history, exactly as an interest_configs revision never
   rewrites a month already accrued. A borrower's actual position
   is read off their own ledger entries, never computed from this
   percentage.

   Shares sum to exactly 100 per loan. That is a cross-row rule, so
   it cannot be a CHECK: a deferred constraint trigger enforces it
   at commit (migration 0009), the service asserts it first to give
   a readable error, and a test holds both to it.

   ── Deactivation, not deletion ──

   A borrower with ledger entries is never removed from a loan:
   their rows are the record of money that actually moved. `status`
   goes INACTIVE instead, which takes them out of future splits and
   future accrual while leaving every posted row attributable. The
   soft-delete `deleted_at` is reserved for a row added in error
   that never saw an entry.
============================================================ */

export const loanBorrowers = pgTable("loan_borrowers", {

    id: uuid("id")
        .defaultRandom()
        .primaryKey(),

    loanId: uuid("loan_id")
        .references(() => loans.id, {
            onDelete: "cascade",
        })
        .notNull(),

    borrowerId: uuid("borrower_id")
        .references(() => borrowers.id)
        .notNull(),

    role: loanBorrowerRoleEnum("role")
        .notNull(),

    /** Percentage of the loan this borrower carries, 0.0000–100.0000. */
    sharePercent: numeric("share_percent", {
        precision: 7,
        scale: 4,
    }).notNull().default("0"),

    /** INACTIVE takes the borrower out of future splits and accrual; their posted entries stay. */
    status: entityStatusEnum("status")
        .notNull()
        .default("ACTIVE"),

    notes: text("notes"),

    ...timestamps,

}, (table) => ({

    /* One row per borrower per loan: a borrower cannot be added twice,
       whatever role the second attempt asks for. */
    loanBorrowerUniqueIdx: uniqueIndex("loan_borrower_unique_idx")
        .on(table.loanId, table.borrowerId)
        .where(sql`${table.deletedAt} is null`),

    /* Exactly one primary per loan. */
    loanBorrowerPrimaryIdx: uniqueIndex("loan_borrower_one_primary_idx")
        .on(table.loanId)
        .where(sql`${table.role} = 'PRIMARY' and ${table.deletedAt} is null`),

    loanBorrowerLoanIdx: index("loan_borrower_loan_idx")
        .on(table.loanId),

    /* "Which loans is this borrower party to" — the Borrower page's own read. */
    loanBorrowerBorrowerIdx: index("loan_borrower_borrower_idx")
        .on(table.borrowerId),

}));
