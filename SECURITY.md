# Security Policy

## Reporting a Vulnerability

Report security or tenant-isolation issues privately rather than opening a public GitHub issue:

- **GitHub Private Vulnerability Reporting:** Use *Security -> Advisories -> Report a vulnerability* on `Archway-AI/archway-flows`.
- **Email:** `security@archwayai.com`

We acknowledge reports within 2 business days and share a remediation timeline once reproduced.

## Security Boundaries and Invariants

Archway Flows enforces multi-tenant isolation, governance, and credential boundaries in code and Postgres rather than trusting flow authors or model outputs:

- **Postgres 18 Row-Level Security (`FORCE ROW LEVEL SECURITY`):** Every `fl_*` table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with a single canonical `tenant_isolation` policy bound to `(SELECT public.archway_org_id())` (backed by transaction-local `current_setting('app.org_id', true)`). The API connects as the non-privileged `flows_app` role (`NOSUPERUSER NOBYPASSRLS`) and verifies non-ownership and helper grants at startup via `assertNonPrivilegedRuntimeRole`. `fl_flow_versions`, `fl_config_revisions`, and `fl_audit_log` are append-only (`SELECT, INSERT` only for `flows_app`, backed by `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers).
- **Zero raw provider credentials in Flows:** Flow definitions, `pinData`, `fl_state_kv`, `fl_audit_log`, and `fl_runs` reject raw credentials via `scanRawSecrets`. In standalone deployments, provider credentials resolve per activity through `$secretRef` without persisting secrets in Flows. When paired with optional Archway Connect, third-party OAuth tokens and API keys remain in Connect.
- **Action Ledger governance:** High-risk and non-idempotent side effects require a single-use Action Ledger warrant (`approval` node -> `/v1/warrants/verify` -> downstream side effect keyed by `warrant.actionId` -> `/v1/actions/:id/complete`). Agents cannot call approval, feedback-write, or kill-switch endpoints.
- **Role-Based Access Control:** Console OAuth 2.1 JWTs enforce three tiers: `owner`/`admin` (full control including publish, config apply, webhook tokens, replays, quotas, and audit export), `editor` (draft flows, versions, and `pinData` when granted `flows:write`), and `viewer` (read-only).
- **Consent withdrawal propagation:** Signed Connections consent withdrawal events signal active runs with `cancelOnWithdrawal: true` so they stop before executing subsequent side effects.
- **Sandboxed `code` execution:** `crates/flows-sandbox` runs WebAssembly modules under `#![forbid(unsafe_code)]` with `wasmi`, zero host imports, and strict fuel, linear memory, and wall-clock limits. Inline JavaScript and TypeScript `code` nodes run inside the separate process-isolated `flows-js-runner` helper binary (never linked into `flows-worker`), launched with `env_clear()`, zero inherited secrets, pre-parse lexical bounds, OXC type stripping + semantic checks, QuickJS-NG memory/stack/interrupt limits, lossless recursive JS-to-JSON output validation, parent-side canonical/secret re-validation, and hard `SIGKILL` deadline enforcement before releasing tenant or sandbox concurrency permits.
- **Isolated opt-in CLI runner:** `crates/flows-runner-archd` runs on dedicated per-organization queues (`flows-runner-<org>`), requires an Action Ledger warrant and a SHA-256 binary allowlist match, clears environment variables with `env_clear()`, scrubs encoded secrets from stdout/stderr, and fails closed when Linux namespaces, Landlock, or seccomp cannot be enforced.
- **SSRF-hardened outbound HTTP:** `crates/flows-http` blocks private, loopback, link-local, metadata, and IPv6-embedded targets, pins resolved DNS addresses before connecting, validates redirects, and caps streamed response bytes.
- **Signed ingress and internal bridges:** Connections events, signed webhooks, Action Ledger callbacks, and worker-to-API internal calls require HMAC-SHA256 signatures with replay-window and duplicate-signature guards.
