---
name: archway-flows
description: Author, test, publish, and run Archway Flows automations over MCP. Use when an agent manages workflows, triggers published flow tools, migrates n8n JSON, or inspects Action Ledger run receipts.
---

# Archway Flows MCP guide

Use this skill to operate Archway Flows either through a direct MCP connection or through Archway Connect federation.

## Endpoints

- `POST /v1/mcp/agent` exposes all 24 `archway_flows_*` control plane tools alongside every published `mcp_tool` flow in the organization.
- `POST /v1/mcp/control-plane` exposes only the 24 `archway_flows_*` control plane tools.
- `POST /v1/mcp` exposes only published `mcp_tool` flows for the organization.

Each endpoint requires an `Authorization: Bearer <token>` header and returns JSON-RPC 2.0 responses with `connect-tool-digest/v1` digests.

## Standard authoring loop

1. Call `archway_flows_discover_tools` with the target `connectProfileSlug` to read live tool names, JSON schemas, and pinned `schemaHash` values. Pass `includeWebhookProviders: true` when building webhook triggers.
2. Call `archway_flows_list` or `archway_flows_get` to inspect existing flows, or call `archway_flows_import_n8n` to convert an n8n export JSON without writing to the database.
3. Call `archway_flows_validate` on the candidate `archway.flows.definition.v1` JSON. Fix every reported finding before saving.
4. Call `archway_flows_save_draft` to create a draft or append a validated version, and record the returned `flowVersionId`. Set `createOnly: true` when creating a new slug so existing flows are not overwritten.
5. Call `archway_flows_test_step` and `archway_flows_simulate` with that exact `flowVersionId` so you test the new draft rather than an earlier active version. Both execute with zero external writes.
6. Call `archway_flows_publish` with the exact `slug`, that same tested `flowVersionId`, and `confirm: true`. Only `owner` and `admin` principals with `flows:write` can publish.

## Operations, events, state, and wakeup callbacks

- Call `archway_flows_ops_status` to inspect organization quotas, daily and monthly usage meters, active runs, pending `waiting_approval` runs, and recent failures before launching batch operations.
- Call `archway_flows_mint_trigger_token` with `kind: "webhook" | "form" | "chat"` and `confirm: true` to mint or rotate ingress tokens and obtain the signed ingress path.
- Call `archway_flows_emit_event` with `confirm: true` to trigger active `connections_event` flows with a deduplicated `eventId`.
- Call `archway_flows_replay_run` with `fromNodeId` and `confirm: true` to replay a historical run safely. Non-idempotent downstream actions fail closed unless `overridePolicy: true` is passed by an owner or admin.
- Call `archway_flows_export_bundle` with a `runId` (or `GET /v1/runs/{runId}/bundle`) to export a hash-chained provenance bundle with the pinned definition digest, step receipts, and delivered callback hashes. Verify it offline with `archway-flows verify-bundle <file> --hmac-key-env <ENV> [--expected-key-id <ID>]` (or pass `--allow-unsigned` explicitly for unsigned bundles). Embedded child runs return `embedded_child_run_unsupported`.
- Call `archway_flows_shadow_replay` with a `slug` and optionally a draft `definition` or `versionId` (or `POST /v1/flows/{slug}/shadow-replay`) to replay recent runs against a candidate with zero external writes. Read `summary.inconclusiveRuns`; a run marked `inconclusive: true` used an unverified read or incomplete history and is never counted in `resolvedErrors`.
- Call `archway_flows_resume_run` to deliver a `hold_until` or human-input event signal to a paused run. This tool never accepts Action Ledger approval warrant decisions.
- Call `archway_flows_state_kv` to read, write, list, or delete durable secret-free JSON state under `agent:*` namespaces across runs with optional TTL expiration.
- Call `archway_flows_manage_callbacks` (or `GET/POST/DELETE /v1/agent-callbacks`) to subscribe an HTTPS public endpoint to HMAC-SHA256 signed `run.completed`, `run.failed`, and `run.waiting_approval` wakeups. Verify incoming `X-Archway-Signature: t=<unix>,v1=<hex>` headers against the one-time `signingSecret`.

## Sync and async execution handoff

- Short published `mcp_tool` flows execute inline by default. On `/v1/mcp/agent`, pass `_meta.executionMode: "async"` (or `_meta["archway.flows/executionMode"]: "async"`) on `tools/call` to start a Temporal run immediately and return `asyncAccepted: true` with `workflowId` and `runId`. On `/v1/mcp`, use the namespaced key `_meta["archway.flows/executionMode"]: "async"` and poll via the returned `pollPath` or a `/v1/mcp/control-plane` connection.
- Use `archway_flows_trigger_run` for published `manual` or `mcp_tool` flows. Set `mode: "sync"` for fast inline execution with an optional `waitTimeoutMs` (100 to 15000 ms), or set `mode: "async"` for immediate handoff. Supply `idempotencyKey` on retries so duplicate calls return the existing run without consuming quota or executing twice, and confirmed start failures can safely reclaim the key.
- Call `archway_flows_handoff` (or `POST /v1/agent-handoffs`) to hand work to a published flow. Flows signs an `archway.flows.agent-handoff.v1` envelope, starts the flow with `trigger.handoff`, and returns the envelope with `runId`. Reuse `idempotencyKey` on retries with the identical request to get the same handoff back; reusing it with any different field returns `409 idempotency_key_reused`. A `signed_webhook` reply URL must be a public HTTPS host.
- When a run returns `asyncAccepted: true` or `pendingApproval: true`, call `archway_flows_wait_run` on `/v1/mcp/agent` or `/v1/mcp/control-plane` to wait up to 15 seconds for completion, or call `archway_flows_get_run` to inspect status, step outputs, and Action Ledger `ledger_receipt_id` values.

## Safety rules

- Never place raw API keys, OAuth tokens, or webhook secrets inside flow definitions, `pinData`, or tool arguments. Use `{ "$secretRef": "connect:<profile>/<key>" }` in production or `{ "$secretRef": "env:<NAME>" }` in single-tenant local development.
- Pin every `connect_tool` node to a `connect-tool-digest/v1` `schemaHash` and set `sideEffects` to `none`, `idempotent`, or `non_idempotent`. Add an `idempotencyKey` to every non-idempotent write.
- Never name a published `mcp_tool` flow with the reserved `archway_flows_` prefix. The agent endpoint drops tenant tools that use the reserved prefix.
- Never attempt to self-approve a run paused in `waiting_approval`. Wait for human warrant resolution in Action Ledger and poll with `archway_flows_get_run`.
