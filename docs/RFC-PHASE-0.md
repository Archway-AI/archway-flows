# Archway Flows — Architecture RFC & Phased Implementation Plan

**Status:** Proposed RFC & Build Plan  
**Date:** 2026-12-20  
**License Target:** Apache-2.0 (100% permissive OSS dependency tree — MIT / Apache-2.0 / BSD / ISC / PostgreSQL)  
**Target Repo:** `Archway-AI/archway-flows` (standalone OSS repo, mountable inside `Archway-AI/archway-console` as `archway.console-app.v1`)

---

## 1. Executive Summary & Locked Design Decisions

**Archway Flows** is Archway's open-source, durable, governed automation engine combining **Shopify Flow's commerce-native clarity** with **n8n's all-estate & developer automation breadth**, built directly on top of Archway's live estate primitives rather than duplicating them.

> [!IMPORTANT]
> **Hard Architectural Boundary — Flows vs. `JourneyEngine`:**  
> `archway-connections` (`JourneyEngine`, schema `archway.journey/1`) and `archway-campaigns` (Flows Studio, schema `archway.flow/1`) own **person-scoped lifecycle marketing journeys** (quiet hours, holdouts, audience exit rules, email/SMS/push).  
> **Archway Flows** (schemas `archway.flows.config.v1` and `archway.flows.definition.v1`) owns **entity-, ops-, commerce-, and agent-scoped durable automations** on Temporal. They compose cleanly: a Journey can trigger a Flow via `invoke_governed_action` / `webhook`, and a Flow can emit events to Connections `/v1/track` or invoke Campaigns/Estate APIs.

### Locked Baseline Choices

| Decision | Choice | Rationale |
|---|---|---|
| **Durable Runtime** | **Temporal (MIT)** — Rust-first `FlowRun` interpreter (`temporalio-sdk`, MIT GA Sept 2026) | Native Rust async state machines avoid Temporal TS V8 isolate bloat; aligns with `archway-subscriptions` and `archway-convert` Rust+WASM architecture. **Protected by a 48h Day-0 primitive spike (Wave 0.1).** |
| **Trigger & Event Backbone** | **`archway-connections`** (`archway.event.v1`, HMAC `t=<sec>,v1=<hex>`, Filter AST, consent gate) | Reuses live event storage, replay, circuit breakers, consent stripping, and Shopify/Stripe/Gorgias/estate sources. |
| **Action & Credential Plane** | **`Archway Connect` (`mcp-server`)** over `POST /api/mcp` via Rust `rmcp` + **Estate Contract Actions** | Zero credential storage in Flows; leverages Connect's profile isolation (`ARC-2088`), `connect-tool-digest/v1` schema pinning, and CI-verified `interop/rmcp-consumer` (`rmcp@3.13.0`). |
| **Governance & Receipts** | **`archway-action-ledger`** (4 machine endpoints + Cockpit + Slack Model D) | Single-use `war_v1` warrants, `warrant.actionId` as downstream idempotency key, `outcome_unknown` quarantine, offline-verifiable hash-chained receipts. Signal-ready from Day 1 with poll fallback until Ledger `v0.2` outbound webhooks land. |
| **Sandboxed Compute & CLIs** | **`wasmi` (`crates/flows-sandbox`)** for multi-tenant `code` nodes; **`archd` Linux sandbox** on isolated `flows-runner-*` queue for opt-in server-side CLIs | Reuses `archway-subscriptions/crates/rule-sandbox` pattern for safe zero-network transforms and `archd` (Landlock/seccomp/namespaces) for isolated CLI execution. |
| **Config-as-Code First** | **`archway.flows.config.v1`** (Archway Estate Config-as-Code & Agent Pack Standard) | Git-native JSON/YAML, RFC 8785 `content_sha256`, `$secretRef`, `validate/diff/plan/apply`, `pinData`, `dry_run`. Visual editor (`@xyflow/react`) follows in Phase 3 over the exact same spec. |
| **Phase 0 Proving Flow** | **`commerce.order_review`** (High-Value / Flagged Order Governance) | Live today across Commerce/Shopify → Connections → Flows → Connect (`rmcp`) → Action Ledger → Helpdesk/Slack with zero unbuilt dependencies. |
| **AI / Lang\* Policy** | **No LangChain/LangGraph in core engine** | Temporal is the durable outer graph; Phase 2 `agent` nodes run as bounded TS Activities (`flows-agent-ts`) with `allowedTools`, `maxSteps`, `outputSchema`, and OpenTelemetry traces (Langfuse-compatible). |

