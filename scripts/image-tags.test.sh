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

# Verify .github/workflows/publish-images.yml structurally (zero node_modules dependencies):
# builds AND merges the exact 5-target set across amd64+arm64 with exact platform mapping and merge digest guard.
PUBLISH_WF="${ROOT_DIR}/.github/workflows/publish-images.yml"
[[ -f "${PUBLISH_WF}" ]] || { echo "Missing ${PUBLISH_WF}" >&2; exit 1; }

validate_publish_workflow_yaml() {
  local wf_path="$1"
  node - "${wf_path}" <<'NODE'
'use strict';
const fs = require('node:fs');

const wfPath = process.argv[2];
if (!wfPath) {
  console.error('Missing workflow path argument');
  process.exit(1);
}

const EXPECTED_TARGETS = ['agent-worker', 'api', 'commerce-mcp', 'studio', 'worker'];
const EXPECTED_ARCHES = ['amd64', 'arm64'];
const EXPECTED_PLATFORMS = Object.freeze({
  amd64: 'linux/amd64',
  arm64: 'linux/arm64',
});

function countIndent(line) {
  let i = 0;
  while (i < line.length && line[i] === ' ') i++;
  if (line[i] === '\t') {
    throw new Error(`YAML indentation must not use tabs: ${JSON.stringify(line)}`);
  }
  return i;
}

function stripYamlComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

function findKeyColon(text, inFlow = false) {
  let quote = null;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === ':' && bracketDepth === 0 && braceDepth === 0) {
      const next = text[i + 1];
      if (
        next === undefined ||
        next === ' ' ||
        next === '\t' ||
        (inFlow && (next === ',' || next === '}' || text[i - 1] === '"' || text[i - 1] === "'"))
      ) {
        return i;
      }
    }
  }
  return -1;
}

function isBalancedFlow(text) {
  let quote = null;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
  }
  return quote === null && bracketDepth === 0 && braceDepth === 0;
}

