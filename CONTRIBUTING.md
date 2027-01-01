# Contributing to Archway Flows

Thank you for contributing to Archway Flows.

## Requirements

- Node.js `>=24.0.0` (Node 24 LTS recommended)
- pnpm `>=10.0.0`
- Rust toolchain declared in [`rust-toolchain.toml`](./rust-toolchain.toml) (Rust `stable`, `edition = "2024"`, with `rustfmt`, `clippy`, and the `wasm32-unknown-unknown` target for `packages/kernel-wasm`)
- Docker with Postgres 18 (`postgres:18-alpine`) and Temporal CLI (`temporal server start-dev`) for integration and end-to-end suites

## Local Development Workflow

```sh
pnpm install --frozen-lockfile
pnpm -r build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --exclude flows-worker
pnpm -r typecheck
FLOWS_REQUIRE_CARGO=1 node scripts/check-invariants.mjs
```

To run the full verification suite (including ephemeral Postgres 18 `FORCE ROW LEVEL SECURITY` tests, all 18 template dry-runs, Studio SSR checks, manifest checksum verification, and live Temporal end-to-end suites):

```sh
bash scripts/verify-phase4.sh
```

The editor's browser checks (row bounds and covered menus at 390 and 1440 px) run by hand against a local Studio with its API. They need Playwright with Chromium:

```sh
STUDIO_URL=http://127.0.0.1:4102 node --test tests/browser/editor.mjs
```

## Licensing and Engineering Invariants

All contributions are licensed under the [Apache License 2.0](./LICENSE) and follow the [Code of Conduct](./CODE_OF_CONDUCT.md). Runtime and build dependencies must remain Apache-2.0 compatible (verified by `scripts/check-invariants.mjs` and `cargo deny`). Do not introduce AGPL, GPL, SSPL, or Sustainable Use License dependencies, and do not add `ee/` or `enterprise/` directories.

1. **Tenant isolation first:** Every new Postgres table must define an `org_id` regex `CHECK`, `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, the canonical `tenant_isolation` policy scoped to `(SELECT public.archway_org_id())`, a `COMMENT ON TABLE`, an entry in `sql/migrations.json`, and explicit grants in `sql/setup-app-role.sql`.
2. **Temporal workflow determinism:** Keep workflow execution strictly deterministic. All I/O, wall-clock lookups, random IDs, and secret resolution belong in activities or control-plane handlers.
3. **No raw secrets in definitions or logs:** Never commit live credentials, and ensure new ingress or mutation routes run `scanRawSecrets` before persistence.
4. **Rust and TypeScript parity:** Changes to Flow IR validation, filter evaluation, or `$expr` semantics must pass both `crates/flows-kernel` tests and `packages/kernel-wasm` parity tests.
5. **Single source of truth for agent packs:** If you edit any file under `agent-pack/`, update the SHA-256 digests and byte lengths in `agent-pack/archway.manifest.json` before committing.
