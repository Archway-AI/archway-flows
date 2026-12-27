CREATE TABLE IF NOT EXISTS public.fl_org_quotas (
  org_id text PRIMARY KEY CONSTRAINT fl_org_quotas_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  max_runs_per_day integer NOT NULL DEFAULT 10000 CHECK (max_runs_per_day >= 0 AND max_runs_per_day <= 100000000),
  max_runs_per_month integer NOT NULL DEFAULT 250000 CHECK (max_runs_per_month >= 0 AND max_runs_per_month <= 1000000000),
  max_steps_per_month bigint NOT NULL DEFAULT 5000000 CHECK (max_steps_per_month >= 0 AND max_steps_per_month <= 1000000000000),
  max_concurrent_runs integer NOT NULL DEFAULT 250 CHECK (max_concurrent_runs >= 1 AND max_concurrent_runs <= 100000),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.fl_usage_meters (
  org_id text NOT NULL CONSTRAINT fl_usage_meters_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  period_kind text NOT NULL CHECK (period_kind IN ('day', 'month')),
  period_key text NOT NULL,
  runs_started bigint NOT NULL DEFAULT 0 CHECK (runs_started >= 0),
  steps_recorded bigint NOT NULL DEFAULT 0 CHECK (steps_recorded >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (period_kind = 'day' AND period_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
    OR (period_kind = 'month' AND period_key ~ '^[0-9]{4}-[0-9]{2}$')
  ),
  PRIMARY KEY (org_id, period_kind, period_key)
);

CREATE TABLE IF NOT EXISTS public.fl_audit_log (
  id text PRIMARY KEY CHECK (length(id) >= 1 AND length(id) <= 128),
  org_id text NOT NULL CONSTRAINT fl_audit_log_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  actor_id text NOT NULL CHECK (length(actor_id) >= 1 AND length(actor_id) <= 256),
  actor_role text NOT NULL CHECK (length(actor_role) >= 1 AND length(actor_role) <= 64),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.-]{1,80}$'),
  resource_type text NOT NULL CHECK (resource_type ~ '^[a-z][a-z0-9_-]{1,64}$'),
  resource_id text NOT NULL CHECK (length(resource_id) >= 1 AND length(resource_id) <= 256),
  summary text CHECK (summary IS NULL OR length(summary) <= 500),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);

DO $$ BEGIN
  ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fl_audit_log'::regclass AND conname = 'fl_audit_log_field_lengths') THEN
    ALTER TABLE public.fl_audit_log
      ADD CONSTRAINT fl_audit_log_field_lengths
      CHECK (
        length(id) >= 1 AND length(id) <= 128
        AND length(actor_id) >= 1 AND length(actor_id) <= 256
        AND length(actor_role) >= 1 AND length(actor_role) <= 64
        AND length(resource_id) >= 1 AND length(resource_id) <= 256
        AND (summary IS NULL OR length(summary) <= 500)
      );
  END IF;
  IF to_regclass('public.fl_audit_log_org_created_idx') IS NULL THEN
    CREATE INDEX fl_audit_log_org_created_idx ON public.fl_audit_log (org_id, created_at DESC, id DESC);
  END IF;
  IF to_regclass('public.idx_fl_runs_active_org') IS NULL THEN
    CREATE INDEX idx_fl_runs_active_org ON public.fl_runs (org_id, id)
      WHERE status IN ('pending','queued','running','waiting','waiting_approval');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fl_reject_immutable_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'fl_flow_versions' THEN
    RAISE EXCEPTION 'fl_flow_versions is immutable (cannot %)', TG_OP;
  ELSIF TG_TABLE_NAME = 'fl_audit_log' THEN
    RAISE EXCEPTION 'fl_audit_log is append-only (cannot %)', TG_OP;
  END IF;
  RAISE EXCEPTION 'fl_config_revisions is append-only (cannot %)', TG_OP;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_audit_log'::regclass AND tgname = 'fl_audit_log_immutable' AND NOT tgisinternal AND tgenabled IN ('O', 'A') AND tgfoid = 'public.fl_reject_immutable_change()'::regprocedure AND (tgtype & 127) = 27 AND tgattr = ''::int2vector AND tgqual IS NULL) THEN
    DROP TRIGGER IF EXISTS fl_audit_log_immutable ON public.fl_audit_log;
    CREATE TRIGGER fl_audit_log_immutable BEFORE UPDATE OR DELETE ON public.fl_audit_log FOR EACH ROW EXECUTE FUNCTION public.fl_reject_immutable_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_audit_log'::regclass AND tgname = 'fl_audit_log_no_truncate' AND NOT tgisinternal AND tgenabled IN ('O', 'A') AND tgfoid = 'public.fl_reject_immutable_change()'::regprocedure AND (tgtype & 127) = 34 AND tgqual IS NULL) THEN
    DROP TRIGGER IF EXISTS fl_audit_log_no_truncate ON public.fl_audit_log;
    CREATE TRIGGER fl_audit_log_no_truncate BEFORE TRUNCATE ON public.fl_audit_log FOR EACH STATEMENT EXECUTE FUNCTION public.fl_reject_immutable_change();
  END IF;
END $$;

DO $$
DECLARE
  table_name text;
  rls_enabled boolean;
  rls_forced boolean;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['fl_org_quotas','fl_usage_meters','fl_audit_log'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = table_name AND policyname <> 'tenant_isolation') THEN
      RAISE EXCEPTION 'unexpected RLS policy on %; refusing unsafe bootstrap', table_name;
    END IF;
    SELECT c.relrowsecurity, c.relforcerowsecurity INTO rls_enabled, rls_forced
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = table_name;
    IF NOT COALESCE(rls_enabled, FALSE) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    END IF;
    IF NOT COALESCE(rls_forced, FALSE) THEN
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public' AND tablename = table_name AND policyname = 'tenant_isolation'
        AND permissive = 'PERMISSIVE'
        AND roles = ARRAY['public']::name[]
        AND cmd = 'ALL'
        AND (
          (
            qual = '(org_id = NULLIF(btrim(current_setting(''app.org_id''::text, true)), ''''::text))'
            AND with_check = '(org_id = NULLIF(btrim(current_setting(''app.org_id''::text, true)), ''''::text))'
          )
          OR (
            qual IN (
              '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))',
              '(org_id = ( SELECT archway_org_id() AS archway_org_id))'
            )
            AND with_check IN (
              '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))',
              '(org_id = ( SELECT archway_org_id() AS archway_org_id))'
            )
          )
        )
    ) THEN
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', table_name);
      IF pg_catalog.to_regprocedure('public.archway_org_id()') IS NOT NULL THEN
        EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (org_id = (SELECT public.archway_org_id())) WITH CHECK (org_id = (SELECT public.archway_org_id()))', table_name);
      ELSE
        EXECUTE format('CREATE POLICY tenant_isolation ON public.%I USING (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), '''')) WITH CHECK (org_id = NULLIF(btrim(current_setting(''app.org_id'', true)), ''''))', table_name);
      END IF;
    END IF;
  END LOOP;
END $$;
