# Phase 1 Verification Evidence & Cross-Family Review Log

**Status:** COMPLETE — ALL WAVES (1.1, 1.2, 1.3, 1.4) CROSS-FAMILY REVIEWED, REMEDIATED, MERGED & VERIFIED ON `main`  
**Verified `main` SHA:** `ccd52d3` (synced across MacBook Air & Mac Studio `studio-tailscale`)  
**Verification Script:** `bash scripts/verify-phase1.sh` (exit code `0`, duration `1m28s`)  
**Date:** 2026-12-20

---

## 1. Wave Delivery & Cross-Family Review Ledger

Every wave executed in an isolated git worktree under `pstack` `poteto-mode` with fresh cross-family Claude adversarial reviews (`claude-io`, `claude-mw`, `claude-ms`) and exact-revision sign-off prior to merge onto `main`.

| Wave | Branch | Initial SHA | Initial Review Verdict | Remediated SHA | Sign-Off Reviewer & Verdict | Merge Commit |
|---|---|---|---|---|---|---|
| **1.1 Control Flow & Post-Wait Refresh** | `wave-1.1/control-flow` | `9a765a1` | `NEEDS REMEDIATION` (`claude-io` Part A, `claude-mw` Part B1, `claude-io` Part B2 kernel diff) | `f2813f1` | `claude-io` + `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High) | `0cf7f5c` |
| **1.2 Data Transforms & SSRF HTTP** | `wave-1.2/data-http-state` | `51c9620` | `flows-http`: `PASS WITH NOTES` (`claude-io`); `flows-data`: `NEEDS REMEDIATION` (`claude-ms`) | `a2e09fd` | `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High) | `24e5f84` |
| **1.4 Estate Extensions, MCP Bridge & Console OAuth 2.1** | `wave-1.4/estate-extensions` | `f326baa` | `claude-io` Part A: `NEEDS REMEDIATION`; `claude-mw` Part B: `PASS WITH NOTES` | `9261776` | `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High) | `92e6de6` |
| **1.3-Rust Worker Integration** | `wave-1.3/worker-integration` | `223c016` | `NEEDS REMEDIATION` (`claude-io` Part A, `claude-mw` Part B) | `f0a`→merged | `claude-io`: **PASS WITH NOTES** (0 Blocker / 0 High) | `530a572` |
| **1.3-TS Control Plane, Triggers, Replay & Simulation** | `wave-1.3/control-plane-integration` | `1e25ea3` | `NEEDS REMEDIATION` (`claude-io` Part A, `claude-mw` Part B) | `8cb78ed` | `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High) | `d4b9a01` |

Post-merge hardening on `main`:
- `c6b3a73` / `409cc50`: Unified workspace `Cargo.lock` updates across all 4 crates (`flows-kernel`, `flows-data`, `flows-http`, `flows-worker`).
- `68c834e`: Added reusable `scripts/verify-phase1.sh`.
- `ccd52d3`: Serialized `applyControlPlaneSchema` DDL with `pg_advisory_xact_lock` + sequential Postgres test concurrency after `verify-phase1.sh` caught a real concurrent DDL/DML Postgres `40P01` deadlock between parallel test files.

---

## 2. Post-Merge `main` Verification Results (`ccd52d3`)

Executed `bash scripts/verify-phase1.sh` on `studio-tailscale` (`rustc 1.95.0`, `temporal 1.10.1` / Server `1.32.2`, `postgres:18-alpine`, `node 26.8.2`, `pnpm 11.6.0`):

