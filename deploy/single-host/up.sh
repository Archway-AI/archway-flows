#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_COMPOSE_FILE="${ROOT_DIR}/compose.quickstart.yml"
PREBUILT_COMPOSE_FILE="${ROOT_DIR}/docker-compose.prebuilt.yml"
GHCR_COMPOSE_FILE="${ROOT_DIR}/compose.ghcr.yml"
ENV_FILE="${FLOWS_ENV_FILE:-${ROOT_DIR}/.env}"
WAIT_TIMEOUT="${FLOWS_WAIT_TIMEOUT:-240}"
MODE="auto"
IMAGE_TAG_FLAG=""
TMP_ENV=""

cleanup() {
  if [[ -n "${TMP_ENV}" ]]; then
    rm -f "${TMP_ENV}"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: ./deploy/single-host/up.sh [--prebuilt | --build] [--tag <image-tag>]

Generates or completes .env with local secrets and starts Postgres 18, Temporal,
commerce-mcp, flows-api, flows-worker, and flows-studio.

Options:
  --prebuilt          Pull prebuilt multi-arch GHCR images via docker-compose.prebuilt.yml
                      (requires public or authenticated GHCR image access for the selected tag).
  --build             Build all container images locally from source via compose.quickstart.yml.
  --tag <tag>         GHCR image tag to inspect/pull (default: FLOWS_IMAGE_TAG, ARCHWAY_FLOWS_IMAGE_TAG,
                      or edge). Supports edge (rolling 5-image main channel), latest / v0.2.0+
                      (stable 5-image release tags once cut), or sha-<40-hex-commit>.
                      Note: v0.1.0 predates flows-commerce-mcp and flows-agent-worker, so prebuilt pulls
                      require a 5-image tag (edge, latest, v0.2.0+, or sha-<commit>); auto mode falls back
                      cleanly to --build when prebuilt images for the selected tag are unavailable.
  -h, --help          Show this help text.

Default behavior (no mode flag):
  Probes whether prebuilt GHCR images for the selected tag are pullable. When available,
  pulls from GHCR via docker-compose.prebuilt.yml; falls back to local --build only if
  image inspection or image pull fails. Once images are pulled, any startup or migration
  failure exits non-zero immediately with container log hints (never falling back to --build).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prebuilt)
      if [[ "${MODE}" == "build" ]]; then
        echo "Cannot combine --prebuilt and --build." >&2
        exit 2
      fi
      MODE="prebuilt"
      shift
      ;;
    --build)
      if [[ "${MODE}" == "prebuilt" ]]; then
        echo "Cannot combine --prebuilt and --build." >&2
        exit 2
      fi
      MODE="build"
      shift
      ;;
    --tag)
      if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then
        echo "Missing value for --tag" >&2
        exit 2
      fi
      IMAGE_TAG_FLAG="$2"
      shift 2
      ;;
    --tag=*)
      IMAGE_TAG_FLAG="${1#*=}"
      if [[ -z "${IMAGE_TAG_FLAG}" ]]; then
        echo "Missing value for --tag" >&2
        exit 2
      fi
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -n "${IMAGE_TAG_FLAG}" && ! "${IMAGE_TAG_FLAG}" =~ ^[A-Za-z0-9._-]{1,128}$ ]]; then
  echo "Invalid image tag '${IMAGE_TAG_FLAG}': expected 1-128 characters matching [A-Za-z0-9._-]." >&2
  exit 2
fi

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "openssl is required" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "docker compose v2 is required" >&2; exit 1; }

is_blank_env_value() {
  local v="${1//[$' \t\r\n']/}"
  [[ -z "${v}" || "${v}" == '""' || "${v}" == "''" ]]
}