function splitTopLevel(content, sepChar) {
  const parts = [];
  let start = 0;
  let quote = null;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quote === "'") {
      if (ch === "'") {
        if (content[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === sepChar && bracketDepth === 0 && braceDepth === 0) {
      parts.push(content.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== null || bracketDepth !== 0 || braceDepth !== 0) {
    throw new Error(`Unterminated YAML flow collection: ${content}`);
  }
  parts.push(content.slice(start));
  return parts;
}

function unquoteScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseFlowValue(raw) {
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const parts = splitTopLevel(inner, ',');
    if (parts.length > 0 && parts[parts.length - 1].trim() === '') parts.pop();
    return parts.map(part => parseFlowValue(part));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = Object.create(null);
    if (!inner) return obj;
    const parts = splitTopLevel(inner, ',');
    if (parts.length > 0 && parts[parts.length - 1].trim() === '') parts.pop();
    for (const part of parts) {
      const colonIdx = findKeyColon(part, true);
      if (colonIdx === -1) throw new Error(`Invalid YAML flow mapping entry: ${part}`);
      const key = String(unquoteScalar(part.slice(0, colonIdx)));
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new Error(`Duplicate YAML flow mapping key: ${key}`);
      }
      obj[key] = parseFlowValue(part.slice(colonIdx + 1));
    }
    return obj;
  }
  return unquoteScalar(s);
}

function parseYaml(src) {
  const lines = src.replace(/\r\n/g, '\n').split('\n');

  function skipIgnored(idx) {
    while (idx < lines.length) {
      const trimmed = lines[idx].trim();
      if (trimmed === '' || trimmed.startsWith('#') || trimmed === '---') {
        idx++;
        continue;
      }
      break;
    }
    return idx;
  }

  function readBlockScalar(startIdx, parentIndent, header) {
    const m = /^([|>])([1-9])?([+-])?$/.exec(header);
    if (!m) throw new Error(`Invalid YAML block scalar header: ${header}`);
    const style = m[1];
    const explicitIndent = m[2] ? Number(m[2]) : null;
    const chomp = m[3] || '';
    const blockLines = [];
    let i = startIdx;
    let contentIndent = explicitIndent !== null ? parentIndent + explicitIndent : null;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === '') {
        blockLines.push('');
        i++;
        continue;
      }
      const indent = countIndent(line);
      if (indent <= parentIndent) break;
      if (contentIndent === null) contentIndent = indent;
      if (indent < contentIndent) break;
      blockLines.push(line.slice(contentIndent));
      i++;
    }
    let trailingEmpty = 0;
    while (blockLines.length > 0 && blockLines[blockLines.length - 1] === '') {
      blockLines.pop();
      trailingEmpty++;
    }
    let value = style === '|' ? blockLines.join('\n') : blockLines.join(' ');
    if (chomp === '+') {
      value += '\n'.repeat(trailingEmpty + (blockLines.length > 0 ? 1 : 0));
    } else if (chomp !== '-' && blockLines.length > 0) {
      value += '\n';
    }
    return { value, nextIdx: i };
  }

  function parseBlock(startIdx, minIndent) {
    const idx = skipIgnored(startIdx);
    if (idx >= lines.length || lines[idx].trim() === '...') {
      return { value: null, nextIdx: idx };
    }
    const indent = countIndent(lines[idx]);
    if (indent < minIndent) {
      return { value: null, nextIdx: idx };
    }
    const trimmed = lines[idx].slice(indent);
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      return parseSequence(idx, indent);
    }
    return parseMapping(idx, indent, null);
  }

  function parseSequence(startIdx, seqIndent) {
    const arr = [];
    let idx = startIdx;
    while (idx < lines.length) {
      idx = skipIgnored(idx);
      if (idx >= lines.length || lines[idx].trim() === '...') break;
      const indent = countIndent(lines[idx]);
      if (indent !== seqIndent) break;
      const restOfLine = lines[idx].slice(indent);
      if (!(restOfLine === '-' || restOfLine.startsWith('- '))) break;
      const afterDash = restOfLine.slice(1);
      const stripped = stripYamlComment(afterDash).trim();
      if (stripped === '') {
        const child = parseBlock(idx + 1, seqIndent + 1);
        arr.push(child.value);
        idx = child.nextIdx;
        continue;
      }
      if (/^[|>][1-9]?[+-]?$/.test(stripped)) {
        const block = readBlockScalar(idx + 1, seqIndent, stripped);
        arr.push(block.value);
        idx = block.nextIdx;
        continue;
      }
      if (findKeyColon(stripped, false) !== -1) {
        const leadingSpaces = afterDash.length - afterDash.trimStart().length;
        const itemIndent = seqIndent + 1 + leadingSpaces;
        const syntheticFirst = ' '.repeat(itemIndent) + afterDash.trimStart();
        const item = parseMapping(idx, itemIndent, syntheticFirst);
        arr.push(item.value);
        idx = item.nextIdx;
        continue;
      }
      let flowVal = stripped;
      idx++;
      if ((flowVal.startsWith('[') || flowVal.startsWith('{')) && !isBalancedFlow(flowVal)) {
        while (idx < lines.length && !isBalancedFlow(flowVal)) {
          flowVal += ' ' + stripYamlComment(lines[idx]).trim();
          idx++;
        }
      }
      arr.push(parseFlowValue(flowVal));
    }
    return { value: arr, nextIdx: idx };
  }

  function parseMapping(startIdx, mapIndent, firstLineOverride) {
    const obj = Object.create(null);
    let idx = startIdx;
    let override = firstLineOverride;
    while (idx < lines.length) {
      let line;
      if (override !== null) {
        line = override;
        override = null;
      } else {
        idx = skipIgnored(idx);
        if (idx >= lines.length || lines[idx].trim() === '...') break;
        line = lines[idx];
      }
      const indent = countIndent(line);
      if (indent !== mapIndent) break;
      const body = line.slice(indent);
      if (body === '-' || body.startsWith('- ')) break;
      const stripped = stripYamlComment(body);
      const colonIdx = findKeyColon(stripped, false);
      if (colonIdx === -1) {
        throw new Error(`Expected YAML mapping key on line ${idx + 1}: ${line}`);
      }
      const key = String(unquoteScalar(stripped.slice(0, colonIdx)));
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new Error(`Duplicate YAML mapping key '${key}' on line ${idx + 1}`);
      }
      let valRaw = stripped.slice(colonIdx + 1).trim();
      idx++;
      if (/^[|>][1-9]?[+-]?$/.test(valRaw)) {
        const block = readBlockScalar(idx, mapIndent, valRaw);
        obj[key] = block.value;
        idx = block.nextIdx;
      } else if (valRaw === '') {
        const nextIdx = skipIgnored(idx);
        if (nextIdx >= lines.length || lines[nextIdx].trim() === '...') {
          obj[key] = null;
          idx = nextIdx;
        } else {
          const nextIndent = countIndent(lines[nextIdx]);
          const nextTrimmed = lines[nextIdx].slice(nextIndent);
          if (nextIndent > mapIndent) {
            const child = parseBlock(nextIdx, mapIndent + 1);
            obj[key] = child.value;
            idx = child.nextIdx;
          } else if (nextIndent === mapIndent && (nextTrimmed === '-' || nextTrimmed.startsWith('- '))) {
            const seq = parseSequence(nextIdx, mapIndent);
            obj[key] = seq.value;
            idx = seq.nextIdx;
          } else {
            obj[key] = null;
            idx = nextIdx;
          }
        }
      } else {
        if ((valRaw.startsWith('[') || valRaw.startsWith('{')) && !isBalancedFlow(valRaw)) {
          while (idx < lines.length && !isBalancedFlow(valRaw)) {
            valRaw += ' ' + stripYamlComment(lines[idx]).trim();
            idx++;
          }
        }
        obj[key] = parseFlowValue(valRaw);
      }
    }
    return { value: obj, nextIdx: idx };
  }

  const result = parseBlock(0, 0);
  const trailingIdx = skipIgnored(result.nextIdx);
  if (trailingIdx < lines.length && lines[trailingIdx].trim() !== '...') {
    throw new Error(`Unexpected trailing or misindented YAML on line ${trailingIdx + 1}: ${lines[trailingIdx]}`);
  }
  return result.value;
}

