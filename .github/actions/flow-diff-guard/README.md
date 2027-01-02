# Archway Flows Diff Guard Action

Reusable GitHub Action that computes semantic diffs across changed `*.flow.json` definitions and `archway.flows.config.json` deployment envelopes (`archway.flows.config.v1`) in a pull request, writes a Markdown governance summary to `$GITHUB_STEP_SUMMARY`, optionally updates a sticky PR comment, and blocks merges (exit code `2`) when unreviewed commerce governance risk flags appear.

## What It Detects

Powered by `@archwayai/flows-config` (`diffFlowDocuments`), the guard inspects both standalone flow files and every flow and schedule inside `archway.flows.config.v1` envelopes. It ignores cosmetic JSON key ordering, node/edge/flow array reordering, derived `content_sha256` layout churn, and canvas `ui`/`position` coordinate noise while flagging:

- `new_external_write` — newly added write tools, non-GET HTTP mutations, or `blob_put` actions
- `external_write_activated` — a write node promoted from `draft`, `dry_run`, or `shadow` to `live` or `manual`, an unreachable write wired onto an executable path, or a `draft`/disabled flow published/activated in a config envelope
- `external_write_modified` — material payload, target tool, HTTP method/URL, or agent `allowedTools` expansion on a live write
- `removed_approval_gate` — removed `approval` node, `runMode: "manual"`, `requireApproval`, `warrantRef`, or `warrants` binding
- `approval_gate_modified` — modified approval binding on a live `approval` node (top-level `ledgerAction`, `target`, `expiresInSec`, `risk`, `subject`, `amountCents`, `currency`, `approvers` / `requiredApprovals`, governed tool / `governedArgs`, or approval `input` payload changes, including relocating top-level fields into `input`)
- `tool_schema_pin_changed` — changed, added, or removed `schemaHash` / `governedSchemaHash` pins
- `error_handling_weakened` — weakened `onError` strategy (`fail` -> `route`/`continue`) or removed/disabled retries
- `trigger_changed` — semantic trigger changes across top-level flows, embedded subflows, and `archway.flows.config.v1` schedules
- `code_node_modified` — added or modified `code` execution nodes
- `subflow_changed` — changed external subflow slug/version or embedded/external conversion
- `connector_changed` — changed `tenant.connectProfileSlug`

## Minimal Consumer Usage

No pre-installed `pnpm` or local `@archwayai/flows-config` build is required in your repository. The composite action sets up Node.js and bootstraps its own `@archwayai/flows-config` build automatically when not already installed.

```yaml
name: Flow Governance Guard

on:
  pull_request:
    paths:
      - '**/*.flow.json'
      - '**/archway.flows.config.json'

permissions:
  contents: read
  pull-requests: write # only needed when comment-pr: 'true'

jobs:
  flow-diff-guard:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - id: guard
        uses: Archway-AI/archway-flows/.github/actions/flow-diff-guard@main
        with:
          fail-on-risk: 'true'
          comment-pr: 'true'
```

## PR Diff Semantics and Sticky Comments

- **`merge-base` default (`diff-mode: 'merge-base'`)**: computes `git merge-base <base-ref> <head-ref>` and diffs `<merge-base>..<head-ref>`, so unrelated commits that land on the base branch after a PR opens never appear as false-positive removed approval gates or reverted writes. Use `diff-mode: 'direct'` when comparing two explicit commits or tags directly.
- **Paginated sticky comments**: when `comment-pr: 'true'`, the action paginates PR comments (`per_page=100`, following `Link: rel="next"`) to locate and `PATCH` its existing sticky comment even on PRs with more than 100 comments.
- **Governance exit-code isolation**: PR comment API errors (such as read-only tokens on fork PRs or transient HTTP errors) log a warning to stderr without altering `$GITHUB_STEP_SUMMARY`, `$GITHUB_OUTPUT`, or the governance exit code (`2` when risk flags are present).

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `base-ref` | PR base SHA / `before` / `HEAD~1` | Baseline Git ref or commit SHA |
| `head-ref` | PR head SHA / `github.sha` / `HEAD` | Head Git ref or commit SHA |
| `diff-mode` | `'merge-base'` | `'merge-base'` (diffs `git merge-base(base-ref, head-ref)..head-ref`) or `'direct'` (diffs `base-ref..head-ref`) |
| `paths` | `'**/*.flow.json,**/archway.flows.config.json'` | Newline- or comma-separated glob patterns (`!negation` supported) |
| `fail-on-risk` | `'true'` | Exit with code `2` when one or more governance risk flags are detected |
| `include-layout` | `'false'` | Include `ui`/`position` layout changes in diff counts |
| `comment-pr` | `'false'` | Post or update a sticky PR comment (`pull-requests: write` required; failures warn without overriding exit status) |
| `node-version` | `'24'` | Node.js major version for the composite runner |
| `working-directory` | `.` | Repository directory to inspect |
| `config-package` | `''` | Optional explicit path/specifier for `@archwayai/flows-config` |

## Outputs

| Output | Description |
| --- | --- |
| `changed-count` | Number of matched flow or config files changed between effective base and head |
| `risk-count` | Total governance risk flags detected across all changed files |
| `has-risk-flags` | `'true'` when `risk-count > 0`, otherwise `'false'` |
| `summary-markdown` | Rendered Markdown governance report table |

## Exit Codes

- `0`: No governance risk flags detected (or `fail-on-risk: 'false'`).
- `2`: Governance risk gate triggered (`fail-on-risk: 'true'` and `risk-count > 0`).
- `1`: Invalid input, Git failure, or invalid flow/config JSON.