default_value_for_key() {
  case "$1" in
    POSTGRES_ADMIN_PASSWORD|FLOWS_APP_PASSWORD|ARCHWAY_FLOWS_INTERNAL_SECRET|ARCHWAY_FLOWS_BRIDGE_SECRET|ARCHWAY_FLOWS_TOKEN|ARCHWAY_FLOWS_WEBHOOK_SECRET|ARCHWAY_FLOWS_FORWARDED_IP_SECRET|COMMERCE_MCP_TOKEN)
      openssl rand -hex 32
      ;;
    ARCHWAY_FLOWS_ORG_ID)
      printf '%s\n' "org_demo"
      ;;
    ARCHWAY_FLOWS_INGRESS_ORG_SLUG)
      printf '%s\n' "demo"
      ;;
    ARCHWAY_FLOWS_SINGLE_TENANT_DEV|ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY|ARCHWAY_FLOWS_STANDALONE_APPROVALS|COMMERCE_MCP_DEMO_MODE)
      printf '%s\n' "1"
      ;;
    *)
      return 1
      ;;
  esac
}

REQUIRED_KEYS=(
  POSTGRES_ADMIN_PASSWORD
  FLOWS_APP_PASSWORD
  ARCHWAY_FLOWS_INTERNAL_SECRET
  ARCHWAY_FLOWS_BRIDGE_SECRET
  ARCHWAY_FLOWS_TOKEN
  ARCHWAY_FLOWS_WEBHOOK_SECRET
  ARCHWAY_FLOWS_FORWARDED_IP_SECRET
  ARCHWAY_FLOWS_ORG_ID
  ARCHWAY_FLOWS_INGRESS_ORG_SLUG
  ARCHWAY_FLOWS_SINGLE_TENANT_DEV
  ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY
  ARCHWAY_FLOWS_STANDALONE_APPROVALS
  COMMERCE_MCP_TOKEN
  COMMERCE_MCP_DEMO_MODE
)

