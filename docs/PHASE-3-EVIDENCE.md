# Phase 3 Verification Evidence & Cross-Family Review Log

**Status:** COMPLETE — ALL WAVES (3.1, 3.2, 3.3, 3.4) CROSS-FAMILY REVIEWED, REMEDIATED, MERGED & VERIFIED ON `main`  
**Verified `main` SHA:** `f8a5e13`  
**Verification Script:** `bash scripts/verify-phase3.sh` (exit code `0`, duration `2m0s`)  
**Date:** 2026-12-20

---

## 1. Wave Delivery & Cross-Family Review Ledger

Every Phase 3 wave executed in an isolated git worktree under `pstack` `poteto-mode` with fresh cross-family adversarial reviews (Claude reviewing Codex implementation; logic/security and React/a11y reviewed in parallel where applicable) and exact-revision sign-off prior to merge onto `main`.

| Wave | Branch | Initial SHA | Initial Review Verdict | Remediated SHA | Sign-Off Reviewer & Verdict | Merge / Land Commit |
|---|---|---|---|---|---|---|
| **3.1 + 3.2 Flows Studio Shell, React Flow Canvas, Inspector & Run Trace (`apps/studio`)** | `wave-3.1/studio-foundation` | `ddf1974` | `claude-io` (logic/API/security) + `claude-mw` (React/a11y/CSS): `NEEDS REMEDIATION` (API segment/baseURL validation, fail-closed untrusted MCP `sideEffects`, trigger delete protection, atomic `onDelete`, 409 dialog keyboard accessibility, scoped `studio.css`) | `a0a7d49` | `claude-mw`: **PASS WITH NOTES** (0 Blocker / 0 High) | `1e8b689` |
| **3.4 Full 6-App Estate Extension Registry & 12 Validated Starter Templates (`packages/extensions`, `examples/templates`)** | `wave-3.4/estate-extensions-templates` | `ac60a0c` | `claude-io`: `NEEDS REMEDIATION` (H1 missing `commerce.inventory_low` trigger, H2 per-review PII-free `reviews.get_review` guard, H3 real `subscriptions.apply_retention_offer` action bound to approval + `discount_cents`, M2/M4/L3–L5 schema bounds & deep freeze) | `88be167` | `claude-io`: **PASS WITH NOTES** (0 Blocker / 0 High) | `0b109d0` |
| **3.3 12-Template Gallery, Expression Autocomplete, Inline `pinData`, Live `dry_run` Drawer & GitOps Diff (`apps/studio`)** | `wave-3.3/studio-expressions-dryrun-gitops` | `8184552` | `claude-io` (logic/security) + `claude-mw` (UI/a11y): **PASS WITH NOTES** with 3 Highs (Turbopack `@archwayai/flows-extensions` alias, `ExpressionEditor` Enter auto-insert when unselected, `GitOpsPanel` skipping deletes silently) + Mediums (`setPinData` secret-scan & draft sync, `useTemplate` hook naming, rollback confirmation, dry-run badge/staleness, ARIA combobox) | `eeb2536` | `claude-io`: **PASS WITH NOTES** (0 Blocker / 0 High / 0 Medium) | `31dd4a0` |

Verification & alignment commits on `main`:
- `a4b2cd9`: Added reusable `scripts/verify-phase3.sh` (full Phase 0–3 suite + Rust & npm license audit + 12-template CLI dry-runs + live Next.js 16 SSR smoke test + optional Hallmark static audit).
- `f8a5e13`: Updated `apps/api/test/` extension catalog expectations from 3 Phase 1 manifests to all 6 estate manifests (`campaigns`, `commerce`, `convert`, `helpdesk`, `reviews`, `subscriptions`).

---

## 2. Post-Merge `main` Verification Results (`f8a5e13`)

Executed `bash scripts/verify-phase3.sh` on macOS arm64 (`rustc 1.95.0`, `temporal 1.10.1` / Server `1.32.2`, `postgres:18-alpine`, `node 26.8.2`, `pnpm 11.6.0`, `next 16.4.6`, `react 19.3.0`, `@xyflow/react ^13.1.0`, `@archwayai/ui 0.11.1`):

