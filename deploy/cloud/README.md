# Cloud Deployment Templates for Archway Flows

Production-honest deployment templates for running Archway Flows on managed container platforms alongside Postgres 18 and Temporal.

> Status: Developer preview. Validate workflows with `archway-flows test <file> --dry-run --strict` and rehearse migrations on a staging Postgres 18 instance before enabling live merchant writes.

## Platform Comparison

| Platform | Template | Image Source | Postgres 18 | Temporal | Private Sidecar Network | Blob Persistence | Best Fit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Self-Host Docker** | [`../../compose.ghcr.yml`](../../compose.ghcr.yml) / [`../single-host/up.sh`](../single-host/up.sh) | Prebuilt GHCR (auto-fallback to local build) | Included (`postgres:18-alpine`) | Included dev server (swap for Temporal Cloud in prod) | Docker Compose bridge (`127.0.0.1` loopback) | Named volume (`quickstart-blobs`) | Fastest local evaluation, single-VPS self-hosting |
| **Fly.io** | [`fly.toml`](fly.toml) | `ghcr.io/archway-ai/flows-*:latest` (or root `Dockerfile`) | Managed Postgres 18 / Neon | Temporal Cloud or Fly private app | Fly 6PN (`*.internal`) | Fly Volume (`/var/lib/archway-flows/blobs`) | Low-latency multi-region API + isolated private workers |
| **Render** | [`render.yaml`](render.yaml) | `ghcr.io/archway-ai/flows-*:latest` | Blueprint `postgresMajorVersion: "18"` | Temporal Cloud or Render private service | Render Private Services (`type: pserv`) | Render Disk (`flows-blobs`) | Full-stack single-blueprint deploy (API + Studio + Worker + MCP) |
| **Railway** | [`railway.json`](railway.json) | `deploy/Dockerfile.api` or GHCR images | Railway Postgres 18 plugin | Temporal Cloud or Railway private service | Railway private networking (`*.railway.internal`) | Railway Volume | Rapid staging environments and monorepo auto-deploys |
| **DigitalOcean App Platform** | [`digitalocean-app.yaml`](digitalocean-app.yaml) | `ghcr.io/archway-ai/flows-*:latest` | Managed Postgres 18 | Temporal Cloud or DO private component | `internal_ports` (no public ingress) | External DB/object storage recommended for multi-replica | Managed teams using `doctl` and native `do-connecting-ip` headers |

## Service Topology, Ports, and Health Checks

Every template targets the exact container ports and health endpoints defined in the root [`Dockerfile`](../../Dockerfile):

| Service | GHCR Image | Container Port | Exposure | Health Endpoint | Role |
| --- | --- | ---: | --- | --- | --- |
| `flows-api` | `ghcr.io/archway-ai/flows-api:latest` | `4101` (via `PORT=4101`; default `3000`) | Public HTTPS | `GET /readyz` (readiness, checks PG) & `GET /healthz` (liveness) | Control-plane REST API, webhooks, agent MCP endpoints |
| `flows-studio` | `ghcr.io/archway-ai/flows-studio:latest` | `4102` (fixed by `next start -p 4102`) | Public HTTPS (auth required) | `GET /api/health` | Next.js flow editor, runs debugger, hosted forms/chat |
| `commerce-mcp` | `ghcr.io/archway-ai/flows-commerce-mcp:latest` | `4105` (via `PORT=4105`) | **Private internal only** | `GET /healthz` (alias `GET /health`) | 88-tool MCP sidecar across 25 built-in commerce providers (26 Shopify Admin `2026-10` tools) |
| `flows-worker` | `ghcr.io/archway-ai/flows-worker:latest` | `7234` (bridge bind) | **Private internal only** | `GET /healthz` | Rust Temporal worker + internal HTTP start/signal bridge |
| `agent-worker` *(optional)* | `ghcr.io/archway-ai/flows-agent-worker:latest` | `4106` | **Private internal only** | `GET /healthz` | Optional LLM agent step executor |

## Agent-First Discovery and MCP Endpoints

Once `flows-api` is reachable over HTTPS, AI agents and MCP clients can discover and invoke published workflows directly:

- `GET /.well-known/agent-card.json` (alias `/.well-known/agent.json`) — A2A/MCP hybrid capability card
- `GET /llms.txt` — concise machine-readable API guide for LLM coding and ops agents
- `GET /v1/openapi.json` — OpenAPI specification
- `POST /v1/mcp`, `POST /v1/mcp/control-plane`, `POST /v1/mcp/agent` — Streamable HTTP MCP endpoints (Bearer auth)
- Private `commerce-mcp` sidecar: `POST /api/mcp` and `POST /api/credentials/resolve` (internal service-to-service only)

