# Phase 1 verification evidence and cross-family review log

All four Phase 1 waves (1.1 through 1.4) passed cross-family review, remediation, merge, and post-merge verification on `main` at commit `ccd52d3` on 2026-12-20. Running `bash scripts/verify-phase1.sh` exited with code `0` in 1 minute 28 seconds.

## 1. Wave delivery and cross-family review ledger

Every wave executed in an isolated git worktree under `pstack` `poteto-mode` with fresh cross-family Claude adversarial reviews (`claude-io`, `claude-mw`, and `claude-ms`) and exact-revision sign-off before merge to `main`.

| Wave | Branch | Initial SHA | Initial review verdict | Remediated SHA | Sign-off reviewer and verdict | Merge commit |
|---|---|---|---|---|---|---|
| 1.1 Control flow and post-wait refresh | `wave-1.1/control-flow` | `9a765a1` | NEEDS REMEDIATION (`claude-io` Part A, `claude-mw` Part B1, `claude-io` Part B2 kernel diff) | `f2813f1` | `claude-io` and `claude-mw`, PASS WITH NOTES (0 Blocker, 0 High) | `0cf7f5c` |
| 1.2 Data transforms and SSRF HTTP | `wave-1.2/data-http-state` | `51c9620` | `flows-http` PASS WITH NOTES (`claude-io`); `flows-data` NEEDS REMEDIATION (`claude-ms`) | `a2e09fd` | `claude-mw`, PASS WITH NOTES (0 Blocker, 0 High) | `24e5f84` |
| 1.4 Estate extensions, MCP bridge, and Console OAuth 2.1 | `wave-1.4/estate-extensions` | `f326baa` | `claude-io` Part A NEEDS REMEDIATION; `claude-mw` Part B PASS WITH NOTES | `9261776` | `claude-mw`, PASS WITH NOTES (0 Blocker, 0 High) | `92e6de6` |
| 1.3-Rust Worker integration | `wave-1.3/worker-integration` | `223c016` | NEEDS REMEDIATION (`claude-io` Part A, `claude-mw` Part B) | `f0a` (merged at `530a572`) | `claude-io`, PASS WITH NOTES (0 Blocker, 0 High) | `530a572` |
| 1.3-TypeScript Control plane, triggers, replay, and simulation | `wave-1.3/control-plane-integration` | `1e25ea3` | NEEDS REMEDIATION (`claude-io` Part A, `claude-mw` Part B) | `8cb78ed` | `claude-mw`, PASS WITH NOTES (0 Blocker, 0 High) | `d4b9a01` |

Post-merge hardening commits on `main`:

- Commits `c6b3a73` and `409cc50` unified workspace `Cargo.lock` updates across all four crates (`flows-kernel`, `flows-data`, `flows-http`, and `flows-worker`).
- Commit `68c834e` added `scripts/verify-phase1.sh`.
- Commit `ccd52d3` serialized `applyControlPlaneSchema` DDL with `pg_advisory_xact_lock` and sequential Postgres test execution after `verify-phase1.sh` caught a Postgres `40P01` deadlock between parallel test files.

## 2. Post-merge `main` verification results (`ccd52d3`)

Running `bash scripts/verify-phase1.sh` on macOS arm64 with `rustc` 1.95.0, Temporal CLI 1.10.1 (Server 1.32.2), `postgres:18-alpine`, Node 26.8.2, and `pnpm` 11.6.0 produced the results below.

