# Archway Flows Agent Pack

This directory versions declarative Archway Flows configuration (`archway.flows.config.v1`), default-deny agent permissions, and MCP server wiring for `POST /v1/mcp`.

## Operating Rules

- Treat `config.json` as the source of truth for flows and Temporal schedules.
- Never place raw API keys, webhook secrets, or OAuth tokens in flow definitions, `pinData`, or schedules. Use `{ "$secretRef": "env:..." }` or `{ "$secretRef": "custody:..." }` references.
- Pin every Archway Connect tool call to a `connect-tool-digest/v1` `schemaHash` and declare `sideEffects` (`none`, `idempotent`, or `non_idempotent`) plus an `idempotencyKey` on non-idempotent writes.
- Route high-risk writes through an `approval` node backed by Archway Action Ledger. Agents never self-approve warrants.
- Validate the config pack with `archway-flows validate config.json` and dry-run each individual flow definition (`archway-flows test <flow-file.json> --dry-run`) before every pull request.
- Preview live changes with `archway-flows plan config.json` before running `archway-flows apply config.json --live`.
