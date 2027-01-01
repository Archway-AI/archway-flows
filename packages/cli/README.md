# @archwayai/flows-cli

Command-line interface (`archway-flows`) for validating, simulating, importing, deploying, and operating Archway Flows workflows.

## Installation

```sh
npm install -g @archwayai/flows-cli
```

Node.js 24 or newer is required.

## Usage

```sh
archway-flows --help
archway-flows --version
archway-flows <command> --help
```

Set `ARCHWAY_FLOWS_API_URL` and `ARCHWAY_FLOWS_TOKEN` (or pass `--api` and `--token`) for commands that talk to a running Flows API.

## Commands

| Command | Purpose |
| --- | --- |
| `init` | Write a starter `archway.flows.config.v1` pack |
| `validate` | Validate a flow definition or config pack locally |
| `test` | Simulate a flow locally with bounded JS `code` evaluation, zero external writes, and per-step provenance |
| `import-shopify-flow` | Convert a Shopify Flow `.flow` or JSON export into an Archway Flow |
| `import-n8n` | Convert an n8n workflow JSON export into an Archway Flow |
| `import-openapi` | Generate a hash-pinned Connect tool pack from an OpenAPI 3.x spec |
| `verify-bundle` | Verify an exported run provenance bundle offline |
| `plan` | Preview config-as-code changes against the API |
| `apply` | Apply a flow or config pack (`--live` to write) |
| `list` | List flows in the current organization |
| `export` | Export live flows and schedules as an `archway.flows.config.v1` pack |
| `runs` | List recent workflow runs |
| `replay` | Replay a historical run from a specific node |
| `discover-tools` | List Connect MCP tools and `schemaHash` values for a profile |
| `trigger` | Trigger a published `manual` or `mcp_tool` flow via `/v1/mcp/agent` |
| `watch` | Stream live Server-Sent Events for a workflow run |
| `mint-token` | Mint or rotate an ingress token for a webhook, form, or chat trigger |
| `approvals` | List runs waiting for approval (standalone or Action Ledger) |

## Examples

```sh
archway-flows init
archway-flows validate archway.flows.config.json
archway-flows test my-flow.flow.json --dry-run
archway-flows import-shopify-flow order-tag.flow --out order-tag.flow.json
archway-flows import-n8n workflow.n8n.json --out converted.flow.json
archway-flows plan archway.flows.config.json --api http://127.0.0.1:4101
archway-flows apply archway.flows.config.json --live --api http://127.0.0.1:4101
```