| Gate | Command / Suite | Result | Counts / Key Proofs |
|---|---|---|---|
| **Build & Lint** | `pnpm -r build && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && pnpm -r typecheck` | **PASS (0)** | 0 format diffs, 0 Clippy warnings, 0 TypeScript errors |
| **OSS License Audit** | `cargo metadata --format-version 1` SPDX audit | **PASS (0)** | **389 Rust crates** audited; 0 AGPL/GPL/SUL-only, 0 private deps, 0 missing license |
| **`flows-kernel` (Rust)** | `cargo test -p flows-kernel` | **PASS (0)** | **82/82** (31 lib, 1 canonical props, 4 conformance, 2 expr props, 3 filter props, 13 graph, 28 validation) |
| **`flows-data` (Rust)** | `cargo test -p flows-data` | **PASS (0)** | **38/38** (5 lib, 22 shaping + proptests, 11 state + `$blobRef` + APFS org-hash dir + `O_NOFOLLOW`) |
| **`flows-http` (Rust)** | `cargo test -p flows-http` | **PASS (0)** | **26/26** (9 lib, 17 SSRF/DNS-pinning/redirect/pagination/deadline/literal-cred-block tests) |
| **`flows-worker` Unit & Ledger** | `cargo test -p flows-worker --lib --bins --test ledger_conformance` | **PASS (0)** | **87/87** (82 lib, 1 bin, 4 ledger conformance / 17 vectors) |
| **`@archwayai/flows-kernel-wasm`** | `node packages/kernel-wasm/scripts/build.mjs && node --test` | **PASS (0)** | **42/42** WASM parity, resource-cap & trap recovery tests |
| **`@archwayai/flows-extensions`** | `pnpm --filter @archwayai/flows-extensions test` | **PASS (0)** | **22/22** (Commerce/Subscriptions/Reviews manifests, 16 CFR 465.7 PII-free + moderation enum, `mcp_tool` JSON-RPC 2.0, Console OAuth 2.1 RS256/ES256 JWKS) |
| **`@archwayai/flows-config`** | `pnpm --filter @archwayai/flows-config test` | **PASS (0)** | **20/20** (config-as-code, 11 static rules, inline `for_each.body` validation, `simulateFlowDryRun`) |
| **`@archwayai/flows-db`** | Real `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | **PASS (0)** | **5/5** (`0001_init.sql` + `0002_phase1_runtime.sql`, `FORCE ROW LEVEL SECURITY` cross-org isolation) |
| **`@archwayai/flows-api`** | Real `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | **PASS (0)** | **14/14** (RBAC `canWrite`, Console JWT auth, `POST /v1/mcp`, `GET /v1/extensions`, webhooks, consent withdrawal, polling cursors, `errorFlowSlug` auto-start, internal KV/dedupe, strict replay allowlist + `_replayAudit`, `simulate`) |
| **`@archwayai/flows-cli`** | `pnpm --filter @archwayai/flows-cli test` | **PASS (0)** | **9/9** (`init`, `validate`, `plan`, `apply`, `test --dry-run`, `replay --from`, flag/path-traversal hardening) |
| **Estate Starter Dry-Runs** | `archway-flows test <flow> --dry-run` (all 3 estate flows) | **PASS (0)** | Commerce (3 steps), Subscriptions (2 steps), Reviews (2 steps) — all `executedExternalWrites=0` |
| **Live Temporal: Phase 0 E2E** | `cargo test -p flows-worker --test phase0_e2e` | **PASS (0)** | Worker crash/restart recovery, duplicate suppression, timeout compensation, 74 receipts verified offline |
| **Live Temporal: Wave 1.1 Control Flow** | `cargo test -p flows-worker --test wave1_1_control_flow` | **PASS (0)** | **2/2** — `switch`, `wait`/`waitUntil`, `hold_until`, `refresh_entity`, **1,000-item `for_each` in 185 parent history events**, `parallel`/`merge` (4 modes), `subflow`, `onError`, `WorkflowReplayer` |
| **Live Temporal: Wave 1.3 Worker** | `cargo test -p flows-worker --test wave1_3_worker` | **PASS (0)** | **1/1** — >1 MiB `$blobRef` pipeline, SSRF redirect refusal + `$secretRef` HTTP, `connections.consent_withdrawn` cancelling in-flight wait before write, `respond_to_webhook` sync bridge, live Temporal Schedules sync/delete, step-level safe replay, `WorkflowReplayer` |

**Total Verified:** **349 automated tests** (237 Rust + 112 TS/WASM) + **3 CLI estate starter dry-runs** — **0 failures, 0 skipped, 0 stray Temporal processes**.

---

## 3. Phase 1 Exit Gates Confirmed

- [x] **Durable control flow at scale:** 1,000-item `for_each` runs via `FlowBatchChild` workflows with parent history at **185 events** (`< 500` target), exact ordering, and `WorkflowReplayer` verification.
- [x] **SSRF & large-payload safety:** SSRF redirects to loopback/metadata/private/IPv6-embedded ranges fail closed; >1 MiB payloads externalize via `<256`-byte `$blobRef` with org + SHA-256 verification and never bloat Temporal history.
- [x] **Consent withdrawal propagation:** Signed Connections withdrawal cancels in-flight waiting workflows (`CONSENT_WITHDRAWN`) before downstream writes execute; cross-org and mismatched-person signals are ignored.
- [x] **Safe step-level replay:** Both API (`409 REPLAY_NON_IDEMPOTENT_REFUSED`) and Rust worker fail closed on any non-read-only reachable node (including nested `for_each.body` & `subflow.definition`) unless an `owner`/`admin` passes explicit override (`_replayAudit` recorded).
- [x] **Dry-run simulation:** `archway-flows test <flow> --dry-run` and `POST /v1/flows/:slug/simulate` execute deterministically with `executedExternalWrites: 0`.
- [x] **Estate extensions & bidirectional MCP:** Commerce, Subscriptions (with `amount_cents` bound in approval warrant), and Reviews (16 CFR 465.7 PII-free & FTC moderation reason enum) manifests + starter flows ship validated, and `POST /v1/mcp` exposes published `mcp_tool` flows to Archway Connect under Console OAuth 2.1 verification.
