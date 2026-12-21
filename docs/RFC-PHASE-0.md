# Archway Flows architecture RFC and phased implementation plan

Status is proposed RFC and build plan, dated 2026-12-20. The license target is Apache-2.0 with a permissive open-source dependency tree (MIT, Apache-2.0, BSD, ISC, and PostgreSQL). The target repository is `Archway-AI/archway-flows`, a standalone open-source repository mountable inside `Archway-AI/archway-console` as `archway.console-app.v1`.

## 1. Executive summary and locked design decisions

Archway Flows is Archway's Apache-2.0 durable automation engine for commerce, operations, and AI agents. It builds on Archway's live event router, MCP server, and Action Ledger instead of duplicating them.

> [!IMPORTANT]
> **Boundary between Flows and `JourneyEngine`.** `archway-connections` (`JourneyEngine`, schema `archway.journey/1`) and `archway-campaigns` (Flows Studio, schema `archway.flow/1`) own person-scoped lifecycle marketing journeys with quiet hours, holdouts, audience exit rules, and email, SMS, or push delivery. Archway Flows (schemas `archway.flows.config.v1` and `archway.flows.definition.v1`) owns entity-scoped, operations, commerce, and agent workflows on Temporal. A Journey triggers a Flow through `invoke_governed_action` or `webhook`, and a Flow emits events to Connections `/v1/track` or calls Campaigns and estate APIs.

### Locked baseline choices

| Decision | Choice | Rationale |
|---|---|---|
| Durable runtime | Temporal (MIT) with a Rust `FlowRun` interpreter on `temporalio-sdk` (MIT, GA September 2026) | Native Rust async state machines avoid Temporal TypeScript V8 isolate memory overhead and match the Rust and WebAssembly architecture in `archway-subscriptions` and `archway-convert`. Wave 0.1 gates this choice with a 48-hour capability spike. |
| Trigger and event router | `archway-connections` (`archway.event.v1`, HMAC `t=<sec>,v1=<hex>`, Filter AST, consent gate) | Reuses existing event storage, replay, circuit breakers, consent stripping, and Shopify, Stripe, Gorgias, and estate event sources. |
| Action and credential plane | Archway Connect (`mcp-server`) over `POST /api/mcp` via Rust `rmcp`, plus estate contract actions | Keeps credentials out of Flows and uses Connect profile isolation (`ARC-2088`), `connect-tool-digest/v1` schema pinning, and the CI-verified `interop/rmcp-consumer` (`rmcp@3.13.0`). |
| Governance and receipts | `archway-action-ledger` (4 machine endpoints, Cockpit, and Slack Model D) | Provides single-use `war_v1` warrants, `warrant.actionId` as the downstream idempotency key, `outcome_unknown` quarantine, and offline-verifiable hash-chained receipts. Listens for Temporal Signals from day 1 with poll fallback until Action Ledger `v0.2` outbound webhooks ship. |
| Sandboxed compute and CLIs | `wasmi` (`crates/flows-sandbox`) for multi-tenant `code` nodes, and the `archd` Linux sandbox on isolated `flows-runner-*` queues for opt-in server-side CLIs | Reuses the `archway-subscriptions/crates/rule-sandbox` pattern for zero-network transforms and `archd` (Landlock, seccomp, namespaces) for isolated CLI execution. |
| Config-as-code first | `archway.flows.config.v1` (Archway Estate Config-as-Code and Agent Pack standard) | Supports Git-native JSON and YAML, RFC 8785 `content_sha256`, `$secretRef`, `validate`, `diff`, `plan`, `apply`, `pinData`, and `dry_run`. The visual editor (`@xyflow/react`) follows in Phase 3 over the same spec. |
| Phase 0 proving flow | `commerce.order_review` (high-value or flagged order governance) | Runs end-to-end across Commerce and Shopify, Connections, Flows, Connect (`rmcp`), Action Ledger, and Helpdesk or Slack with zero unbuilt dependencies. |
| AI and Lang* policy | No LangChain or LangGraph in the core engine | Temporal executes the outer workflow graph. Phase 2 `agent` nodes run as bounded TypeScript activities (`flows-agent-ts`) with `allowedTools`, `maxSteps`, `outputSchema`, and Langfuse-compatible OpenTelemetry traces. |

## 2. System architecture and component map

