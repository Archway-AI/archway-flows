#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
ROOT_DIR="$(cd .. && pwd)"
export GITHUB_SHA=0123456789abcdef0123456789abcdef01234567

check_tags() {
  local actual
  actual=$(GITHUB_REF="$1" bash image-tags.sh)
  [[ $actual == "sha-$GITHUB_SHA$2" ]] || { echo "Unexpected tags for $1: $actual" >&2; exit 1; }
}
check_tags refs/heads/main ''
check_tags refs/tags/v0.14.12 ' v0.14.12 0.14.12 0.14 latest'
check_tags refs/tags/v1.2.3-rc.1 ' v1.2.3-rc.1 1.2.3-rc.1'
check_tags refs/tags/v1.2.3-0.01a.02-3 ' v1.2.3-0.01a.02-3 1.2.3-0.01a.02-3'
for ref in refs/heads/topic refs/pull/1/merge refs/tags/{v1.2.rc1,vlatest,v1.02.3,v1.2.3-,v1.2.3-rc..1,v1.2.3-01,v1.2.3-rc.00,v1.2.3-0.01.rc}; do
  if GITHUB_REF="$ref" bash image-tags.sh 2>/dev/null; then
    echo "Unexpected release ref accepted: $ref" >&2
    exit 1
  fi
done

# Verify .github/workflows/publish-images.yml builds AND merges all 5 targets across amd64 and arm64.
PUBLISH_WF="${ROOT_DIR}/.github/workflows/publish-images.yml"
[[ -f "${PUBLISH_WF}" ]] || { echo "Missing ${PUBLISH_WF}" >&2; exit 1; }

extract_job_block() {
  local job="$1"
  awk -v job="${job}:" '
    $0 == "  " job { in_job=1; next }
    in_job && /^  [A-Za-z0-9_-]+:/ { exit }
    in_job { print }
  ' "${PUBLISH_WF}"
}

BUILD_BLOCK="$(extract_job_block build)"
MERGE_BLOCK="$(extract_job_block merge)"

for target in api studio worker commerce-mcp agent-worker; do
  if ! printf '%s\n' "${BUILD_BLOCK}" | grep -Eq "target:.*\b${target}\b"; then
    echo "publish-images.yml build matrix is missing required target '${target}'" >&2
    exit 1
  fi
  if ! printf '%s\n' "${MERGE_BLOCK}" | grep -Eq "target:.*\b${target}\b"; then
    echo "publish-images.yml merge matrix is missing required target '${target}'" >&2
    exit 1
  fi
done

for arch in amd64 arm64; do
  if ! printf '%s\n' "${BUILD_BLOCK}" | grep -Eq "arch:.*\b${arch}\b"; then
    echo "publish-images.yml build matrix is missing required architecture '${arch}'" >&2
    exit 1
  fi
  if ! printf '%s\n' "${BUILD_BLOCK}" | grep -Fq "platform: linux/${arch}"; then
    echo "publish-images.yml build matrix is missing platform linux/${arch}" >&2
    exit 1
  fi
done

# Verify docker-compose.prebuilt.yml and deploy/single-host/up.sh never default to v0.1.0
# (v0.1.0 predates flows-commerce-mcp and flows-agent-worker) and compose.ghcr.yml wraps prebuilt.
PREBUILT_COMPOSE="${ROOT_DIR}/docker-compose.prebuilt.yml"
GHCR_COMPOSE="${ROOT_DIR}/compose.ghcr.yml"
UP_SH="${ROOT_DIR}/deploy/single-host/up.sh"

for img in flows-api flows-studio flows-worker flows-commerce-mcp flows-agent-worker; do
  expected="ghcr.io/archway-ai/${img}:\${FLOWS_IMAGE_TAG:-\${ARCHWAY_FLOWS_IMAGE_TAG:-latest}}"
  if ! grep -Fq "${expected}" "${PREBUILT_COMPOSE}"; then
    echo "docker-compose.prebuilt.yml must reference ${expected}" >&2
    exit 1
  fi
done

if grep -Eq ':-v0\.1\.0\}' "${PREBUILT_COMPOSE}"; then
  echo "docker-compose.prebuilt.yml must not default any image tag to v0.1.0" >&2
  exit 1
fi

if grep -Eq '^IMAGE_TAG=.*:-v0\.1\.0\}' "${UP_SH}"; then
  echo "deploy/single-host/up.sh must not default IMAGE_TAG to v0.1.0" >&2
  exit 1
fi

if ! grep -Eq '^IMAGE_TAG=.*:-latest\}' "${UP_SH}"; then
  echo "deploy/single-host/up.sh must default IMAGE_TAG to latest" >&2
  exit 1
fi

if ! grep -Eq '^[[:space:]]*-[[:space:]]*docker-compose\.prebuilt\.yml[[:space:]]*$' "${GHCR_COMPOSE}"; then
  echo "compose.ghcr.yml must be a thin include wrapper referencing docker-compose.prebuilt.yml" >&2
  exit 1
fi

if grep -Eq '^services:' "${GHCR_COMPOSE}"; then
  echo "compose.ghcr.yml must not duplicate a services: block (delegate to docker-compose.prebuilt.yml via include:)" >&2
  exit 1
fi

echo "image-tags.test.sh OK (tag matrix, 5-target amd64+arm64 publish workflow, prebuilt latest defaults, compose.ghcr.yml wrapper)."
