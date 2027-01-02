# Cloud Deployment Templates for Archway Flows

Production-honest deployment templates for running Archway Flows on managed container platforms alongside Postgres 18 and Temporal.

> Status: Developer preview. Validate workflows with `archway-flows test <file> --dry-run --strict` and rehearse migrations on a staging Postgres 18 instance before enabling live merchant writes.

## Platform Comparison

| Platform | Template | Image Source | Postgres 18 | Temporal | Connect / MCP Topology (SSRF-Safe) | Blob Persistence | Best Fit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Self-Host Docker** | [`../../docker-compose.prebuilt.yml`](../../docker-compose.prebuilt.yml) / [`../single-host/up.sh`](../single-host/up.sh) | Prebuilt GHCR `edge` (pull-only auto-fallback to local `--build`) | Included (`postgres:18-alpine`) | Included dev server (swap for Temporal Cloud in prod) | Colocated loopback (`http://127.0.0.1:4105/api/mcp` with `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1`) | Shared named POSIX volume (`quickstart-blobs`, API + worker) | Fastest local evaluation, single-VPS self-hosting with shared `/v1/blobs` |
| **Fly.io** | [`fly.toml`](fly.toml) | `ghcr.io/archway-ai/flows-*:edge` (or root `Dockerfile`) | Managed Postgres 18 / Neon | Temporal Cloud or Fly private app | Authenticated HTTPS Fly app (`https://<your-commerce-mcp-app>.fly.dev/api/mcp`) OR colocated single-machine loopback (`http://127.0.0.1:4105/api/mcp`) | Per-machine worker Fly Volume (`flows_worker_blobs`) or `ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1`; API `/v1/blobs` disabled unless sharing POSIX storage | Low-latency multi-region API + isolated private workers |
| **Render** | [`render.yaml`](render.yaml) | `ghcr.io/archway-ai/flows-*:edge` | Blueprint `postgresMajorVersion: "18"` | Temporal Cloud or Render private service | Authenticated TLS `web` service (`https://<your-commerce-mcp-service>.onrender.com/api/mcp`) with Bearer `COMMERCE_MCP_TOKEN`; worker remains private `pserv` | Per-service worker Render Disk (`flows-worker-blobs`); API `/v1/blobs` disabled unless sharing POSIX storage | Full-stack single-blueprint deploy (API + Studio + Worker + MCP) |
| **Railway** | [`railway.json`](railway.json) | `deploy/Dockerfile.api` or GHCR `:edge` images | Railway Postgres 18 plugin | Temporal Cloud or Railway private service | Authenticated TLS Railway public domain (`https://<your-commerce-mcp-service>.up.railway.app/api/mcp`) with Bearer `COMMERCE_MCP_TOKEN`; worker remains private on `*.railway.internal` | Per-service worker Railway Volume (`ARCHWAY_FLOWS_BLOB_DIR`) or `ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1`; API `/v1/blobs` disabled unless sharing POSIX storage | Rapid staging environments and monorepo auto-deploys |
| **DigitalOcean App Platform** | [`digitalocean-app.yaml`](digitalocean-app.yaml) | `ghcr.io/archway-ai/flows-*:edge` | Managed Postgres 18 | Temporal Cloud or DO private component | Authenticated TLS HTTPS ingress (`https://<your-app-domain>/commerce-mcp/api/mcp`) with Bearer `COMMERCE_MCP_TOKEN`; worker stays on `internal_ports: [7234]` | Ephemeral worker memory (`ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1`); use DO Droplet + `up.sh` or shared POSIX storage for durable blobs | Managed teams using `doctl` and native `do-connecting-ip` headers |

> **Image tag channels:** All cloud manifests default to `:edge` — the 5-image multi-arch (`linux/amd64` + `linux/arm64`) `main` channel produced on every green `main` CI run. Pin `:v0.2.0+` or `:latest` once a stable 5-image release tag is cut, or `:sha-<40-hex>` for exact commit pinning (`v0.1.0` predates `flows-commerce-mcp` and `flows-agent-worker`).