```mermaid
flowchart LR
  subgraph Authoring["Authoring and control interfaces"]
    CLI["archway-flows CLI / GitOps / AI Agents"]
    UI["Flows Studio (Phase 3: Next.js 16 + React Flow + @archwayai/ui)"]
  end

  subgraph ControlPlane["Flows control plane (Node 24 + Hono + Postgres 18 FORCE RLS)"]
    API["Flows API (versions, subscriptions, run projections, pinData)"]
    WASM["flows-kernel WebAssembly (validator, Filter AST, expr eval)"]
    PG[("Postgres 18 (FORCE RLS, KV and dedupe state)")]
  end

  subgraph Ingress["Event and trigger sources"]
    CONN["archway-connections (Estate apps + Shopify/Stripe/Gorgias webhooks)"]
    EXT["External webhooks / API / Schedules / MCP tool trigger"]
  end

  subgraph Execution["Durable execution plane (Temporal MIT)"]
    TEMP["Temporal Server (FlowRun interpreter, Timers, Signals, Schedules)"]
    WRS["flows-worker-rs (Rust: DAG, logic, rmcp, HTTP, Ledger, wasmi)"]
    WTS["flows-agent-ts (Phase 2: Bounded LLM + OpenTelemetry)"]
    WCLI["flows-runner-* (Phase 2: archd Landlock/seccomp CLI runner)"]
  end

  subgraph Estate["Archway estate services"]
    MCP["Archway Connect (POST /api/mcp, Vault, Federation)"]
    LEDGER["Archway Action Ledger (/v1/actions, Cockpit, Slack Model D)"]
    CONSOLE["Archway Console (OAuth 2.1 + Store Switcher)"]
  end

  CLI --> API
  UI --> API
  UI -.-> WASM
  API --> WASM
  API --> PG
  CONSOLE -.->|"OAuth 2.1 / archway.console-app.v1"| API
  CONN -->|"HMAC t=,v1= signed webhook"| API
  EXT --> API
  API -->|"Start / Signal (tenant:flowId:event_id)"| TEMP
  TEMP --> WRS
  TEMP --> WTS
  TEMP --> WCLI
  WRS -->|"rmcp JSON-RPC"| MCP
  WRS -->|"propose / verify / complete"| LEDGER
  LEDGER -.->|"Signal (v0.2) / Poll (v0.1.3)"| TEMP
  WRS -->|"Step telemetry and KV state"| PG
```

### Target repository layout (`Archway-AI/archway-flows`)

```text
archway-flows/
├── crates/
│   ├── flows-kernel/          # Zero-I/O deterministic core (rlib + wasm32 cdylib):
│   │                          # IR parser, publish validator, Filter AST (+any/all/none),
│   │                          # expr evaluator, RFC 8785 canonicalizer, tool-digest parity
│   ├── flows-sandbox/         # Deterministic fuel- and memory-capped wasmi code sandbox
│   ├── flows-worker/          # Tokio + temporalio-sdk: FlowRun interpreter, core activities
│   │                          # (rmcp Connect client, SSRF HTTP, Action Ledger client, Postgres sync)
│   └── flows-runner-archd/    # Phase 2: opt-in isolated CLI runner wrapping archd Linux sandbox
├── packages/
│   ├── kernel-wasm/           # WebAssembly loader for Node and browser
│   ├── config/                # archway.flows.config.v1 engine (diff/plan/apply, $secretRef, pack verify)
│   ├── contracts/             # Zod 4 and JSON Schema 2020-12 exports plus Flow Extension Manifest contract
│   ├── db/                    # Postgres 18 SQL migrations (FORCE RLS) and typed pg repositories
│   ├── cli/                   # archway-flows CLI (init, validate, diff, plan, apply, test, replay, mcp)
│   └── agent-worker/          # Phase 2: Temporal TypeScript worker (flows-agent-ts) + OpenTelemetry GenAI traces
├── apps/
│   ├── api/                   # Hono HTTP control plane (ingress, admin API, Console OAuth 2.1, run log)
│   └── studio/                # Phase 3: Next.js 16 + @archwayai/ui + @xyflow/react (standalone and Console-mountable)
├── schemas/                   # Published JSON Schemas (flows-config.v1.json, flow-definition.v1.json, flow-extension.v1.json)
├── examples/                  # Starter flows (commerce-order-review.flow.json, reviews-sla-escalation.flow.json, etc.)
└── sql/                       # Raw SQL migrations (0001_init.sql..000N) and setup-app-role.sql
```

## 3. Core contracts and data model

### 3.1 Config-as-code standard (`archway.flows.config.v1`)

This format matches the Archway Estate Config-as-Code and Agent Pack standard used in `Archway-AI/mcp-server` and `Archway-AI/archway-connections`:

- **Top-level pack envelope.** Each pack contains `{ schema: "archway.flows.config.v1", schema_version: "1", resources: { flows, schedules, extensions }, content_sha256 }`.
- **Portable slug addressing.** Packs contain zero database UUIDs and zero raw secrets. Secrets appear only as `{ "$secretRef": "connect:<profile>/<binding>" }`, and a raw-secret regex scanner fails closed.
- **Safe apply semantics.** Apply computes a deterministic `revision` (`cfg_<sha256[0..16]>`) and `plan_hash`, defaults to `dry_run: true` and `prune: false`, and enforces an `expected_revision` compare-and-swap check that returns `409` on drift.
- **Separate visual layout.** Optional `ui` coordinates live in a separate top-level `ui` section with auto-layout fallback so canvas moves stay out of logic pull request diffs.

### 3.2 Phase 0 reference flow (`commerce.order_review`)

```json
{
  "schema": "archway.flows.definition.v1",
  "slug": "commerce-high-value-order-review",
  "title": "High-Value or Flagged Order Review",
  "tenant": {
    "connectProfileSlug": "store-primary",
    "consentPolicy": { "cancelOnWithdrawal": true }
  },
  "trigger": {
    "id": "on_order_created",
    "type": "connections_event",
    "eventName": "order_created",
    "idempotencyKey": { "$expr": "trigger.event_id" },
    "filter": {
      "op": "or",
      "children": [
        { "op": "gte", "path": "properties.total_cents", "value": 50000 },
        { "op": "eq", "path": "properties.risk_level", "value": "high" }
      ]
    }
  },
  "nodes": [
    {
      "id": "check_preorder_or_first",
      "type": "branch",
      "condition": {
        "op": "or",
        "children": [
          { "op": "eq", "path": "trigger.properties.is_first_order", "value": true },
          {
            "op": "any",
            "path": "trigger.properties.line_items",
            "where": { "op": "contains", "path": "tags", "value": "pre-order" }
          }
        ]
      }
    },
    {
      "id": "fetch_order_context",
      "type": "connect_tool",
      "tool": "shopify_getOrder",
      "schemaHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      "sideEffects": "none",
      "args": {
        "orderId": { "$expr": "trigger.properties.order_id" }
      },
      "retry": { "maxAttempts": 3, "initialIntervalMs": 1000, "backoffCoefficient": 2 }
    },
    {
      "id": "approve_hold",
      "type": "approval",
      "ledgerAction": "commerce.order.hold_fulfillment",
      "risk": "high",
      "target": { "$expr": "concat('order:', trigger.properties.order_id)" },
      "subject": { "$expr": "trigger.identity.user_id" },
      "amountCents": { "$expr": "trigger.properties.total_cents" },
      "currency": { "$expr": "trigger.properties.currency" },
      "expiresInSec": 86400,
      "input": {
        "orderId": { "$expr": "trigger.properties.order_id" },
        "orderSummary": { "$expr": "steps.fetch_order_context.output" }
      }
    },
    {
      "id": "hold_order_and_note",
      "type": "connect_tool",
      "tool": "gorgias_addInternalNote",
      "schemaHash": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      "sideEffects": "non_idempotent",
      "warrantRef": { "$expr": "steps.approve_hold.output.warrant" },
      "idempotencyKey": { "$expr": "steps.approve_hold.output.warrant.actionId" },
      "args": {
        "orderId": { "$expr": "trigger.properties.order_id" },
        "note": { "$expr": "concat('Approved manual hold for order ', trigger.properties.order_id)" }
      }
    },
    {
      "id": "notify_declined",
      "type": "connect_tool",
      "tool": "slack_postMessage",
      "schemaHash": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      "sideEffects": "idempotent",
      "idempotencyKey": { "$expr": "concat('declined:', trigger.event_id)" },
      "args": {
        "channel": "#ops-orders",
        "text": { "$expr": "concat('Order review not approved (', steps.approve_hold.output.decision, '): ', trigger.properties.order_id)" }
      }
    }
  ],
  "edges": [
    { "from": "on_order_created", "port": "out", "to": "check_preorder_or_first" },
    { "from": "check_preorder_or_first", "port": "true", "to": "fetch_order_context" },
    { "from": "fetch_order_context", "port": "out", "to": "approve_hold" },
    { "from": "approve_hold", "port": "approved", "to": "hold_order_and_note" },
    { "from": "approve_hold", "port": "rejected", "to": "notify_declined" },
    { "from": "approve_hold", "port": "expired", "to": "notify_declined" }
  ],
  "pinData": {},
  "ui": {}
}
```

### 3.3 Publish-time static validator (`crates/flows-kernel`)

Every flow version must pass all 11 static rules in `flows-kernel` before `publish` succeeds:

1. Node and trigger IDs are unique, and every edge endpoint and port name exists on its source node type.
2. The graph is an acyclic DAG with loops confined to `for_each` subgraphs, and every node is reachable from a trigger.
3. Every `{"$expr": "..."}` parses without error and references only upstream node IDs, `trigger`, `vars`, or an enclosing `loop.item`.
4. Filter ASTs have depth at most 10, node count at most 64, blocked prototype keys, and zero regex or `eval`, extending the `archway-connections` Filter AST with `any`, `all`, and `none`.
5. Every `non_idempotent` node declares an `idempotencyKey` expression.
6. Every `connect_tool` pins `schemaHash` (`connect-tool-digest/v1`) and validates static arguments against Connect's `inputSchema`.
7. Every `parallel` fork connects to a valid `merge` (`wait_all_reachable`, `first_completed`, `n_of`, or `join_by_key`).
8. Every `agent` node declares a non-empty `allowedTools` list, `maxSteps`, `timeout`, and a JSON Schema `outputSchema`.
9. Every `cli` node targets an authorized `runnerQueue` and carries `risk: "high"` Action Ledger gating.
10. The estate secret-pattern scanner finds zero raw secrets anywhere in the definition.
11. `wait` nodes followed by entity conditions warn about stale trigger reads unless paired with a `refresh` or lookup step.

### 3.4 Estate app flow extension manifest (`archway.flow-extension.v1`)

Commerce, Subscriptions, Reviews, Campaigns, Convert, Helpdesk, and future estate apps register Shopify-Flow-style blocks through this manifest without coupling to `archway-flows`:

- **`triggers[]`.** Declares an event name on `archway.event.v1`, a JSON Schema for `properties`, a sample payload, and an entity refresh endpoint (`GET /v1/entities/:id`).
- **`queries[]`.** Declares mid-flow lookup operations (for example `commerce.get_orders`, `subscriptions.get_contracts`, and `reviews.get_pending`) that return typed arrays for `count`, `sum`, and `for_each`.
- **`actions[]`.** Declares a Connect MCP tool name or contract HTTP operation, `sideEffects`, `outputSchema`, and default Action Ledger risk tier.
- **`pickers[]`.** Declares dynamic `loadOptions` endpoints for Phase 3 Studio dropdowns such as lists, collections, channels, and queues.

### 3.5 Postgres 18 control plane schema (`FORCE ROW LEVEL SECURITY`)

Every tenant table enforces fail-closed `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.org_id', true)` using a `NOSUPERUSER NOBYPASSRLS` runtime role, matching `archway-action-ledger` and `archway-subscriptions`.

| Table | Purpose |
|---|---|
| `fl_flows` | Logical flow registry (`org_id`, `store_id`, `slug`, `status`, `active_version_id`, and `error_flow_id`) |
| `fl_flow_versions` | Immutable published snapshots (`version_num`, `definition_json`, `content_sha256`, `schema_pins_json`, and `published_by`) |
| `fl_trigger_subscriptions` | Indexed trigger routes (`trigger_kind`, `event_name`, `filter_ast`, `webhook_secret_ref`, `schedule_id`, and `enabled`) |
| `fl_runs` | UI and API projection of Temporal runs (`workflow_id`, `run_id`, `flow_version_id`, `status`, `trigger_event_id`, `started_at`, `finished_at`, and `error_summary`) |
| `fl_run_steps` | Per-node execution trace (`node_id`, `attempt`, `status`, `input_sha256`, `output_sha256`, `output_blob_ref`, `ledger_action_id`, `ledger_receipt_id`, and `duration_ms`) |
| `fl_state_kv` and `fl_dedupe_keys` | Tenant-scoped key-value state, polling cursors, and TTL-bounded deduplication windows |
| `fl_pinned_data` | Test fixture payloads pinned per `(flow_id, node_id)` for CLI and Studio dry-run and replay |
| `fl_config_revisions` | Config-as-code apply audit (`revision`, `plan_hash`, `content_sha256`, `applied_by`, and `applied_at`) |

## 4. Phased delivery plan

### Effort estimation assumptions

- Hours represent focused engineering effort across design, implementation, automated tests, and CI verification, excluding unrelated meetings and operations.
- Calendar estimates assume two staffing models: one engineer with coding agents at 30 to 35 engineering hours per week, or two engineers (one Rust and Temporal, one TypeScript and frontend) running parallel lanes at 60 to 65 combined engineering hours per week.

### Phase 0 proof and foundation

Phase 0 proves the end-to-end architecture with `commerce.order_review` running from a config-as-code JSON file through Connections, Flows API, the Temporal Rust worker, Connect (`rmcp`), Action Ledger Cockpit and Slack, and a governed write with an offline-verifiable receipt. Phase 0 excludes the visual editor.

