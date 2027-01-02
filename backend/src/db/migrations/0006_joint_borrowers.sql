-- Joint borrowers: a loan's borrowers become a roster, and every ledger entry
-- becomes attributable to one of them.
--
-- Nothing here changes a figure. The column added to ledger_entries is
-- backfilled from the loan's existing single borrower, so for every loan that
-- exists today the borrower's own ledger IS the whole loan ledger, row for
-- row, and every amount, date, side, rate, basis, voucher number, sequence
-- number and lock is left exactly as it stands. No row is deleted, recreated
-- or re-ordered.
--
-- Order matters. The column is added NULLABLE, backfilled, and only then made
-- NOT NULL — adding it NOT NULL outright would fail against any table that
-- already holds rows, which is every real database this runs on.

CREATE TYPE "public"."loan_borrower_role" AS ENUM('PRIMARY', 'JOINT');--> statement-breakpoint

CREATE TABLE "loan_borrowers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"borrower_id" uuid NOT NULL,
	"role" "loan_borrower_role" NOT NULL,
	"share_percent" numeric(7, 4) DEFAULT '0' NOT NULL,
	"status" "entity_status" DEFAULT 'ACTIVE' NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint

CREATE TABLE "ledger_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"txn_date" date NOT NULL,
	"txn_type" "ledger_vch_type" NOT NULL,
	"total_amount" numeric(18, 2) NOT NULL,
	"narration" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint

ALTER TABLE "loan_borrowers" ADD CONSTRAINT "loan_borrowers_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loan_borrowers" ADD CONSTRAINT "loan_borrowers_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint

-- Every existing loan becomes an individual loan, stated explicitly: its
-- current borrower is PRIMARY at 100%. Soft-deleted loans are included, so a
-- restored one still has a roster.
INSERT INTO "loan_borrowers" ("loan_id", "borrower_id", "role", "share_percent", "status")
SELECT "id", "borrower_id", 'PRIMARY', 100, 'ACTIVE' FROM "loans";--> statement-breakpoint

CREATE UNIQUE INDEX "loan_borrower_unique_idx" ON "loan_borrowers" USING btree ("loan_id","borrower_id") WHERE "loan_borrowers"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "loan_borrower_one_primary_idx" ON "loan_borrowers" USING btree ("loan_id") WHERE "loan_borrowers"."role" = 'PRIMARY' and "loan_borrowers"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "loan_borrower_loan_idx" ON "loan_borrowers" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "loan_borrower_borrower_idx" ON "loan_borrowers" USING btree ("borrower_id");--> statement-breakpoint
CREATE INDEX "ledger_txn_loan_idx" ON "ledger_transactions" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "ledger_txn_loan_date_idx" ON "ledger_transactions" USING btree ("loan_id","txn_date");--> statement-breakpoint

-- Nullable first.
ALTER TABLE "ledger_entries" ADD COLUMN "borrower_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "transaction_id" uuid;--> statement-breakpoint

-- Backfilled from the loan each entry already belongs to. This is the whole
-- of the data migration: an entry's borrower is the borrower its loan had.
UPDATE "ledger_entries" e
SET "borrower_id" = l."borrower_id"
FROM "loans" l
WHERE l."id" = e."loan_id";--> statement-breakpoint

-- Refuse to proceed if anything was left unattributed rather than silently
-- dropping the NOT NULL: an orphan entry would mean a broken foreign key
-- upstream, and a ledger row belonging to no borrower must never exist.
DO $$
DECLARE
    orphans bigint;
BEGIN
    SELECT count(*) INTO orphans FROM "ledger_entries" WHERE "borrower_id" IS NULL;
    IF orphans > 0 THEN
        RAISE EXCEPTION 'ledger_entries: % row(s) could not be attributed to a borrower; aborting migration', orphans;
    END IF;
END $$;--> statement-breakpoint

ALTER TABLE "ledger_entries" ALTER COLUMN "borrower_id" SET NOT NULL;--> statement-breakpoint

ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

CREATE INDEX "ledger_loan_borrower_date_idx" ON "ledger_entries" USING btree ("loan_id","borrower_id","entry_date","sequence_no");--> statement-breakpoint
CREATE INDEX "ledger_transaction_idx" ON "ledger_entries" USING btree ("transaction_id");--> statement-breakpoint

-- The month-end idempotence key gains the borrower. Each borrower accrues on
-- their own balance, so a joint loan posts one Interest/TDS pair per borrower
-- per month; without the borrower in this key only the first of them could be
-- posted and the rest would collide.
DROP INDEX "ledger_accrual_month_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_accrual_month_idx" ON "ledger_entries" USING btree ("loan_id","borrower_id","accrual_month","vch_type") WHERE "ledger_entries"."source" = 'SYSTEM';--> statement-breakpoint

-- Shares total exactly 100 per loan. Cross-row, so not a CHECK. Deferred to
-- commit so a multi-row rewrite (swapping 50/50 for 60/40) is legal in flight
-- and only the committed state is held to the rule. The service asserts the
-- same thing first, to answer with a readable field error instead of this.
-- Per row rather than per statement: Postgres does not allow transition tables
-- on a constraint trigger, and a constraint trigger is what makes the check
-- DEFERRED. Deferred is the point — a reshare that rewrites several rows
-- (50/50 becoming 60/40) passes through states that do not total 100, and only
-- the state at COMMIT is held to the rule.
--
-- A loan that no longer exists is skipped: a cascade from a deleted loan takes
-- the roster with it, and an empty roster sums to 0.
CREATE OR REPLACE FUNCTION "loan_borrowers_shares_total_100"() RETURNS trigger AS $$
DECLARE
    lid uuid;
    total numeric(9,4);
BEGIN
    IF TG_OP = 'DELETE' THEN
        lid := OLD."loan_id";
    ELSE
        lid := NEW."loan_id";
    END IF;

    IF NOT EXISTS (SELECT 1 FROM "loans" WHERE "id" = lid) THEN
        RETURN NULL;
    END IF;

    SELECT COALESCE(sum("share_percent"), 0) INTO total
    FROM "loan_borrowers"
    WHERE "loan_id" = lid AND "deleted_at" IS NULL;

    IF total <> 100 THEN
        RAISE EXCEPTION 'loan_borrowers: shares for loan % total %, must total exactly 100', lid, total;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE CONSTRAINT TRIGGER "loan_borrowers_shares_total_100_trg"
AFTER INSERT OR UPDATE OR DELETE ON "loan_borrowers"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "loan_borrowers_shares_total_100"();--> statement-breakpoint

-- 0005 turned RLS on for every table that existed then; a table added later
-- enables it in its own migration, and rls.test.ts fails until it does.
ALTER TABLE "loan_borrowers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ENABLE ROW LEVEL SECURITY;