## Service Topology, Ports, and Health Checks

Every template targets the exact container ports and health endpoints defined in the root [`Dockerfile`](../../Dockerfile):

| Service | GHCR Image | Container Port | Exposure | Health Endpoint | Role |
| --- | --- | ---: | --- | --- | --- |
| `flows-api` | `ghcr.io/archway-ai/flows-api:edge` | `4101` (via `PORT=4101`; default `3000`) | Public HTTPS | `GET /readyz` (readiness, checks PG) & `GET /healthz` (liveness) | Control-plane REST API, webhooks, agent MCP endpoints |
| `flows-studio` | `ghcr.io/archway-ai/flows-studio:edge` | `4102` (fixed by `next start -p 4102`) | Public HTTPS (auth required) | `GET /api/health` | Next.js flow editor, runs debugger, hosted forms/chat |
| `commerce-mcp` | `ghcr.io/archway-ai/flows-commerce-mcp:edge` | `4105` (via `PORT=4105`) | Authenticated TLS HTTPS in split-container clouds (`COMMERCE_MCP_TOKEN` Bearer auth, 401 fail-closed); loopback-only when colocated on one host/machine | `GET /healthz` (alias `GET /health`) | 88-tool MCP sidecar across 25 built-in commerce providers (26 Shopify Admin `2026-10` tools) |
| `flows-worker` | `ghcr.io/archway-ai/flows-worker:edge` | `7234` (bridge bind) | **Private internal only** | `GET /healthz` | Rust Temporal worker + internal HTTP start/signal bridge |
| `agent-worker` *(optional)* | `ghcr.io/archway-ai/flows-agent-worker:edge` | `4106` | **Private internal only** | `GET /healthz` | Optional LLM agent step executor |

## Required Runtime Configuration (Ingress, Blobs, and SSRF-Safe Connect Bindings)

1. **API connection ingress secret (`flows-api` startup requirement):** `flows-api` requires either `ARCHWAY_FLOWS_WEBHOOK_SECRET` (single-org) or `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON` (multi-org production JSON map of `{ "<slug>": { "orgId", "webhookSecret", "ledgerWebhookSecret"? } }`, each signing secret >=32 UTF-8 bytes) at startup for `/v1/ingress/connections/{slug}`. Never commit secrets in templates; provision them via platform secret stores (`generateValue: true` on Render, `type: SECRET` on DO, `fly secrets set`, or Railway Variables). Per-flow merchant webhooks are configured separately via `archway-flows mint-token <slug> --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_<PROVIDER>`.
2. **Blob storage architecture (`flows-worker` startup requirement & no split-brain local disks):** Both `flows-api` and `flows-worker` currently implement local/POSIX filesystem blob storage (`ARCHWAY_FLOWS_BLOB_DIR`), and `flows-worker` also supports an explicit ephemeral opt-in (`ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1`). Object-storage blob backends (S3/R2/Spaces) are not implemented in runtime yet. Outside `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1`, `flows-worker` **refuses to start** unless `ARCHWAY_FLOWS_BLOB_DIR` or `ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1` is set.
   - **Never attach two separate unshared per-service disks** to `flows-api` and `flows-worker`. On PaaS platforms with single-service disks (Render, Fly.io, Railway), mount a durable disk on `flows-worker` (`ARCHWAY_FLOWS_BLOB_DIR=/var/lib/archway-flows/blobs`, single worker replica) so >64 KiB worker step payloads survive restarts, and leave `ARCHWAY_FLOWS_BLOB_DIR` unset on `flows-api` so `/v1/blobs` fails closed with HTTP `503 blob_storage_not_configured` instead of accepting uploads the worker cannot read.
   - On platforms without persistent volumes (DigitalOcean App Platform), set `ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1` on `flows-worker` (ephemeral >64 KiB payloads, lost on restart).
   - When you need cross-service API↔Worker `/v1/blobs`, inbound email attachments, or multi-replica workers, deploy on a shared POSIX filesystem (single-host Docker/systemd via [`../single-host/up.sh`](../single-host/up.sh) or Kubernetes RWX PVC) mounted at the same `ARCHWAY_FLOWS_BLOB_DIR` on both `flows-api` and `flows-worker`.
