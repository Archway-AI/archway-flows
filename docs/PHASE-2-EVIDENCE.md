# Phase 2 verification evidence and cross-family review log

All four Phase 2 waves (2.1 through 2.4) passed cross-family review, remediation, merge, and post-merge verification on `main` at commit `d290f7c` on 2026-12-20. Running `bash scripts/verify-phase2.sh` exited with code `0` in 3 minutes 33 seconds.

## 1. Wave delivery and cross-family review ledger

Every Phase 2 wave executed in an isolated git worktree under `pstack` `poteto-mode` with fresh cross-family Claude adversarial reviews (`claude-io` and `claude-mw`) and exact-revision sign-off before merge to `main`.

| Wave | Branch | Initial SHA | Initial review verdict | Remediated SHA | Sign-off reviewer and verdict | Merge commit |
|---|---|---|---|---|---|---|
| 2.1 Multi-tenant WebAssembly sandbox (`crates/flows-sandbox`) | `wave-2.1/wasmi-sandbox` | `e7b367d` | `claude-io` and `claude-mw`, PASS WITH NOTES (0 Blocker, 0 High on first pass; M1 `$secretRef` and M2 `Semaphore` folded into Wave 2.4) | `e7b367d` plus Wave 2.4 fixes | `claude-io` and `claude-mw`, PASS WITH NOTES | `11e46b3` |
| 2.2 Bounded agent worker (`packages/agent-worker`) | `wave-2.2/agent-worker` | `1ab565b` | `claude-io` Part A NEEDS REMEDIATION (H1 single-use warrant, H2 `schemaHash` pin); `claude-mw` Part B PASS WITH NOTES | `4acc9d4` | `claude-io`, PASS WITH NOTES (0 Blocker, 0 High) | `0f54812` |
| 2.3 Isolated CLI runner (`crates/flows-runner-archd`) | `wave-2.3/cli-runner-archd` | `b6b09a5` | `claude-io` Part A and `claude-mw` Part B NEEDS REMEDIATION (seccomp, process group, noisy pipe, `Sealed` journal, torn line, and encoded scrubber) | `4801646` | `claude-mw`, PASS WITH NOTES (0 Blocker, 0 High) | `9173cc2` |
| 2.4-Rust Wiring, limits, and live Phase 2 end-to-end | `wave-2.4/worker-wiring-hardening` | `a6d0c5b` | `claude-mw` Part B PASS WITH NOTES; `claude-io` Part A found 0 Blocker, 0 High, and 6 Mediums | `3d7d8e8` | `claude-io`, PASS WITH NOTES (0 Blocker, 0 High) | `908fec3` |
| 2.4-TypeScript Action Ledger v0.2 webhooks, rate limits, and polish | `wave-2.4/ledger-webhook-hardening` | `ef63a24` | `claude-io`, NEEDS REMEDIATION (H1 two-phase `pending` and `signalled` deduplication, M1 through M3 rate buckets and server wiring, H-NEW `waiting_approval` status) | `f15e969` | `claude-io`, PASS WITH NOTES (0 Blocker, 0 High) | `cd4daf9` |

Unified lockfile and verification commits on `main`:

- Commits `2aab5ba` and `da973e1` unified workspace `Cargo.lock` across all six crates (`flows-kernel`, `flows-data`, `flows-http`, `flows-sandbox`, `flows-runner-archd`, and `flows-worker`).
- Commit `d290f7c` added `scripts/verify-phase2.sh`.

## 2. Post-merge `main` verification results (`d290f7c`)

Running `bash scripts/verify-phase2.sh` on macOS arm64 with `rustc` 1.95.0, Temporal CLI 1.10.1 (Server 1.32.2), `postgres:18-alpine`, Node 26.8.2, and `pnpm` 11.6.0 produced the results below.

