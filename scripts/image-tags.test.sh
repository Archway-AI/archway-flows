#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
ROOT_DIR="$(cd .. && pwd)"
export GITHUB_SHA=0123456789abcdef0123456789abcdef01234567

check_tags() {
  local actual
  actual=$(GITHUB_REF="$1" bash "${ROOT_DIR}/scripts/image-tags.sh")
  [[ $actual == "sha-$GITHUB_SHA$2" ]] || { echo "Unexpected tags for $1: $actual" >&2; exit 1; }
}

MAIN_TAGS="$(GITHUB_REF=refs/heads/main GITHUB_SHA="${GITHUB_SHA}" bash "${ROOT_DIR}/scripts/image-tags.sh")"
[[ "${MAIN_TAGS}" == "sha-${GITHUB_SHA} edge" ]] || {
  echo "Unexpected main tags: '${MAIN_TAGS}' (expected 'sha-${GITHUB_SHA} edge')" >&2
  exit 1
}

check_tags refs/heads/main ' edge'
check_tags refs/tags/v0.2.0 ' v0.2.0 0.2.0 0.2 latest'
check_tags refs/tags/v0.14.12 ' v0.14.12 0.14.12 0.14 latest'
check_tags refs/tags/v0.2.0-rc.1 ' v0.2.0-rc.1 0.2.0-rc.1'
check_tags refs/tags/v1.2.3-rc.1 ' v1.2.3-rc.1 1.2.3-rc.1'
check_tags refs/tags/v1.2.3-0.01a.02-3 ' v1.2.3-0.01a.02-3 1.2.3-0.01a.02-3'

PRERELEASE_TAGS="$(GITHUB_REF=refs/tags/v0.2.0-rc.1 GITHUB_SHA="${GITHUB_SHA}" bash "${ROOT_DIR}/scripts/image-tags.sh")"
for forbidden in latest edge; do
  for token in ${PRERELEASE_TAGS}; do
    if [[ "${token}" == "${forbidden}" ]]; then
      echo "Prerelease refs/tags/v0.2.0-rc.1 must not emit '${forbidden}': ${PRERELEASE_TAGS}" >&2
      exit 1
    fi
  done
done

for ref in refs/heads/topic refs/pull/1/merge refs/tags/{v1.2.rc1,vlatest,v1.02.3,v1.2.3-,v1.2.3-rc..1,v1.2.3-01,v1.2.3-rc.00,v1.2.3-0.01.rc}; do
  if GITHUB_REF="$ref" bash "${ROOT_DIR}/scripts/image-tags.sh" 2>/dev/null; then
    echo "Unexpected release ref accepted: $ref" >&2
    exit 1
  fi
done

assert_tag_in_main_tags() {
  local tag="$1"
  local source_label="$2"
  local token
  for token in ${MAIN_TAGS}; do
    if [[ "${token}" == "${tag}" ]]; then
      return 0
    fi
  done
  echo "${source_label}: default tag '${tag}' is not produced by scripts/image-tags.sh for refs/heads/main (MAIN_TAGS='${MAIN_TAGS}')" >&2
  exit 1
}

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

# Verify every default prebuilt image consumer matches a tag ACTUALLY produced by scripts/image-tags.sh
# on refs/heads/main (MAIN_TAGS), never drifting to an unproduced tag (e.g. latest or v0.1.0).
PREBUILT_COMPOSE="${ROOT_DIR}/docker-compose.prebuilt.yml"
GHCR_COMPOSE="${ROOT_DIR}/compose.ghcr.yml"
UP_SH="${ROOT_DIR}/deploy/single-host/up.sh"

for img in flows-api flows-studio flows-worker flows-commerce-mcp flows-agent-worker; do
  img_line="$(grep -E "image:[[:space:]]*\"?ghcr\\.io/archway-ai/${img}:" "${PREBUILT_COMPOSE}" || true)"
  [[ -n "${img_line}" ]] || { echo "docker-compose.prebuilt.yml is missing image line for ${img}" >&2; exit 1; }
  default_tag="$(printf '%s\n' "${img_line}" | sed -nE 's/.*\$\{FLOWS_IMAGE_TAG:-\$\{ARCHWAY_FLOWS_IMAGE_TAG:-([A-Za-z0-9._-]+)\}\}.*/\1/p')"
  [[ -n "${default_tag}" ]] || { echo "docker-compose.prebuilt.yml could not extract default tag for ${img} from: ${img_line}" >&2; exit 1; }
  assert_tag_in_main_tags "${default_tag}" "docker-compose.prebuilt.yml (${img})"
done