3. **SSRF-safe Connect / MCP bindings (`flows-worker` + `GuardedDns`):** Outside `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1`, setting only `ARCHWAY_CONNECT_URL` + `ARCHWAY_CONNECT_TOKEN` configures credential-broker bootstrap only and leaves tool profiles unconfigured (`CONNECT_PROFILE_UNCONFIGURED`). Every split-container cloud deployment therefore declares `ARCHWAY_FLOWS_CONNECT_BINDINGS` (JSON array of `{ "orgId", "profileSlug", "url", "tokenEnv" }`) together with the referenced `ARCHWAY_CONNECT_TOKEN_*` secret (for example `ARCHWAY_CONNECT_TOKEN_DEMO` matching `COMMERCE_MCP_TOKEN`).
   - **Why `GuardedDns` requires public TLS HTTPS (or colocated loopback):** `flows-worker`'s outbound Connect client (`crates/flows-worker/src/outbound.rs`) pins DNS through `GuardedDns`, which intentionally blocks RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), cloud metadata (`169.254.169.254`), and IPv6 ULA (`fc00::/7`, including Fly 6PN `fdaa::/16`) addresses to prevent SSRF against internal cloud control planes and metadata endpoints. Never point `ARCHWAY_FLOWS_CONNECT_BINDINGS[].url` or `ARCHWAY_CONNECT_URL` at a private-network HTTP hostname (`*.internal`, `*.railway.internal`, or a single-label internal service name) — those resolve to private IPs and fail at runtime with `SsrfBlocked`.
   - **Two supported topologies:**
     1. **Split-container cloud production (all 4 cloud templates):** Expose `commerce-mcp` behind platform-managed TLS HTTPS (`https://<your-commerce-mcp-domain>/api/mcp`) with a strong `>=32-byte` random `COMMERCE_MCP_TOKEN` Bearer secret (`commerce-mcp` enforces timing-safe Bearer verification on `/api/mcp` and `/api/credentials/resolve` and fails closed with HTTP `401` on missing/invalid tokens), OR point `ARCHWAY_FLOWS_CONNECT_BINDINGS[].url` at an external HTTPS Archway Connect (`mcp-server`) deployment.
     2. **Colocated single-host / single-machine loopback:** Run `flows-worker` and `commerce-mcp` in the same network namespace (`docker-compose.prebuilt.yml` / `compose.quickstart.yml`, or a single Fly Machine) where `commerce-mcp` binds `127.0.0.1:4105` (no public ingress) and `flows-worker` calls `http://127.0.0.1:4105/api/mcp` with `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1`.

## Agent-First Discovery and MCP Endpoints

Once `flows-api` is reachable over HTTPS, AI agents and MCP clients can discover and invoke published workflows directly:

- `GET /.well-known/agent-card.json` (alias `/.well-known/agent.json`) — A2A/MCP hybrid capability card
- `GET /llms.txt` — concise machine-readable API guide for LLM coding and ops agents
- `GET /v1/openapi.json` — OpenAPI specification
- `POST /v1/mcp`, `POST /v1/mcp/control-plane`, `POST /v1/mcp/agent` — Streamable HTTP MCP endpoints (Bearer auth)
- Authenticated TLS `commerce-mcp` (or external Archway Connect): `POST /api/mcp` and `POST /api/credentials/resolve` (mandatory Bearer auth; 401 fail-closed)

## Standalone Mode vs Paired Archway Estate

