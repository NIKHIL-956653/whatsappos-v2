-- Close the Supabase Data API over app tables.
--
-- Supabase serves the public schema over PostgREST and, by default, grants
-- anon and authenticated full rights on every table, sequence and function
-- created there. With RLS off, anyone holding the project's anon key could
-- read, change or delete every lead, message and agent, and call SECURITY
-- DEFINER RPCs such as delete_lead_pii. The app never uses the Data API:
-- api and worker connect directly as postgres, which owns these objects and
-- bypasses RLS, so closing it changes nothing for the app.
--
-- 1. RLS on for every public table, with no policies: the Data API sees no rows.
-- 2. anon/authenticated grants revoked, plus the defaults that would hand
--    them the next table or function.
-- 3. search_path pinned on our functions (five are SECURITY DEFINER).
--
-- New tables must enable RLS in the migration that creates them;
-- tools/apply-migrations.ts fails otherwise. Applies on plain Postgres too
-- (CI), where the Supabase roles don't exist. Idempotent.

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;

DO $$
DECLARE
  f regprocedure;
  has_api_roles boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated');
BEGIN
  IF has_api_roles THEN
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated';
    EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated';
  END IF;

  -- Our own functions only: pg_trgm and vector functions also live in public
  -- and belong to their extensions.
  FOR f IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prokind = 'f'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
    IF has_api_roles THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon, authenticated', f);
    END IF;
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, extensions, pg_temp', f);
  END LOOP;
END $$;