| Wave | Components and deliverables | Owner and stack | Estimated hours | Exit gate |
|---|---|---|---|---|
| Wave 0.1 Repository setup and Temporal Rust gate | Initialize `Archway-AI/archway-flows` (Apache-2.0, Cargo and pnpm workspaces, CI license, lint, and test gates, Docker Compose with Postgres 18 and Temporal development server). Run a 48-hour Go/No-Go spike verifying `temporalio-sdk` (MIT GA) on five operations: idempotent Workflow ID, `tokio::select!` timer and Signal, dynamic Activity dispatch, Child Workflow, and Temporal Schedule. | Rust and DevOps | 16 to 24 hours (20 midpoint) | All 5 Temporal Rust SDK integration tests pass in CI, or the team switches to a TypeScript interpreter before Wave 0.4. |
| Wave 0.2 `flows-kernel` (Rust and WebAssembly) and schemas | Build `crates/flows-kernel` (`rlib` and `wasm32 cdylib`) and `packages/kernel-wasm` with the Flow Definition v1 IR, 11-rule publish validator, Connections-compatible Filter AST with `any`, `all`, and `none` list quantifiers, deterministic `$expr` evaluator, RFC 8785 canonicalizer with `connect-tool-digest/v1` parity, and a property-test suite. | Rust and WebAssembly | 32 to 44 hours (38 midpoint) | Byte-identical validation, digest, and filter test cases pass in native Rust and in Node and browser WebAssembly. |
| Wave 0.3 Control plane database, API, and config-as-code CLI | Build `sql/0001_init.sql` (`FORCE ROW LEVEL SECURITY` and `setup-app-role.sql`), `packages/db`, `packages/config` (`archway.flows.config.v1` `diff`, `plan`, `apply`, `$secretRef`, and secret scanner), `packages/cli` (`init`, `validate`, `plan`, `apply`), and `apps/api` (Hono CRUD, version publish, Connections `t=,v1=` HMAC webhook ingress, and run projection API). | TypeScript and Postgres 18 | 36 to 48 hours (42 midpoint) | Postgres 18 RLS isolation tests pass, and `archway-flows apply` publishes `commerce.order_review` and creates its trigger subscription. |
| Wave 0.4 Rust interpreter, `rmcp`, and Action Ledger integration | Build `crates/flows-worker` with the `FlowRun` DAG interpreter (pinned `flow_version_id`), `branch` node, `connect_tool` Activity (`rmcp` calling Connect `POST /api/mcp` with `schemaHash` verification and profile token), `approval` node (Action Ledger `POST /v1/actions`, wait on `ledger.decision` Signal with poll fallback and expiry timer, `/v1/warrants/verify`, `/v1/actions/:id/complete`, and conformance test checks), and run and step projection writer. | Rust and Temporal | 44 to 60 hours (52 midpoint) | Live `commerce.order_review` executes end-to-end. Duplicate events do not double-run. Killing the worker mid-approval or mid-write recovers with zero duplicate writes and a valid offline receipt chain. |

Phase 0 subtotal is 128 to 176 hours (152 midpoint), taking 4 to 5 weeks with one engineer or 2.5 to 3 weeks with two engineers.

### Phase 1 durable core, Shopify Flow parity, and estate integration

Phase 1 adds durable control flow for Commerce and estate automations: `wait` with post-wait refresh, `for_each`, `parallel` and `merge`, `subflow`, `http_request`, schedules, error flows, consent withdrawal, `pinData` with `dry_run`, and the first estate app manifests.