| Capability | Standalone Mode (Default in Templates) | Paired Archway Estate Mode |
| --- | --- | --- |
| **Approvals** | Built-in HMAC-signed standalone approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`); external Action Ledger is optional | External Action Ledger (`ACTION_LEDGER_URL` + `ACTION_LEDGER_API_KEY`) for organization-wide warrants and audit |
| **Connectors & Credentials** | Bundled `commerce-mcp` over authenticated TLS HTTPS (split-container cloud) or colocated loopback (single-host), wired via `ARCHWAY_FLOWS_CONNECT_BINDINGS` + `ARCHWAY_CONNECT_TOKEN_DEMO` with optional AES-256-GCM sealed vault (`COMMERCE_MCP_CREDENTIALS_FILE` + `COMMERCE_MCP_MASTER_KEY`) | Archway Connect (`mcp-server`) over HTTPS via `ARCHWAY_FLOWS_CONNECT_BINDINGS` or dynamic control-plane bindings |
| **Operator Auth** | Static bearer token (`ARCHWAY_FLOWS_TOKEN` + `ARCHWAY_FLOWS_ORG_ID`) behind private network or reverse-proxy auth | Archway Console OAuth 2.1 PKCE (`ARCHWAY_CONSOLE_ISSUER`, `ARCHWAY_CONSOLE_JWKS_URL`, `ARCHWAY_CONSOLE_RESOURCE_URI`, `ARCHWAY_CONSOLE_CLIENT_ID`, `ARCHWAY_CONSOLE_COOKIE_KEYS`) |

## Multi-Service Railway Setup

`deploy/cloud/railway.json` configures the `flows-api` Dockerfile build and `/readyz` health check (Railway's `railway.schema.json` intentionally excludes environment variables from `railway.json`; set them in the Railway service **Variables** tab or via `railway variables`). For a complete Railway project:

1. Create a Railway project with a **Postgres 18** service, apply `sql/migrations.json` and `sql/setup-app-role.sql`, and use the non-privileged `flows_app` role in `DATABASE_URL`.
2. Add four container services using prebuilt GHCR images (`ghcr.io/archway-ai/flows-api:edge`, `ghcr.io/archway-ai/flows-studio:edge`, `ghcr.io/archway-ai/flows-worker:edge`, `ghcr.io/archway-ai/flows-commerce-mcp:edge` — pin `:v0.2.0+` / `:latest` once a stable 5-image release tag is cut, or `:sha-<40-hex>` for an exact commit) or the per-service Dockerfiles (`deploy/Dockerfile.api`, `deploy/Dockerfile.studio`, `deploy/Dockerfile.worker`).
3. Expose Railway TLS public domains on `flows-api` (`PORT=4101`, health `/readyz`), `flows-studio` (`PORT=4102`, health `/api/health`), and `commerce-mcp` (`PORT=4105`, health `/healthz`, protected by a strong `>=32-byte` `COMMERCE_MCP_TOKEN` Bearer secret so `flows-worker`'s `GuardedDns` SSRF guard passes on Connect calls).
4. Keep `flows-worker` (`ARCHWAY_FLOWS_BRIDGE_BIND=0.0.0.0:7234`) and optional `agent-worker` (`PORT=4106`) strictly private on `*.railway.internal` (never attach a public domain to `flows-worker`).
5. Attach a Railway Volume at `/var/lib/archway-flows/blobs` on `flows-worker` (single replica) and leave `ARCHWAY_FLOWS_BLOB_DIR` unset on `flows-api` so API and worker never write to unshared local disks.

Required Railway variables for `flows-api`:

```dotenv
# railway:flows-api
NODE_ENV=production
HOST=0.0.0.0
PORT=4101
DATABASE_URL=postgresql://flows_app:<password>@<postgres-host>:5432/archway_flows
ARCHWAY_FLOWS_ORG_ID=org_demo
ARCHWAY_FLOWS_INGRESS_ORG_SLUG=demo
ARCHWAY_FLOWS_TOKEN=<32-byte-hex-secret>
ARCHWAY_FLOWS_WEBHOOK_SECRET=<32-byte-hex-secret>
ARCHWAY_FLOWS_INTERNAL_SECRET=<32-byte-hex-secret>
ARCHWAY_FLOWS_BRIDGE_SECRET=<32-byte-hex-secret>
ARCHWAY_FLOWS_FORWARDED_IP_SECRET=<32-byte-hex-secret>
ARCHWAY_FLOWS_BRIDGE_URL=http://flows-worker.railway.internal:7234
ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS=1
ARCHWAY_FLOWS_STRICT_HTTP_ACTIVATION=on
```

For multi-org production on Railway, replace `ARCHWAY_FLOWS_WEBHOOK_SECRET` with `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON`.

Required Railway variables for `flows-worker`:

```dotenv
# railway:flows-worker
RUST_LOG=info
ARCHWAY_FLOWS_BRIDGE_BIND=0.0.0.0:7234
TEMPORAL_ADDRESS=<temporal-host>:7233
TEMPORAL_NAMESPACE=default
TEMPORAL_TASK_QUEUE=archway-flows
ARCHWAY_FLOWS_API_URL=http://flows-api.railway.internal:4101
ARCHWAY_FLOWS_INTERNAL_SECRET=<same-as-flows-api>
ARCHWAY_FLOWS_BRIDGE_SECRET=<same-as-flows-api>
ARCHWAY_FLOWS_BLOB_DIR=/var/lib/archway-flows/blobs
ARCHWAY_FLOWS_STANDALONE_APPROVALS=1
ARCHWAY_FLOWS_CONNECT_BINDINGS=[{"orgId":"org_demo","profileSlug":"store-primary","url":"https://<your-commerce-mcp-service>.up.railway.app/api/mcp","tokenEnv":"ARCHWAY_CONNECT_TOKEN_DEMO"}]
ARCHWAY_CONNECT_TOKEN_DEMO=<same-as-COMMERCE_MCP_TOKEN>
ARCHWAY_CONNECT_URL=https://<your-commerce-mcp-service>.up.railway.app/api/mcp
ARCHWAY_CONNECT_TOKEN=<same-as-COMMERCE_MCP_TOKEN>
```

## Security Checklist Before Going Live

1. **Non-privileged Postgres 18 runtime role:** Apply `sql/migrations.json` and `sql/setup-app-role.sql` using your admin connection, then point `flows-api`'s `DATABASE_URL` exclusively at `flows_app` (`NOSUPERUSER NOBYPASSRLS`). `flows-api` refuses to start if connected as a superuser or `BYPASSRLS` role.
2. **Strict credential ownership boundary:** Never store third-party OAuth tokens or provider API keys in Flows Postgres or flow definitions. Keep them exclusively in the `commerce-mcp` service (or Archway Connect / Console).
3. **Private internal services & authenticated TLS MCP:** Never attach a public URL or load balancer to `flows-worker` (`7234`) or `agent-worker` (`4106`). When running `commerce-mcp` (`4105`) as a split-container TLS HTTPS endpoint, always generate a unique `>=32-byte` random `COMMERCE_MCP_TOKEN` (timing-safe Bearer auth, HTTP `401` fail-closed) and rotate it alongside `ARCHWAY_CONNECT_TOKEN_DEMO`.
4. **Public Studio hardening:** On internet-facing deployments, set `ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY=0`, configure `ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS` to your exact public hostname, share a dedicated >=32-byte `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` between Studio and API, and enable Archway Console OAuth (`ARCHWAY_CONSOLE_*`) or reverse-proxy auth.
5. **Trusted client IP source:** Set `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=do-connecting-ip` on DigitalOcean App Platform, `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER=cf-connecting-ip` when origin access is locked strictly to Cloudflare, or `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS=1` behind a single trusted platform proxy (Fly.io, Render, Railway).
6. **Per-flow signed webhooks:** Bind each webhook trigger to a dedicated secret reference with `archway-flows mint-token <slug> --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_<PROVIDER>`.
7. **Durable Temporal backend:** Point `TEMPORAL_ADDRESS` at Temporal Cloud or a clustered self-hosted Temporal server rather than an embedded SQLite dev server.
