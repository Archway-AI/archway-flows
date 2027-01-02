#!/usr/bin/env bash
# Return the space-separated GHCR tags for the current main or version build.
set -euo pipefail

tags=("sha-${GITHUB_SHA:?}")
if [[ "${GITHUB_REF:?}" == refs/heads/main ]]; then
  tags+=(edge)
else
  number='(0|[1-9][0-9]*)'
  identifier="($number|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
  release="^refs/tags/v$number[.]$number[.]$number(-$identifier([.]$identifier)*)?$"
  raw=${GITHUB_REF#refs/tags/}
  if [[ ! $GITHUB_REF =~ $release || ${#raw} -gt 128 ]]; then
    echo 'Expected main, vX.Y.Z or vX.Y.Z-prerelease.' >&2
    exit 1
  fi
  version=${raw#v}
  tags+=("$raw" "$version")
  if [[ $version != *-* ]]; then
    tags+=("${version%.*}" latest)
  fi
fi
printf '%s\n' "${tags[*]}"
