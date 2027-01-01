-- Undoes 0005_receipt_splits. Run by hand, after putting the previous code back.
-- Loses only the approval choices; no ledger entry is touched. Back up first:
--   pg_dump "$DATABASE_URL" -t receipt_splits > receipt_splits_backup.sql
BEGIN;
DROP TABLE IF EXISTS "receipt_splits";
DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798820703444;
COMMIT;
