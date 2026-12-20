# Phase 2 Verification Evidence & Cross-Family Review Log

**Status:** COMPLETE — ALL WAVES (2.1, 2.2, 2.3, 2.4) CROSS-FAMILY REVIEWED, REMEDIATED, MERGED & VERIFIED ON `main`  
**Verified `main` SHA:** `d290f7c` (synced across MacBook Air & Mac Studio `studio-tailscale`)  
**Verification Script:** `bash scripts/verify-phase2.sh` (exit code `0`, duration `3m33s`)  
**Date:** 2026-12-20

---

## 1. Wave Delivery & Cross-Family Review Ledger

Every Phase 2 wave executed in an isolated git worktree under `pstack` `poteto-mode` with fresh cross-family Claude adversarial reviews (`claude-io`, `claude-mw`) and exact-revision sign-off prior to merge onto `main`.

| Wave | Branch | Initial SHA | Initial Review Verdict | Remediated SHA | Sign-Off Reviewer & Verdict | Merge Commit |
|---|---|---|---|---|---|---|
| **2.1 Multi-Tenant WASM Sandbox (`crates/flows-sandbox`)** | `wave-2.1/wasmi-sandbox` | `e7b367d` | `claude-io` + `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High on first pass; M1 `$secretRef` + M2 `Semaphore` folded into Wave 2.4) | `e7b367d` (+ Wave 2.4 polish) | `claude-io` + `claude-mw`: **PASS WITH NOTES** | `11e46b3` |
| **2.2 Bounded Agent Worker (`packages/agent-worker`)** | `wave-2.2/agent-worker` | `1ab565b` | `claude-io` Part A: `NEEDS REMEDIATION` (H1 single-use warrant, H2 schemaHash pin); `claude-mw` Part B: `PASS WITH NOTES` | `4acc9d4` | `claude-io`: **PASS WITH NOTES** (0 Blocker / 0 High) | `0f54812` |
| **2.3 Isolated CLI Runner (`crates/flows-runner-archd`)** | `wave-2.3/cli-runner-archd` | `b6b09a5` | `claude-io` Part A + `claude-mw` Part B: `NEEDS REMEDIATION` (seccomp/process-group/noisy-pipe/journal `Sealed` & torn-line/encoded scrubber) | `4801646` | `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High) | `9173cc2` |
| **2.4-Rust Wiring, Limits & Live Phase 2 E2E** | `wave-2.4/worker-wiring-hardening` | `a6d0c5b` | `claude-mw` Part B: `PASS WITH NOTES`; `claude-io` Part A: 0 Blocker / 0 High, 6 Mediums | `3d7d8e8` | `claude-io`: **PASS WITH NOTES** (0 Blocker / 0 High) | `908fec3` |
| **2.4-TS Action Ledger v0.2 Webhooks, Rate Limits & Polish** | `wave-2.4/ledger-webhook-hardening` | `ef63a24` | `claude-io`: `NEEDS REMEDIATION` (H1 two-phase pending/signalled dedupe, M1–M3 rate buckets/server wiring, H-NEW `waiting_approval` status) | `f15e969` | `claude-io`: **PASS WITH NOTES** (0 Blocker / 0 High) | `cd4daf9` |

Unified lock & verification commits on `main`:
- `2aab5ba` / `da973e1`: Unified workspace `Cargo.lock` across all 6 crates (`flows-kernel`, `flows-data`, `flows-http`, `flows-sandbox`, `flows-runner-archd`, `flows-worker`).
- `d290f7c`: Added reusable `scripts/verify-phase2.sh`.

---

## 2. Post-Merge `main` Verification Results (`d290f7c`)

Executed `bash scripts/verify-phase2.sh` on `studio-tailscale` (`rustc 1.95.0`, `temporal 1.10.1` / Server `1.32.2`, `postgres:18-alpine`, `node 26.8.2`, `pnpm 11.6.0`):

