# Agent-First Guide: MCP, Governed Agent Nodes, and Estate Interoperability

Archway Flows is built **agent-first** so coding agents, ops agents, and commerce workflows can discover tools, validate definitions, run zero-write simulations, gate mutations behind human approvals, and operate identically in **100% standalone self-hosted OSS mode** or when paired with the **Archway Estate**.

> **Status: Developer preview.** Core engine invariants, all 10 standalone recipes, and 30 built-in connector tools across 9 providers are **Workflow-tested in CI** through mock-backed multi-process verification against controlled loopback servers. Always verify workflows and sealed credentials against a **Shopify Partners development store** and provider sandboxes before enabling live writes.

---

## 1. Two Complementary MCP Surfaces (Strict Credential Boundary)

Archway Flows enforces a strict **credential ownership boundary**: third-party OAuth tokens and provider API keys never enter Flows PostgreSQL or flow JSON definitions. Instead, agent tooling and commerce connectors are separated into two Streamable HTTP JSON-RPC 2.0 MCP surfaces:

| Surface | Service & Port | Endpoint(s) | Auth | Exposure | Purpose |
| --- | --- | --- | --- | --- | --- |
| **Flows Control Plane & Agent MCP** | `flows-api` (`:4101`) | `POST /v1/mcp/agent` (unified)<br>`POST /v1/mcp/control-plane` (24 `archway_flows_*` tools)<br>`POST /v1/mcp` (published `mcp_tool` flows only) | `Authorization: Bearer ${ARCHWAY_FLOWS_TOKEN}` (standalone token or Console OIDC JWT) | Loopback or authenticated HTTPS | Discover tools, author/validate/dry-run/shadow-replay flows, trigger runs, inspect step provenance, manage signed callbacks and `agent:*` KV state, and surface pending approvals |
| **Standalone Commerce MCP Sidecar** | `archway-commerce-mcp` (`:4105`) | `POST /api/mcp`<br>`POST /api/credentials/resolve`<br>`GET /healthz` | `Authorization: Bearer ${COMMERCE_MCP_TOKEN}` | **Loopback / private internal network only** | Execute **88 built-in commerce tools across 25 providers** (`26` Shopify Admin `2026-10` + `62` across 24 ecosystem providers; `0` catalog-only stubs) plus dynamic OpenAPI 3.x packs with AES-256-GCM credential vaulting |

Additional agent-discovery endpoints exposed by `flows-api` (`:4101`):

- `GET /.well-known/agent-card.json` (alias `/.well-known/agent.json`) — A2A/MCP capability card listing endpoints, auth schemes, and safety invariants
- `GET /llms.txt` — concise machine-readable guide for LLM coding and ops agents
- `GET /v1/openapi.json` — OpenAPI 3.1 contract

### Standalone Commerce MCP: Demo Mode vs Encrypted Live Vault

The bundled Apache-2.0 sidecar (`@archwayai/flows-commerce-mcp`, binary `archway-commerce-mcp`) runs in one of two strict modes (never mixed half-live / half-simulated):

- **Pure Demo Mode (`COMMERCE_MCP_MODE=demo`, or default quickstart `COMMERCE_MCP_DEMO_MODE=1` with zero live provider keys):** Advertises all **88 executable tools across 25 built-in providers** and returns deterministic, `outputSchema`-valid fixtures stamped with `_meta: { simulated: true, mode: "demo" }` and response header `x-archway-commerce-mode: demo`.
- **Strict Live Mode (`COMMERCE_MCP_MODE=live`, automatically enabled whenever any real provider key is configured):** Never falls back to demo fixtures. `tools/list` advertises **only** tools belonging to configured providers (for example, `26` live Shopify tools for a Shopify-only vault), and calls to unconfigured providers fail closed with `PROVIDER_UNCONFIGURED` (`503`).
- **AES-256-GCM Encrypted Sidecar Vault (zero credentials in Flows DB):** Seal third-party API keys and Shopify 2026 Dev Dashboard client credentials (`SHOPIFY_CLIENT_ID` / `SHOPIFY_CLIENT_SECRET`, auto-refreshed every 24 hours) into a mode-`0600` vault file outside Flows PostgreSQL:

```sh
export COMMERCE_MCP_MASTER_KEY="$(openssl rand -hex 32)"
node packages/commerce-mcp/dist/seal-cli.js --in ./creds.plain.json --out ./vault.enc.json
rm -f ./creds.plain.json
```

Mount `./vault.enc.json` into `commerce-mcp` with `COMMERCE_MCP_CREDENTIALS_FILE` and `COMMERCE_MCP_MASTER_KEY` (see [docs/SHOPIFY-QUICKSTART.md](SHOPIFY-QUICKSTART.md) and [packages/commerce-mcp/README.md](../packages/commerce-mcp/README.md)). Never expose `commerce-mcp` port `4105` to the public internet.

### Control-Plane MCP Capabilities (`flows-api`)

Connect coding and ops agents to `POST /v1/mcp/agent` to access all **24 `archway_flows_*` control-plane tools** alongside every organization-published `mcp_tool` workflow:

| Category | MCP Tools |
| --- | --- |
| **Discover & author** | `archway_flows_discover_tools`, `archway_flows_list`, `archway_flows_get`, `archway_flows_observed_schemas`, `archway_flows_import_n8n`, `archway_flows_validate`, `archway_flows_save_draft`, `archway_flows_publish` |
| **Zero-write verification** | `archway_flows_test_step`, `archway_flows_simulate`, `archway_flows_shadow_replay` |
| **Run, handoff & provenance** | `archway_flows_trigger_run`, `archway_flows_handoff`, `archway_flows_wait_run`, `archway_flows_list_runs`, `archway_flows_get_run`, `archway_flows_ops_status`, `archway_flows_export_bundle`, `archway_flows_replay_run`, `archway_flows_emit_event` |
| **Resume, callbacks & state** | `archway_flows_resume_run`, `archway_flows_mint_trigger_token`, `archway_flows_manage_callbacks`, `archway_flows_state_kv` |

**Human approvals invariant:** Agents inspect pending approvals via `archway_flows_ops_status`, `archway_flows_list_runs` (`status: "waiting_approval"`), or `pnpm run flows approvals`, and surface the `actionId` / `approvalUrl` to a human operator. **`archway_flows_resume_run` delivers `hold_until` / human-input event signals only — agents never self-approve warrants.** Human operators approve or decline runs in Flows Studio, via `POST /v1/runs/:runId/human-input` (`kind: "approval"`) in standalone mode, or in Archway Action Ledger in paired estate deployments.

---

## 2. Connecting AI Agents (Copy-Paste MCP Configs)

Export your local tokens from `.env` (generated by `./deploy/single-host/up.sh`) so your MCP client resolves environment variables at runtime. **Never commit raw bearer tokens or provider secrets into repository files.**

```sh
set -a && . ./.env && set +a
```

### Claude Code (`.mcp.json`)

Place in your repository root as `.mcp.json` (see also [agent-pack/mcp.json](../agent-pack/mcp.json)):

```json
{
  "mcpServers": {
    "archway-flows-agent": {
      "type": "http",
      "url": "http://127.0.0.1:4101/v1/mcp/agent",
      "headers": {
        "Authorization": "Bearer ${ARCHWAY_FLOWS_TOKEN}"
      }
    },
    "archway-commerce-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:4105/api/mcp",
      "headers": {
        "Authorization": "Bearer ${COMMERCE_MCP_TOKEN}"
      }
    }
  }
}
```

> Use `http://127.0.0.1:4101/v1/mcp` instead of `/v1/mcp/agent` if you want a least-privilege agent that can call only published `mcp_tool` workflows and cannot edit drafts or publish versions. Keep `archway-commerce-mcp` scoped to loopback (`127.0.0.1:4105`) or omit it when you want all commerce side effects routed exclusively through audited Flows runs.

### Cursor (`.cursor/mcp.json`)

Place in `.cursor/mcp.json` (keep secrets in environment variables rather than inline strings):

