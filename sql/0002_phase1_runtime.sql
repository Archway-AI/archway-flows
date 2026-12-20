ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS person_key TEXT;
ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS cancel_on_withdrawal BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.fl_runs ADD COLUMN IF NOT EXISTS is_error_handler BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_fl_runs_active_person_withdrawal
  ON public.fl_runs (org_id, person_key)
  WHERE status IN ('queued', 'running', 'waiting')
    AND cancel_on_withdrawal = TRUE
    AND person_key IS NOT NULL;
