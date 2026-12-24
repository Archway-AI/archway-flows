CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_replay_org_resource_idx
  ON public.fl_audit_log (org_id, resource_id, created_at DESC)
  WHERE action = 'run.replayed';

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_agent_trigger_org_resource_idx
  ON public.fl_audit_log (org_id, resource_id, created_at DESC, id DESC)
  WHERE action = 'run.triggered_by_agent' AND resource_type = 'run';

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_callback_delivered_idx
  ON public.fl_audit_log (org_id, resource_id)
  WHERE action = 'agent_callback.delivered';

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_dedupe_keys_agent_cb_sent_run_idx
  ON public.fl_dedupe_keys (org_id, (COALESCE(metadata_json->>'run_record_id', split_part(dedupe_key, ':', 3))))
  WHERE scope = '_agent_cb_sent';

CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_state_kv_agent_cb_outbox_run_idx
  ON public.fl_state_kv (org_id, (value_json->>'run_record_id'))
  WHERE namespace = '_agent_cb_outbox';
