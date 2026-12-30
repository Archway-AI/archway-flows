#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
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
