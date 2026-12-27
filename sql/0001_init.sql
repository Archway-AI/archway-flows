CREATE TABLE IF NOT EXISTS public.fl_flows (
  id text PRIMARY KEY, org_id text NOT NULL CONSTRAINT fl_flows_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), store_id text, slug text NOT NULL, title text NOT NULL,
  description text, status text NOT NULL DEFAULT 'draft', active_version_id text, error_flow_id text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id), UNIQUE (org_id, slug)
);
CREATE TABLE IF NOT EXISTS public.fl_flow_versions (
  id text PRIMARY KEY, org_id text NOT NULL CONSTRAINT fl_flow_versions_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), flow_id text NOT NULL, version_num integer NOT NULL CHECK (version_num > 0),
  definition_json jsonb NOT NULL, content_sha256 text NOT NULL, schema_pins_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  published_by text NOT NULL, published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id), CONSTRAINT fl_flow_versions_org_flow_id_key UNIQUE (org_id, flow_id, id), UNIQUE (org_id, flow_id, version_num),
  FOREIGN KEY (org_id, flow_id) REFERENCES public.fl_flows (org_id, id)
);
CREATE TABLE IF NOT EXISTS public.fl_trigger_subscriptions (
  id text PRIMARY KEY, org_id text NOT NULL CONSTRAINT fl_trigger_subscriptions_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), flow_id text NOT NULL, flow_version_id text NOT NULL,
  trigger_kind text NOT NULL, event_name text, filter_ast jsonb,
  webhook_secret_ref text CONSTRAINT fl_trigger_subscriptions_webhook_secret_ref_check CHECK (webhook_secret_ref IS NULL OR webhook_secret_ref ~ '^((env|custody|connect|vault|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}|enc_kv:whs_[A-Za-z0-9_-]{16,64})$'),
  subscription_token_hash text UNIQUE, schedule_id text, enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, flow_id) REFERENCES public.fl_flows (org_id, id),
  CONSTRAINT fl_subscriptions_flow_version_fk FOREIGN KEY (org_id, flow_id, flow_version_id) REFERENCES public.fl_flow_versions (org_id, flow_id, id)
);
DO $$ BEGIN
  IF to_regclass('public.fl_trigger_subscriptions_event_idx') IS NULL THEN
    CREATE INDEX fl_trigger_subscriptions_event_idx ON public.fl_trigger_subscriptions (org_id, trigger_kind, event_name) WHERE enabled;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.fl_runs (
  id text PRIMARY KEY, org_id text NOT NULL CONSTRAINT fl_runs_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), flow_id text NOT NULL, flow_version_id text NOT NULL,
  workflow_id text NOT NULL, run_id text NOT NULL, status text NOT NULL, trigger_event_id text,
  trigger_payload_json jsonb, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, error_summary text,
  UNIQUE (org_id, id), UNIQUE (org_id, workflow_id),
  FOREIGN KEY (org_id, flow_id) REFERENCES public.fl_flows (org_id, id),
  CONSTRAINT fl_runs_flow_version_fk FOREIGN KEY (org_id, flow_id, flow_version_id) REFERENCES public.fl_flow_versions (org_id, flow_id, id)
);
DO $$ BEGIN
  IF to_regclass('public.fl_runs_flow_started_idx') IS NULL THEN
    CREATE INDEX fl_runs_flow_started_idx ON public.fl_runs (org_id, flow_id, started_at DESC);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.fl_run_steps (
  id text PRIMARY KEY, org_id text NOT NULL CONSTRAINT fl_run_steps_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), run_record_id text NOT NULL, node_id text NOT NULL,
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt > 0), status text NOT NULL, input_sha256 text,
  output_sha256 text, output_blob_ref text, output_json jsonb, ledger_action_id text, ledger_receipt_id text,
  duration_ms bigint, error_summary text, started_at timestamptz, finished_at timestamptz,
  UNIQUE (org_id, run_record_id, node_id, attempt),
  FOREIGN KEY (org_id, run_record_id) REFERENCES public.fl_runs (org_id, id)
);
CREATE TABLE IF NOT EXISTS public.fl_state_kv (
  org_id text NOT NULL CONSTRAINT fl_state_kv_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), namespace text NOT NULL, key text NOT NULL, value_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz, PRIMARY KEY (org_id, namespace, key)
);
CREATE TABLE IF NOT EXISTS public.fl_dedupe_keys (
  org_id text NOT NULL CONSTRAINT fl_dedupe_keys_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), scope text NOT NULL, dedupe_key text NOT NULL, metadata_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz, PRIMARY KEY (org_id, scope, dedupe_key)
);
CREATE TABLE IF NOT EXISTS public.fl_pinned_data (
  org_id text NOT NULL CONSTRAINT fl_pinned_data_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), flow_id text NOT NULL, node_id text NOT NULL, payload_json jsonb NOT NULL,
  updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, flow_id, node_id),
  FOREIGN KEY (org_id, flow_id) REFERENCES public.fl_flows (org_id, id)
);
CREATE TABLE IF NOT EXISTS public.fl_config_revisions (
  id text PRIMARY KEY, org_id text NOT NULL CONSTRAINT fl_config_revisions_org_id_valid CHECK (org_id ~ '^[A-Za-z0-9_-]{1,128}$'), revision text NOT NULL, plan_hash text NOT NULL,
  content_sha256 text NOT NULL, snapshot_json jsonb NOT NULL, applied_by text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(), UNIQUE (org_id, id)
);
DO $$ BEGIN
  IF to_regclass('public.fl_config_revisions_latest_idx') IS NULL THEN
    CREATE INDEX fl_config_revisions_latest_idx ON public.fl_config_revisions (org_id, applied_at DESC);
  END IF;
