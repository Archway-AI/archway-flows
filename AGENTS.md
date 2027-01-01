# Archway Flows agent instructions

These architectural boundaries are not fully caught by static checks or unit tests:

1. **Credential ownership boundary.** Store third-party OAuth and API credentials in Archway Connect (`mcp-server`), Archway Console, or (in standalone OSS mode) the external `packages/commerce-mcp` sidecar vault and ephemeral qualification harness, never in Flows Postgres or Flow JSON.
2. **Explicit data context.** Do not add implicit `items[]` fan-out. Pass data through `trigger`, `steps.<id>.output`, `vars`, and `loop.item`.
3. **Immutable workflow replay compatibility.** Always load pinned `flow_version_id` snapshots in `FlowRun`, and gate any replay-visible change to inline execution or externalization thresholds behind a new Temporal patch ID.

## Design

[DESIGN.md](DESIGN.md) says how Flows uses the shared Archway frame, sign-in and design rules. Read it before you change a screen.