```json
{
  "mcpServers": {
    "archway-flows-agent": {
      "url": "http://127.0.0.1:4101/v1/mcp/agent",
      "headers": {
        "Authorization": "Bearer ${ARCHWAY_FLOWS_TOKEN}"
      }
    },
    "archway-commerce-mcp": {
      "url": "http://127.0.0.1:4105/api/mcp",
      "headers": {
        "Authorization": "Bearer ${COMMERCE_MCP_TOKEN}"
      }
    }
  }
}
```

*(If your Cursor version uses the `${env:VAR}` interpolation prefix, substitute `${env:ARCHWAY_FLOWS_TOKEN}` and `${env:COMMERCE_MCP_TOKEN}` — never paste raw token values.)*

### OpenAI Codex CLI (`~/.codex/config.toml` or `.codex/config.toml`)

Codex reads bearer tokens directly from named environment variables (`ARCHWAY_FLOWS_TOKEN`, `COMMERCE_MCP_TOKEN`) via `bearer_token_env_var`:

```toml
# Export ARCHWAY_FLOWS_TOKEN (and optionally COMMERCE_MCP_TOKEN) in your shell
# before launching codex, e.g. `export ARCHWAY_FLOWS_TOKEN="${ARCHWAY_FLOWS_TOKEN}"`.

[mcp_servers.archway_flows_agent]
url = "http://127.0.0.1:4101/v1/mcp/agent"
bearer_token_env_var = "ARCHWAY_FLOWS_TOKEN"

[mcp_servers.archway_commerce_mcp]
url = "http://127.0.0.1:4105/api/mcp"
bearer_token_env_var = "COMMERCE_MCP_TOKEN"
```

### Recommended Agent Authoring Loop

1. **Discover pinned tools:** Call `archway_flows_discover_tools` (or `pnpm run flows discover-tools store-primary --refresh`) to get live tool names and `connect-tool-digest/v1` `schemaHash` pins.
2. **Validate strictly (local offline vs live descriptor discovery):**
   - **Local offline validation (`pnpm run flows validate <file>`):** checks strict syntax, node bounds, raw-secret scanning, `schemaHash` format (`sha256:<64-hex>`), pin presence, and approval-port graph dominance locally without contacting Connect or `commerce-mcp`.
   - **Live / registry-backed validation (`archway_flows_validate` or `archway_flows_save_draft` via `flows-api`):** runs the same static checks **and** compares pinned `schemaHash` digests and tool schemas against live discovered tool descriptors from Connect / `commerce-mcp`, failing closed with `SCHEMA_HASH_MISMATCH` on pin drift.
3. **Simulate with zero writes:** Run `pnpm run flows test <file> --dry-run --strict`, `POST /v1/flows/:slug/simulate`, or MCP `archway_flows_simulate` (alongside single-node `archway_flows_test_step` and historical `archway_flows_shadow_replay`). All three simulation surfaces share one canonical verification contract and return `liveProviderVerified: false`, `simulatedDecisionPathVerified` (`true` only when `ok` with zero `inconclusive` branches, zero shadowed `pinWarnings`, and zero disabled/failed evaluation gaps), `executedExternalWrites: 0`, and provenance metadata (`provenanceSummary` across all three, `provenance_summary` counts on API/MCP responses, and per-step `provenance` / `requiredFixtures` on CLI output).
4. **Gate PR changes semantically:** Run `pnpm run flows diff before.flow.json after.flow.json --fail-on-risk` before merging or publishing.
5. **Operate asynchronously:** Trigger via `archway_flows_trigger_run` or `archway_flows_handoff`, register signed wakeup callbacks with `archway_flows_manage_callbacks` instead of busy polling, and export tamper-evident audit bundles with `archway_flows_export_bundle` (`pnpm run flows verify-bundle`).

---

## 3. Agent Nodes & Governed Autonomy Inside Flows

Archway Flows supports three distinct AI step types with strict capability boundaries:

