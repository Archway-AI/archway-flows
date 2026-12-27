-- Archway Flows: catalog descriptions (COMMENT ON TABLE) for all control-plane tables.
-- Purely additive and idempotent; safe to re-apply on existing databases.

COMMENT ON TABLE public.fl_flows IS 'Tenant-scoped workflow definitions with slug uniqueness, lifecycle status, active published version pointer, and optional error-handler flow.';
COMMENT ON TABLE public.fl_flow_versions IS 'Immutable published workflow DAG snapshots pinned by active runs and trigger subscriptions; protected by triggers and revoked UPDATE/DELETE grants.';
COMMENT ON TABLE public.fl_trigger_subscriptions IS 'Enabled event, webhook, and schedule trigger subscriptions storing credential refs and hashed lookup tokens rather than raw secrets.';
COMMENT ON TABLE public.fl_runs IS 'Control-plane workflow execution ledger tracking Temporal workflow/run IDs, pinned version, consent-withdrawal cancellation flags, and leases.';
COMMENT ON TABLE public.fl_run_steps IS 'Per-node step execution attempts with input/output SHA-256 digests, blob refs, Action Ledger receipts, and duration telemetry.';
COMMENT ON TABLE public.fl_state_kv IS 'Tenant-scoped key-value runtime state store with optional TTL expiration for workflow state and agent callback outbox entries.';
COMMENT ON TABLE public.fl_dedupe_keys IS 'Tenant-scoped idempotency and deduplication keys with optional expiration preventing duplicate trigger or callback execution.';
COMMENT ON TABLE public.fl_pinned_data IS 'Developer-pinned node sample payloads per flow and node used during Studio authoring and dry-run testing.';
COMMENT ON TABLE public.fl_config_revisions IS 'Append-only immutable history of applied archway.flows.config.v1 configuration-as-code snapshots; protected by immutability triggers.';
COMMENT ON TABLE public.fl_org_quotas IS 'Per-organization daily/monthly run, monthly step, and concurrent-run ceiling configuration.';
COMMENT ON TABLE public.fl_usage_meters IS 'Per-organization daily and monthly run and step counters atomically updated by quota enforcement RPCs.';
COMMENT ON TABLE public.fl_audit_log IS 'Append-only immutable control-plane audit log protected by immutability triggers and column-level INSERT grants excluding created_at.';