ensure_env_file() {
  umask 077
  TMP_ENV="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"

  local has_ingress_targets_json=0
  if ! is_blank_env_value "${ARCHWAY_FLOWS_INGRESS_TARGETS_JSON:-}"; then
    has_ingress_targets_json=1
  fi

  if [[ ! -f "${ENV_FILE}" ]]; then
    local webhook_secret_line=""
    if [[ "${has_ingress_targets_json}" -eq 0 ]]; then
      webhook_secret_line="ARCHWAY_FLOWS_WEBHOOK_SECRET=$(openssl rand -hex 32)"
    else
      webhook_secret_line="# ARCHWAY_FLOWS_WEBHOOK_SECRET intentionally left unset because ARCHWAY_FLOWS_INGRESS_TARGETS_JSON is configured."
    fi
    cat > "${TMP_ENV}" <<EOF
# Generated by deploy/single-host/up.sh for standalone Archway Flows Docker Compose stacks.
POSTGRES_ADMIN_PASSWORD=$(openssl rand -hex 32)
FLOWS_APP_PASSWORD=$(openssl rand -hex 32)
ARCHWAY_FLOWS_INTERNAL_SECRET=$(openssl rand -hex 32)
ARCHWAY_FLOWS_BRIDGE_SECRET=$(openssl rand -hex 32)
ARCHWAY_FLOWS_TOKEN=$(openssl rand -hex 32)
${webhook_secret_line}
ARCHWAY_FLOWS_FORWARDED_IP_SECRET=$(openssl rand -hex 32)
ARCHWAY_FLOWS_ORG_ID=org_demo
ARCHWAY_FLOWS_INGRESS_ORG_SLUG=demo
ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1
ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY=1

# Bundled OSS Commerce MCP connector sidecar (demo fixtures enabled until real provider keys are added).
COMMERCE_MCP_TOKEN=$(openssl rand -hex 32)
COMMERCE_MCP_DEMO_MODE=1

# Built-in standalone approvals work out of the box when ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY are left blank.
# Setting both switches flows-worker from built-in standalone approvals to an external Action Ledger instance.
ARCHWAY_FLOWS_STANDALONE_APPROVALS=1
ACTION_LEDGER_URL=
ACTION_LEDGER_API_KEY=
EOF
    chmod 600 "${TMP_ENV}"
    mv "${TMP_ENV}" "${ENV_FILE}"
    TMP_ENV=""
    echo "Generated strong local secrets at ${ENV_FILE} (mode 600)."
    return 0
  fi

  local line key val
  while IFS= read -r line || [[ -n "${line}" ]]; do
    case "${line}" in
      ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=*)
        if ! is_blank_env_value "${line#*=}"; then
          has_ingress_targets_json=1
        fi
        ;;
    esac
  done < "${ENV_FILE}"

  local seen_keys="|"
  local updated=0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    case "${line}" in
      POSTGRES_ADMIN_PASSWORD=*|FLOWS_APP_PASSWORD=*|ARCHWAY_FLOWS_INTERNAL_SECRET=*|ARCHWAY_FLOWS_BRIDGE_SECRET=*|ARCHWAY_FLOWS_TOKEN=*|ARCHWAY_FLOWS_WEBHOOK_SECRET=*|ARCHWAY_FLOWS_FORWARDED_IP_SECRET=*|ARCHWAY_FLOWS_ORG_ID=*|ARCHWAY_FLOWS_INGRESS_ORG_SLUG=*|ARCHWAY_FLOWS_SINGLE_TENANT_DEV=*|ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY=*|ARCHWAY_FLOWS_STANDALONE_APPROVALS=*|COMMERCE_MCP_TOKEN=*|COMMERCE_MCP_DEMO_MODE=*)
        key="${line%%=*}"
        val="${line#*=}"
        seen_keys="${seen_keys}${key}|"
        if is_blank_env_value "${val}"; then
          if [[ "${key}" == "ARCHWAY_FLOWS_WEBHOOK_SECRET" && "${has_ingress_targets_json}" -eq 1 ]]; then
            printf '%s\n' "${line}" >> "${TMP_ENV}"
          else
            printf '%s=%s\n' "${key}" "$(default_value_for_key "${key}")" >> "${TMP_ENV}"
            updated=1
          fi
        else
          printf '%s\n' "${line}" >> "${TMP_ENV}"
        fi
        ;;
      *)
        printf '%s\n' "${line}" >> "${TMP_ENV}"
        ;;
    esac
  done < "${ENV_FILE}"

  for key in "${REQUIRED_KEYS[@]}"; do
    if [[ "${key}" == "ARCHWAY_FLOWS_WEBHOOK_SECRET" && "${has_ingress_targets_json}" -eq 1 ]]; then
      continue
    fi
    case "${seen_keys}" in
      *"|${key}|"*)
        ;;
      *)
        printf '%s=%s\n' "${key}" "$(default_value_for_key "${key}")" >> "${TMP_ENV}"
        updated=1
        ;;
    esac
  done

  if [[ "${updated}" -eq 1 ]]; then
    chmod 600 "${TMP_ENV}"
    mv "${TMP_ENV}" "${ENV_FILE}"
    TMP_ENV=""
    echo "Filled missing required values in ${ENV_FILE} (mode 600) while preserving existing entries."
  else
    rm -f "${TMP_ENV}"
    TMP_ENV=""
    echo "Using existing environment file at ${ENV_FILE}."
  fi
}

ensure_env_file