END $$;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['fl_flows','fl_flow_versions','fl_trigger_subscriptions','fl_runs','fl_run_steps','fl_state_kv','fl_dedupe_keys','fl_pinned_data','fl_config_revisions'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = format('public.%I', table_name)::regclass AND conname = table_name || '_org_id_valid') THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (org_id ~ %L)', table_name, table_name || '_org_id_valid', '^[A-Za-z0-9_-]{1,128}$');
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fl_flow_versions'::regclass AND conname = 'fl_flow_versions_org_flow_id_key') THEN
    ALTER TABLE public.fl_flow_versions ADD CONSTRAINT fl_flow_versions_org_flow_id_key UNIQUE (org_id, flow_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fl_flows'::regclass AND conname = 'fl_flows_active_version_fk') THEN
    ALTER TABLE public.fl_flows ADD CONSTRAINT fl_flows_active_version_fk FOREIGN KEY (org_id, id, active_version_id) REFERENCES public.fl_flow_versions (org_id, flow_id, id) DEFERRABLE INITIALLY DEFERRED;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fl_flows'::regclass AND conname = 'fl_flows_error_flow_fk') THEN
    ALTER TABLE public.fl_flows ADD CONSTRAINT fl_flows_error_flow_fk FOREIGN KEY (org_id, error_flow_id) REFERENCES public.fl_flows (org_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fl_trigger_subscriptions'::regclass AND conname = 'fl_subscriptions_flow_version_fk') THEN
    ALTER TABLE public.fl_trigger_subscriptions ADD CONSTRAINT fl_subscriptions_flow_version_fk FOREIGN KEY (org_id, flow_id, flow_version_id) REFERENCES public.fl_flow_versions (org_id, flow_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fl_runs'::regclass AND conname = 'fl_runs_flow_version_fk') THEN
    ALTER TABLE public.fl_runs ADD CONSTRAINT fl_runs_flow_version_fk FOREIGN KEY (org_id, flow_id, flow_version_id) REFERENCES public.fl_flow_versions (org_id, flow_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.fl_trigger_subscriptions'::regclass
      AND conname = 'fl_trigger_subscriptions_webhook_secret_ref_check'
      AND pg_get_constraintdef(oid) LIKE '%enc_kv:whs_%'
  ) THEN
    ALTER TABLE public.fl_trigger_subscriptions DROP CONSTRAINT IF EXISTS fl_trigger_subscriptions_webhook_secret_ref_check;
    ALTER TABLE public.fl_trigger_subscriptions ADD CONSTRAINT fl_trigger_subscriptions_webhook_secret_ref_check CHECK (webhook_secret_ref IS NULL OR webhook_secret_ref ~ '^((env|custody|connect|vault|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}|enc_kv:whs_[A-Za-z0-9_-]{16,64})$');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fl_reject_immutable_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'fl_flow_versions' THEN
    RAISE EXCEPTION 'fl_flow_versions is immutable (cannot %)', TG_OP;
  END IF;
  RAISE EXCEPTION 'fl_config_revisions is append-only (cannot %)', TG_OP;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_flow_versions'::regclass AND tgname = 'fl_flow_versions_immutable' AND NOT tgisinternal AND tgenabled IN ('O', 'A') AND tgfoid = 'public.fl_reject_immutable_change()'::regprocedure AND (tgtype & 127) = 27 AND tgattr = ''::int2vector AND tgqual IS NULL) THEN
    DROP TRIGGER IF EXISTS fl_flow_versions_immutable ON public.fl_flow_versions;
    CREATE TRIGGER fl_flow_versions_immutable BEFORE UPDATE OR DELETE ON public.fl_flow_versions FOR EACH ROW EXECUTE FUNCTION public.fl_reject_immutable_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_flow_versions'::regclass AND tgname = 'fl_flow_versions_no_truncate' AND NOT tgisinternal AND tgenabled IN ('O', 'A') AND tgfoid = 'public.fl_reject_immutable_change()'::regprocedure AND (tgtype & 127) = 34 AND tgqual IS NULL) THEN
    DROP TRIGGER IF EXISTS fl_flow_versions_no_truncate ON public.fl_flow_versions;
    CREATE TRIGGER fl_flow_versions_no_truncate BEFORE TRUNCATE ON public.fl_flow_versions FOR EACH STATEMENT EXECUTE FUNCTION public.fl_reject_immutable_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_config_revisions'::regclass AND tgname = 'fl_config_revisions_immutable' AND NOT tgisinternal AND tgenabled IN ('O', 'A') AND tgfoid = 'public.fl_reject_immutable_change()'::regprocedure AND (tgtype & 127) = 27 AND tgattr = ''::int2vector AND tgqual IS NULL) THEN
    DROP TRIGGER IF EXISTS fl_config_revisions_immutable ON public.fl_config_revisions;
    CREATE TRIGGER fl_config_revisions_immutable BEFORE UPDATE OR DELETE ON public.fl_config_revisions FOR EACH ROW EXECUTE FUNCTION public.fl_reject_immutable_change();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_config_revisions'::regclass AND tgname = 'fl_config_revisions_no_truncate' AND NOT tgisinternal AND tgenabled IN ('O', 'A') AND tgfoid = 'public.fl_reject_immutable_change()'::regprocedure AND (tgtype & 127) = 34 AND tgqual IS NULL) THEN
    DROP TRIGGER IF EXISTS fl_config_revisions_no_truncate ON public.fl_config_revisions;
    CREATE TRIGGER fl_config_revisions_no_truncate BEFORE TRUNCATE ON public.fl_config_revisions FOR EACH STATEMENT EXECUTE FUNCTION public.fl_reject_immutable_change();
  END IF;
END $$;

DO $$
DECLARE
  table_name text;
  rls_enabled boolean;
  rls_forced boolean;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['fl_flows','fl_flow_versions','fl_trigger_subscriptions','fl_runs','fl_run_steps','fl_state_kv','fl_dedupe_keys','fl_pinned_data','fl_config_revisions'] LOOP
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

-- FORCE RLS binds ordinary owners; this narrow function must be owned by a bypass-capable bootstrap role.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'subscription lookup function owner must bypass RLS';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION public.fl_lookup_subscription_by_token_hash(p_token_hash text)
RETURNS TABLE (org_id text, flow_id text, subscription_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.org_id, s.flow_id, s.id FROM public.fl_trigger_subscriptions AS s
  WHERE s.subscription_token_hash = p_token_hash AND s.enabled = TRUE LIMIT 1
$$;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.fl_lookup_subscription_by_token_hash(text)'::regprocedure
      AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'subscription lookup function owner must bypass RLS';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.fl_lookup_subscription_by_token_hash(text) FROM PUBLIC;
