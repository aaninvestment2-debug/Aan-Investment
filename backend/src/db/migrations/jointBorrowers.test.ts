import { beforeAll, describe, expect, it } from "vitest";
import { applyMigrationFiles, testClient } from "../../test/testDb";

/**
 * What 0006 does to a database that already holds loans and ledger entries.
 *
 * The migration's whole promise is that it moves no money: it adds a borrower
 * roster, attributes every existing entry to the borrower its loan already
 * had, and leaves every amount, date, voucher number and provenance exactly as
 * it found them. These tests hold it to that, and to the two rules it adds —
 * shares totalling 100 per loan, and one month-end journal pair per borrower
 * per month rather than one per loan.
 *
 * Migrations are applied by file, split on the same `--> statement-breakpoint`
 * marker the real migrator splits on, so the rows below exist in a pre-0006
 * database exactly as a live one would hold them.
 */

const LOAN = "11111111-1111-4111-8111-111111111111";
const BRW = "22222222-2222-4222-8222-222222222222";

describe("0006_joint_borrowers", () => {
  beforeAll(async () => {
    await applyMigrationFiles(["0000_baseline","0001_identity_scans_in_documents_and_scheduled_entries","0002_ledger_imports","0003_ledger_entry_locking_and_audit_logs","0004_small_gauntlet","0005_enable_rls"]);
    await testClient.exec(`
      INSERT INTO borrowers (id, borrower_type, borrower_code, name, constitution)
      VALUES ('${BRW}','COMMERCIAL','BRW-1','Existing Borrower','PRIVATE_LIMITED');
      INSERT INTO loans (id, loan_account_number, borrower_id, loan_type, repayment_type, sanctioned_amount, tenure_months)
      VALUES ('${LOAN}','LN-1','${BRW}','UNSECURED','BULLET','1000000.00',12);
      INSERT INTO ledger_entries (loan_id, entry_date, vch_type, vch_no, debit, credit, narration, source, is_system_generated, accrual_month)
      VALUES ('${LOAN}','2024-01-01','PAYMENT','1','1000000.00',NULL,'Disbursement','MANUAL',false,NULL),
             ('${LOAN}','2024-01-31','JOURNAL_INTEREST','2','17260.27',NULL,'Being Interest @ 21%','SYSTEM',true,'2024-01-01');
    `);
    await applyMigrationFiles(["0006_joint_borrowers"]);
  });

  it("creates one PRIMARY roster row at 100%", async () => {
    const { rows } = await testClient.query<any>(`SELECT borrower_id, role, share_percent::text AS sp, status FROM loan_borrowers WHERE loan_id='${LOAN}'`);
    expect(rows).toEqual([{ borrower_id: BRW, role: "PRIMARY", sp: "100.0000", status: "ACTIVE" }]);
  });

  it("attributes every existing entry, changing no figure", async () => {
    const { rows } = await testClient.query<any>(`SELECT vch_no, borrower_id, debit, entry_date::text AS d, source FROM ledger_entries WHERE loan_id='${LOAN}' ORDER BY vch_no`);
    expect(rows).toEqual([
      { vch_no: "1", borrower_id: BRW, debit: "1000000.00", d: "2024-01-01", source: "MANUAL" },
      { vch_no: "2", borrower_id: BRW, debit: "17260.27", d: "2024-01-31", source: "SYSTEM" },
    ]);
  });

  it("rejects a roster whose shares do not total 100", async () => {
    await testClient.exec(`INSERT INTO borrowers (id, borrower_type, borrower_code, name, constitution)
      VALUES ('33333333-3333-4333-8333-333333333333','COMMERCIAL','BRW-2','Second','PRIVATE_LIMITED')`);
    let message = "";
    try {
      await testClient.exec(`BEGIN;
        INSERT INTO loan_borrowers (loan_id, borrower_id, role, share_percent)
        VALUES ('${LOAN}','33333333-3333-4333-8333-333333333333','JOINT',30);
        COMMIT;`);
    } catch (e) {
      message = (e as Error).message;
    }
    await testClient.exec("ROLLBACK").catch(() => {});
    expect(message).toMatch(/total exactly 100/);
    const { rows } = await testClient.query<any>(`SELECT count(*)::int AS n FROM loan_borrowers WHERE loan_id='${LOAN}'`);
    expect(rows[0]!.n).toBe(1);
  });

  it("accepts a multi-row reshare in one transaction", async () => {
    await testClient.exec(`
      BEGIN;
      UPDATE loan_borrowers SET share_percent = 60 WHERE loan_id='${LOAN}' AND role='PRIMARY';
      INSERT INTO loan_borrowers (loan_id, borrower_id, role, share_percent)
      VALUES ('${LOAN}','33333333-3333-4333-8333-333333333333','JOINT',40);
      COMMIT;
    `);
    const { rows } = await testClient.query<any>(`SELECT sum(share_percent)::text AS t FROM loan_borrowers WHERE loan_id='${LOAN}' AND deleted_at IS NULL`);
    expect(rows[0]!.t).toBe("100.0000");
  });

  it("allows a journal pair per borrower per month", async () => {
    await testClient.exec(`
      INSERT INTO ledger_entries (loan_id, borrower_id, entry_date, vch_type, vch_no, debit, accrual_month, source, is_system_generated)
      VALUES ('${LOAN}','33333333-3333-4333-8333-333333333333','2024-01-31','JOURNAL_INTEREST','3','500.00','2024-01-01','SYSTEM',true);
    `);
    const { rows } = await testClient.query<any>(`SELECT count(*)::int AS n FROM ledger_entries WHERE accrual_month='2024-01-01' AND source='SYSTEM'`);
    expect(rows[0]!.n).toBe(2);
  });

  it("still refuses two SYSTEM journals for the same borrower and month", async () => {
    let failed = false;
    try {
      await testClient.exec(`INSERT INTO ledger_entries (loan_id, borrower_id, entry_date, vch_type, vch_no, debit, accrual_month, source, is_system_generated)
        VALUES ('${LOAN}','33333333-3333-4333-8333-333333333333','2024-01-31','JOURNAL_INTEREST','4','600.00','2024-01-01','SYSTEM',true)`);
    } catch {
      failed = true;
    }
    await testClient.exec("ROLLBACK").catch(() => {});
    expect(failed).toBe(true);
  });

  it("has RLS on both new tables", async () => {
    const { rows } = await testClient.query<any>(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity`);
    expect(rows.map((r: any) => r.relname)).toEqual([]);
  });
});
