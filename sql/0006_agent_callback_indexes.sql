CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_state_kv_agent_cb_outbox_due_idx
  ON public.fl_state_kv (
    org_id,
    (CASE WHEN jsonb_typeof(value_json->'next_attempt_at') = 'number' THEN (value_json->'next_attempt_at')::double precision END),
    key
  )
  WHERE namespace = '_agent_cb_outbox';

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_state_kv_agent_cb_outbox_lease_idx
  ON public.fl_state_kv (
    org_id,
    (CASE WHEN jsonb_typeof(value_json->'lease_until') = 'number' THEN (value_json->'lease_until')::double precision END)
  )
  WHERE namespace = '_agent_cb_outbox';

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_runs_org_terminal_finished_idx
  ON public.fl_runs (org_id, finished_at, id)
  WHERE status IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed')
    AND finished_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_dedupe_keys_agent_cb_expires_idx
  ON public.fl_dedupe_keys (org_id, expires_at)
  WHERE scope = '_agent_cb_sent' AND expires_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_state_kv_agent_cb_approval_ts_expires_idx
  ON public.fl_state_kv (org_id, expires_at)
  WHERE namespace = '_agent_cb_approval_ts' AND expires_at IS NOT NULL;