| Gate | Command or suite | Result | Counts and key proofs |
|---|---|---|---|
| Build and lint | `pnpm -r build && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && pnpm -r typecheck` | PASS (0) | 0 format diffs, 0 Clippy warnings, and 0 TypeScript errors across 6 Rust crates and 8 pnpm packages. |
| Open-source license audit | `cargo metadata --format-version 1` SPDX audit | PASS (0) | 404 Rust crates audited with 0 AGPL, GPL-only, SUL, private, or unlicensed dependencies. |
| `flows-kernel` (Rust) | `cargo test -p flows-kernel` | PASS (0) | 82 of 82 passed. |
| `flows-data` (Rust) | `cargo test -p flows-data` | PASS (0) | 38 of 38 passed. |
| `flows-http` (Rust) | `cargo test -p flows-http` | PASS (0) | 26 of 26 passed. |
| `flows-sandbox` (Rust, `#![forbid(unsafe_code)]`) | `cargo test -p flows-sandbox` | PASS (0) | 25 of 25 passed covering infinite loop `OutOfFuel`, wall-clock deadline timeout, `StoreLimits` memory exhaustion, WASI and host import rejection, stack overflow, `$secretRef` output refusal, `Semaphore` concurrency cap, and 32-way concurrent isolation. |
| `flows-runner-archd` (Rust) | `cargo test -p flows-runner-archd` | PASS (0) | 39 of 39 passed (5 library, 34 integration, plus 1 subprocess helper fixture) covering fail-closed `RequireLinuxSandbox` on macOS, high-risk warrant with `cli_payload_sha256` binding, binary SHA-256 allowlist, `env_clear()`, encoded credential scrubbing, `killpg` descendant cleanup, `Sealed` journal, and torn-tail recovery. |
| `flows-worker` unit and Ledger | `cargo test -p flows-worker --lib --bins --test ledger_conformance` | PASS (0) | 116 of 116 passed (111 library, 1 binary, and 4 Action Ledger conformance tests covering 17 test cases). |
| `@archwayai/flows-kernel-wasm` | `node packages/kernel-wasm/scripts/build.mjs && node --test` | PASS (0) | 42 of 42 passed. |
| `@archwayai/flows-extensions` | `pnpm --filter @archwayai/flows-extensions test` | PASS (0) | 22 of 22 passed. |
| `@archwayai/flows-agent-worker` | `pnpm --filter @archwayai/flows-agent-worker test` | PASS (0) | 22 of 22 passed covering zero LangChain or LangGraph dependencies, `allowedTools` and read-only default, NFKC and `\p{Cf}` anti-self-approval, single-use warrant and `schemaHash` pinning, `outputSchema`, Langfuse-compatible OpenTelemetry GenAI `SPAN_KIND_CLIENT` traces, and the signed HTTP server with replay cache. |
| `@archwayai/flows-config` | `pnpm --filter @archwayai/flows-config test` | PASS (0) | 20 of 20 passed. |
| `@archwayai/flows-db` | Postgres `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | PASS (0) | 5 of 5 passed covering `FORCE ROW LEVEL SECURITY`. |
| `@archwayai/flows-api` | Postgres `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | PASS (0) | 20 of 20 passed covering the Action Ledger `v0.2` signed webhook receiver with two-phase `pending` and `signalled` 60-second lease and 24-hour deduplication, `waiting_approval` lookup, and route-class `TenantRateLimiter`. |
| `@archwayai/flows-cli` | `pnpm --filter @archwayai/flows-cli test` | PASS (0) | 9 of 9 passed. |
| Estate starter dry-runs | `archway-flows test <flow> --dry-run` (all 3 estate flows) | PASS (0) | 3 of 3 passed with `executedExternalWrites=0`. |
| Phase 2 API soak script | `node scripts/soak-phase2.mjs` | PASS (0) | `org_noisy` had 64 accepted and 36 throttled (`429`), `org_quiet` had 10 of 10 accepted with 0 throttled, and Action Ledger webhook dispatch p99 was 8.95 ms. |
| Live Temporal Phase 0 and Phase 1 | `phase0_e2e`, `wave1_1_control_flow`, and `wave1_3_worker` | PASS (0) | 4 of 4 passed covering 74 offline-verified receipts, 1,000-item `for_each` in 185 parent history events, 1 MiB+ `$blobRef`, SSRF redirect refusal, consent withdrawal, schedules, and safe replay. |
| Live Temporal Phase 2 end-to-end | `cargo test -p flows-worker --test wave2_4_phase2_e2e` | PASS (0) | 3 of 3 passed covering live `code` WebAssembly and `OutOfFuel` routing, signed `agent` HTTP to Action Ledger approval to governed write, isolated `cli` on `flows-runner-org-demo` with high-risk warrant, receipt, and `[Started, Succeeded, Sealed]` journal, Action Ledger `v0.2` Signal wakeup in 240.7 ms, 20-run multi-tenant burst fairness (`org_noisy` peak 2, `org_quiet` last 176.9 ms versus `org_noisy` 1.19 s), and `WorkflowReplayer` determinism. |

All 473 automated tests (333 Rust and 140 TypeScript and WebAssembly), 3 CLI estate starter dry-runs, and 1 burst-fairness soak script passed with 0 failures, 0 stray Temporal processes, and 0 stray Flows Docker containers.

## 3. Phase 2 exit gates and scope notes

- [x] **Multi-tenant `code` sandbox (`wasmi`).** Infinite loops (`OutOfFuel`), wall-clock timeouts, memory exhaustion (`StoreLimits`), WASI and host imports, stack overflows, prototype keys, and `$secretRef` outputs fail closed within resource budgets under `#![forbid(unsafe_code)]`.
- [x] **Bounded `agent` worker (`flows-agent`).** The worker ships with zero LangChain or LangGraph dependencies. It enforces `allowedTools`, read-only defaults, NFKC, `\p{Cf}`, and URL-normalized anti-self-approval, `maxSteps`, token, and time caps, `outputSchema`, single-use `schemaHash`-pinned warrants, and Langfuse-compatible OpenTelemetry GenAI traces.
- [x] **Isolated CLI runner (`flows-runner-<org>`).** CLI steps run on separate per-organization Temporal task queues with a mandatory Action Ledger high-risk warrant, `cli_payload_sha256` binding, binary SHA-256 allowlist, `env_clear()`, encoded credential scrubbing, process-group `killpg`, crash-safe `Sealed` journal, and fail-closed `RequireLinuxSandbox`.
- [x] **Hardening and sub-second governance.** Per-tenant concurrency keys, per-connector token-bucket rate limits, and route-class API rate limits handle burst traffic without cross-tenant starvation. Action Ledger `v0.2` outbound webhooks trigger Temporal Signal wakeup in 240.7 ms end-to-end and 8.95 ms API dispatch p99.
- **Verification notes.** Compilation against `libc-0.2.192`, BPF unit evaluation, and macOS fail-closed tests (`RequireLinuxSandbox` returning `CLI_ISOLATION_UNAVAILABLE`) verified `crates/flows-runner-archd/src/sandbox/linux.rs` without a Linux kernel. Running `flows-runner-archd --check-isolation` on a namespace and Landlock-capable Linux host (Landlock ABI 1 through 6, `unshare`, and seccomp-bpf) remains the final gate before enabling `cli` nodes in production. Production organizations with IDs containing uppercase letters or `_` characters, such as Clerk IDs, require an entry in `org_runner_queues` before enabling CLI execution.
