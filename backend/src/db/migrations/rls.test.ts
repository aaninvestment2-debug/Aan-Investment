import { beforeAll, describe, expect, it } from "vitest";

import { migrateTestDb, testClient } from "../../test/testDb";

/**
 * 0005_enable_rls: every table in `public` has RLS on, so Supabase's REST API
 * roles see nothing — while the table owner (how the backend connects) still
 * sees everything. A new table without RLS fails the first test.
 */
describe("row-level security", () => {
  beforeAll(async () => {
    await migrateTestDb();
    await testClient.exec(`
      INSERT INTO borrowers (borrower_type, borrower_code, name, constitution)
      VALUES ('COMMERCIAL', 'BRW-RLS', 'RLS Borrower', 'PRIVATE_LIMITED');
    `);
  });

  it("is enabled on every public table", async () => {
    const { rows } = await testClient.query<{ relname: string }>(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
    `);
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  it("hides rows from a non-owner role even when it has a grant", async () => {
    await testClient.exec(`
      CREATE ROLE rls_probe;
      GRANT USAGE ON SCHEMA public TO rls_probe;
      GRANT SELECT ON borrowers TO rls_probe;
    `);
    await testClient.exec("SET ROLE rls_probe");
    const hidden = await testClient.query<{ n: number }>("SELECT count(*)::int AS n FROM borrowers");
    await testClient.exec("RESET ROLE");

    const owner = await testClient.query<{ n: number }>("SELECT count(*)::int AS n FROM borrowers");
    expect(hidden.rows[0]!.n).toBe(0);
    expect(owner.rows[0]!.n).toBe(1);
  });
});
