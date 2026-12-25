-- Harden function search_path resolution (pg_catalog first, pg_temp explicitly last)
-- and revoke database TEMPORARY privilege from PUBLIC and the runtime application role.

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'subscription lookup function owner must bypass RLS';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fl_lookup_subscription_by_token_hash(p_token_hash text)
RETURNS TABLE (org_id text, flow_id text, subscription_id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.org_id, s.flow_id, s.id
  FROM public.fl_trigger_subscriptions AS s
  WHERE s.subscription_token_hash = p_token_hash
    AND s.enabled = TRUE
  LIMIT 1
$$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE p.oid = 'public.fl_lookup_subscription_by_token_hash(text)'::pg_catalog.regprocedure
      AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'subscription lookup function owner must bypass RLS';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.fl_lookup_subscription_by_token_hash(text) FROM PUBLIC;

ALTER FUNCTION public.fl_reject_immutable_change()
  SET search_path = pg_catalog, pg_temp;

ALTER FUNCTION public.fl_consume_run_quota(
  text, double precision, double precision, text, boolean, integer, integer, bigint, integer
) SET search_path = pg_catalog, pg_temp;

ALTER FUNCTION public.fl_record_step_usage(text, double precision, integer)
  SET search_path = pg_catalog, pg_temp;

DO $$
DECLARE
  app_role text := COALESCE(NULLIF(pg_catalog.current_setting('flows.app_role', true), ''), 'flows_app');
BEGIN
  EXECUTE pg_catalog.format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', pg_catalog.current_database());
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = app_role) THEN
    EXECUTE pg_catalog.format('REVOKE TEMPORARY ON DATABASE %I FROM %I', pg_catalog.current_database(), app_role);
  END IF;
  IF app_role <> 'flows_app' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'flows_app') THEN
    EXECUTE pg_catalog.format('REVOKE TEMPORARY ON DATABASE %I FROM %I', pg_catalog.current_database(), 'flows_app');
  END IF;
END $$;