| Gate | Command / Suite | Result | Counts / Key Proofs |
|---|---|---|---|
| **Build & Lint** | `pnpm -r build && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && pnpm -r typecheck` | **PASS (0)** | 0 format diffs, 0 Clippy warnings, 0 TypeScript errors across 6 Rust crates + 8 pnpm packages |
| **OSS License Audit** | `cargo metadata --format-version 1` SPDX audit | **PASS (0)** | **404 Rust crates** audited; 0 AGPL/GPL-only/SUL/private deps, 0 missing license |
| **`flows-kernel` (Rust)** | `cargo test -p flows-kernel` | **PASS (0)** | **82/82** |
| **`flows-data` (Rust)** | `cargo test -p flows-data` | **PASS (0)** | **38/38** |
| **`flows-http` (Rust)** | `cargo test -p flows-http` | **PASS (0)** | **26/26** |
| **`flows-sandbox` (Rust, `#![forbid(unsafe_code)]`)** | `cargo test -p flows-sandbox` | **PASS (0)** | **25/25** (infinite loop `OutOfFuel`, wall-clock epoch/resumable timeout, memory bomb `StoreLimits`, WASI/host import rejection, stack overflow, `$secretRef` output refusal, `Semaphore` concurrency cap, 32-way concurrent isolation) |
| **`flows-runner-archd` (Rust)** | `cargo test -p flows-runner-archd` | **PASS (0)** | **39/39** (5 lib + 34 integration; 1 subprocess helper fixture) — fail-closed `RequireLinuxSandbox` on macOS, `high`-risk warrant + `cli_payload_sha256` binding, binary SHA-256 allowlist, `env_clear()`, encoded credential scrubbing, `killpg` descendant cleanup, `Sealed` journal + torn-tail recovery |
| **`flows-worker` Unit & Ledger** | `cargo test -p flows-worker --lib --bins --test ledger_conformance` | **PASS (0)** | **116/116** (111 lib + 1 bin + 4 ledger conformance / 17 vectors) |
| **`@archwayai/flows-kernel-wasm`** | `node packages/kernel-wasm/scripts/build.mjs && node --test` | **PASS (0)** | **42/42** |
| **`@archwayai/flows-extensions`** | `pnpm --filter @archwayai/flows-extensions test` | **PASS (0)** | **22/22** |
| **`@archwayai/flows-agent-worker`** | `pnpm --filter @archwayai/flows-agent-worker test` | **PASS (0)** | **22/22** (zero LangChain/LangGraph, `allowedTools` + read-only default, NFKC + `\p{Cf}` anti-self-approval, single-use warrant + `schemaHash` pin, `outputSchema`, Langfuse-compatible OTel GenAI `SPAN_KIND_CLIENT` traces, signed HTTP server + replay cache) |
| **`@archwayai/flows-config`** | `pnpm --filter @archwayai/flows-config test` | **PASS (0)** | **20/20** |
| **`@archwayai/flows-db`** | Real `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | **PASS (0)** | **5/5** (`FORCE ROW LEVEL SECURITY`) |
| **`@archwayai/flows-api`** | Real `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | **PASS (0)** | **20/20** (includes Action Ledger `v0.2` signed webhook receiver with two-phase `pending`/`signalled` 60s-lease/24h-dedupe, `waiting_approval` lookup, and route-class `TenantRateLimiter`) |
| **`@archwayai/flows-cli`** | `pnpm --filter @archwayai/flows-cli test` | **PASS (0)** | **9/9** |
| **Estate Starter Dry-Runs** | `archway-flows test <flow> --dry-run` (all 3 estate flows) | **PASS (0)** | 3/3 passed (`executedExternalWrites=0`) |
| **Phase 2 API Soak Harness** | `node scripts/soak-phase2.mjs` | **PASS (0)** | `org_noisy` 64 accepted / 36 throttled (`429`); `org_quiet` **10/10 accepted (0 throttled)**; Action Ledger webhook dispatch p99 **`8.95ms`** |
| **Live Temporal: Phase 0 + Phase 1** | `phase0_e2e` + `wave1_1_control_flow` + `wave1_3_worker` | **PASS (0)** | **4/4** (74 receipts offline-verified; 1,000-item `for_each` in 185 parent history events; >1 MiB `$blobRef`; SSRF redirect refusal; consent withdrawal; schedules; safe replay) |
| **Live Temporal: Phase 2 E2E** | `cargo test -p flows-worker --test wave2_4_phase2_e2e` | **PASS (0)** | **3/3** — live `code` WASM + `OutOfFuel` routing, live signed `agent` HTTP -> Ledger approval -> governed write, live `cli` on isolated `flows-runner-org-demo` worker with Action Ledger `high`-risk warrant + receipt + `[Started, Succeeded, Sealed]` journal, **Action Ledger `v0.2` Signal wakeup in `240.7ms`**, 20-run multi-tenant burst fairness (`org_noisy` peak `2`, `org_quiet` last `176.9ms` vs `org_noisy` `1.19s`), and `WorkflowReplayer` determinism |

**Total Verified:** **473 automated tests** (333 Rust + 140 TS/WASM) + **3 CLI estate starter dry-runs** + **1 burst/fairness soak harness** — **0 failures, 0 stray Temporal processes, 0 stray Flows Docker containers**.

---

## 3. Phase 2 Exit Gates Confirmed & Scope Notes

- [x] **Multi-tenant `code` sandbox (`wasmi`):** Infinite loops (`OutOfFuel`), wall-clock timeouts, memory bombs (`StoreLimits`), WASI/host imports, stack overflows, prototype keys, and `$secretRef` outputs all fail closed within resource budgets under `#![forbid(unsafe_code)]`.
- [x] **Bounded `agent` worker (`flows-agent`):** Zero LangChain/LangGraph; strictly enforces `allowedTools`, read-only default, anti-self-approval (NFKC + `\p{Cf}` + URL normalization), `maxSteps`/token/time caps, `outputSchema`, single-use `schemaHash`-pinned warrants, and Langfuse-compatible OTel GenAI traces.
- [x] **Isolated CLI runner (`flows-runner-<org>`):** Physically separated Temporal task queue, mandatory Action Ledger `high`-risk warrant + `cli_payload_sha256` binding, binary SHA-256 allowlist, `env_clear()`, encoded credential scrubbing, process-group `killpg`, crash-safe `Sealed` journal, and fail-closed `RequireLinuxSandbox`.
- [x] **Hardening & sub-second governance:** Per-tenant concurrency keys + per-connector token-bucket rate limits + route-class API rate limits sustain burst traffic with zero cross-tenant starvation; Action Ledger `v0.2` outbound webhook triggers sub-second Temporal Signal wakeup (`240.7ms` E2E, `8.95ms` API dispatch p99).
- **Honest Verification Tail:** Live Linux kernel execution of `crates/flows-runner-archd/src/sandbox/linux.rs` (`unshare` namespaces + Landlock ABI 1–6 + seccomp-bpf) was verified statically against `libc-0.2.192` + BPF unit evaluator + macOS fail-closed tests (`RequireLinuxSandbox` -> `CLI_ISOLATION_UNAVAILABLE`); running `flows-runner-archd --check-isolation` on a namespace/Landlock-capable Linux host (e.g., Linux CI runner or staging node with Rust toolchain) remains the final Linux-host gate before enabling `cli` nodes in production. Production orgs with uppercase/underscore IDs (e.g., Clerk IDs) must be explicitly mapped in `org_runner_queues` before enabling CLI execution.
