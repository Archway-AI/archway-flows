# Archway Flows

Open-source, durable, governed automation engine for the Archway estate (Apache-2.0).

Combines Shopify Flow's commerce-native clarity with n8n's all-estate automation breadth on **Temporal (MIT)**, **Rust (`temporalio-sdk` + `wasmi` + `rmcp`)**, **Postgres 18 (`FORCE ROW LEVEL SECURITY`)**, **Archway Connections**, **Archway Connect**, and **Archway Action Ledger**.

## Architecture

See [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) for the full architecture, contracts, and phased delivery plan.

## Workspace Layout

- `crates/flows-kernel` — Zero-I/O deterministic Rust core (`rlib` + `wasm32` `cdylib`): Flow IR parser, 11 publish-time static checks, Connections-compatible Filter AST (+ `any`/`all`/`none` list quantifiers), deterministic `$expr` evaluator, RFC 8785 canonical JSON & `connect-tool-digest/v1` parity.
- `crates/flows-worker` — Tokio + `temporalio-sdk` Rust worker: pinned-version `FlowRun` DAG interpreter, `rmcp` Connect client, Action Ledger warrant/receipt integration, Postgres run projection writer.
- `packages/kernel-wasm` — WASM loader bridging `flows-kernel` into Node & browser.
- `packages/db` — Postgres 18 `FORCE ROW LEVEL SECURITY` schema, migrations, and typed repositories.
- `packages/config` — `archway.flows.config.v1` config-as-code engine (`diff`, `plan`, `apply`, `$secretRef`, raw-secret scanner).
- `packages/cli` — `archway-flows` CLI (`init`, `validate`, `plan`, `apply`, `export`, `runs`).
- `apps/api` — Hono HTTP control plane (flow versions, Connections HMAC ingress `t=,v1=`, run projections).
- `schemas/` — JSON Schema 2020-12 wire contracts.
- `examples/` — Reference flows (`commerce-order-review.flow.json`).

## Quickstart (Dev Infrastructure)

```sh
docker compose up -d
```

Starts Postgres 18 (`127.0.0.1:5439`) and Temporal dev server (`127.0.0.1:7233`, UI at `http://127.0.0.1:8233`).