function fail(message) {
  console.error(`${wfPath}: ${message}`);
  process.exit(1);
}

function assertExactStringSet(actual, expectedSorted, label) {
  if (!Array.isArray(actual)) {
    fail(`${label} must be an array, found ${typeof actual}`);
  }
  const seen = new Set();
  for (const item of actual) {
    if (typeof item !== 'string' || item.trim() === '') {
      fail(`${label} contains non-string or empty entry: ${JSON.stringify(item)}`);
    }
    if (seen.has(item)) {
      fail(`${label} contains duplicate entry '${item}'`);
    }
    seen.add(item);
  }
  const sorted = [...seen].sort();
  if (
    sorted.length !== expectedSorted.length ||
    sorted.some((val, index) => val !== expectedSorted[index])
  ) {
    fail(
      `${label} exact set mismatch: expected [${expectedSorted.join(', ')}], got [${sorted.join(', ')}]`,
    );
  }
}

let doc;
try {
  doc = parseYaml(fs.readFileSync(wfPath, 'utf8'));
} catch (err) {
  fail(`failed to parse YAML: ${err instanceof Error ? err.message : String(err)}`);
}

if (!doc || typeof doc !== 'object' || !doc.jobs || typeof doc.jobs !== 'object') {
  fail('missing top-level jobs mapping');
}

const buildJob = doc.jobs.build;
const mergeJob = doc.jobs.merge;
if (!buildJob || typeof buildJob !== 'object') fail('missing jobs.build');
if (!mergeJob || typeof mergeJob !== 'object') fail('missing jobs.merge');

assertExactStringSet(buildJob.strategy?.matrix?.target, EXPECTED_TARGETS, 'jobs.build.strategy.matrix.target');
assertExactStringSet(mergeJob.strategy?.matrix?.target, EXPECTED_TARGETS, 'jobs.merge.strategy.matrix.target');
assertExactStringSet(buildJob.strategy?.matrix?.arch, EXPECTED_ARCHES, 'jobs.build.strategy.matrix.arch');

