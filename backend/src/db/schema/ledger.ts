import {
    pgTable,
    uuid,
    varchar,
    text,
    date,
    numeric,
    boolean,
    timestamp,
    bigserial,
    integer,
    index,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import { interestBasisEnum, ledgerEntrySourceEnum, ledgerVchTypeEnum, money, timestamps } from "./shared";
import { loans } from "./loan";
import { borrowers } from "./borrower";
import { users } from "./auth";

/* ============================================================
   LEDGER IMPORTS

   One row per historical ledger sheet posted into a loan's ledger
   (the loan page's "Imported history" tab). Its entries carry its
   id, so removing an import removes exactly what it posted.

   The history cutoff is read from here, never stored on the loan:
   the ledger posts its own month-end interest only for months after
   the last imported Interest journal, and refuses manual entries
   dated on or before the last imported row.
============================================================ */

export const ledgerImports = pgTable("ledger_imports", {

    id: uuid("id")
        .defaultRandom()
        .primaryKey(),

    loanId: uuid("loan_id")
        .references(() => loans.id, {
            onDelete: "cascade",
        })
        .notNull(),

    /**
     * Whose ledger this history is. On a joint loan every borrower keeps their
     * own ledger, so each borrower's sheets post as their own import; on an
     * individual loan it is the one borrower. Imports from before this column
     * were all posted to the primary borrower, and were backfilled as such.
     */
    borrowerId: uuid("borrower_id")
        .references(() => borrowers.id)
        .notNull(),

    fileName: varchar("file_name", { length: 255 }),

    sheetName: varchar("sheet_name", { length: 255 }),

    /** Everything above the sheet's column header — title, account, period — verbatim. */
    meta: text("meta"),

    /**
     * The original uploaded workbook in private storage — the backup anyone can
     * download later. Null for imports posted before the file was kept. The file
     * is kept even if the import is removed: it is the client's own record.
     */
    storagePath: varchar("storage_path", { length: 500 }),

    rowCount: integer("row_count").notNull(),

    firstEntryDate: date("first_entry_date").notNull(),

    lastEntryDate: date("last_entry_date").notNull(),

    /** First of the month of the last imported Interest journal. Null when the sheet has none. */
    lastInterestMonth: date("last_interest_month"),

    /** The sheet's balance after its last row; positive = Dr. */
    closingBalance: money("closing_balance").notNull(),

    importedBy: uuid("imported_by")
        .references(() => users.id),

    ...timestamps,

}, (table) => ({

    ledgerImportLoanIdx: index("ledger_import_loan_idx")
        .on(table.loanId),

}));

/* ============================================================
   LEDGER TRANSACTIONS

   One row per real-world money event, above the entries it became.

   A disbursement of ₹1 crore on a loan held 50/30/20 is ONE
   transaction and THREE entries. Without this table that is
   indistinguishable from three separate disbursements that happen
   to share a date, and "do the parts add up to the whole?" has no
   row to ask about. With it, the question is one join:

       sum(entries.debit) over a transaction = total_amount

   Only Payments and Receipts have one. A month-end Journal pair is
   the ledger's own posting against a single borrower's balance, not
   an event split across people, so it carries no transaction.

   Nullable on the entry, and left null for every row that existed
   before this table: those rows are already immutable (an imported
   row is locked, a system journal is recalculated from its own
   snapshot), so inventing envelopes for them would add a record of
   an event nobody can point at.
============================================================ */

export const ledgerTransactions = pgTable("ledger_transactions", {

    id: uuid("id")
        .defaultRandom()
        .primaryKey(),

    loanId: uuid("loan_id")
        .references(() => loans.id, {
            onDelete: "cascade",
        })
        .notNull(),

    txnDate: date("txn_date")
        .notNull(),

    /** PAYMENT (money lent) or RECEIPT (money collected). Journals never have a transaction. */
    txnType: ledgerVchTypeEnum("txn_type")
        .notNull(),

    /** What the event was for in total — the sum its entries must come to, exactly. */
    totalAmount: money("total_amount")
        .notNull(),

    narration: text("narration"),

    createdBy: uuid("created_by")
        .references(() => users.id),

    ...timestamps,

}, (table) => ({

    ledgerTxnLoanIdx: index("ledger_txn_loan_idx")
        .on(table.loanId),

    ledgerTxnLoanDateIdx: index("ledger_txn_loan_date_idx")
        .on(table.loanId, table.txnDate),

}));

/* ============================================================
   LEDGER ENTRIES

   One row per Payment, Receipt, or (auto-generated) Journal
   Interest/TDS entry on a LOAN ACCOUNT's running account. The
   running Balance is never stored here — it's computed on read as
   a cumulative (debit - credit) walk, ordered by entryDate then
   sequenceNo. See modules/ledger/ledger.service.ts.

   This ledger owns NO configuration. The Interest/TDS rates and
   the day-count basis it accrues at are read from the loan's
   interest configuration — the interest_configs revision in effect
   for the month being accrued.

   It is the ONLY record of money moving on a loan: a disbursement
   is a PAYMENT row, a collection a RECEIPT row. Every figure the
   app shows about a loan's money is read off these rows.

   What each posted Journal row DOES keep is a snapshot of the
   configuration it was actually calculated under — `ratePercent`,
   `interestBasis` and `includeOpeningClosingDays`. Recomputes read
   those back off the row, so changing the loan's configuration
   never rewrites an already-posted month.

   ── Whose entry it is ──

   Every row belongs to exactly ONE borrower (`borrower_id`). That
   is what makes a loan's individual and consolidated ledgers the
   same rows read two ways:

       borrower's ledger  = rows WHERE borrower_id = :borrower
       consolidated ledger = the same rows, unpartitioned

   so the parts sum to the whole because they ARE the whole. No
   figure is computed twice by two methods and reconciled; nothing
   is stored twice; nothing can be double-counted. On a loan with
   one borrower, every row carries them and the two reads are the
   same list — which is why migrating an existing loan cannot move
   any of its figures.
============================================================ */

export const ledgerEntries = pgTable("ledger_entries", {

    id: uuid("id")
        .defaultRandom()
        .primaryKey(),

    loanId: uuid("loan_id")
        .references(() => loans.id, {
            onDelete: "cascade",
        })
        .notNull(),

    /**
     * The one borrower this row is on. Always set — on a single-borrower
     * loan it is that borrower, which is how every pre-existing row was
     * backfilled without changing a figure.
     */
    borrowerId: uuid("borrower_id")
        .references(() => borrowers.id)
        .notNull(),

    /**
     * The money event this row is part of. A loan-level disbursement split
     * across borrowers gives several rows one transaction, so the split can
     * be checked against the total it came from. Null for Journal rows and
     * for everything posted before transactions existed.
     */
    transactionId: uuid("transaction_id")
        .references(() => ledgerTransactions.id, {
            onDelete: "cascade",
        }),

    entryDate: date("entry_date")
        .notNull(),

    narration: text("narration"),

    vchType: ledgerVchTypeEnum("vch_type")
        .notNull(),

    /** System-assigned, plain incrementing integer shared across all vch types per loan. */
    vchNo: varchar("vch_no", { length: 30 })
        .notNull(),

    /** Populated for PAYMENT and JOURNAL_INTEREST rows (increases balance). */
    debit: money("debit"),

    /** Populated for RECEIPT and JOURNAL_TDS rows (decreases balance). */
    credit: money("credit"),

    /**
     * Links a JOURNAL_INTEREST row to its paired JOURNAL_TDS row (and back),
     * so editing either one's rate can recompute both together. Null for
     * PAYMENT/RECEIPT.
     */
    pairedEntryId: uuid("paired_entry_id"),

    /**
     * First-of-month date this Journal pair accrues for. Null for
     * PAYMENT/RECEIPT. Unique per (loan, month, vchType) — this is what
     * makes the month-end auto-generator idempotent.
     */
    accrualMonth: date("accrual_month"),

    /**
     * Rate actually used for this entry (annual % for JOURNAL_INTEREST, % of
     * interest for JOURNAL_TDS) — independently editable per row. Null for
     * PAYMENT/RECEIPT.
     */
    ratePercent: numeric("rate_percent", { precision: 5, scale: 2 }),

    /**
     * Day-count basis this entry was accrued under, snapshotted from the
     * interest configuration in effect for its accrual month. Null for
     * PAYMENT/RECEIPT, and for Journal rows posted before this column
     * existed — those fall back to the ledger's historical default,
     * ACTUAL_365, so their amounts are reproduced unchanged.
     */
    interestBasis: interestBasisEnum("interest_basis"),

    /**
     * Day-count inclusivity this entry was accrued under, snapshotted with
     * `interestBasis` above. Null carries the same meaning: the historical
     * default, false.
     */
    includeOpeningClosingDays: boolean("include_opening_closing_days"),

    /** True only for the two auto-generated Journal rows. */
    isSystemGenerated: boolean("is_system_generated")
        .notNull()
        .default(false),

    /** Who made the entry: a person on the Ledger tab, the ledger's own month-end, or an imported sheet. */
    source: ledgerEntrySourceEnum("source")
        .notNull()
        .default("MANUAL"),

    /** The import that posted this entry. Null unless source = IMPORT. */
    importId: uuid("import_id")
        .references(() => ledgerImports.id, {
            onDelete: "cascade",
        }),

    /** The voucher type and number as the imported sheet printed them, e.g. "Journal" / "91". */
    sourceVchType: varchar("source_vch_type", { length: 100 }),

    sourceVchNo: varchar("source_vch_no", { length: 100 }),

    /**
     * When this row was locked, and null while it is not. A locked row is the
     * record of what a source outside this app already stated: it is read-only
     * for good — no edit, no deletion — and the only thing that takes it away
     * is removing the whole import it came in with.
     *
     * Every row an import posts is locked as it is inserted, so the lock is a
     * persisted fact rather than something recomputed per request: it survives
     * a refresh, a new session and a restart. Nothing else is locked — a
     * month-end Journal pair is left unlocked because the ledger recalculates
     * its own months (see recomputeMonthsFrom); it is protected by being
     * system-managed, not by this column.
     *
     * Locking changes no figure. It records that a row may not be changed; the
     * date, amount and side it already carries are what every calculation
     * reads, before and after.
     */
    lockedAt: timestamp("locked_at", { withTimezone: true }),

    /**
     * A Payment/Receipt dated after the day it was entered is SCHEDULED: shown
     * on the ledger, but counted in no figure until its date arrives (every
     * figure is computed as at today). This records when the audit trail logged
     * it becoming effective — null until then, and for entries that were never
     * scheduled.
     */
    effectiveLoggedAt: timestamp("effective_logged_at", { withTimezone: true }),

    /** Stable same-day ordering (e.g. Journal Interest must sort before its paired TDS row). */
    sequenceNo: bigserial("sequence_no", { mode: "number" })
        .notNull(),

    ...timestamps,

}, (table) => ({

    ledgerLoanIdx: index("ledger_loan_idx")
        .on(table.loanId),

    ledgerLoanDateIdx: index("ledger_loan_date_idx")
        .on(table.loanId, table.entryDate),

    /* One borrower's own ledger, in posted order — the read behind every
       individual ledger, obligation list and borrower-wise DPD. */
    ledgerLoanBorrowerDateIdx: index("ledger_loan_borrower_date_idx")
        .on(table.loanId, table.borrowerId, table.entryDate, table.sequenceNo),

    /* Voucher numbers stay ONE sequence per loan, not one per borrower, so
       the consolidated ledger reads as a single coherent book. An individual
       ledger therefore shows its own numbers with gaps where another
       borrower's rows fall. */
    ledgerVchNoUniqueIdx: uniqueIndex("ledger_vch_no_idx")
        .on(table.loanId, table.vchNo),

    /* The ledger posts each month's Interest/TDS pair once PER BORROWER —
       each accrues on their own balance, so a joint loan has one pair per
       borrower per month and the borrower belongs in this key. Only the
       ledger's own pairs are held to it: an imported sheet may carry two
       Interest journals in a month (a part-month charge, then the rest). */
    ledgerAccrualMonthUniqueIdx: uniqueIndex("ledger_accrual_month_idx")
        .on(table.loanId, table.borrowerId, table.accrualMonth, table.vchType)
        .where(sql`${table.source} = 'SYSTEM'`),

    ledgerImportIdx: index("ledger_import_idx")
        .on(table.importId),

    ledgerTransactionIdx: index("ledger_transaction_idx")
        .on(table.transactionId),

}));

/* ============================================================
   RECEIPT SPLITS

   What somebody approved for the money a Receipt (or a TDS
   credit) left over after the interest then due: how much is
   principal repayment and how much advance interest. No row means
   not yet approved, and the money is held as advance interest.

   Kept apart from ledger_entries so that approving never writes
   to an entry, locked ones included.
============================================================ */

export const receiptSplits = pgTable("receipt_splits", {

    id: uuid("id")
        .defaultRandom()
        .primaryKey(),

    loanId: uuid("loan_id")
        .references(() => loans.id, {
            onDelete: "cascade",
        })
        .notNull(),

    entryId: uuid("entry_id")
        .references(() => ledgerEntries.id, {
            onDelete: "cascade",
        })
        .notNull(),

    principalAmount: money("principal_amount")
        .notNull(),

    advanceAmount: money("advance_amount")
        .notNull(),

    decidedBy: uuid("decided_by")
        .references(() => users.id, {
            onDelete: "set null",
        }),

    decidedAt: timestamp("decided_at", { withTimezone: true })
        .defaultNow()
        .notNull(),

}, (table) => ({

    receiptSplitEntryIdx: uniqueIndex("receipt_split_entry_idx")
        .on(table.entryId),

}));
