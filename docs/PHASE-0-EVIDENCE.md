# Phase 0 Evidence & Decision Log (`archway-flows`)

**Date:** 2026-12-20  
**Methodology:** `pstack 0.15.46` (`poteto-mode`) + Keystone `agent-engineering-operating-standard.md` (High Output Management: isolated worktrees, cross-family adversarial review on exact SHAs, red-to-green regression fixes, post-merge `main` verification).

---

## Wave Summary & Verdicts

| Wave | Branch & Final Commit | Builder | Cross-Family Reviewer | Review Verdict | Verification Evidence |
|---|---|---|---|---|---|
| **Base Scaffold** | `main` @ `97ca0ec` | Coordinator | — | — | Apache-2.0, Cargo + pnpm workspaces, schemas, RFC, Action Ledger 17 vectors |
| **Wave 0.1** | `wave-0.1/temporal-rust-spike` @ `1e5c578` → `main` @ `20c54a6` + `71e01a9` | Codex (`studio-tailscale`) | `claude-io` (`0.15.46` / Opus 5.5) | **PASS WITH NOTES** (root `Cargo.toml` nested workspace fixed at `71e01a9`) | **GO verdict** on `temporalio-sdk 1.4.0` + `temporalio-client 1.4.0` (MIT). 6/6 live Temporal `1.32.2` tests, `WorkflowReplayer` check, Clippy clean, 303 crates audited (0 AGPL/GPL/SUL/private). |
| **Wave 0.2** | `wave-0.2/flows-kernel` @ `938b459` → remediated `c03b7d3` → `main` @ `99604e8` | Codex (`studio-tailscale`) | `claude-io` (full audit → `BLOCKER`; diff sign-off → **PASS WITH NOTES**) | **PASS WITH NOTES** (0 Blocker/High) | 62/62 Rust tests (default & `--no-default-features`), 0 Clippy warnings, `wasm32` build + 42/42 Node WASM parity tests (WASM trap recovery, 16 MiB cap, DAG DoS guard, secret scanner parity, Rule 5/6 fail-closed, error-port/dominator provenance, UTF-16 RFC 8785 & `connect-tool-digest/v1`). |
| **Wave 0.3** | `wave-0.3/control-plane` @ `c779d65` → `fd64be6` → `b909dd1` → `main` @ `d46889f` | Codex (local Air) | `claude-io` (full audit → `BLOCKER`; r1 → `BLOCKER`; final patch → **PASS**) | **PASS** (0 Blocker/High) | 28/28 tests passing against real Postgres 18.4 (`flows_app` `NOSUPERUSER NOBYPASSRLS` across all 9 `FORCE ROW LEVEL SECURITY` tables, pre-auth `bodyLimit` 413, lock-free two-phase ingress with retry reclaim, replay-resistant internal HMAC, `expected_revision` + `plan_hash` CAS, secret scanner precision). |
| **Wave 0.4** | `wave-0.4/flows-worker` @ `01511fd` → `b451fd1` → `cfac43e` → `main` | Codex (`studio-tailscale`) | `claude-io` (Part A) + `claude-mw` (Part B) → `BLOCKER` → r1 → final diff → **PASS** | **PASS** (0 Blocker/High) | Full `bash scripts/verify-phase0.sh` green on live Temporal `1.32.2` + Postgres 18 `FORCE RLS` + Hono API + CLI + `rmcp` Connect + Action Ledger: all 17 conformance vectors, worker restart recovery, duplicate suppression, rejection/cancellation/polling/expiry, schema drift fail-closed, fail-closed `B1` tool/schema/args warrant binding, `H1` per-org/profile Connect isolation, `H2` compensating `unknown` seal + retryable `/complete`, `H3` `warrant.token` stripped from `$expr`, required `orgId` on bridge decisions, 62+ offline-verified receipts, replay + mutated negative control, 387 crates audited (0 AGPL/GPL/SUL/private). |

---

## High-Value Defects Caught & Closed Before Merge (Why Cross-Model Review Paid Off)

1. **Wave 0.1:** Nested `[workspace]` in `crates/temporal-spike/Cargo.toml` broke root `cargo metadata --no-deps` (`RC=101`) — fixed via root `exclude = ["crates/temporal-spike"]`. Surfaced `rustls` dual-crypto `CryptoProvider`, `!Send` `worker.run()`, and bounded `non_idempotent` retries ahead of Wave 0.4.
2. **Wave 0.2:** Caught WASM trap singleton poisoning (`H1`), secret-scanner false positives blocking `klaviyo_*` and `steps.keyJson.output` (`H2`), `checkedJson` exponential shared-reference DAG DoS (`H3`), Rule 5/6 fail-open gaps (`H4`/`H5`), and `error`-port `.output` provenance (`H6`).
3. **Wave 0.3:** Caught raw secret bypasses + false positives (`B1`/`M6`), pre-auth unbounded body buffering (`H1`), silent webhook drops on concurrent subscription rotation (`H2`), internal callback replay/status rollback (`H3`), and transient `startWorkflow` retry-drop regression (`M1`).
4. **Wave 0.4:** Caught unbound warrant reuse / missing tool+schema+args binding (`B1`), single-global Connect credential lacking org/profile isolation (`H1`), unsealed governed writes on timeout/crash (`H2`), raw `war_v1` token exposure in `$expr` step outputs (`H3`), and optional `orgId` on bridge decision signals.

---

## Known Remaining Non-Local Tail (Outside Local Phase 0 Scope)

- Remote GitHub repo creation (`Archway-AI/archway-flows`), GitHub Actions CI + `cargo-deny` (`[[licenses.clarify]]` for MIT `temporalio-*` crates), and live staging wiring (Temporal Cloud TLS/API key, live Connections webhook destination, live Action Ledger Cockpit/Slack click, Doppler secrets).
