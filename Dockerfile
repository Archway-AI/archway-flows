# syntax=docker/dockerfile:1.7
# Multi-stage container build for Archway Flows (API, Studio, Rust worker, Commerce MCP, and Agent Worker).
# Build a specific target with:
#   docker build --target api -t archway-flows-api .
#   docker build --target worker -t archway-flows-worker .
#   docker build --target studio -t archway-flows-studio .
#   docker build --target commerce-mcp -t archway-flows-commerce-mcp .
#   docker build --target agent-worker -t archway-flows-agent-worker .

FROM node:24-bookworm-slim AS ts-deps

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate || corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/studio/package.json apps/studio/package.json
COPY packages/agent-worker/package.json packages/agent-worker/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/commerce-mcp/package.json packages/commerce-mcp/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/extensions/package.json packages/extensions/package.json
COPY packages/kernel-wasm/package.json packages/kernel-wasm/package.json

RUN --mount=type=cache,id=flows-pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --prod=false --store-dir=/pnpm/store

FROM node:24-bookworm-slim AS ts-prod-deps

WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.30.3 --activate || corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/studio/package.json apps/studio/package.json
COPY packages/agent-worker/package.json packages/agent-worker/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/commerce-mcp/package.json packages/commerce-mcp/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/extensions/package.json packages/extensions/package.json
COPY packages/kernel-wasm/package.json packages/kernel-wasm/package.json

RUN --mount=type=cache,id=flows-pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --prod --store-dir=/pnpm/store

FROM ts-deps AS api-build

COPY packages/config packages/config
COPY packages/db packages/db
COPY packages/extensions packages/extensions
COPY apps/api apps/api
COPY sql sql

RUN pnpm --filter @archwayai/flows-config --filter @archwayai/flows-db --filter @archwayai/flows-extensions --filter @archwayai/flows-api build

FROM node:24-bookworm-slim AS api

ENV NODE_ENV=production
WORKDIR /app

COPY --from=ts-prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=ts-prod-deps /app/node_modules ./node_modules
COPY --from=api-build /app/packages/config/package.json ./packages/config/package.json
COPY --from=api-build /app/packages/config/dist ./packages/config/dist
COPY --from=ts-prod-deps /app/packages/config/node_modules ./packages/config/node_modules
COPY --from=api-build /app/packages/db/package.json ./packages/db/package.json
COPY --from=api-build /app/packages/db/dist ./packages/db/dist
COPY --from=api-build /app/packages/db/runtime-smoke.mjs ./packages/db/runtime-smoke.mjs
COPY --from=ts-prod-deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=api-build /app/packages/extensions/package.json ./packages/extensions/package.json
COPY --from=api-build /app/packages/extensions/dist ./packages/extensions/dist
COPY --from=ts-prod-deps /app/packages/extensions/node_modules ./packages/extensions/node_modules
COPY --from=api-build /app/apps/api/package.json ./apps/api/package.json
COPY --from=api-build /app/apps/api/dist ./apps/api/dist
COPY --from=ts-prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=api-build /app/sql ./sql
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt ./
RUN groupadd --gid 1050 flows-blobs \
  && usermod -aG flows-blobs node \
  && install -d -o node -g flows-blobs -m 2770 /var/lib/archway-flows/blobs

USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/server.js"]

FROM ts-deps AS studio-build

ENV NEXT_TELEMETRY_DISABLED=1
COPY packages/config packages/config
COPY packages/extensions packages/extensions
COPY apps/studio apps/studio

RUN pnpm --filter @archwayai/flows-config --filter @archwayai/flows-extensions --filter @archwayai/flows-studio build

FROM rust:1.95-bookworm AS kernel-wasm-builder

ARG TARGETARCH
WORKDIR /src
RUN rustup target add wasm32-unknown-unknown
COPY Cargo.toml Cargo.lock ./
COPY crates crates
RUN --mount=type=cache,id=flows-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
  --mount=type=cache,id=flows-cargo-git,target=/usr/local/cargo/git,sharing=locked \
  --mount=type=cache,id=flows-cargo-target-wasm-${TARGETARCH},target=/src/target,sharing=locked \
  cargo build --release --locked -p flows-kernel --target wasm32-unknown-unknown \
  && install -D -m 0644 /src/target/wasm32-unknown-unknown/release/flows_kernel.wasm /out/flows_kernel.wasm

FROM node:24-bookworm-slim AS studio

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

COPY --from=ts-prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=ts-prod-deps /app/node_modules ./node_modules
COPY --from=studio-build /app/packages/config/package.json ./packages/config/package.json
COPY --from=studio-build /app/packages/config/dist ./packages/config/dist
COPY --from=ts-prod-deps /app/packages/config/node_modules ./packages/config/node_modules
COPY --from=studio-build /app/packages/extensions/package.json ./packages/extensions/package.json
COPY --from=studio-build /app/packages/extensions/dist ./packages/extensions/dist
COPY --from=ts-prod-deps /app/packages/extensions/node_modules ./packages/extensions/node_modules
COPY --from=studio-build /app/apps/studio/package.json ./apps/studio/package.json
COPY --from=studio-build /app/apps/studio/.next ./apps/studio/.next
COPY --from=ts-prod-deps /app/apps/studio/node_modules ./apps/studio/node_modules
COPY --from=kernel-wasm-builder /out/flows_kernel.wasm ./packages/kernel-wasm/dist/flows_kernel.wasm
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt ./
RUN install -d -o node -g node -m 0755 /app/apps/studio/.next/cache