- **`llm`:** Single structured model call with `outputSchema` validation; cannot invoke mutating tools or declare `warrants`.
- **`agent`:** Bounded multi-step tool-using agent (`instructions`, `input`, `allowedTools`, `maxSteps`, `timeoutMs`, required `outputSchema` object — setting `"additionalProperties": false` is recommended for strict structured output). `packages/agent-worker` runs as the HTTP agent executor (`ARCHWAY_FLOWS_AGENT_WORKER_URL=http://127.0.0.1:4106`) with built-in standalone HMAC-SHA256 warrant verification (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`, default) or optional external Action Ledger (`ACTION_LEDGER_URL` + `ACTION_LEDGER_API_KEY`), alongside optional Temporal activity-queue routing (`flows-agent`) when using a dedicated Temporal activity worker. Enable `agent-worker` in Compose alongside `flows-worker` with your OpenAI-compatible model endpoint (`ARCHWAY_AGENT_LLM_BASE_URL`):
  - **Source build:** `ARCHWAY_FLOWS_AGENT_WORKER_URL=http://127.0.0.1:4106 ARCHWAY_AGENT_LLM_BASE_URL=<your-openai-compatible-url> docker compose -f compose.quickstart.yml --profile agents up -d --build`
  - **Prebuilt images:** `ARCHWAY_FLOWS_AGENT_WORKER_URL=http://127.0.0.1:4106 ARCHWAY_AGENT_LLM_BASE_URL=<your-openai-compatible-url> docker compose -f docker-compose.prebuilt.yml --profile agents up -d --no-build`
  For governed writes, route an upstream `approval` node's `approved` port into the `agent` node and declare `allowGovernedWrites: true`, `warrantRef`, `schemaHashes`, `sideEffects: "non_idempotent"`, and a dynamic `$expr` `idempotencyKey`.
- **`agent_loop`:** Bounded multi-turn agent loop (`instructions`, `input`, `allowedTools`, `maxTurns`, `maxTokens`, `timeoutMs`, optional `outputSchema` object — setting `"additionalProperties": false` is recommended when provided) executed by the same `packages/agent-worker` HTTP executor (or optional `flows-agent` Temporal activity queue) with explicit `mutationPolicy` (`"read_only"` by default or `"warrant_required"`), per-tool `warrants[tool].{warrantRef, schemaHash}` bindings, and Langfuse-compatible OpenTelemetry GenAI spans.

### Warranted `agent` Flow (Approval Gate + `warrantRef` + `schemaHashes`)

Both `agent` and `agent_loop` nodes require non-empty `instructions` and a positive timeout (`timeoutMs` in milliseconds, `1000..300000`, is accepted identically across the TypeScript validator, Rust/WASM kernel, and worker runtime). `agent` nodes require a non-empty `outputSchema` object, while `agent_loop` nodes allow an optional `outputSchema` object; setting `"additionalProperties": false` is recommended as a best practice for strict structured output (as shown in the examples below) rather than required at publish time across both node types. When an `agent_loop` supplies an optional `outputSchema`, its root must be a constrained object schema (declaring at least one entry in `properties` or setting `"additionalProperties": false` — a bare `{"type": "object"}` is rejected by the form-schema validator). Below is a complete `archway.flows.definition.v1` workflow for a governed `agent` step gated behind an upstream `approval` node's `approved` edge:

```json
{
  "schema": "archway.flows.definition.v1",
  "slug": "shopify-warranted-agent-capture",
  "title": "Warranted Agent Payment Capture",
  "tenant": {
    "connectProfileSlug": "store-primary"
  },
  "trigger": {
    "id": "on_order_created",
    "type": "webhook",
    "provider": "shopify",
    "eventTypes": ["orders/create"]
  },
  "nodes": [
    {
      "id": "approve_capture",
      "type": "approval",
      "ledgerAction": "shopify.order.capture_payment",
      "target": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
      "governedTool": "shopify_capture_payment",
      "governedSchemaHash": "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca",
      "governedArgs": {
        "order_id": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
        "amount": { "$expr": "trigger.payload.total_price" },
        "currency": { "$expr": "trigger.payload.currency" }
      },
      "expiresInSec": 3600,
      "summary": { "$expr": "concat('Approve payment capture for order ', trigger.payload.name)" }
    },
    {
      "id": "triage_and_capture",
      "type": "agent",
      "instructions": "Inspect the Shopify order and capture the approved payment only if the authorized balance is still open.",
      "input": {
        "orderId": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
        "orderName": { "$expr": "trigger.payload.name" },
        "totalPrice": { "$expr": "trigger.payload.total_price" },
        "currency": { "$expr": "trigger.payload.currency" }
      },
      "allowedTools": ["shopify_get_order", "shopify_capture_payment"],
      "schemaHashes": {
        "shopify_get_order": "sha256:60b186462a419b272936f5f8bd73ba31c6d04f92778aeb4cd3fc77be39db7dc0",
        "shopify_capture_payment": "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca"
      },
      "allowGovernedWrites": true,
      "warrantRef": { "$expr": "steps.approve_capture.output.warrant" },
      "sideEffects": "non_idempotent",
      "idempotencyKey": { "$expr": "concat('capture:', trigger.payload.id)" },
      "maxSteps": 4,
      "timeoutMs": 30000,
      "outputSchema": {
        "type": "object",
        "properties": {
          "captured": { "type": "boolean" },
          "summary": { "type": "string" }
        },
        "required": ["captured", "summary"],
        "additionalProperties": false
      }
    }
  ],
  "edges": [
    { "from": "on_order_created", "port": "out", "to": "approve_capture" },
    { "from": "approve_capture", "port": "approved", "to": "triage_and_capture" }
  ]
}
```

### Warranted `agent_loop` Flow (`warrants[tool].schemaHash`)

By default, `agent_loop` nodes run with `mutationPolicy: "read_only"` and `sideEffects: "none"`. To allow a mutating tool call, the flow definition must set `mutationPolicy: "warrant_required"`, `sideEffects: "non_idempotent"`, a dynamic `$expr` `idempotencyKey`, and a `warrants` entry binding **each** mutating tool to an upstream `approval` node (routed through its `approved` port) and its pinned `connect-tool-digest/v1` schema digest:

```json
{
  "schema": "archway.flows.definition.v1",
  "slug": "shopify-warranted-agent-loop-capture",
  "title": "Warranted Agent Loop Payment Capture",
  "tenant": {
    "connectProfileSlug": "store-primary"
  },
  "trigger": {
    "id": "on_order_created",
    "type": "webhook",
    "provider": "shopify",
    "eventTypes": ["orders/create"]
  },
  "nodes": [
    {
      "id": "approve_capture",
      "type": "approval",
      "ledgerAction": "shopify.order.capture_payment",
      "target": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
      "governedTool": "shopify_capture_payment",
      "governedSchemaHash": "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca",
      "governedArgs": {
        "order_id": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
        "amount": { "$expr": "trigger.payload.total_price" },
        "currency": { "$expr": "trigger.payload.currency" }
      },
      "expiresInSec": 3600,
      "summary": { "$expr": "concat('Approve payment capture for order ', trigger.payload.name)" }
    },
    {
      "id": "triage_and_capture",
      "type": "agent_loop",
      "instructions": "Inspect the Shopify order and capture the approved payment only if the authorized balance is still open.",
      "input": {
        "orderId": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
        "orderName": { "$expr": "trigger.payload.name" },
        "totalPrice": { "$expr": "trigger.payload.total_price" },
        "currency": { "$expr": "trigger.payload.currency" }
      },
      "mutationPolicy": "warrant_required",
      "sideEffects": "non_idempotent",
      "idempotencyKey": { "$expr": "concat('capture:', trigger.payload.id)" },
      "allowedTools": ["shopify_get_order", "shopify_capture_payment"],
      "warrants": {
        "shopify_capture_payment": {
          "warrantRef": { "$expr": "steps.approve_capture.output.warrant" },
          "schemaHash": "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca"
        }
      },
      "maxTurns": 4,
      "maxTokens": 2048,
      "timeoutMs": 30000,
      "outputSchema": {
        "type": "object",
        "properties": {
          "captured": { "type": "boolean" },
          "summary": { "type": "string" }
        },
        "required": ["captured", "summary"],
        "additionalProperties": false
      }
    }
  ],
  "edges": [
    { "from": "on_order_created", "port": "out", "to": "approve_capture" },
    { "from": "approve_capture", "port": "approved", "to": "triage_and_capture" }
  ]
}
```

Both the TypeScript validator and the Rust/WASM kernel reject any flow where an executable `approval` omits `target`, where an `approval` gating a warranted `agent_loop` omits `governedArgs`, where `warrants[tool].schemaHash` disagrees with the referenced `approval` node's `governedTool` and `governedSchemaHash`, or where an agent attempts to self-approve.

> **Production payment capture note:** The examples above bind `governedArgs` (`order_id`, `amount`, `currency`) directly from the webhook payload to keep the agent-gating structure concise. For production Shopify payment captures, refresh the live authorization (`authorization_transaction_id`, `capturable_amount`, and `capturable_currency`) via `shopify_get_order` before proposing the approval — see [examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json](../examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json).

### Human-in-the-Loop Approval Backends

| Mode | Configuration | How Warrants Are Minted & Decided |
| --- | --- | --- |
| **Built-in Standalone HMAC Approvals** | `ARCHWAY_FLOWS_STANDALONE_APPROVALS=1` with `ACTION_LEDGER_URL` unset (default in `./deploy/single-host/up.sh`) | `flows-worker` and `agent-worker` mint and verify HMAC-SHA256-signed warrants derived from `ARCHWAY_FLOWS_INTERNAL_SECRET`. Zero external services required. Humans approve/decline in Flows Studio or via `POST /v1/runs/:runId/human-input`. |
| **Centralized Archway Action Ledger** | `ACTION_LEDGER_URL` + `ACTION_LEDGER_API_KEY` set | Delegates warrant issuance, spend limits, separation of duties, kill switches, and cross-service audit receipts to Archway Action Ledger. |

### Staged Execution Modes (`draft`, `dry_run`, `shadow`, `manual`, `live`)

Promote agent and write steps progressively without touching live customer state:

- **Zero-write `dry_run`:** Run `pnpm run flows test <file> --dry-run --strict`, `POST /v1/flows/:slug/simulate`, or MCP `archway_flows_simulate`. All three emit the unified verification contract (`simulatedDecisionPathVerified`, `liveProviderVerified: false`, `executedExternalWrites: 0`) alongside provenance metadata (`provenanceSummary` on all three, `provenance_summary` counts on API/MCP responses, and per-step `provenance` / `requiredFixtures` on CLI output).
- **Zero-write `shadow` replay:** Call `archway_flows_shadow_replay` (`POST /v1/flows/:slug/shadow-replay` with `{ "runIds": ["..."] }`, optional `definition` or `versionId`, and optional `limit`) to replay recent historical runs against a candidate definition with writes blocked and diff routes, statuses, and suppressed side effects.
- **Node-level `runMode: "draft" | "manual" | "live"`:** Author individual nodes in `"draft"` (skipped safely at runtime), graduate to `"manual"` (pauses for explicit human confirmation), and promote to `"live"` only after validation.

### Catching Risky Agent & Write Changes in CI (`diff --fail-on-risk`)

Run `archway-flows diff --fail-on-risk` locally or add [`.github/actions/flow-diff-guard`](../.github/actions/flow-diff-guard/README.md) to pull requests. It ignores cosmetic JSON key ordering, array shuffling, and Studio canvas coordinates while exiting with status `2` on:

- **`new_external_write` / `external_write_activated`:** A new write node or an existing write promoted from `draft`, `dry_run`, or `shadow` to `live` or `manual` (tracked across executable continuation ports, loops, and embedded subflows).
- **`external_write_modified`:** Changed target tool, HTTP method/URL, write payload, or expanded `allowedTools` on a live agent/write step.
- **`removed_approval_gate`:** Removed `approval` node, removed `runMode: "manual"`, or stripped `warrantRef` / `warrants` binding.
- **`approval_gate_modified`:** Modified approval binding on a live `approval` node — top-level governed action (`ledgerAction`), `target`, `expiresInSec`, `risk`, `subject`, `amountCents`, `currency`, `approvers` / `requiredApprovals`, governed tool or `governedArgs`, or approval `input` payload changes (including relocating top-level fields into `input`).
- **`tool_schema_pin_changed`:** Added, removed, or modified `schemaHash`, `governedSchemaHash`, or `warrants[tool].schemaHash` pins.
- **`error_handling_weakened` / `trigger_changed` / `code_node_modified` / `subflow_changed` / `connector_changed`.**

```sh
pnpm run flows diff before.flow.json after.flow.json --fail-on-risk --json
```

---

## 4. Standalone OSS vs Paired Archway Estate Interoperability

Every core workflow, connector, approval gate, and agent-first MCP surface works **100% standalone** with Apache-2.0 self-hosting. Pair Archway Estate modules only when you grow into multi-store agency custody, centralized SSO, or cross-service enterprise governance — without rewriting your workflow graphs.

| Capability | 100% Standalone Self-Hosted OSS | Paired Archway Estate (Optional) |
| --- | --- | --- |
| **Connectors (88/88 Top-25 tools)** | Bundled `archway-commerce-mcp` sidecar (25 providers, 26 Shopify Admin `2026-10` tools, OpenAPI 3.x packs, AES-256-GCM vault) | Swap `ARCHWAY_CONNECT_URL` + `ARCHWAY_CONNECT_TOKEN` to **Archway Connect** (`mcp-server`) for multi-store agency OAuth custody and cross-replica token/idempotency management |
| **Human Approvals (`approval` nodes)** | Built-in HMAC-SHA256 standalone warrants (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`), zero external services | Set `ACTION_LEDGER_URL` + `ACTION_LEDGER_API_KEY` for **Archway Action Ledger** cross-service policies, spend caps, kill switches, and separation of duties |
| **Flows Studio & `/playground`** | Standalone Next.js Studio (`:4102`), visual execution debugger, Reconciliation Queue, stateless server-evaluated `/playground` (`/api/playground/evaluate`, `Cache-Control: no-store`) | Embed `FlowsStudioWorkspace` inside **Archway Console** with OAuth 2.1 PKCE SSO, org RBAC (`owner`/`admin`, `editor`, `viewer`), and unified navigation |
| **Event Ingress & Consent** | Native signed webhooks (Shopify, Loop Returns, Recharge V2 & legacy), schedules, durable `poll`, hosted `form` & `chat` triggers | Add **Archway Connections** event mesh for cross-app domain events (`connections_event`) and automatic consent-withdrawal run cancellation |
| **Durable Engine & Multi-Tenant DB** | Rust `flows-worker` + Temporal (MIT) + PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`) + QuickJS-NG / `wasmi` sandboxes | Same engine and database invariants; add estate templates (`examples/templates/`) across `commerce`, `crm`, `helpdesk`, `subscriptions`, `reviews`, `campaigns`, `convert` |
| **CLI, CI Guard & Agent MCP** | `archway-flows` CLI (`diff --fail-on-risk`, `doctor`, `test --strict`), `.github/actions/flow-diff-guard`, `POST /v1/mcp/agent` | Same CLI, CI Action, and MCP endpoints authenticated via Console OIDC JWT (`flows:read` / `flows:write`) |

Because `archway-commerce-mcp` implements the exact Archway Connect wire contract (`POST /api/mcp` + `POST /api/credentials/resolve`) and `connect-tool-digest/v1` schema hashes from `@archwayai/flows-extensions`, migrating a standalone deployment to Archway Connect requires changing environment variables — not re-pinning every flow.

See [docs/ESTATE-COMPATIBILITY.md](ESTATE-COMPATIBILITY.md) for paired release-candidate verification, [docs/COMPATIBILITY-MATRIX.md](COMPATIBILITY-MATRIX.md) for the generated 88-tool matrix, [docs/PRODUCTION-READINESS.md](PRODUCTION-READINESS.md) for operational checklists, and [agent-pack/AGENTS.md](../agent-pack/AGENTS.md) for the GitOps agent pack rules.