ENV_API_PORT=""
ENV_STUDIO_PORT=""
ENV_MCP_PORT=""
ENV_TEMPORAL_PORT=""
ENV_FLOWS_TEMPORAL_PORT=""
ENV_TEMPORAL_UI_PORT=""
ENV_PG_PORT=""
ENV_FLOWS_IMAGE_TAG=""
ENV_IMAGE_TAG=""
while IFS='=' read -r key val || [[ -n "${key}${val}" ]]; do
  val="${val%$'\r'}"
  val="${val%\"}"
  val="${val#\"}"
  val="${val%\'}"
  val="${val#\'}"
  case "${key}" in
    FLOWS_API_PORT) [[ -n "${val}" ]] && ENV_API_PORT="${val}" ;;
    FLOWS_STUDIO_PORT) [[ -n "${val}" ]] && ENV_STUDIO_PORT="${val}" ;;
    COMMERCE_MCP_PORT) [[ -n "${val}" ]] && ENV_MCP_PORT="${val}" ;;
    TEMPORAL_PORT) [[ -n "${val}" ]] && ENV_TEMPORAL_PORT="${val}" ;;
    FLOWS_TEMPORAL_PORT) [[ -n "${val}" ]] && ENV_FLOWS_TEMPORAL_PORT="${val}" ;;
    TEMPORAL_UI_PORT) [[ -n "${val}" ]] && ENV_TEMPORAL_UI_PORT="${val}" ;;
    FLOWS_PG_PORT) [[ -n "${val}" ]] && ENV_PG_PORT="${val}" ;;
    FLOWS_IMAGE_TAG) [[ -n "${val}" ]] && ENV_FLOWS_IMAGE_TAG="${val}" ;;
    ARCHWAY_FLOWS_IMAGE_TAG) [[ -n "${val}" ]] && ENV_IMAGE_TAG="${val}" ;;
  esac
done < "${ENV_FILE}"

API_PORT="${FLOWS_API_PORT:-${ENV_API_PORT:-4101}}"
STUDIO_PORT="${FLOWS_STUDIO_PORT:-${ENV_STUDIO_PORT:-4102}}"
MCP_PORT="${COMMERCE_MCP_PORT:-${ENV_MCP_PORT:-4105}}"
TEMPORAL_PORT_OUT="${TEMPORAL_PORT:-${ENV_TEMPORAL_PORT:-${FLOWS_TEMPORAL_PORT:-${ENV_FLOWS_TEMPORAL_PORT:-7233}}}}"
TEMPORAL_UI_PORT_OUT="${TEMPORAL_UI_PORT:-${ENV_TEMPORAL_UI_PORT:-8233}}"
PG_PORT="${FLOWS_PG_PORT:-${ENV_PG_PORT:-5439}}"
IMAGE_TAG="${IMAGE_TAG_FLAG:-${FLOWS_IMAGE_TAG:-${ARCHWAY_FLOWS_IMAGE_TAG:-${ENV_FLOWS_IMAGE_TAG:-${ENV_IMAGE_TAG:-edge}}}}}"

if [[ ! "${IMAGE_TAG}" =~ ^[A-Za-z0-9._-]{1,128}$ ]]; then
  echo "Invalid FLOWS_IMAGE_TAG/ARCHWAY_FLOWS_IMAGE_TAG '${IMAGE_TAG}': expected 1-128 characters matching [A-Za-z0-9._-]." >&2
  exit 2
fi

probe_ghcr_prebuilt() {
  local tag="$1"
  local img
  for img in flows-api flows-studio flows-worker flows-commerce-mcp; do
    if ! docker manifest inspect "ghcr.io/archway-ai/${img}:${tag}" >/dev/null 2>&1; then
      return 1
    fi
  done
  return 0
}

resolve_prebuilt_compose_file() {
  if [[ -f "${PREBUILT_COMPOSE_FILE}" ]]; then
    printf '%s' "${PREBUILT_COMPOSE_FILE}"
  elif [[ -f "${GHCR_COMPOSE_FILE}" ]]; then
    printf '%s' "${GHCR_COMPOSE_FILE}"
  else
    return 1
  fi
}

pull_prebuilt_images() {
  local compose_file="$1"
  echo "Pulling prebuilt GHCR images (tag: ${IMAGE_TAG}) via $(basename "${compose_file}")..."
  FLOWS_IMAGE_TAG="${IMAGE_TAG}" ARCHWAY_FLOWS_IMAGE_TAG="${IMAGE_TAG}" docker compose --env-file "${ENV_FILE}" -f "${compose_file}" pull
}

print_startup_failure_hints() {
  local compose_file="$1"
  local label="$2"
  echo "Failed to start ${label} services via $(basename "${compose_file}"). Inspect container status and logs:" >&2
  echo "  docker compose --env-file \"${ENV_FILE}\" -f \"${compose_file}\" ps -a" >&2
  echo "  docker compose --env-file \"${ENV_FILE}\" -f \"${compose_file}\" logs --tail=100" >&2
}

