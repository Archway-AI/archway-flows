# Migrating from n8n to Archway Flows

This guide maps n8n workflows, nodes, credentials, and execution semantics to Archway Flows.

## Node and Feature Mapping

| n8n | Archway Flows | Notes |
|---|---|---|
| Webhook Trigger + Respond to Webhook | `trigger` (`webhook`) + `respond_to_webhook` | Signed HMAC-SHA256 ingress with replay-window protection and sanitized sync response headers |
| Schedule Trigger | `trigger` (`schedule`) | Temporal Schedules with overlap policy (`skip` default) |
| Execute Sub-workflow | `subflow` + `trigger` (`subflow`) | Runs a child Temporal workflow on a pinned snapshot version |
| Error Trigger | `errorFlowSlug` + `trigger` (`error`) | Launches the declared error flow once per failed run |
| IF / Switch | `branch` / `switch` | Explicit named output ports (`true`, `false`, case keys, `default`) |
| Merge | `merge` (`mode`: `all`, `any`, `n_of`) | Explicit join semantics validated at publish time; no silent hangs on unvisited branches |
| Set / Edit Fields | `transform` | Pure deterministic `$expr` mapping executed inside the Rust kernel |
| Split Out / Aggregate / Sort / Limit / Remove Duplicates / Compare Datasets | `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, `compare_datasets` | Built-in deterministic data nodes backed by `crates/flows-data` |
| Wait | `wait` / `hold_until` | Durable Temporal timers and signal waits (days or weeks with zero open worker threads) |
| Code node (JS/Python) | `code` (WASM) or `transform` | Runs in a zero-network `wasmi` sandbox with fuel, memory, and wall-clock caps |
| HTTP Request | `http_request` | SSRF-hardened with DNS pinning, redirect checks, pagination, and `$secretRef` auth |
| App / SaaS Connector nodes | `connect_tool` | Calls Archway Connect MCP tools with pinned `schemaHash` and centralized token custody |
| AI Agent node | `agent` | Runs on `flows-agent` with required `allowedTools`, `maxSteps`, `outputSchema`, and read-only default |
| Human in the Loop | `approval` | Backed by Action Ledger warrants, spend caps, kill switches, and hash-chained receipts |
| Pin Data | `pinData` (inline or `PUT /v1/flows/:slug/pin-data/:nodeId`) | Supported in Flows Studio and CLI `archway-flows test --dry-run` |

## Architectural Differences to Plan For

1. **Credentials never live inside workflow JSON or Flows Postgres:** In n8n, workflows reference credentials stored in n8n's database. In Archway Flows, OAuth tokens, connector credentials, and HTTP API keys live in Archway Connect (`tenant.connectProfileSlug`), referenced in HTTP headers via `{ "$secretRef": "connect:<profile>/<key>", "prefix": "Bearer " }` (with mandatory Connect `allowedHosts` destination binding). Local single-tenant development also supports `{ "$secretRef": "env:<NAME>" }` via `ARCHWAY_FLOWS_DEV_SECRET_BINDINGS` plus the referenced `ARCHWAY_FLOWS_DEV_SECRET_*` env vars passed to `flows-worker` when `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1` (for Compose quickstart, forward them in a local `compose.override.yml` and start with `docker compose -f compose.quickstart.yml -f compose.override.yml up -d`). Publish validation rejects raw secrets.
2. **Deterministic replay via Temporal:** n8n persists per-execution JSON snapshots in its own database. Archway Flows runs every graph inside Temporal so mid-run worker crashes resume from the last recorded activity without re-executing completed side effects.
3. **Strict merge and cycle validation:** n8n allows arbitrary cyclic wiring and ambiguous Merge inputs. Archway Flows validates the DAG at publish time: cycles are confined to `for_each`, every `parallel` fork matches a `merge` with explicit `all`/`any`/`n_of` semantics, and `$expr` paths are verified against upstream nodes.
4. **Zero-network WASM `code` nodes:** Replace n8n Code nodes that call external APIs with a `transform` or `code` node for pure computation followed by an `http_request` or `connect_tool` node for network calls.
5. **Apache-2.0 licensing and config-as-code:** Archway Flows is fully Apache-2.0 (including Flows Studio, built on MIT `@xyflow/react`) and supports declarative GitOps packs (`archway.flows.config.v1`) with `plan` hashes and optimistic revision checks.

## Concrete Example: Webhook -> Transform -> Governed Action -> Sync Response

```json
{
  "schema": "archway.flows.definition.v1",
  "slug": "ops-sync-triage-webhook",
  "title": "Classify inbound webhook and return structured result",
  "tenant": { "connectProfileSlug": "ops-primary" },
  "trigger": {
    "id": "in_hook",
    "type": "webhook"
  },
  "nodes": [
    {
      "id": "shape_payload",
      "type": "transform",
      "output": {
        "ticketId": { "$expr": "trigger.ticket_id" },
        "priority": { "$expr": "trigger.priority" }
      }
    },
    {
      "id": "check_urgent",
      "type": "branch",
      "condition": { "op": "eq", "path": "steps.shape_payload.output.priority", "value": "urgent" }
    },
    {
      "id": "reply_urgent",
      "type": "respond_to_webhook",
      "status": 202,
      "body": { "queued": true, "priority": "urgent", "ticketId": { "$expr": "steps.shape_payload.output.ticketId" } }
    },
    {
      "id": "reply_standard",
      "type": "respond_to_webhook",
      "status": 200,
      "body": { "queued": true, "priority": "standard", "ticketId": { "$expr": "steps.shape_payload.output.ticketId" } }
    }
  ],
  "edges": [
    { "from": "in_hook", "port": "out", "to": "shape_payload" },
    { "from": "shape_payload", "port": "out", "to": "check_urgent" },
    { "from": "check_urgent", "port": "true", "to": "reply_urgent" },
    { "from": "check_urgent", "port": "false", "to": "reply_standard" }
  ]
}
```

## Step-by-Step Migration Checklist

1. Inventory n8n triggers and map SaaS app actions to Archway Connect tools (`tools/list` yields each tool's `schemaHash`).
2. Split any n8n Code node that performs HTTP requests into a pure `transform` or WASM `code` node plus an explicit `http_request` or `connect_tool` node.
3. Add `sideEffects` and `idempotencyKey` to every write node, and place an `approval` node in front of irreversible or high-value actions.
4. Capture sample trigger payloads in `pinData` and run `archway-flows test <file> --dry-run` until every branch matches expected outputs with zero external writes.
5. Deploy via `archway-flows plan` and `archway-flows apply --live`, then monitor `GET /v1/usage` and `GET /v1/audit/export`.