---

## 2. System Architecture & Component Map

```mermaid
flowchart LR
  subgraph Authoring["Authoring & Control Surfaces"]
    CLI["archway-flows CLI / GitOps / AI Agents"]
    UI["Flows Studio (Phase 3: Next.js 16 + React Flow + @archwayai/ui)"]
  end

  subgraph ControlPlane["Flows Control Plane (Node 24 + Hono + Postgres 18 FORCE RLS)"]
    API["Flows API (versions, subscriptions, run projections, pinData)"]
    WASM["flows-kernel WASM (validator, Filter AST, expr eval)"]
    PG[("Postgres 18 (FORCE RLS, KV/dedupe state)")]
  end

  subgraph Ingress["Event & Trigger Sources"]
    CONN["archway-connections (Estate Apps + Shopify/Stripe/Gorgias Webhooks)"]
    EXT["External Webhooks / API / Schedules / MCP Tool Trigger"]
  end

  subgraph Execution["Durable Execution Plane (Temporal MIT)"]
    TEMP["Temporal Server (FlowRun Interpreter + Timers + Signals + Schedules)"]
    WRS["flows-worker-rs (Rust: DAG, logic, rmcp, HTTP, Ledger, wasmi)"]
    WTS["flows-agent-ts (Phase 2: Bounded LLM + OTEL)"]
    WCLI["flows-runner-* (Phase 2: archd Landlock/seccomp CLI Runner)"]
  end

  subgraph Estate["Archway Estate Services"]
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
  WRS -->|"Step telemetry & KV state"| PG
```

### Target Repository Layout (`Archway-AI/archway-flows`)

```text
archway-flows/
├── crates/
│   ├── flows-kernel/          # Zero-I/O deterministic core (rlib + wasm32 cdylib):
│   │                          # IR parser, publish validator, Filter AST (+any/all/none),
│   │                          # expr evaluator, RFC 8785 canonicalizer, tool-digest parity
│   ├── flows-sandbox/         # Deterministic fuel- and memory-capped `wasmi` code sandbox
│   ├── flows-worker/          # Tokio + temporalio-sdk: FlowRun interpreter, core activities
│   │                          # (rmcp Connect client, SSRF HTTP, Action Ledger client, PG sync)
│   └── flows-runner-archd/    # Phase 2: opt-in isolated CLI runner wrapping archd Linux sandbox
├── packages/
│   ├── kernel-wasm/           # Generated wasm-bindgen/wasm-pack loader for Node & browser
│   ├── config/                # archway.flows.config.v1 engine (diff/plan/apply, $secretRef, pack verify)
│   ├── contracts/             # Zod 4 + JSON Schema 2020-12 exports + Flow Extension Manifest contract
│   ├── db/                    # Postgres 18 SQL migrations (FORCE RLS) + typed pg repositories
│   ├── cli/                   # `archway-flows` CLI (init, validate, diff, plan, apply, test, replay, mcp)
│   └── agent-worker/          # Phase 2: Temporal TS worker (`flows-agent-ts`) + OTEL GenAI traces
├── apps/
│   ├── api/                   # Hono HTTP control plane (ingress, admin API, Console OAuth 2.1, run log)
│   └── studio/                # Phase 3: Next.js 16 + @archwayai/ui + @xyflow/react (standalone & Console-mountable)
├── schemas/                   # Published JSON Schemas (`flows-config.v1.json`, `flow-definition.v1.json`, `flow-extension.v1.json`)
├── examples/                  # Starter flows (`commerce-order-review.flow.json`, `reviews-sla-escalation.flow.json`, etc.)
└── sql/                       # Raw SQL migrations (`0001_init.sql`..`000N`) + `setup-app-role.sql`
```

---

## 3. Core Contracts & Data Model

### 3.1 Config-as-Code Standard (`archway.flows.config.v1`)

