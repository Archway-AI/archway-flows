ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS person_key TEXT;
ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS cancel_on_withdrawal BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS is_error_handler BOOLEAN NOT NULL DEFAULT FALSE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'fl_run_steps'
      AND column_name = 'duration_ms'
      AND data_type = 'integer'
  ) THEN
    ALTER TABLE public.fl_run_steps ALTER COLUMN duration_ms TYPE bigint;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'fl_runs'
      AND indexname = 'idx_fl_runs_active_person_withdrawal'
      AND indexdef NOT LIKE '%''pending''%'
  ) THEN
    DROP INDEX public.idx_fl_runs_active_person_withdrawal;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_fl_runs_active_person_withdrawal
  ON public.fl_runs (org_id, person_key)
  WHERE status IN ('pending', 'queued', 'running', 'waiting', 'waiting_approval')
    AND cancel_on_withdrawal = TRUE
    AND person_key IS NOT NULL;
