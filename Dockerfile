# Multi-stage container build for Archway Flows (API, Studio, and Rust worker).
# Build a specific target with:
#   docker build --target api -t archway-flows-api .
#   docker build --target worker -t archway-flows-worker .
#   docker build --target studio -t archway-flows-studio .

FROM node:24-bookworm-slim AS ts-deps

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/studio/package.json apps/studio/package.json
COPY packages/agent-worker/package.json packages/agent-worker/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/extensions/package.json packages/extensions/package.json
COPY packages/kernel-wasm/package.json packages/kernel-wasm/package.json

RUN pnpm install --frozen-lockfile --prod=false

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

COPY --from=api-build --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=api-build --chown=node:node /app/node_modules ./node_modules
COPY --from=api-build --chown=node:node /app/packages/config ./packages/config
COPY --from=api-build --chown=node:node /app/packages/db ./packages/db
COPY --from=api-build --chown=node:node /app/packages/extensions ./packages/extensions
COPY --from=api-build --chown=node:node /app/apps/api ./apps/api
COPY --from=api-build --chown=node:node /app/sql ./sql

USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/server.js"]

FROM ts-deps AS studio-build

ENV NEXT_TELEMETRY_DISABLED=1
COPY packages/config packages/config
COPY packages/extensions packages/extensions
COPY apps/studio apps/studio

RUN pnpm --filter @archwayai/flows-config --filter @archwayai/flows-extensions --filter @archwayai/flows-studio build

FROM node:24-bookworm-slim AS studio

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

COPY --from=studio-build --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=studio-build --chown=node:node /app/node_modules ./node_modules
COPY --from=studio-build --chown=node:node /app/packages/config ./packages/config
COPY --from=studio-build --chown=node:node /app/packages/extensions ./packages/extensions
COPY --from=studio-build --chown=node:node /app/apps/studio ./apps/studio

USER node
WORKDIR /app/apps/studio
EXPOSE 4102
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "4102"]

FROM rust:1-bookworm AS worker-builder

WORKDIR /src
RUN apt-get update \
  && apt-get install -y --no-install-recommends protobuf-compiler \
  && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY crates crates

RUN cargo build --release --locked -p flows-worker --bin flows-worker

FROM debian:bookworm-slim AS worker

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system flows \
  && useradd --system --gid flows --home-dir /var/lib/archway-flows --shell /usr/sbin/nologin flows \
  && install -d -o flows -g flows -m 0700 /var/lib/archway-flows /var/lib/archway-flows/blobs

COPY --from=worker-builder /src/target/release/flows-worker /usr/local/bin/flows-worker

USER flows
WORKDIR /var/lib/archway-flows
EXPOSE 7234
ENTRYPOINT ["/usr/local/bin/flows-worker"]
