-- Close Supabase's auto-generated REST API (PostgREST) over our tables.
--
-- The app never uses that API: every request goes through the backend, which
-- connects as `postgres` (BYPASSRLS), and file storage uses the service-role
-- key — both unaffected. RLS on with no policies means the API roles (anon,
-- authenticated) can read and change nothing.
--
-- A table added later must enable RLS in its own migration; rls.test.ts fails
-- until it does.
DO $$
DECLARE
    t record;
BEGIN
    FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
    END LOOP;

    -- Supabase-only roles; absent in plain Postgres and the PGlite test DB.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
        REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
        -- And for tables/sequences created from now on.
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
        ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
    END IF;
END $$;
