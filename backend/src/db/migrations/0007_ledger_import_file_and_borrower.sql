-- Whose ledger each import is. Every import before this was posted to the
-- loan's primary borrower (loans.borrower_id), so that is what it is backfilled
-- to; only then is the column made required.
ALTER TABLE "ledger_imports" ADD COLUMN "borrower_id" uuid;--> statement-breakpoint
UPDATE "ledger_imports" li SET "borrower_id" = l."borrower_id" FROM "loans" l WHERE l."id" = li."loan_id";--> statement-breakpoint
ALTER TABLE "ledger_imports" ALTER COLUMN "borrower_id" SET NOT NULL;--> statement-breakpoint
-- The original uploaded workbook, kept in private storage for download.
ALTER TABLE "ledger_imports" ADD COLUMN "storage_path" varchar(500);--> statement-breakpoint
ALTER TABLE "ledger_imports" ADD CONSTRAINT "ledger_imports_borrower_id_borrowers_id_fk" FOREIGN KEY ("borrower_id") REFERENCES "public"."borrowers"("id") ON DELETE no action ON UPDATE no action;