USER node
WORKDIR /app/apps/studio
EXPOSE 4102
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "4102"]

FROM rust:1.95-bookworm AS worker-builder

ARG TARGETARCH
WORKDIR /src
RUN apt-get update \
  && apt-get install -y --no-install-recommends protobuf-compiler \
  && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY crates crates

RUN --mount=type=cache,id=flows-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
  --mount=type=cache,id=flows-cargo-git,target=/usr/local/cargo/git,sharing=locked \
  --mount=type=cache,id=flows-cargo-target-worker-${TARGETARCH},target=/src/target,sharing=locked \
  cargo build --release --locked -p flows-worker --bin flows-worker \
  && cargo build --release --locked -p flows-js-runner --bin flows-js-runner \
  && install -D -m 0755 /src/target/release/flows-worker /out/flows-worker \
  && install -D -m 0755 /src/target/release/flows-js-runner /out/flows-js-runner

FROM debian:bookworm-slim AS worker

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system flows \
  && groupadd --gid 1050 flows-blobs \
  && useradd --system --gid flows --groups flows-blobs --home-dir /var/lib/archway-flows --shell /usr/sbin/nologin flows \
  && install -d -o flows -g flows-blobs -m 2750 /var/lib/archway-flows \
  && install -d -o flows -g flows-blobs -m 2770 /var/lib/archway-flows/blobs \
  && install -d -m 0755 /usr/share/doc/archway-flows

COPY --from=worker-builder /out/flows-worker /usr/local/bin/flows-worker
COPY --from=worker-builder /out/flows-js-runner /usr/local/bin/flows-js-runner
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt /usr/share/doc/archway-flows/

USER flows
WORKDIR /var/lib/archway-flows
EXPOSE 7234
ENTRYPOINT ["/usr/local/bin/flows-worker"]

FROM ts-deps AS commerce-mcp-build

COPY packages/config packages/config
COPY packages/extensions packages/extensions
COPY packages/commerce-mcp packages/commerce-mcp

RUN pnpm --filter @archwayai/flows-config --filter @archwayai/flows-extensions --filter @archwayai/flows-commerce-mcp build

FROM node:24-bookworm-slim AS commerce-mcp

ENV NODE_ENV=production
WORKDIR /app

COPY --from=ts-prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=ts-prod-deps /app/node_modules ./node_modules
COPY --from=commerce-mcp-build /app/packages/config/package.json ./packages/config/package.json
COPY --from=commerce-mcp-build /app/packages/config/dist ./packages/config/dist
COPY --from=ts-prod-deps /app/packages/config/node_modules ./packages/config/node_modules
COPY --from=commerce-mcp-build /app/packages/extensions/package.json ./packages/extensions/package.json
COPY --from=commerce-mcp-build /app/packages/extensions/dist ./packages/extensions/dist
COPY --from=ts-prod-deps /app/packages/extensions/node_modules ./packages/extensions/node_modules
COPY --from=commerce-mcp-build /app/packages/commerce-mcp/package.json ./packages/commerce-mcp/package.json
COPY --from=commerce-mcp-build /app/packages/commerce-mcp/dist ./packages/commerce-mcp/dist
COPY --from=ts-prod-deps /app/packages/commerce-mcp/node_modules ./packages/commerce-mcp/node_modules
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt ./

USER node
EXPOSE 4105
CMD ["node", "packages/commerce-mcp/dist/main.js"]

FROM ts-deps AS agent-worker-build

COPY packages/config packages/config
COPY packages/extensions packages/extensions
COPY packages/agent-worker packages/agent-worker

RUN pnpm --filter @archwayai/flows-config --filter @archwayai/flows-extensions --filter @archwayai/flows-agent-worker build

FROM node:24-bookworm-slim AS agent-worker

ENV NODE_ENV=production
WORKDIR /app

COPY --from=ts-prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=ts-prod-deps /app/node_modules ./node_modules
COPY --from=agent-worker-build /app/packages/config/package.json ./packages/config/package.json
COPY --from=agent-worker-build /app/packages/config/dist ./packages/config/dist
COPY --from=ts-prod-deps /app/packages/config/node_modules ./packages/config/node_modules
COPY --from=agent-worker-build /app/packages/extensions/package.json ./packages/extensions/package.json
COPY --from=agent-worker-build /app/packages/extensions/dist ./packages/extensions/dist
COPY --from=ts-prod-deps /app/packages/extensions/node_modules ./packages/extensions/node_modules
COPY --from=agent-worker-build /app/packages/agent-worker/package.json ./packages/agent-worker/package.json
COPY --from=agent-worker-build /app/packages/agent-worker/dist ./packages/agent-worker/dist
COPY --from=ts-prod-deps /app/packages/agent-worker/node_modules ./packages/agent-worker/node_modules
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.txt ./

USER node
EXPOSE 4106
CMD ["node", "packages/agent-worker/dist/main.js"]