if grep -Eq ':-v0\.1\.0\}' "${PREBUILT_COMPOSE}"; then
  echo "docker-compose.prebuilt.yml must not default any image tag to v0.1.0" >&2
  exit 1
fi

UP_SH_LINE="$(grep -E '^IMAGE_TAG=' "${UP_SH}" || true)"
[[ -n "${UP_SH_LINE}" ]] || { echo "deploy/single-host/up.sh is missing IMAGE_TAG= assignment" >&2; exit 1; }
UP_SH_TAG="$(printf '%s\n' "${UP_SH_LINE}" | sed -nE 's/^IMAGE_TAG=.*:-([A-Za-z0-9._-]+)\}+"?$/\1/p')"
[[ -n "${UP_SH_TAG}" ]] || { echo "deploy/single-host/up.sh could not extract default IMAGE_TAG from: ${UP_SH_LINE}" >&2; exit 1; }
assert_tag_in_main_tags "${UP_SH_TAG}" "deploy/single-host/up.sh"

check_ghcr_uri_tags() {
  local file="$1"
  local min_count="$2"
  local count=0
  local ref
  while IFS= read -r ref; do
    [[ -n "${ref}" ]] || continue
    assert_tag_in_main_tags "${ref##*:}" "${file} (${ref%:*})"
    count=$((count + 1))
  done < <(grep -Eo 'ghcr\.io/archway-ai/flows-[a-z0-9-]+:[A-Za-z0-9._-]+' "${file}" || true)
  if [[ "${count}" -lt "${min_count}" ]]; then
    echo "${file}: expected at least ${min_count} ghcr.io/archway-ai/flows-*:<tag> references, found ${count}" >&2
    exit 1
  fi
}

check_ghcr_uri_tags "${ROOT_DIR}/deploy/cloud/render.yaml" 4
check_ghcr_uri_tags "${ROOT_DIR}/deploy/cloud/fly.toml" 3

DO_YAML="${ROOT_DIR}/deploy/cloud/digitalocean-app.yaml"
DO_COUNT=0
while IFS=':' read -r repo tag; do
  [[ -n "${repo}" ]] || continue
  assert_tag_in_main_tags "${tag}" "deploy/cloud/digitalocean-app.yaml (${repo})"
  DO_COUNT=$((DO_COUNT + 1))
done < <(awk '
  /^[[:space:]]*registry_type:[[:space:]]*GHCR[[:space:]]*$/ { in_ghcr=1; repo=""; next }
  in_ghcr && /^[[:space:]]*repository:[[:space:]]*/ {
    sub(/^[[:space:]]*repository:[[:space:]]*/, "")
    sub(/[[:space:]]*$/, "")
    repo=$0
    next
  }
  in_ghcr && /^[[:space:]]*tag:[[:space:]]*/ {
    sub(/^[[:space:]]*tag:[[:space:]]*/, "")
    sub(/[[:space:]]*$/, "")
    if (repo != "") print repo ":" $0
    in_ghcr=0
    repo=""
    next
  }
  in_ghcr && /^[[:space:]]*[a-zA-Z0-9_-]+:/ && !/^[[:space:]]*(registry|repository|tag):/ {
    in_ghcr=0
    repo=""
  }
' "${DO_YAML}")
if [[ "${DO_COUNT}" -lt 4 ]]; then
  echo "deploy/cloud/digitalocean-app.yaml: expected at least 4 GHCR image tags, found ${DO_COUNT}" >&2
  exit 1
fi
while IFS= read -r ref; do
  [[ -n "${ref}" ]] || continue
  assert_tag_in_main_tags "${ref##*:}" "deploy/cloud/digitalocean-app.yaml (${ref%:*})"
done < <(grep -Eo 'ghcr\.io/archway-ai/flows-[a-z0-9-]+:[A-Za-z0-9._-]+' "${DO_YAML}" || true)

if ! grep -Eq '^[[:space:]]*-[[:space:]]*docker-compose\.prebuilt\.yml[[:space:]]*$' "${GHCR_COMPOSE}"; then
  echo "compose.ghcr.yml must be a thin include wrapper referencing docker-compose.prebuilt.yml" >&2
  exit 1
fi

if grep -Eq '^services:' "${GHCR_COMPOSE}"; then
  echo "compose.ghcr.yml must not duplicate a services: block (delegate to docker-compose.prebuilt.yml via include:)" >&2
  exit 1
fi

echo "image-tags.test.sh OK (main edge channel, stable/prerelease matrix, 5-target amd64+arm64 publish workflow, all prebuilt/cloud defaults in MAIN_TAGS, compose.ghcr.yml wrapper)."
