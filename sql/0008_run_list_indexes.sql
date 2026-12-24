-- The newest runs of an organization, in the order the run list reads them.
CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_runs_org_started_idx
  ON public.fl_runs (org_id, started_at DESC, id DESC);
