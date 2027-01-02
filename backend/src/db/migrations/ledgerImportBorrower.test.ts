import { beforeAll, describe, expect, it } from "vitest";

import { applyMigrationFiles, testClient } from "../../test/testDb";

/**
 * What 0007 does to a database that already holds imports: every import
 * posted before joint-loan imports went into the loan's primary borrower's
 * ledger, so that is whose it becomes — and the column is then required.
 */

const LOAN_ID = "11111111-1111-4111-8111-111111111111";
const BORROWER_ID = "22222222-2222-4222-8222-222222222222";
const IMPORT_ID = "33333333-3333-4333-8333-333333333333";

describe("0007_ledger_import_file_and_borrower", () => {
  beforeAll(async () => {
    await applyMigrationFiles([
      "0000_baseline",
      "0001_identity_scans_in_documents_and_scheduled_entries",
      "0002_ledger_imports",
      "0003_ledger_entry_locking_and_audit_logs",
      "0004_small_gauntlet",
      "0005_enable_rls",
      "0006_joint_borrowers",
    ]);
    await testClient.exec(`
      INSERT INTO borrowers (id, borrower_type, borrower_code, name, constitution)
      VALUES ('${BORROWER_ID}', 'COMMERCIAL', 'BRW-MIG', 'Migration Borrower', 'PRIVATE_LIMITED');
      INSERT INTO loans (id, loan_account_number, borrower_id, loan_type, repayment_type, sanctioned_amount, tenure_months)
      VALUES ('${LOAN_ID}', 'LN-MIG', '${BORROWER_ID}', 'UNSECURED', 'BULLET', '1000000.00', 12);
      INSERT INTO ledger_imports (id, loan_id, file_name, sheet_name, row_count, first_entry_date, last_entry_date, closing_balance)
      VALUES ('${IMPORT_ID}', '${LOAN_ID}', 'history.xlsx', 'Loan A', 2, '2024-01-01', '2024-01-31', '1000000.00');
    `);
    await applyMigrationFiles(["0007_ledger_import_file_and_borrower"]);
  });

  it("gives an existing import the loan's primary borrower, and no stored file", async () => {
    const { rows } = await testClient.query<{ borrower_id: string; storage_path: string | null }>(
      `SELECT borrower_id, storage_path FROM ledger_imports WHERE id = '${IMPORT_ID}'`,
    );
    expect(rows).toEqual([{ borrower_id: BORROWER_ID, storage_path: null }]);
  });

  it("then requires a borrower on every import", async () => {
    await expect(
      testClient.exec(
        `INSERT INTO ledger_imports (loan_id, row_count, first_entry_date, last_entry_date, closing_balance)
         VALUES ('${LOAN_ID}', 1, '2024-02-01', '2024-02-01', '0')`,
      ),
    ).rejects.toThrow(/borrower_id/);
  });
});
