CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_callback_provenance_idx
  ON public.fl_audit_log (org_id, resource_id)
  WHERE resource_type = 'run' AND action IN ('agent_callback.delivered', 'agent_callback.failed');
