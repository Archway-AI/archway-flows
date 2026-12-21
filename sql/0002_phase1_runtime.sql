DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fl_runs' AND column_name = 'person_key') THEN
    ALTER TABLE public.fl_runs ADD COLUMN person_key TEXT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fl_runs' AND column_name = 'cancel_on_withdrawal') THEN
    ALTER TABLE public.fl_runs ADD COLUMN cancel_on_withdrawal BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fl_runs' AND column_name = 'is_error_handler') THEN
    ALTER TABLE public.fl_runs ADD COLUMN is_error_handler BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fl_runs' AND column_name = 'is_embedded_child') THEN
    ALTER TABLE public.fl_runs ADD COLUMN is_embedded_child BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;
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
  IF to_regclass('public.idx_fl_runs_active_person_withdrawal') IS NULL THEN
    CREATE INDEX idx_fl_runs_active_person_withdrawal
      ON public.fl_runs (org_id, person_key)
      WHERE status IN ('pending', 'queued', 'running', 'waiting', 'waiting_approval')
        AND cancel_on_withdrawal = TRUE
        AND person_key IS NOT NULL;
  END IF;
  IF to_regclass('public.idx_fl_runs_retryable_event') IS NULL THEN
    CREATE INDEX idx_fl_runs_retryable_event
      ON public.fl_runs (org_id, trigger_event_id)
      WHERE status IN ('start_failed', 'pending')
        AND trigger_event_id IS NOT NULL;
  END IF;
END $$;
