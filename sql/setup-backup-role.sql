-- Provision a dedicated read-only backup role for pg_dump across FORCE ROW LEVEL SECURITY tables.
-- Run as a superuser or role-provisioning administrator:
--   BACKUP_PASSWORD="$(openssl rand -hex 24)" psql "$ADMIN_DATABASE_URL" -q -v ON_ERROR_STOP=1 <<'SQL'
--   BEGIN;
--   \getenv backup_password BACKUP_PASSWORD
--   SELECT set_config('flows.backup_role', 'flows_backup', true) IS NOT NULL,
--          set_config('flows.backup_password', :'backup_password', true) IS NOT NULL;
--   \i /opt/archway-flows/sql/setup-backup-role.sql
--   COMMIT;
--   SQL

DO $$
DECLARE
  backup_role text := COALESCE(NULLIF(current_setting('flows.backup_role', true), ''), 'flows_backup');
  backup_password text := NULLIF(current_setting('flows.backup_password', true), '');
  role_record record;
BEGIN
  IF backup_password IS NULL OR length(backup_password) < 16 THEN
    RAISE EXCEPTION 'flows.backup_password must contain at least 16 characters';
  END IF;
  SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication INTO role_record FROM pg_catalog.pg_roles WHERE rolname = backup_role;
  IF FOUND THEN
    IF role_record.rolsuper OR role_record.rolcreatedb OR role_record.rolcreaterole OR role_record.rolreplication THEN
      RAISE EXCEPTION 'existing backup role has unexpected administrative attributes';
    END IF;
    EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', backup_role, backup_password);
  ELSE
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', backup_role, backup_password);
  END IF;
  EXECUTE format('ALTER ROLE %I SET default_transaction_read_only = on', backup_role);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), backup_role);
  EXECUTE format('GRANT pg_read_all_data TO %I', backup_role);
END $$;