| Gate | Command / Suite | Result | Counts / Key Proofs |
|---|---|---|---|
| **Build & Lint** | `pnpm -r build && cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && pnpm -r typecheck` | **PASS (0)** | 0 format diffs, 0 Clippy warnings, 0 TypeScript errors across 6 Rust crates + 9 workspace packages (including `apps/studio` Next.js 16 production build: 6 routes compiled cleanly) |
| **OSS License Audit (Rust + npm)** | `cargo metadata --format-version 1` + `node_modules/.pnpm` SPDX audit | **PASS (0)** | **404 Rust crates + 199 npm packages (603 total dependencies)** audited; **0 AGPL, 0 GPL-only, 0 SUL, 0 SSPL, 0 BSL-1.1, 0 private deps** (1 noted Next.js optional dynamic shared library `@img/sharp-libvips-*` under LGPL-3.0-or-later, unused by Studio) |
| **Rust Core Crates (6 crates)** | `cargo test --workspace --exclude flows-worker` + `flows-worker` unit/bin/ledger | **PASS (0)** | **326/326** (`flows-kernel` 82, `flows-data` 38, `flows-http` 26, `flows-sandbox` 25, `flows-runner-archd` 39 + 1 subprocess helper, `flows-worker` 116) |
| **`@archwayai/flows-kernel-wasm`** | `node packages/kernel-wasm/scripts/build.mjs && node --test` | **PASS (0)** | **42/42** (Rust ↔ WASM ↔ TS canonical JSON, `connect-tool-digest/v1`, validator parity) |
| **`@archwayai/flows-extensions`** | `pnpm --filter @archwayai/flows-extensions test` | **PASS (0)** | **49/49** — all **6 estate manifests** (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `helpdesk`) with 0 cross-app collisions, **12 byte-identical starter templates** (`examples/templates/*.flow.json` ↔ packaged browser-safe JSON), 32/32 exact Rust `connect-tool-digest/v1` schema hashes, Reviews 16 CFR 465.7 PII-free & FTC enum checks, `follows_approval` target/amount binding |
| **`@archwayai/flows-studio`** | `pnpm --filter @archwayai/flows-studio test` (Vitest) | **PASS (0)** | **46/46** — lossless `flowToReactFlow` ↔ `reactFlowToFlow` round-trip across all **12 starter templates** + Phase 0/1 examples, **visual edit → `exportFlowsConfig` → import → graph round-trip byte-identical `content_sha256`**, deterministic DAG auto-layout, 50-snapshot undo/redo, cycle-safe strict-ancestor `computeUpstreamPaths` across all 6 estate manifests + untyped JSON tree picker, expression validation, `pinData` secret-scan & zero-write dry-run, version history & rollback, same-origin API client security & `409 REPLAY_NON_IDEMPOTENT_REFUSED` handling, malformed manifest warning resilience |
| **`@archwayai/flows-agent-worker`** | `pnpm --filter @archwayai/flows-agent-worker test` | **PASS (0)** | **22/22** |
| **`@archwayai/flows-config`** | `pnpm --filter @archwayai/flows-config test` | **PASS (0)** | **20/20** |
| **`@archwayai/flows-api`** | Real `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | **PASS (0)** | **20/20** (`FORCE ROW LEVEL SECURITY`, Action Ledger `v0.2` signed webhooks, route-class rate limiting, all 6 estate manifests exposed via `GET /v1/extensions`) |
| **`@archwayai/flows-cli`** | `pnpm --filter @archwayai/flows-cli test` | **PASS (0)** | **9/9** |
| **`@archwayai/flows-db`** | Real `postgres:18-alpine` (`FLOWS_REQUIRE_PG=1`) | **PASS (0)** | **5/5** (`FORCE ROW LEVEL SECURITY`) |
| **CLI Dry-Run (All Estate Flows & 12 Templates)** | `archway-flows test <flow> --dry-run` (15 flows total) | **PASS (0)** | **15/15** (`3` Phase 1 extension flows + **all `12` Phase 3 starter templates**, every run asserting `ok: true`, `dryRun: true`, `executedExternalWrites: 0`) |
| **Phase 2 API Soak Harness** | `node scripts/soak-phase2.mjs` | **PASS (0)** | `org_noisy` 64 accepted / 36 throttled (`429`); `org_quiet` **10/10 accepted (0 throttled)**; Action Ledger webhook dispatch p99 **`7.58ms`** |
| **Live Studio SSR Smoke Test** | `next start` on loopback + live HTTP checks | **PASS (0)** | **5/5** HTTP `200`: `/api/health` (`{"ok":true,"app":"archway-flows-studio"}`), `/`, `/runs`, `/extensions`, `/flows/commerce-high-value-order-hold` |
| **Hallmark Static UI Audit** | `sloplint.mjs apps/studio/src --scope app` | **PASS (0)** | **`0 FAIL, 0 REFLEX, 0 WARN` across 22 files** |
| **Live Temporal E2E (Phases 0–2)** | `phase0_e2e`, `wave1_1_control_flow`, `wave1_3_worker`, `wave2_4_phase2_e2e` | **PASS (0)** | **7/7** — 74 receipts offline-verified, 1,000-item `for_each` in 185 parent history events, >1 MiB `$blobRef`, SSRF redirect refusal, consent withdrawal, safe replay, `wasmi` `OutOfFuel`, signed `agent` HTTP, isolated `cli` on `flows-runner-org-demo`, **Action Ledger `v0.2` Signal wakeup in `245.3ms`**, 20-run burst fairness (`org_noisy` peak `2`, `org_quiet` last `171.5ms` vs `org_noisy` `1.13s`) |

**Total Verified:** **546 automated tests** (333 Rust + 213 TS/WASM/Studio) + **15 CLI dry-runs** + **5 live SSR route probes** + **1 burst/fairness soak harness** + **Hallmark static audit (`0 FAIL / 0 WARN`)** — **0 failures, 0 stray Temporal processes, 0 stray ephemeral Flows containers**.

---

## 3. Phase 3 Exit Gates Confirmed & Honest Verification Notes

- [x] **Standalone & Console-mountable Flows Studio (`apps/studio`):** Ships standalone Next.js 16 app (`/`, `/flows/[slug]`, `/runs`, `/extensions`, `/api/health`) and exports `FlowsStudioWorkspace`, `CONSOLE_APP_MANIFEST`, and scoped `./studio.css` (built on `@archwayai/ui` + `@xyflow/react` MIT) so `archway-console` can embed it directly under `/flows` with URL-synced state (`?tab=`, `?mode=`, `?run=`, `?node=`).
- [x] **Lossless visual canvas & GitOps parity:** `flowToReactFlow` ↔ `reactFlowToFlow` preserves all unknown extension properties, sticky notes, coordinates, and canonical bytes; **`visual edit → exportFlowsConfig → import → graph round-trip`** yields byte-identical `content_sha256` across all 12 starter templates.
- [x] **Structured `$expr` autocomplete & inline `pinData`:** Cycle-safe strict-ancestor resolver surfaces Shopify-Flow-style typed paths across all 6 estate manifests plus JSON tree paths from `pinData` / latest run outputs for untyped 3rd-party MCP tools; `pinData` fails closed on raw secrets before save in both standalone and connected API modes.
- [x] **Live `dry_run` trace & safe run replay:** Progressive canvas step highlighting (honoring `prefers-reduced-motion`) with explicit `0 external writes executed` badge, `usedPinData` / `skippedWrite` tags, `webhookResponse` inspection, Action Ledger Cockpit deep links, and keyboard-accessible `409 REPLAY_NON_IDEMPOTENT_REFUSED` policy override confirmation.
- [x] **Full 6-App Estate Coverage & 12 Validated Templates:** `commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, and `helpdesk` registered cleanly with 0 collisions, 12 starter templates browsable & cloneable directly from Studio's Flows Directory.
- **Honest Verification Tail:**
  - **Hallmark UI Audit Tier:** Static tier (`sloplint.mjs apps/studio/src --scope app`: `0 FAIL, 0 REFLEX, 0 WARN`) plus live Next.js 16 SSR HTTP 200 smoke checks across all 5 routes; automated `--render` screenshot/contrast checks require `puppeteer-core` which is not installed in this environment. Interactive template cloning, dry-run trace, and GitOps controls were additionally exercised via headless `agent-browser` during Wave 3.3 development.
  - **Connected API Mode Notes:** `apps/api` currently stores flow versions on `POST /v1/flows/:slug/versions` and accepts `flow_version_id` on `POST /v1/flows/:slug/publish`, but does not yet expose a `GET /v1/flows/:slug/versions` listing route or `DELETE /v1/flows/:slug/pin-data/:nodeId` clear route; Studio cleanly detects this and scopes version history listing and null-pin clearing to standalone mode while refusing destructive GitOps deletes in-browser (directing operators to `archway-flows apply --prune`).
  - **Linux CLI Isolation Gate (from Phase 2):** Live Linux kernel execution of `flows-runner-archd --check-isolation` (`unshare` namespaces + Landlock ABI 1–6 + seccomp-bpf) remains to be executed on a Linux host before enabling `cli` nodes in production.