up_from_prebuilt() {
  local compose_file="$1"
  echo "Starting Postgres 18, db-init, Temporal, commerce-mcp, flows-api, flows-worker, and flows-studio (prebuilt)..."
  if ! FLOWS_IMAGE_TAG="${IMAGE_TAG}" ARCHWAY_FLOWS_IMAGE_TAG="${IMAGE_TAG}" docker compose --env-file "${ENV_FILE}" -f "${compose_file}" up -d --no-build --wait --wait-timeout "${WAIT_TIMEOUT}"; then
    print_startup_failure_hints "${compose_file}" "prebuilt"
    return 1
  fi
}

start_from_build() {
  echo "Building and starting Postgres 18, db-init, Temporal, commerce-mcp, flows-api, flows-worker, and flows-studio (local source build)..."
  if ! docker compose --env-file "${ENV_FILE}" -f "${BUILD_COMPOSE_FILE}" up -d --build --wait --wait-timeout "${WAIT_TIMEOUT}"; then
    print_startup_failure_hints "${BUILD_COMPOSE_FILE}" "local-build"
    return 1
  fi
}

RESOLVED_MODE=""
case "${MODE}" in
  prebuilt)
    if ! PREBUILT_FILE="$(resolve_prebuilt_compose_file)"; then
      echo "Missing ${PREBUILT_COMPOSE_FILE}." >&2
      exit 1
    fi
    if ! pull_prebuilt_images "${PREBUILT_FILE}"; then
      echo "Failed to pull prebuilt GHCR images (tag: ${IMAGE_TAG}). Check GHCR access/tag or run ./deploy/single-host/up.sh --build to build locally from source." >&2
      exit 1
    fi
    if ! up_from_prebuilt "${PREBUILT_FILE}"; then
      exit 1
    fi
    RESOLVED_MODE="prebuilt (ghcr.io/archway-ai/flows-*:${IMAGE_TAG})"
    ;;
  build)
    if ! start_from_build; then
      exit 1
    fi
    RESOLVED_MODE="local build (compose.quickstart.yml)"
    ;;
  auto)
    if PREBUILT_FILE="$(resolve_prebuilt_compose_file)" && probe_ghcr_prebuilt "${IMAGE_TAG}"; then
      if pull_prebuilt_images "${PREBUILT_FILE}"; then
        if ! up_from_prebuilt "${PREBUILT_FILE}"; then
          exit 1
        fi
        RESOLVED_MODE="prebuilt (ghcr.io/archway-ai/flows-*:${IMAGE_TAG})"
      else
        echo "Prebuilt GHCR image pull failed for tag '${IMAGE_TAG}'; falling back to local source build (compose.quickstart.yml)." >&2
        if ! start_from_build; then
          exit 1
        fi
        RESOLVED_MODE="local build fallback (compose.quickstart.yml)"
      fi
    else
      echo "Prebuilt GHCR images for tag '${IMAGE_TAG}' are not publicly pullable; using local source build (compose.quickstart.yml)."
      if ! start_from_build; then
        exit 1
      fi
      RESOLVED_MODE="local build (compose.quickstart.yml)"
    fi
    ;;
esac

echo ""
echo "Archway Flows standalone stack is running (${RESOLVED_MODE})."
echo "  Flows Studio       http://127.0.0.1:${STUDIO_PORT}"
echo "  API Readiness      http://127.0.0.1:${API_PORT}/readyz"
echo "  Commerce MCP       http://127.0.0.1:${MCP_PORT}/healthz"
echo "  Agent Card         http://127.0.0.1:${API_PORT}/.well-known/agent-card.json"
echo "  Temporal UI        http://127.0.0.1:${TEMPORAL_UI_PORT_OUT}"
echo "  Temporal gRPC      127.0.0.1:${TEMPORAL_PORT_OUT}"
echo "  Postgres 18        127.0.0.1:${PG_PORT}"
echo "  Secrets file       ${ENV_FILE}"