| Wave | Components and deliverables | Owner and stack | Estimated hours | Exit gate |
|---|---|---|---|---|
| Wave 1.1 Full control flow and post-wait refresh | Add `switch`, `wait` (duration and `wait_until` timestamp), `hold_until` (wait for matching Connections event or callback plus timeout), `refresh_entity` and `query` nodes (Shopify Flow post-wait refresh and `Get * data`), `for_each` (batching, bounded concurrency, Child Workflows, and `after_loop`), `parallel` with `merge` (`wait_all_reachable`, `first_completed`, `n_of`, `join_by_key`), `subflow` (pinned child workflow), `stop_and_error`, and per-node `onError` and retry policies. | Rust (`flows-kernel` and `flows-worker`) | 56 to 76 hours (66 midpoint) | Determinism replay tests pass across all node types, and a 1,000-item `for_each` stays within Temporal history limits through child workflows and batching. |
| Wave 1.2 Native data shaping, HTTP, and flow state | Add deterministic Rust data nodes (`transform`, `split_out`, `aggregate` for `count`, `sum`, `min`, `max`, and `group`, `sort`, `limit`, `dedupe` in-run and cross-run with Postgres TTL windows, and `compare_datasets`), SSRF-guarded `http_request` (matching Connections `ssrf.ts`, pagination, 429 retry, and vault auth), `fl_state_kv` read and write operations, and external `$blobRef` storage for large payloads. | Rust and Postgres 18 | 40 to 56 hours (48 midpoint) | The SSRF test suite blocks private and link-local IPs and redirects, and payloads over 1 MB stay off Temporal history via `$blobRef`. |
| Wave 1.3 Triggers, consent, error flows, and safe replay | Add Temporal Schedules (`ianaTimezone` and overlap policies), signed inbound webhooks and `respond_to_webhook` for synchronous API flows, polling triggers with cursor state, per-flow `errorFlowId`, Connections consent-withdrawal signaling (`cancelOnWithdrawal` stops runs before the next side effect), `pinData` and `dry_run` simulation in the CLI (`?dryRun=true` against Action Ledger), and step-level safe replay that refuses `non_idempotent` replay without an override. | Rust and TypeScript | 44 to 60 hours (52 midpoint) | Consent withdrawal cancels a waiting workflow before a write, non-idempotent replay fails closed without an override, and `dry_run` executes zero external writes. |
| Wave 1.4 Estate flow extension manifests and Console auth | Build the `archway.flow-extension.v1` SDK, ship the first 3 estate app integrations (Commerce, Subscriptions, and Reviews with triggers, `Get * data` queries, and native actions), add the `mcp_tool` trigger registering published Flows into Archway Connect as callable MCP tools, and integrate Archway Console OAuth 2.1 and store-switcher auth in `apps/api`. | TypeScript and estate repos | 36 to 48 hours (42 midpoint) | Three estate flows (Commerce, Subscriptions renewal failure, and Reviews SLA breach) run via declared manifests, and Connect invokes a published Flow as an MCP tool. |

Phase 1 subtotal is 176 to 240 hours (208 midpoint), taking 5.5 to 7 weeks with one engineer or 3 to 4 weeks with two engineers.

### Phase 2 sandboxed code, bounded agents, and isolated CLI runners

Phase 2 adds sandboxed user code, bounded AI agent nodes, and opt-in server-side CLI execution while preserving multi-tenant isolation.

| Wave | Components and deliverables | Owner and stack | Estimated hours | Exit gate |
|---|---|---|---|---|
| Wave 2.1 Multi-tenant `code` sandbox (`wasmi`) | Build `crates/flows-sandbox` based on `archway-subscriptions/crates/rule-sandbox`. It runs a deterministic `wasmi` runtime with CPU fuel limits, memory caps, wall-clock timeout, zero filesystem, network, or secret access, typed input and output JSON validation, and a transform-to-WASM compiler helper. | Rust (`wasmi`) | 36 to 48 hours (42 midpoint) | Infinite-loop, memory-exhaustion, and syscall or network escape tests fail closed within resource budgets. |
| Wave 2.2 Bounded `agent` worker (`flows-agent-ts`) | Build `packages/agent-worker` on the `flows-agent` Temporal task queue with model provider abstraction (AI SDK or direct SDKs with no LangChain dependency), `allowedTools` enforcement against Connect, `maxSteps` and token and time budgets, JSON Schema `outputSchema` validation, read-only defaults with Action Ledger governance for writes, and Langfuse-compatible OpenTelemetry GenAI traces. | TypeScript and Temporal | 40 to 56 hours (48 midpoint) | Security tests confirm an agent cannot invoke unlisted Connect tools or self-approve Action Ledger requests, and structured outputs and OpenTelemetry traces verify. |
| Wave 2.3 Opt-in CLI and container runner (`archd`) | Build `crates/flows-runner-archd` on isolated per-organization or self-hosted Temporal task queues (`flows-runner-<org>`). Wrap the `archd` Linux sandbox (Landlock, seccomp, unprivileged user, PID, and network namespaces, and crash-safe journal), enforce a binary allowlist, inject scoped short-lived credentials, cap stdout and stderr, and require Action Ledger high-risk gating. | Rust and Linux (`archd`) | 48 to 64 hours (56 midpoint) | Linux headless isolation check (`--require-isolation`) passes, the runner cannot read host environment secrets or run unallowlisted binaries, and Action Ledger records a receipt for each CLI run. |
| Wave 2.4 Hardening, rate limits, and Action Ledger `v0.2` signals | Add per-tenant Temporal concurrency keys, per-connector token-bucket rate limits, Action Ledger `v0.2` outbound webhook to instant Temporal Signal wiring (removing poll latency while keeping poll fallback), and a burst and chaos load-test suite modeled on `archway-connections` and `archway-reviews`. | Rust and TypeScript | 28 to 40 hours (34 midpoint) | The load test sustains burst webhook traffic with per-tenant fairness, zero cross-tenant leaks, and sub-second approval Signal wakeup. |

