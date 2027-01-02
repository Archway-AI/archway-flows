# Archway Flows Diff Guard Action

Reusable GitHub Action that computes semantic diffs across changed `*.flow.json` definitions in a pull request, writes a Markdown governance summary to `$GITHUB_STEP_SUMMARY`, optionally updates a sticky PR comment, and blocks merges (exit code `2`) when unreviewed commerce governance risk flags appear.

## What It Detects

Powered by `@archwayai/flows-config` (`diffFlowDefinitions`), the guard ignores cosmetic JSON key ordering, node/edge array reordering, and canvas `ui`/`position` coordinate noise while flagging:

- `new_external_write` — newly added write tools, non-GET HTTP mutations, or `blob_put` actions
- `external_write_activated` — a write node promoted from `draft`, `dry_run`, or `shadow` to `live` or `manual`
- `external_write_modified` — material payload, target tool, HTTP method/URL, or agent `allowedTools` expansion on a live write
- `removed_approval_gate` — removed `approval` node, `runMode: "manual"`, `requireApproval`, `warrantRef`, or `warrants` binding
- `tool_schema_pin_changed` — changed, added, or removed `schemaHash` / `governedSchemaHash` pins
- `error_handling_weakened` — weakened `onError` strategy (`fail` -> `route`/`continue`) or removed/disabled retries
- `trigger_changed` — semantic trigger changes across top-level or embedded subflows
- `code_node_modified` — added or modified `code` execution nodes
- `subflow_changed` — changed external subflow slug/version or embedded/external conversion
- `connector_changed` — changed `tenant.connectProfileSlug`

## Usage

```yaml
name: Flow Governance Guard

on:
  pull_request:
    paths:
      - '**/*.flow.json'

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
          base-ref: ${{ github.event.pull_request.base.sha }}
          head-ref: ${{ github.event.pull_request.head.sha }}
          paths: '**/*.flow.json'
          fail-on-risk: 'true'
          comment-pr: 'true'
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `base-ref` | PR base SHA / `before` / `HEAD~1` | Baseline Git ref or commit SHA |
| `head-ref` | PR head SHA / `github.sha` / `HEAD` | Head Git ref or commit SHA |
| `paths` | `**/*.flow.json` | Newline- or comma-separated glob patterns (`!negation` supported) |
| `fail-on-risk` | `'true'` | Exit with code `2` when one or more governance risk flags are detected |
| `include-layout` | `'false'` | Include `ui`/`position` layout changes in diff counts |
| `comment-pr` | `'false'` | Post or update a sticky PR comment (`pull-requests: write` required) |
| `node-version` | `'24'` | Node.js major version for the composite runner |
| `working-directory` | `.` | Repository directory to inspect |
| `config-package` | `''` | Optional explicit path/specifier for `@archwayai/flows-config` |

## Outputs

| Output | Description |
| --- | --- |
| `changed-count` | Number of matched flow files changed between `base-ref` and `head-ref` |
| `risk-count` | Total governance risk flags detected across all changed flow files |
| `has-risk-flags` | `'true'` when `risk-count > 0`, otherwise `'false'` |
| `summary-markdown` | Rendered Markdown governance report table |

## Exit Codes

- `0`: No governance risk flags detected (or `fail-on-risk: 'false'`).
- `2`: Governance risk gate triggered (`fail-on-risk: 'true'` and `risk-count > 0`).
- `1`: Invalid input, Git failure, or invalid flow JSON.