const include = buildJob.strategy?.matrix?.include;
if (!Array.isArray(include)) {
  fail('jobs.build.strategy.matrix.include must be an array');
}
const archToPlatform = new Map();
for (const entry of include) {
  if (!entry || typeof entry !== 'object') {
    fail(`jobs.build.strategy.matrix.include contains invalid entry: ${JSON.stringify(entry)}`);
  }
  if (typeof entry.arch !== 'string' || typeof entry.platform !== 'string') {
    fail(`jobs.build.strategy.matrix.include entry must define string arch and platform: ${JSON.stringify(entry)}`);
  }
  if (typeof entry.runner !== 'string' || entry.runner.trim() === '') {
    fail(`jobs.build.strategy.matrix.include entry for '${entry.arch}' must define a non-empty runner`);
  }
  if (archToPlatform.has(entry.arch)) {
    fail(`jobs.build.strategy.matrix.include contains duplicate arch '${entry.arch}'`);
  }
  archToPlatform.set(entry.arch, entry.platform);
}
assertExactStringSet([...archToPlatform.keys()], EXPECTED_ARCHES, 'jobs.build.strategy.matrix.include[].arch');
for (const [arch, expectedPlatform] of Object.entries(EXPECTED_PLATFORMS)) {
  const actualPlatform = archToPlatform.get(arch);
  if (actualPlatform !== expectedPlatform) {
    fail(
      `jobs.build.strategy.matrix.include platform mismatch for '${arch}': expected '${expectedPlatform}', got '${actualPlatform}'`,
    );
  }
}

const mergeSteps = mergeJob.steps;
if (!Array.isArray(mergeSteps)) {
  fail('jobs.merge.steps must be an array');
}
const expectedGuard = `[[ \${#SOURCES[@]} -eq ${EXPECTED_ARCHES.length} ]]`;
const hasDigestGuard = mergeSteps.some(step => {
  if (!step || typeof step !== 'object' || typeof step.run !== 'string') return false;
  const activeLines = step.run
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'));
  const enforcesCount = activeLines.some(line => line.startsWith(expectedGuard));
  const publishesManifest = activeLines.some(line => line.startsWith('docker buildx imagetools create'));
  return enforcesCount && publishesManifest;
});
if (!hasDigestGuard) {
  fail(`jobs.merge.steps must enforce digest count guard '${expectedGuard}' alongside 'docker buildx imagetools create'`);
}
NODE
}

validate_publish_workflow_yaml "${PUBLISH_WF}"

# Negative & structural fixture tests: feed mutated copies of publish-images.yml into the exact same validator.
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

mutate_publish_wf() {
  local out_path="$1"
  local transform_js="$2"
  node - "${PUBLISH_WF}" "${out_path}" "${transform_js}" <<'NODE'
'use strict';
const fs = require('node:fs');
const [srcPath, outPath, transformJs] = process.argv.slice(2);
const original = fs.readFileSync(srcPath, 'utf8');
const transform = new Function('src', transformJs);
const mutated = transform(original);
if (typeof mutated !== 'string' || mutated === original) {
  console.error(`Fixture mutation produced no change for ${outPath}`);
  process.exit(1);
}
fs.writeFileSync(outPath, mutated, 'utf8');
NODE
}

assert_publish_wf_rejected() {
  local label="$1"
  local fixture_path="$2"
  local expected_pattern="$3"
  local err_file="${TMP_DIR}/err.log"
  if validate_publish_workflow_yaml "${fixture_path}" 2>"${err_file}"; then
    echo "Negative fixture unexpectedly passed (${label}): ${fixture_path}" >&2
    exit 1
  fi
  if ! grep -Eq "${expected_pattern}" "${err_file}"; then
    echo "Negative fixture (${label}) failed with unexpected diagnostic: $(cat "${err_file}")" >&2
    exit 1
  fi
}