Phase 2 subtotal is 152 to 208 hours (180 midpoint), taking 4.5 to 6 weeks with one engineer or 2.5 to 3.5 weeks with two engineers.

### Phase 3 visual Flows Studio

Phase 3 ships a visual workflow editor built on MIT `@xyflow/react` and `@archwayai/ui`. Studio mounts inside `archway-console` (`archway.console-app.v1`), runs standalone for self-hosted open-source users, and round-trips `archway.flows.config.v1` without dropping fields.

| Wave | Components and deliverables | Owner and stack | Estimated hours | Exit gate |
|---|---|---|---|---|
| Wave 3.1 Read-only canvas, run inspector, and Console shell | Build `apps/studio` (Next.js 16, React 19, `@archwayai/ui`, `@xyflow/react`, and ELK or Dagre auto-layout) as a mountable workspace component and standalone shell with read-only DAG visualization of JSON and YAML flows, live execution trace overlay, step I/O inspector, Action Ledger approval deep links, and safe step replay. | TypeScript and React | 44 to 60 hours (52 midpoint) | Any CLI-deployed flow renders inside `archway-console` with live run status, per-step diffs, and one-click links to Action Ledger Cockpit. |
| Wave 3.2 Interactive editor, palette, and schema-driven forms | Add full canvas editing (named ports, multi-branch handles, `for_each` visual container, sticky notes, undo and redo, live `flows-kernel` WebAssembly validation badges), searchable node palette from Connect `tools/list` and `archway.flow-extension.v1` manifests, generated JSON Schema parameter forms, dynamic `loadOptions` pickers, and a credential selector linking to Console and Connect. | TypeScript, React, and WebAssembly | 68 to 92 hours (80 midpoint) | A non-engineer builds, connects, validates, and saves a multi-branch flow without editing JSON by hand. |
| Wave 3.3 Expression editor, `pinData`, and live test runs | Add a structured `$expr` editor with upstream typed schema autocomplete (Shopify Flow style for first-party tools plus a JSON tree picker for untyped third-party MCP outputs), inline `pinData` editor, live `dry_run` simulation trace over SSE, draft, publish, and rollback controls, and Git export and import diff preview. | TypeScript, React, and WebAssembly | 56 to 76 hours (66 midpoint) | Visual edit to Git export to CLI import round-trips to a byte-identical `content_sha256`, and live test runs preview branch execution with zero side effects. |
| Wave 3.4 Remaining estate extensions and templates | Add Flow Extension manifests for Campaigns, Convert, and Helpdesk, ship 10 to 15 starter templates for commerce and estate operations, and add form or chat triggers if prioritized. | TypeScript | 32 to 44 hours (38 midpoint) | Commerce, Subscriptions, Reviews, Campaigns, Convert, Helpdesk, Connections, and Connect all appear in one palette. |

Phase 3 subtotal is 200 to 272 hours (236 midpoint), taking 6 to 8 weeks with one engineer or 3.5 to 4.5 weeks with two engineers.

### Phase 4 productization, multi-tenant scale, and open-source launch

> [!NOTE]
> Execute Phase 4 only after Phases 0 through 3 demonstrate internal and pilot merchant adoption.

| Wave | Components and deliverables | Owner and stack | Estimated hours | Exit gate |
|---|---|---|---|---|
| Wave 4.1 Multi-tenant quotas, billing, and RBAC | Add workspace and organization execution quotas, step metering, a Temporal namespace and worker autoscaling runbook, role-based publish permissions through Console, and audit log exports. | Rust and TypeScript | 40 to 56 hours (48 midpoint) | Cross-tenant burst tests and quota enforcement pass under load. |
| Wave 4.2 Open-source release, turnkey self-host, and documentation | Add license and hygiene CI gates (0 private dependencies and 0 non-permissive dependencies), turnkey Docker Compose and single-host systemd deployment matching `archway-connections`, a public documentation site (`archway-content` or `nextjs-velite-template`), Agent Pack, and Shopify Flow and n8n migration guides. | DevOps and Docs | 36 to 48 hours (42 midpoint) | A fresh `docker compose up` boots Postgres 18, Temporal, Flows API, the Rust worker, and Studio and runs the demo flow in under 5 minutes. |

Phase 4 subtotal is 76 to 104 hours (90 midpoint), taking 2.5 to 3 weeks with one engineer or 1.5 to 2 weeks with two engineers.

## 5. Master rollup schedule