## Standalone Mode vs Paired Archway Estate

| Capability | Standalone Mode (Default in Templates) | Paired Archway Estate Mode |
| --- | --- | --- |
| **Approvals** | Built-in HMAC-signed standalone approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`); external Action Ledger is optional | External Action Ledger (`ACTION_LEDGER_URL` + `ACTION_LEDGER_API_KEY`) for organization-wide warrants and audit |
| **Connectors & Credentials** | Bundled private `commerce-mcp` sidecar (`ARCHWAY_CONNECT_URL=http://commerce-mcp:4105/api/mcp`) with optional AES-256-GCM sealed vault (`COMMERCE_MCP_CREDENTIALS_FILE` + `COMMERCE_MCP_MASTER_KEY`) | Archway Connect (`mcp-server`) by updating `ARCHWAY_CONNECT_URL` and `ARCHWAY_CONNECT_TOKEN` |
| **Operator Auth** | Static bearer token (`ARCHWAY_FLOWS_TOKEN` + `ARCHWAY_FLOWS_ORG_ID`) behind private network or reverse-proxy auth | Archway Console OAuth 2.1 PKCE (`ARCHWAY_CONSOLE_ISSUER`, `ARCHWAY_CONSOLE_JWKS_URL`, `ARCHWAY_CONSOLE_RESOURCE_URI`, `ARCHWAY_CONSOLE_CLIENT_ID`, `ARCHWAY_CONSOLE_COOKIE_KEYS`) |

## Multi-Service Railway Setup

`deploy/cloud/railway.json` configures the `flows-api` service build and `/readyz` health check. For a complete Railway project:

1. Create a Railway project with a **Postgres 18** service.
2. Add four container services using prebuilt GHCR images (`ghcr.io/archway-ai/flows-api:latest`, `ghcr.io/archway-ai/flows-studio:latest`, `ghcr.io/archway-ai/flows-worker:latest`, `ghcr.io/archway-ai/flows-commerce-mcp:latest`) or the per-service Dockerfiles (`deploy/Dockerfile.api`, `deploy/Dockerfile.studio`, `deploy/Dockerfile.worker`).
3. Expose public domains **only** on `flows-api` (`PORT=4101`, health `/readyz`) and `flows-studio` (`PORT=4102`, health `/api/health`).
4. Keep `commerce-mcp` (`PORT=4105`) and `flows-worker` (`ARCHWAY_FLOWS_BRIDGE_BIND=0.0.0.0:7234`) private on `*.railway.internal`.

## Security Checklist Before Going Live

1. **Non-privileged Postgres 18 runtime role:** Apply `sql/migrations.json` and `sql/setup-app-role.sql` using your admin connection, then point `flows-api`'s `DATABASE_URL` exclusively at `flows_app` (`NOSUPERUSER NOBYPASSRLS`). `flows-api` refuses to start if connected as a superuser or `BYPASSRLS` role.
2. **Strict credential ownership boundary:** Never store third-party OAuth tokens or provider API keys in Flows Postgres or flow definitions. Keep them exclusively in the private `commerce-mcp` sidecar (or Archway Connect / Console).
3. **Private internal services:** Never attach a public URL or load balancer to `commerce-mcp` (`4105`), `flows-worker` (`7234`), or `agent-worker` (`4106`).
4. **Public Studio hardening:** On internet-facing deployments, set `ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY=0`, configure `ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS` to your exact public hostname, share a dedicated >=32-byte `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` between Studio and API, and enable Archway Console OAuth (`ARCHWAY_CONSOLE_*`) or reverse-proxy auth.
5. **Trusted client IP source:** Set `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=do-connecting-ip` on DigitalOcean App Platform, `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=cf-connecting-ip` when origin access is locked strictly to Cloudflare, or `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS=1` behind a single trusted platform proxy (Fly.io, Render, Railway).
6. **Per-flow signed webhooks:** Bind each webhook trigger to a dedicated secret reference with `archway-flows mint-token <slug> --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_<PROVIDER>`.
7. **Durable Temporal backend:** Point `TEMPORAL_ADDRESS` at Temporal Cloud or a clustered self-hosted Temporal server rather than an embedded SQLite dev server.
