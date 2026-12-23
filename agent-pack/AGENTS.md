# Archway Flows agent pack

This directory versions declarative Archway Flows configuration (`archway.flows.config.v1`), default-deny agent permissions, Archway Connect federation settings, an installable agent skill, and MCP server wiring for `/v1/mcp`, `/v1/mcp/control-plane`, and `/v1/mcp/agent`.

## Operating rules

- Treat `config.json` as the source of truth for GitOps flows and Temporal schedules.
- Connect autonomous agents to `POST /v1/mcp/agent` to access the 14 built-in `archway_flows_*` control plane tools alongside published `mcp_tool` flows. Use `POST /v1/mcp` when an agent should see only published `mcp_tool` flows.
- Never place raw API keys, webhook secrets, or OAuth tokens in flow definitions, `pinData`, tool arguments, or schedules. Use `{ "$secretRef": "env:..." }` or `{ "$secretRef": "custody:..." }`.
- Pin every Archway Connect tool call to a `connect-tool-digest/v1` `schemaHash` and declare `sideEffects` (`none`, `idempotent`, or `non_idempotent`) plus an `idempotencyKey` on non-idempotent writes.
- Route high-risk writes through an `approval` node backed by Archway Action Ledger. Agents never self-approve warrants.
- Validate changes with `archway-flows validate config.json` or `archway_flows_validate`, then dry-run flows with `archway-flows test <flow-file.json> --dry-run` or `archway_flows_simulate` before publishing.
- Preview GitOps changes with `archway-flows plan config.json` before running `archway-flows apply config.json --live`.