| Gate | Command or suite | Result | Counts and key proofs |
|---|---|---|---|
| Build and lint | `pnpm -r build && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && pnpm -r typecheck` | PASS (0) | 0 format diffs, 0 Clippy warnings, and 0 TypeScript errors. |
| Open-source license audit | `cargo metadata --format-version 1` SPDX audit | PASS (0) | 389 Rust crates audited with 0 AGPL, GPL-only, SUL-only, private, or unlicensed dependencies. |
| `flows-kernel` (Rust) | `cargo test -p flows-kernel` | PASS (0) | 82 of 82 passed (31 library, 1 canonical property, 4 conformance, 2 expression property, 3 filter property, 13 graph, and 28 validation tests). |
| `flows-data` (Rust) | `cargo test -p flows-data` | PASS (0) | 38 of 38 passed (5 library, 22 shaping and property tests, and 11 state tests covering `$blobRef`, APFS organization-hash directories, and `O_NOFOLLOW`). |
| `flows-http` (Rust) | `cargo test -p flows-http` | PASS (0) | 26 of 26 passed (9 library and 17 tests covering SSRF blocking, DNS pinning, redirects, pagination, deadlines, and literal credential rejection). |
| `flows-worker` unit and Ledger | `cargo test -p flows-worker --lib --bins --test ledger_conformance` | PASS (0) | 87 of 87 passed (82 library, 1 binary, and 4 Action Ledger conformance tests covering 17 test cases). |
| `@archwayai/flows-kernel-wasm` | `node packages/kernel-wasm/scripts/build.mjs && node --test` | PASS (0) | 42 of 42 passed covering WebAssembly parity, resource caps, and trap recovery. |
| `@archwayai/flows-extensions` | `pnpm --filter @archwayai/flows-extensions test` | PASS (0) | 22 of 22 passed covering Commerce, Subscriptions, and Reviews manifests, 16 CFR 465.7 PII-free and moderation enum checks, `mcp_tool` JSON-RPC 2.0, and Console OAuth 2.1 RS256 and ES256 JWKS. |
| `@archwayai/flows-config` | `pnpm --filter @archwayai/flows-config test` | PASS (0) | 20 of 20 passed covering config-as-code, 11 static rules, inline `for_each.body` validation, and `simulateFlowDryRun`. |
| `@archwayai/flows-db` | Postgres `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | PASS (0) | 5 of 5 passed covering `0001_init.sql`, `0002_phase1_runtime.sql`, and `FORCE ROW LEVEL SECURITY` cross-organization isolation. |
| `@archwayai/flows-api` | Postgres `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | PASS (0) | 14 of 14 passed covering RBAC `canWrite`, Console JWT authentication, `POST /v1/mcp`, `GET /v1/extensions`, webhooks, consent withdrawal, polling cursors, `errorFlowSlug` auto-start, internal key-value and deduplication routes, replay allowlist with `_replayAudit`, and `simulate`. |
| `@archwayai/flows-cli` | `pnpm --filter @archwayai/flows-cli test` | PASS (0) | 9 of 9 passed covering `init`, `validate`, `plan`, `apply`, `test --dry-run`, `replay --from`, and flag and path-traversal checks. |
| Estate starter dry-runs | `archway-flows test <flow> --dry-run` (all 3 estate flows) | PASS (0) | Commerce (3 steps), Subscriptions (2 steps), and Reviews (2 steps) all passed with `executedExternalWrites=0`. |
| Live Temporal Phase 0 end-to-end | `cargo test -p flows-worker --test phase0_e2e` | PASS (0) | Passed worker crash and restart recovery, duplicate suppression, timeout compensation, and 74 receipts verified offline. |
| Live Temporal Wave 1.1 control flow | `cargo test -p flows-worker --test wave1_1_control_flow` | PASS (0) | 2 of 2 passed covering `switch`, `wait`, `waitUntil`, `hold_until`, `refresh_entity`, 1,000-item `for_each` in 185 parent history events, `parallel` and `merge` (4 modes), `subflow`, `onError`, and `WorkflowReplayer`. |
| Live Temporal Wave 1.3 worker | `cargo test -p flows-worker --test wave1_3_worker` | PASS (0) | 1 of 1 passed covering a 1 MiB+ `$blobRef` pipeline, SSRF redirect refusal, `$secretRef` HTTP, `connections.consent_withdrawn` cancelling an in-flight wait before a write, `respond_to_webhook` synchronous bridge, live Temporal Schedules sync and delete, step-level safe replay, and `WorkflowReplayer`. |

All 349 automated tests (237 Rust and 112 TypeScript and WebAssembly) and 3 CLI estate starter dry-runs passed with 0 failures, 0 skipped tests, and 0 stray Temporal processes.

## 3. Phase 1 exit gates

- [x] **Durable control flow at scale.** A 1,000-item `for_each` loop runs through `FlowBatchChild` workflows with 185 parent history events (below the 500-event ceiling), deterministic ordering, and `WorkflowReplayer` verification.
- [x] **SSRF and large-payload safety.** SSRF redirects to loopback, metadata, private, and IPv6-embedded ranges fail closed. Payloads larger than 1 MiB externalize through `$blobRef` references under 256 bytes with organization and SHA-256 verification and stay off Temporal history.
- [x] **Consent withdrawal propagation.** Signed Connections withdrawal events cancel waiting workflows with `CONSENT_WITHDRAWN` before downstream writes run. The worker ignores cross-organization and mismatched-person signals.
- [x] **Safe step-level replay.** Both the API (`409 REPLAY_NON_IDEMPOTENT_REFUSED`) and the Rust worker fail closed on any reachable non-read-only node, including nested `for_each.body` and `subflow.definition`, unless an `owner` or `admin` passes an override that records `_replayAudit`.
- [x] **Dry-run simulation.** `archway-flows test <flow> --dry-run` and `POST /v1/flows/:slug/simulate` execute with `executedExternalWrites: 0`.
- [x] **Estate extensions and bidirectional MCP.** Commerce, Subscriptions (with `amount_cents` bound in the approval warrant), and Reviews (16 CFR 465.7 PII-free and FTC moderation reason enum) manifests and starter flows pass validation. `POST /v1/mcp` exposes published `mcp_tool` flows to Archway Connect under Console OAuth 2.1 verification.