# Negative 1: remove standalone `worker` from build `target:` (leaving `agent-worker` intact) -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg1-missing-build-worker.yml" \
  "return src.replace('target: [api, studio, worker, commerce-mcp, agent-worker]', 'target: [api, studio, commerce-mcp, agent-worker]');"
assert_publish_wf_rejected "missing standalone worker in build while agent-worker remains" \
  "${TMP_DIR}/neg1-missing-build-worker.yml" 'jobs\.build\.strategy\.matrix\.target'

# Negative 2: remove `agent-worker` from build `target:` (leaving `worker` intact) -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg2-missing-build-agent-worker.yml" \
  "return src.replace('target: [api, studio, worker, commerce-mcp, agent-worker]', 'target: [api, studio, worker, commerce-mcp]');"
assert_publish_wf_rejected "missing agent-worker in build while worker remains" \
  "${TMP_DIR}/neg2-missing-build-agent-worker.yml" 'jobs\.build\.strategy\.matrix\.target'

# Negative 3: remove `amd64` from build `arch:` and `include:` -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg3-missing-amd64.yml" \
  "return src.replace('arch: [amd64, arm64]', 'arch: [arm64]').replace(/\\s*- arch: amd64\\n\\s*platform: linux\\/amd64\\n\\s*runner: ubuntu-24\\.04/, '');"
assert_publish_wf_rejected "missing amd64 from arch and include" \
  "${TMP_DIR}/neg3-missing-amd64.yml" 'jobs\.build\.strategy\.matrix\.arch'

# Negative 4: remove `arm64` from build `arch:` and `include:` -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg4-missing-arm64.yml" \
  "return src.replace('arch: [amd64, arm64]', 'arch: [amd64]').replace(/\\s*- arch: arm64\\n\\s*platform: linux\\/arm64\\n\\s*runner: ubuntu-24\\.04-arm/, '');"
assert_publish_wf_rejected "missing arm64 from arch and include" \
  "${TMP_DIR}/neg4-missing-arm64.yml" 'jobs\.build\.strategy\.matrix\.arch'

# Negative 5: remove standalone `worker` from merge `target:` (leaving build intact) -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg5-missing-merge-worker.yml" \
  "const marker = 'target: [api, studio, worker, commerce-mcp, agent-worker]'; const idx = src.lastIndexOf(marker); return idx === -1 ? src : src.slice(0, idx) + 'target: [api, studio, commerce-mcp, agent-worker]' + src.slice(idx + marker.length);"
assert_publish_wf_rejected "missing standalone worker in merge while build remains intact" \
  "${TMP_DIR}/neg5-missing-merge-worker.yml" 'jobs\.merge\.strategy\.matrix\.target'

# Negative 6: mismatched platform in build.strategy.matrix.include -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg6-bad-include-platform.yml" \
  "return src.replace('platform: linux/arm64', 'platform: linux/amd64');"
assert_publish_wf_rejected "mismatched include platform mapping for arm64" \
  "${TMP_DIR}/neg6-bad-include-platform.yml" 'jobs\.build\.strategy\.matrix\.include platform mismatch'

# Negative 7: weakened merge digest count guard -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg7-bad-digest-guard.yml" \
  "return src.replace('[[ \${#SOURCES[@]} -eq 2 ]]', '[[ \${#SOURCES[@]} -eq 1 ]]');"
assert_publish_wf_rejected "weakened merge digest count guard" \
  "${TMP_DIR}/neg7-bad-digest-guard.yml" 'jobs\.merge\.steps must enforce digest count guard'

# Positive structural sanity: block-sequence YAML syntax + quoted target + comment must still pass!
mutate_publish_wf "${TMP_DIR}/pos-block-sequence.yml" \
  "return src.replace('target: [api, studio, worker, commerce-mcp, agent-worker]', 'target: # block sequence form\n          - api\n          - \"studio\"\n          - \x27worker\x27 # standalone worker\n          - commerce-mcp\n          - agent-worker');"
validate_publish_workflow_yaml "${TMP_DIR}/pos-block-sequence.yml"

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