| Phase | Waves | Focus | Estimated hours (range and midpoint) | 1 engineer with agents | 2 engineers (parallel) | Go or No-Go gate |
|---|---|---|---|---|---|---|
| Phase 0 | 0.1 through 0.4 | Rust and Temporal spike, `flows-kernel`, config-as-code, 1 live flow | 128 to 176 hours (152 midpoint) | 4 to 5 weeks | 2.5 to 3 weeks | `commerce.order_review` passes live, crash recovery, and receipt verification. |
| Phase 1 | 1.1 through 1.4 | Shopify Flow and n8n core control flow, data, replay, 3 estate apps | 176 to 240 hours (208 midpoint) | 5.5 to 7 weeks | 3 to 4 weeks | Durable engine runs Commerce, Subscriptions, and Reviews automations via CLI and GitOps. |
| Phase 2 | 2.1 through 2.4 | `wasmi` code sandbox, bounded `agent`, `archd` CLI runner, load hardening | 152 to 208 hours (180 midpoint) | 4.5 to 6 weeks | 2.5 to 3.5 weeks | Sandbox escape, agent allowlist, and CLI isolation security gates pass. |
| Phase 3 | 3.1 through 3.4 | React Flow Studio in Console, expression autocomplete, all estate apps | 200 to 272 hours (236 midpoint) | 6 to 8 weeks | 3.5 to 4.5 weeks | Non-engineer builds, simulates, and publishes flows in the visual editor with GitOps parity. |
| Phase 4 | 4.1 through 4.2 | Multi-tenant metering and quotas, turnkey open-source self-host release | 76 to 104 hours (90 midpoint) | 2.5 to 3 weeks | 1.5 to 2 weeks | Public Apache-2.0 release and under-5-minute self-host quickstart pass. |
| Total (Phase 0 through Phase 3) | 15 waves | Internal and merchant-ready Flows platform | 656 to 896 hours (776 midpoint) | 20 to 26 weeks | 11.5 to 15 weeks | Visual and config-as-code engine on Rust, Temporal, Connect, and Action Ledger. |
| Total (Phase 0 through Phase 4) | 17 waves | Open-source and multi-tenant SaaS product | 732 to 1,000 hours (866 midpoint) | 22.5 to 29 weeks | 13 to 17 weeks | Public open-source launch and commercial readiness. |

> [!TIP]
> **Earliest production milestone (Phase 0, Phase 1, and Wave 3.1).** Shipping Phase 0, Phase 1, and the Wave 3.1 read-only viewer takes about 410 hours (11 to 13 weeks solo or 6 to 7 weeks with two engineers). That milestone delivers the Rust and Temporal engine, GitOps and agent-authored config-as-code flows, Commerce, Subscriptions, and Reviews triggers, Connect MCP actions, Action Ledger approvals, and a live visual flow viewer and run inspector inside Archway Console.

## 6. Key risks and mitigations

| Risk | Likelihood | Impact | Mitigation in plan |
|---|---|---|---|
| Temporal Rust SDK (`temporalio-sdk`) edge cases (GA September 2026) | Medium | High | The Wave 0.1 48-hour capability spike gates Wave 0.4. Flow IR and `flows-kernel` WebAssembly stay runtime-agnostic so a TypeScript interpreter fallback takes 1 to 2 days. |
| Upstream MCP tool schema drift (4% `outputSchema` adoption in `ARC-2664`) | High | Medium | Pin `connect-tool-digest/v1` `schemaHash` at publish, require `transform` or `code` shaping for untyped third-party MCP tools, and publish `archway.flow-extension.v1` typed schemas for first-party estate apps. |
| Action Ledger approval polling latency before Action Ledger `v0.2` webhooks | Low | Low | `FlowRun` listens for the `ledger.decision` Temporal Signal from day 1 with exponential poll fallback. It switches to instant webhook signals once Action Ledger `v0.2` ships. |
| Scope creep into a visual editor too early | High | High | Config-as-code CLI (Wave 0.3) and the read-only graph viewer (Wave 3.1) ship before the full visual editor (Waves 3.2 and 3.3). |
| Multi-tenant security in `code` and `cli` nodes | Medium | Critical | Use separate execution queues and runtimes. `code` runs in zero-network fuel-capped `wasmi`, and `cli` runs only on opt-in `archd` Linux namespace and seccomp worker queues (`flows-runner-*`) gated by Action Ledger high-risk warrants. |
| Temporal hosting operational burden | Medium | Medium | Use Temporal Cloud or a managed single-cluster Postgres-backed Temporal deployment for Archway Cloud, and keep Postgres-backed Docker Compose for local development and self-hosters. |