Follows the exact **Archway Estate Config-as-Code & Agent Pack Standard** verified in [config-as-code.ts](file:///Users/archwayai/Projects/archwayai/mcp-server/lib/connect/config-as-code.ts) and [archway-connections/packages/sdk/src/config-as-code.ts](file:///Users/archwayai/Projects/archwayai/archway-connections/packages/sdk/src/config-as-code.ts):

- **Top-level pack envelope:** `{ schema: "archway.flows.config.v1", schema_version: "1", resources: { flows, schedules, extensions }, content_sha256 }`
- **Portable slug addressing:** Zero DB UUIDs, zero raw secrets (`{ "$secretRef": "connect:<profile>/<binding>" }` only; raw-secret regex scanner fails closed).
- **Safe apply semantics:** Deterministic `revision` (`cfg_<sha256[0..16]>`), `plan_hash`, `dry_run: true` default, `prune: false` default, `expected_revision` CAS guard (`409` on drift).
- **Separate visual layout:** `ui` coordinates live in an isolated top-level `ui` section (optional; auto-layout fallback) so canvas dragging never muddies logic PR diffs.

### 3.2 Phase 0 Reference Flow (`commerce.order_review`)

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

### 3.3 Publish-Time Static Validator (`crates/flows-kernel`)

Every flow version must pass all 11 static invariants in `flows-kernel` before `publish` succeeds:
1. Unique node/trigger IDs; all edge endpoints and port names exist on their source node type.
2. Acyclic DAG (loops only via explicit `for_each` subgraphs); every node reachable from a trigger.
3. Every `{"$expr": "..."}` parses cleanly and references only upstream node IDs, `trigger`, `vars`, or enclosing `loop.item`.
4. Filter AST adheres to bounded depth (`<= 10`), bounded node count (`<= 64`), blocked prototype keys, and zero regex/eval (extending [filter.ts](file:///Users/archwayai/Projects/archwayai/archway-connections/packages/sdk/src/filter.ts) with `any` / `all` / `none`).
5. Every `non_idempotent` node declares an `idempotencyKey` expression.
6. Every `connect_tool` pins `schemaHash` (`connect-tool-digest/v1`) and validates static argument structure against Connect's `inputSchema`.
7. Every `parallel` fork has a valid `merge` (explicit `wait_all_reachable | first_completed | n_of | join_by_key`).
8. Every `agent` node declares non-empty `allowedTools`, `maxSteps`, `timeout`, and JSON Schema `outputSchema`.
9. Every `cli` node targets an explicitly authorized `runnerQueue` and carries `risk: "high"` Ledger gating.
10. Zero raw secrets anywhere in the definition (enforced by estate secret-pattern scanner).
11. `wait` nodes followed by entity conditions warn/flag stale-trigger reads unless paired with a `refresh` / lookup step.

### 3.4 Estate App Flow Extension Manifest (`archway.flow-extension.v1`)

Enables **Commerce, Subscriptions, Reviews, Campaigns, Convert, Helpdesk** (and future apps) to register native Shopify-Flow-style blocks declaratively without coupling into `archway-flows`:
- **`triggers[]`**: event name (on `archway.event.v1`), JSON Schema of `properties`, sample payload, entity refresh endpoint (`GET /v1/entities/:id`).
- **`queries[]`**: mid-flow `Get * data` lookups (e.g., `commerce.get_orders`, `subscriptions.get_contracts`, `reviews.get_pending`) returning typed arrays for `count`/`sum`/`for_each`.
- **`actions[]`**: Connect MCP tool name or contract HTTP operation, `sideEffects`, `outputSchema`, default Action Ledger risk tier.
- **`pickers[]`**: dynamic `loadOptions` endpoints for Phase 3 Studio dropdowns (lists, collections, channels, queues).

### 3.5 Postgres 18 Control Plane Schema (`FORCE ROW LEVEL SECURITY`)

All tenant tables enforce fail-closed `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.org_id', true)` with a least-privilege `NOSUPERUSER NOBYPASSRLS` runtime role (matching `archway-action-ledger` & `archway-subscriptions`):

| Table | Purpose |
|---|---|
| `fl_flows` | Logical flow registry (`org_id`, `store_id`, `slug`, `status`, `active_version_id`, `error_flow_id`) |
| `fl_flow_versions` | Immutable published snapshots (`version_num`, `definition_json`, `content_sha256`, `schema_pins_json`, `published_by`) |
| `fl_trigger_subscriptions` | Indexed trigger routes (`trigger_kind`, `event_name`, `filter_ast`, `webhook_secret_ref`, `schedule_id`, `enabled`) |
| `fl_runs` | Fast UI/API projection of Temporal runs (`workflow_id`, `run_id`, `flow_version_id`, `status`, `trigger_event_id`, `started_at`, `finished_at`, `error_summary`) |
| `fl_run_steps` | Per-node execution trace (`node_id`, `attempt`, `status`, `input_sha256`, `output_sha256`, `output_blob_ref`, `ledger_action_id`, `ledger_receipt_id`, `duration_ms`) |
| `fl_state_kv` & `fl_dedupe_keys` | Cross-run lightweight state tables, polling cursors, and TTL-bounded dedupe windows (replaces n8n Data Tables / static data safely per-tenant) |
| `fl_pinned_data` | Test fixture payloads pinned per `(flow_id, node_id)` for CLI & Studio dry-run / replay |
| `fl_config_revisions` | Config-as-Code apply audit (`revision`, `plan_hash`, `content_sha256`, `applied_by`, `applied_at`) |

---

## 4. Phased Delivery Plan: Waves, Components & LOE

### Effort Estimation Assumptions

- **Hours** represent focused engineering effort (design + implementation + automated tests + CI verification), excluding unrelated ops/meetings.
- **Calendar timing** is shown for two realistic staffing models:
  - **1 Eng + Agentic Workflow (Solo/AI-accelerated):** ~30–35 focused eng-hours/week effective throughput (comparable to your recent velocity on `archway-action-ledger` & `archway-subscriptions`).
  - **2 Eng (1 Rust/Temporal + 1 TS/Frontend):** Parallel lanes across Rust worker and TS API/Studio (~60–65 eng-hours/week combined).

---

### Phase 0 — Proof & Foundation (Vertical Slice End-to-End)

**Goal:** Prove the full architecture end-to-end with `commerce.order_review` running from a Config-as-Code JSON file through Connections → Flows API → Temporal Rust Worker → Connect (`rmcp`) → Action Ledger Cockpit/Slack → governed write + offline-verifiable receipt. **No visual editor yet.**

| Wave | Components & Deliverables | Owner / Stack | Est. Hours | Exit Gate |
|---|---|---|---|---|
| **Wave 0.1: Repo Scaffold & Temporal Rust Gate** | Init `Archway-AI/archway-flows` (Apache-2.0, Cargo + pnpm workspaces, CI license/lint/test gates, Docker Compose with Postgres 18 + Temporal dev server). **48-hour Go/No-Go Spike** proving `temporalio-sdk` (MIT GA) on all 5 primitives: idempotent Workflow ID, `tokio::select!` timer+Signal, dynamic Activity dispatch, Child Workflow, Temporal Schedule. | Rust + DevOps | **16–24h** (20h) | All 5 Temporal Rust SDK integration tests pass in CI (or clean fallback decision to TS interpreter before Wave 0.4). |
| **Wave 0.2: `flows-kernel` (Rust + WASM) & Schemas** | `crates/flows-kernel` (`rlib` + `wasm32 cdylib`) + `packages/kernel-wasm`: Flow Definition v1 IR, publish validator (11 static rules), Connections-compatible Filter AST + `any/all/none` list quantifiers, deterministic expression evaluator (`$expr`), RFC 8785 canonicalizer + `connect-tool-digest/v1` parity, proptest suite. | Rust + WASM | **32–44h** (38h) | Byte-identical validation/digest/filter test vectors pass natively in Rust and in Node/browser via WASM. |
| **Wave 0.3: Control Plane DB, API & Config-as-Code CLI** | `sql/0001_init.sql` (`FORCE RLS` + `setup-app-role.sql`), `packages/db`, `packages/config` (`archway.flows.config.v1` diff/plan/apply + `$secretRef` + secret scanner), `packages/cli` (`init`, `validate`, `plan`, `apply`), `apps/api` (Hono: CRUD/publish versions, Connections HMAC webhook ingress `t=,v1=`, run projection read API). | TypeScript + Postgres 18 | **36–48h** (42h) | Real Postgres 18 RLS isolation tests pass; `archway-flows apply` publishes `commerce.order_review` and creates trigger subscription. |
| **Wave 0.4: Rust Interpreter, `rmcp` & Action Ledger Integration** | `crates/flows-worker`: `FlowRun` DAG interpreter (pinned `flow_version_id`), `branch` node, `connect_tool` Activity (`rmcp` calling Connect `POST /api/mcp` + `schemaHash` check + profile token), `approval` node (Action Ledger `POST /v1/actions` → wait on `ledger.decision` Signal + poll fallback + expiry timer → `/v1/warrants/verify` → `/v1/actions/:id/complete` + conformance vector check), run/step projection writer. | Rust + Temporal | **44–60h** (52h) | **Phase 0 Go/No-Go Proof:** Live `commerce.order_review` run executes end-to-end; duplicate event does not double-run; killing worker mid-approval or mid-write recovers with zero duplicate writes and valid offline receipt chain. |

**Phase 0 Subtotal:** **128–176 hours** (~**152h** midpoint) · **4–5 weeks (1 eng)** / **2.5–3 weeks (2 eng)**

---

### Phase 1 — Durable Core, Shopify Flow Parity & Estate Integration

**Goal:** Reach full durable control-flow parity for Commerce+ and estate automations (`wait` + post-wait refresh, `for_each`, `parallel/merge`, `subflow`, `http_request`, schedules, error flows, consent withdrawal, `pinData` + `dry_run`, first estate app manifests).

| Wave | Components & Deliverables | Owner / Stack | Est. Hours | Exit Gate |
|---|---|---|---|---|
| **Wave 1.1: Full Control Flow & Post-Wait Refresh** | Add `switch`, `wait` (duration + `wait_until` timestamp), `hold_until` (wait for matching Connections event or callback + timeout), **`refresh_entity` / `query` node** (Shopify Flow post-wait freshness + `Get * data`), `for_each` (batch + bounded concurrency + Child Workflows + `after_loop`), `parallel` + explicit `merge` (`wait_all_reachable`, `first_completed`, `n_of`, `join_by_key`), `subflow` (pinned child workflow), `stop_and_error`, per-node `onError` + retry policies. | Rust (`flows-kernel` + `flows-worker`) | **56–76h** (66h) | Determinism replay tests pass across all node types; 1,000-item `for_each` stays safely within Temporal history limits via child workflows/batching. |
| **Wave 1.2: Native Data Shaping, HTTP & Flow State** | Deterministic Rust data nodes: `transform` (map/project/template), `split_out`, `aggregate` (`count/sum/min/max/group`), `sort`, `limit`, `dedupe` (in-run + cross-run Postgres TTL window), `compare_datasets`. SSRF-guarded `http_request` (matching Connections `ssrf.ts`, pagination, 429 retry, vault auth). `fl_state_kv` read/write primitives + external blob storage refs (`$blobRef`) for large payloads. | Rust + Postgres 18 | **40–56h** (48h) | SSRF bypass suite blocks private/link-local IPs & redirects; large payload (>1 MB) stays off Temporal history via `$blobRef`. |
| **Wave 1.3: Triggers, Consent, Error Flows & Safe Replay** | Temporal `Schedules` (`ianaTimezone`, overlap policies), signed generic inbound webhooks + `respond_to_webhook` (sync API flows), polling triggers with cursor state, per-flow `errorFlowId`, **Connections consent-withdrawal signaling** (`cancelOnWithdrawal` stops runs before next side-effect), `pinData` + `dry_run` simulation CLI (`?dryRun=true` against Action Ledger), step-level **safe replay** (refuses `non_idempotent` replay without override). | Rust + TypeScript | **44–60h** (52h) | Consent withdrawal cancels waiting workflow before write; non-idempotent replay fails closed without explicit override; `dry_run` executes zero external writes. |
| **Wave 1.4: Estate Flow Extension Manifests & Console Auth** | `archway.flow-extension.v1` SDK + first 3 estate app integrations (**Commerce**, **Subscriptions**, **Reviews** — triggers, `Get * data` queries, native actions), plus **`mcp_tool` trigger** (registering published Flows back into Archway Connect as callable MCP tools), and Archway Console OAuth 2.1 + store-switcher auth in `apps/api`. | TypeScript + Estate Repos | **36–48h** (42h) | 3 real estate flows (Commerce, Subscriptions renewal failure, Reviews SLA breach) run via declared manifests; Connect can invoke a published Flow as an MCP tool. |

**Phase 1 Subtotal:** **176–240 hours** (~**208h** midpoint) · **5.5–7 weeks (1 eng)** / **3–4 weeks (2 eng)**

---

### Phase 2 — Sandboxed Code, Bounded Agents & Isolated CLI Runners

**Goal:** Deliver n8n-class programmability, AI agent nodes, and opt-in server-side CLI execution without compromising multi-tenant security.

| Wave | Components & Deliverables | Owner / Stack | Est. Hours | Exit Gate |
|---|---|---|---|---|
| **Wave 2.1: Multi-Tenant `code` Sandbox (`wasmi`)** | `crates/flows-sandbox` (adapting `archway-subscriptions/crates/rule-sandbox`): deterministic `wasmi` runtime with strict CPU fuel limits, memory caps, wall-clock timeout, zero filesystem/network/secrets, typed input/output JSON validation, plus JS/TS-to-WASM compilation helper for user transforms. | Rust (`wasmi`) | **36–48h** (42h) | Infinite-loop, memory-bomb, and syscall/network escape tests fail closed cleanly within resource budgets. |
| **Wave 2.2: Bounded `agent` Worker (`flows-agent-ts`)** | `packages/agent-worker` on dedicated `flows-agent` Temporal task queue: model provider abstraction (AI SDK / direct SDKs — no LangChain lock-in), strict `allowedTools` enforcement against Connect, `maxSteps` + token/time budget, JSON Schema `outputSchema` validation, read-only default with Ledger governance for writes, OpenTelemetry GenAI traces (Langfuse-compatible). | TypeScript + Temporal | **40–56h** (48h) | Security tests confirm agent cannot invoke unlisted Connect tools or self-approve Action Ledger requests; structured output & OTEL traces verified. |
| **Wave 2.3: Opt-In CLI / Container Runner (`archd`)** | `crates/flows-runner-archd` on isolated per-org / self-hosted Temporal task queue (`flows-runner-<org>`): wraps `archd` Linux sandbox (Landlock, seccomp, unprivileged user/PID/network namespaces, crash-safe journal), binary allowlist, short-lived scoped credential injection, stdout/stderr caps, mandatory Action Ledger `high`-risk gating. | Rust + Linux (`archd`) | **48–64h** (56h) | Linux headless isolation check (`--require-isolation`) passes; runner cannot read host env/secrets or call unallowlisted binaries; Action Ledger receipt recorded per CLI run. |
| **Wave 2.4: Hardening, Rate Limits & Action Ledger `v0.2` Signals** | Per-tenant Temporal concurrency keys, per-connector token-bucket rate limits, Action Ledger `v0.2` outbound webhook → instant Temporal Signal wiring (retiring poll latency while keeping poll fallback), chaos/soak load test harness (modeled on `archway-connections` / `archway-reviews` load tests). | Rust + TypeScript | **28–40h** (34h) | Soak test sustains burst webhook traffic with per-tenant fairness, zero cross-tenant leaks, and sub-second approval Signal wakeup. |

**Phase 2 Subtotal:** **152–208 hours** (~**180h** midpoint) · **4.5–6 weeks (1 eng)** / **2.5–3.5 weeks (2 eng)**

---

### Phase 3 — Visual Flows Studio (`@xyflow/react` + `@archwayai/ui`)

**Goal:** Ship a calm, fast visual workflow studio built on MIT `@xyflow/react` and `@archwayai/ui`, mountable directly inside `archway-console` (`archway.console-app.v1`) and standalone for self-hosted OSS users — synchronized losslessly with `archway.flows.config.v1`.

| Wave | Components & Deliverables | Owner / Stack | Est. Hours | Exit Gate |
|---|---|---|---|---|
| **Wave 3.1: Read-Only Canvas, Run Inspector & Console Shell** | `apps/studio` (Next.js 16, React 19, `@archwayai/ui`, `@xyflow/react`, ELK/Dagre auto-layout): mountable workspace component + standalone shell, read-only DAG visualization of any JSON/YAML flow, live execution trace overlay (green/red/waiting nodes, step I/O inspector, Action Ledger approval deep links, safe step replay button). | TypeScript / React | **44–60h** (52h) | Any CLI-deployed flow renders cleanly inside `archway-console` with live run status, per-step diffs, and 1-click jump to Action Ledger Cockpit. |
| **Wave 3.2: Interactive Editor, Palette & Schema-Driven Forms** | Full canvas editing (named ports, multi-branch handles, `for_each` visual container, sticky notes, undo/redo, live `flows-kernel` WASM validation badges), searchable node palette populated from Connect `tools/list` + `archway.flow-extension.v1` manifests, auto-generated JSON Schema parameter forms, dynamic `loadOptions` resource pickers, credential selector linking to Console/Connect. | TypeScript / React + WASM | **68–92h** (80h) | Non-engineer builds, connects, validates, and saves a multi-branch flow without hand-editing JSON. |
| **Wave 3.3: Expression Editor, `pinData` & Live Test Runs** | Structured `$expr` pill/code editor with upstream typed schema autocomplete (Shopify Flow style for first-party tools + JSON tree picker for untyped 3rd-party MCP outputs), inline `pinData` editor, live `dry_run` simulation trace (streaming step progress via SSE), draft/publish/rollback UI + Git export/import diff preview. | TypeScript / React + WASM | **56–76h** (66h) | Visual edit → Git export → CLI import round-trips to byte-identical `content_sha256`; live test run previews branch execution with zero side effects. |
| **Wave 3.4: Remaining Estate Extensions & Templates** | Add Flow Extension manifests for **Campaigns**, **Convert**, and **Helpdesk**; ship 10–15 starter templates (Shopify Flow commerce templates + estate ops templates); Form/Chat triggers if prioritized. | TypeScript | **32–44h** (38h) | Full Archway estate (Commerce, Subscriptions, Reviews, Campaigns, Convert, Helpdesk, Connections, Connect) addressable from one unified palette. |

**Phase 3 Subtotal:** **200–272 hours** (~**236h** midpoint) · **6–8 weeks (1 eng)** / **3.5–4.5 weeks (2 eng)**

---

### Phase 4 — Productization, Multi-Tenant Scale & OSS Launch (Conditional Gate)

> [!NOTE]
> Execute Phase 4 only after Phases 0–3 prove real internal + pilot merchant adoption.

| Wave | Components & Deliverables | Owner / Stack | Est. Hours | Exit Gate |
|---|---|---|---|---|
| **Wave 4.1: Multi-Tenant Quotas, Billing & RBAC** | Workspace/org execution quotas, step metering, Temporal namespace/worker autoscaling playbook, role-based flow publish permissions via Console, audit log exports. | Rust + TypeScript | **40–56h** (48h) | Tenant noisy-neighbor tests & quota enforcement pass under load. |
| **Wave 4.2: OSS Release, Turnkey Self-Host & Docs** | License/hygiene CI gate (`0` private deps, `0` non-permissive deps), turnkey Docker Compose + single-host systemd deploy kit (matching `archway-connections`), public docs site (`archway-content` / `nextjs-velite-template`), Agent Pack + migration guides (Shopify Flow & n8n pattern guides). | DevOps + Docs | **36–48h** (42h) | Clean-room `docker compose up` boots Postgres 18 + Temporal + Flows API + Rust Worker + Studio and runs demo flow in `< 5 min`. |

**Phase 4 Subtotal:** **76–104 hours** (~**90h** midpoint) · **2.5–3 weeks (1 eng)** / **1.5–2 weeks (2 eng)**

---

## 5. Master Rollup Schedule

| Phase | Waves | Focus | Est. Hours (Range / Mid) | 1 Eng + Agents | 2 Eng (Parallel) | Go / No-Go Gate |
|---|---|---|---|---|---|---|
| **Phase 0** | 0.1 – 0.4 | Rust+Temporal Spike, `flows-kernel`, Config-as-Code, 1 Live Flow | 128–176h (**152h**) | 4–5 wks | 2.5–3 wks | `commerce.order_review` passes live + crash-recovery + receipt verify |
| **Phase 1** | 1.1 – 1.4 | Shopify Flow + n8n Core Control Flow, Data, Replay, 3 Estate Apps | 176–240h (**208h**) | 5.5–7 wks | 3–4 wks | Full durable engine useful across Commerce, Subscriptions & Reviews via CLI/GitOps |
| **Phase 2** | 2.1 – 2.4 | `wasmi` Code, Bounded `agent`, `archd` CLI Runner, Load Hardening | 152–208h (**180h**) | 4.5–6 wks | 2.5–3.5 wks | Sandbox escape, agent allowlist, and CLI isolation security gates pass |
| **Phase 3** | 3.1 – 3.4 | React Flow Studio in Console, Expression Autocomplete, All Estate Apps | 200–272h (**236h**) | 6–8 wks | 3.5–4.5 wks | Non-engineer builds, simulates & publishes flows visually with GitOps parity |
| **Phase 4** | 4.1 – 4.2 | Multi-Tenant Metering/Quotas, Turnkey OSS Self-Host Release | 76–104h (**90h**) | 2.5–3 wks | 1.5–2 wks | Public Apache-2.0 release + 5-min self-host quickstart |
| **Total (P0–P3 Core)** | **15 Waves** | **Full Internal + Merchant-Ready Flows Platform** | **656–896h (776h)** | **~20–26 wks** | **~11.5–15 wks** | Production visual + config-as-code + Rust/Temporal + Connect + Ledger |
| **Total (P0–P4 Full)** | **17 Waves** | **Full OSS & Multi-Tenant SaaS Product** | **732–1,000h (866h)** | **~22.5–29 wks** | **~13–17 wks** | Public OSS launch & commercial readiness |

> [!TIP]
> **Fastest Path to Real Value (Phases 0 + 1 + Wave 3.1 Read-Only Viewer):**  
> You do **not** have to wait 20 weeks to replace n8n or ship real automations. **Phase 0 + Phase 1 + Wave 3.1 (~410h / ~11–13 wks solo or ~6–7 wks with 2 eng)** already gives you a complete Rust+Temporal engine, GitOps/AI-authored config-as-code flows, all Commerce/Subscriptions/Reviews triggers, Connect MCP actions, Action Ledger approvals, and a live visual flow viewer/run inspector inside Archway Console!

---

## 6. Key Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation Built Into Plan |
|---|---|---|---|
| **Temporal Rust SDK (`temporalio-sdk`) edge cases** (GA Sept 2026) | Medium | High | **Wave 0.1 48-hour primitive spike** gates everything. Flow IR + `flows-kernel` WASM stay runtime-agnostic so a TS interpreter swap costs ~1–2 days if ever needed. |
| **Upstream MCP tool schema drift** (4% `outputSchema` in `ARC-2664`) | High | Medium | Pin `connect-tool-digest/v1` `schemaHash` at publish; require explicit `transform`/`code` shaping for untyped 3rd-party MCP tools; publish `archway.flow-extension.v1` typed schemas for first-party estate apps. |
| **Action Ledger approval polling latency** (until Ledger `v0.2` webhooks) | Low | Low | `FlowRun` listens for `ledger.decision` Temporal Signal from Day 1 with exponential poll fallback; instant switchover once Ledger `v0.2` outbound webhook lands. |
| **Scope creep into building a React Flow clone too early** | High | High | Config-as-Code CLI (`Wave 0.3`) + Read-only Graph Viewer (`Wave 3.1`) ship long before the full visual editor (`Wave 3.2–3.3`). |
| **Multi-tenant security in `code` & `cli` nodes** | Medium | Critical | Strict physical separation: `code` runs zero-network fuel-capped `wasmi`; `cli` runs only on opt-in `archd` Linux namespace/seccomp worker queues (`flows-runner-*`) gated by Action Ledger `high` risk. |
| **Temporal hosting operational burden** | Medium | Medium | Use **Temporal Cloud** (or managed single-cluster Postgres-backed Temporal) for Archway Cloud; keep Postgres-backed Docker Compose for local dev and OSS self-hosters. |
