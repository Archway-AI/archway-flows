---
name: archway-flows
description: Author, test, publish, and run Archway Flows automations over MCP. Use when an agent manages workflows, triggers published flow tools, migrates n8n JSON, or inspects Action Ledger run receipts.
---

# Archway Flows MCP guide

Use this skill to operate Archway Flows either through a direct MCP connection or through Archway Connect federation.

## Endpoints

- `POST /v1/mcp/agent` exposes all 14 `archway_flows_*` control plane tools alongside every published `mcp_tool` flow in the organization.
- `POST /v1/mcp/control-plane` exposes only the 14 `archway_flows_*` control plane tools.
- `POST /v1/mcp` exposes only published `mcp_tool` flows for the organization.

Each endpoint requires an `Authorization: Bearer <token>` header and returns JSON-RPC 2.0 responses with `connect-tool-digest/v1` digests.

## Standard authoring loop

1. Call `archway_flows_discover_tools` with the target `connectProfileSlug` to read live tool names, JSON schemas, and pinned `schemaHash` values. Pass `includeWebhookProviders: true` when building webhook triggers.
2. Call `archway_flows_list` or `archway_flows_get` to inspect existing flows, or call `archway_flows_import_n8n` to convert an n8n export JSON without writing to the database.
3. Call `archway_flows_validate` on the candidate `archway.flows.definition.v1` JSON. Fix every reported finding before saving.
4. Call `archway_flows_save_draft` to create a draft or append a validated version. Set `createOnly: true` when creating a new slug so existing flows are not overwritten.
5. Call `archway_flows_test_step` for individual nodes and `archway_flows_simulate` for full dry runs. Both execute with zero external writes.
6. Call `archway_flows_publish` with the exact `slug`, `flowVersionId`, and `confirm: true`. Only `owner` and `admin` principals with `flows:write` can publish.

## Sync and async execution handoff

- Short published `mcp_tool` flows execute inline by default. Pass `_meta.executionMode: "async"` on `tools/call` to start a Temporal run immediately and return `asyncAccepted: true` with `workflowId` and `runId`.
- Use `archway_flows_trigger_run` for published `manual` or `mcp_tool` flows. Set `mode: "sync"` for fast inline execution, or set `mode: "async"` for immediate handoff. Supply `idempotencyKey` on retries so duplicate calls return the existing run without consuming quota or executing twice.
- When a run returns `asyncAccepted: true` or `pendingApproval: true`, call `archway_flows_wait_run` to wait up to 15 seconds for completion or call `archway_flows_get_run` to inspect status, step outputs, and Action Ledger `ledger_receipt_id` values.

## Safety rules

- Never place raw API keys, OAuth tokens, or webhook secrets inside flow definitions, `pinData`, or tool arguments. Use `{ "$secretRef": "env:..." }` or `{ "$secretRef": "custody:..." }`.
- Pin every `connect_tool` node to a `connect-tool-digest/v1` `schemaHash` and set `sideEffects` to `none`, `idempotent`, or `non_idempotent`. Add an `idempotencyKey` to every non-idempotent write.
- Never name a published `mcp_tool` flow with the reserved `archway_flows_` prefix. The agent endpoint drops tenant tools that use the reserved prefix.
- Never attempt to self-approve a run paused in `waiting_approval`. Wait for human warrant resolution in Action Ledger and poll with `archway_flows_get_run`.
