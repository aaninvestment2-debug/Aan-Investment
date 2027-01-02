CREATE TABLE "receipt_splits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"principal_amount" numeric(18, 2) NOT NULL,
	"advance_amount" numeric(18, 2) NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "receipt_splits" ADD CONSTRAINT "receipt_splits_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_splits" ADD CONSTRAINT "receipt_splits_entry_id_ledger_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_splits" ADD CONSTRAINT "receipt_splits_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "receipt_split_entry_idx" ON "receipt_splits" USING btree ("entry_id");--> statement-breakpoint
-- A table added after 0005 turns row security on itself (see rls.test.ts).
ALTER TABLE "receipt_splits" ENABLE ROW LEVEL SECURITY;
