DO $$
DECLARE
  app_role text := COALESCE(NULLIF(current_setting('flows.app_role', true), ''), 'flows_app');
  app_password text := NULLIF(current_setting('flows.app_password', true), '');
  table_name text;
  role_record record;
  grantee_name text;
  column_names text;
BEGIN
  IF app_password IS NULL OR length(app_password) < 16 THEN
    RAISE EXCEPTION 'flows.app_password must contain at least 16 characters';
  END IF;
  SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication INTO role_record FROM pg_catalog.pg_roles WHERE rolname = app_role;
  IF FOUND THEN
    IF role_record.rolsuper OR role_record.rolbypassrls OR role_record.rolcreatedb OR role_record.rolcreaterole OR role_record.rolreplication THEN
      RAISE EXCEPTION 'existing application role has privileged attributes';
    END IF;
    EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', app_role, app_password);
  ELSE
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', app_role, app_password);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.member WHERE r.rolname = app_role) THEN
    RAISE EXCEPTION 'application role must not inherit or assume other roles';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE n.nspname = 'public' AND r.rolname = app_role AND c.relname = ANY (ARRAY['fl_flows','fl_flow_versions','fl_trigger_subscriptions','fl_runs','fl_run_steps','fl_state_kv','fl_dedupe_keys','fl_pinned_data','fl_config_revisions','fl_org_quotas','fl_usage_meters','fl_audit_log'])
  ) THEN
    RAISE EXCEPTION 'application role must not own control plane tables';
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, %I', current_database(), app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);
  FOREACH table_name IN ARRAY ARRAY['fl_flows','fl_flow_versions','fl_trigger_subscriptions','fl_runs','fl_run_steps','fl_state_kv','fl_dedupe_keys','fl_pinned_data','fl_config_revisions','fl_org_quotas','fl_usage_meters','fl_audit_log'] LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, %I', table_name, app_role);
    SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum) INTO column_names
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = format('public.%I', table_name)::regclass AND a.attnum > 0 AND NOT a.attisdropped;
    EXECUTE format('REVOKE ALL (%s) ON TABLE public.%I FROM PUBLIC, %I', column_names, table_name, app_role);
    IF table_name = 'fl_audit_log' THEN
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO %I', table_name, app_role);
      EXECUTE format('GRANT INSERT (id, org_id, actor_id, actor_role, action, resource_type, resource_id, summary, metadata_json) ON TABLE public.%I TO %I', table_name, app_role);
    ELSIF table_name IN ('fl_flow_versions', 'fl_config_revisions') THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO %I', table_name, app_role);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO %I', table_name, app_role);
    END IF;
  END LOOP;
  REVOKE ALL ON FUNCTION public.fl_lookup_subscription_by_token_hash(text) FROM PUBLIC;
  FOR grantee_name IN
    SELECT r.rolname FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
    JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
    WHERE p.oid = 'public.fl_lookup_subscription_by_token_hash(text)'::regprocedure
      AND acl.grantee <> p.proowner AND r.rolname <> app_role
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.fl_lookup_subscription_by_token_hash(text) FROM %I', grantee_name);
  END LOOP;
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.fl_lookup_subscription_by_token_hash(text) TO %I', app_role);
  REVOKE ALL ON FUNCTION public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer) FROM PUBLIC;
  FOR grantee_name IN
    SELECT r.rolname FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
    JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
    WHERE p.oid = 'public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer)'::regprocedure
      AND acl.grantee <> p.proowner AND r.rolname <> app_role
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer) FROM %I', grantee_name);
  END LOOP;
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer) TO %I', app_role);
  REVOKE ALL ON FUNCTION public.fl_record_step_usage(text, double precision, integer) FROM PUBLIC;
  FOR grantee_name IN
    SELECT r.rolname FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
    JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
    WHERE p.oid = 'public.fl_record_step_usage(text, double precision, integer)'::regprocedure
      AND acl.grantee <> p.proowner AND r.rolname <> app_role
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.fl_record_step_usage(text, double precision, integer) FROM %I', grantee_name);
  END LOOP;
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.fl_record_step_usage(text, double precision, integer) TO %I', app_role);
  REVOKE ALL ON FUNCTION public.archway_org_id() FROM PUBLIC;
  FOR grantee_name IN
    SELECT r.rolname FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
    JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
    WHERE p.oid = 'public.archway_org_id()'::regprocedure
      AND acl.grantee <> p.proowner AND r.rolname <> app_role
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.archway_org_id() FROM %I', grantee_name);
  END LOOP;
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.archway_org_id() TO %I', app_role);
END $$;
