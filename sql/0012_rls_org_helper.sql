-- Archway Flows: canonical PostgreSQL 18 RLS org helper (`public.archway_org_id()`)
-- and InitPlan-optimized `tenant_isolation` policies across all 12 `fl_*` tables.
-- Forward-only and idempotent; safe to re-apply on fresh and existing databases.

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.archway_org_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NULLIF(pg_catalog.btrim(pg_catalog.current_setting('app.org_id', true)), '');
$$;

COMMENT ON FUNCTION public.archway_org_id() IS 'Returns the trimmed transaction-local app.org_id tenant scope, or NULL (fail-closed) when unset or blank. Used inside scalar subqueries in RLS policies for PostgreSQL 18 InitPlan caching.';

REVOKE ALL ON FUNCTION public.archway_org_id() FROM PUBLIC;

DO $$
DECLARE
  app_role text := COALESCE(NULLIF(pg_catalog.current_setting('flows.app_role', true), ''), 'flows_app');
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app_role) THEN
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_org_id() TO %I', app_role);
  END IF;
  IF app_role <> 'flows_app' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'flows_app') THEN
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.archway_org_id() TO %I', 'flows_app');
  END IF;
END $$;

DO $$
DECLARE
  table_name text;
  rls_enabled boolean;
  rls_forced boolean;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'fl_flows',
    'fl_flow_versions',
    'fl_trigger_subscriptions',
    'fl_runs',
    'fl_run_steps',
    'fl_state_kv',
    'fl_dedupe_keys',
    'fl_pinned_data',
    'fl_config_revisions',
    'fl_org_quotas',
    'fl_usage_meters',
    'fl_audit_log'
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public' AND tablename = table_name AND policyname <> 'tenant_isolation'
    ) THEN
      RAISE EXCEPTION 'unexpected RLS policy on %; refusing unsafe migration', table_name;
    END IF;

    SELECT c.relrowsecurity, c.relforcerowsecurity INTO rls_enabled, rls_forced
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = table_name;
    IF NOT COALESCE(rls_enabled, FALSE) THEN
      EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    END IF;
    IF NOT COALESCE(rls_forced, FALSE) THEN
      EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = table_name
        AND policyname = 'tenant_isolation'
        AND permissive = 'PERMISSIVE'
        AND roles = ARRAY['public']::name[]
        AND cmd = 'ALL'
        AND qual IN (
          '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))',
          '(org_id = ( SELECT archway_org_id() AS archway_org_id))'
        )
        AND with_check IN (
          '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))',
          '(org_id = ( SELECT archway_org_id() AS archway_org_id))'
        )
    ) THEN
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', table_name);
      EXECUTE pg_catalog.format(
        'CREATE POLICY tenant_isolation ON public.%I USING (org_id = (SELECT public.archway_org_id())) WITH CHECK (org_id = (SELECT public.archway_org_id()))',
        table_name
      );
    END IF;
  END LOOP;
END $$;
