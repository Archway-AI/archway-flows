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
  node - "${wf_path}" "${BASH:-bash}" <<'NODE'
'use strict';
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wfPath = process.argv[2];
const bashBin = process.argv[3] || 'bash';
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

class ValidationError extends Error {}

function fail(message) {
  throw new ValidationError(`${wfPath}: ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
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

function expandGitHubActionsMatrix(matrix, label, expectedBaseAxesSorted) {
  if (!isPlainObject(matrix)) {
    fail(`${label} must be a mapping`);
  }

  const baseAxisKeys = Object.keys(matrix)
    .filter(key => key !== 'include' && key !== 'exclude')
    .sort();

  const unexpectedAxes = baseAxisKeys.filter(key => !expectedBaseAxesSorted.includes(key));
  if (unexpectedAxes.length > 0) {
    fail(
      `${label} contains unsupported/unknown matrix key(s): [${unexpectedAxes.join(', ')}]`,
    );
  }

  for (const axis of baseAxisKeys) {
    if (!Array.isArray(matrix[axis]) || matrix[axis].length === 0) {
      fail(`${label}.${axis} must be a non-empty array`);
    }
  }

  // Step 1: Cartesian product across all declared base axes.
  let baseCombos = [Object.create(null)];
  for (const axis of baseAxisKeys) {
    const next = [];
    for (const combo of baseCombos) {
      for (const value of matrix[axis]) {
        const copy = Object.assign(Object.create(null), combo);
        copy[axis] = value;
        next.push(copy);
      }
    }
    baseCombos = next;
  }

  // Step 2: Apply GitHub Actions `exclude` filters against base combinations.
  let excludedCount = 0;
  if (Object.prototype.hasOwnProperty.call(matrix, 'exclude') && matrix.exclude !== undefined) {
    if (!Array.isArray(matrix.exclude)) {
      fail(`${label}.exclude must be an array`);
    }
    for (const entry of matrix.exclude) {
      if (!isPlainObject(entry)) {
        fail(`${label}.exclude contains non-object entry: ${JSON.stringify(entry)}`);
      }
    }
    const kept = [];
    for (const combo of baseCombos) {
      const matchedExclude = matrix.exclude.some(ex =>
        Object.entries(ex).every(
          ([k, v]) => Object.prototype.hasOwnProperty.call(combo, k) && deepEqual(combo[k], v),
        ),
      );
      if (matchedExclude) {
        excludedCount++;
      } else {
        kept.push(combo);
      }
    }
    baseCombos = kept;
  }

  // Step 3: Apply GitHub Actions `include` entries.
  // An include entry merges non-axis keys into every surviving base combination where none of its
  // base-axis keys conflict; if it matches no base combination, it creates a new combination.
  const baseKeySet = new Set(baseAxisKeys);
  const extraCombos = [];
  if (Object.prototype.hasOwnProperty.call(matrix, 'include') && matrix.include !== undefined) {
    if (!Array.isArray(matrix.include)) {
      fail(`${label}.include must be an array`);
    }
    for (const entry of matrix.include) {
      if (!isPlainObject(entry)) {
        fail(`${label}.include contains non-object entry: ${JSON.stringify(entry)}`);
      }
      let matchedAny = false;
      for (const combo of baseCombos) {
        let conflictsBase = false;
        for (const k of Object.keys(entry)) {
          if (baseKeySet.has(k) && !deepEqual(combo[k], entry[k])) {
            conflictsBase = true;
            break;
          }
        }
        if (!conflictsBase) {
          matchedAny = true;
          for (const [k, v] of Object.entries(entry)) {
            if (!baseKeySet.has(k)) {
              combo[k] = v;
            }
          }
        }
      }
      if (!matchedAny) {
        extraCombos.push(Object.assign(Object.create(null), entry));
      }
    }
  }

  return {
    combinations: [...baseCombos, ...extraCombos],
    excludedCount,
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function verifyMergeDigestGuardExecutable(mergeSteps) {
  const downloadStep = mergeSteps.find(
    step => isPlainObject(step) && typeof step.uses === 'string' && step.uses.startsWith('actions/download-artifact@'),
  );
  if (!downloadStep || !isPlainObject(downloadStep.with) || typeof downloadStep.with.path !== 'string' || downloadStep.with.path.trim() === '') {
    fail('jobs.merge.steps must include actions/download-artifact with a non-empty with.path');
  }
  const downloadPath = downloadStep.with.path.trim();

  const manifestStep = mergeSteps.find(
    step => isPlainObject(step) && step.name === 'Create multi-arch manifest and tags',
  );
  if (!manifestStep || typeof manifestStep.run !== 'string' || manifestStep.run.trim() === '') {
    fail("jobs.merge.steps must include 'Create multi-arch manifest and tags' step with a shell run script");
  }
  if (!isPlainObject(manifestStep.env) || typeof manifestStep.env.IMAGE_TAGS !== 'string' || manifestStep.env.IMAGE_TAGS.trim() === '') {
    fail("jobs.merge.steps 'Create multi-arch manifest and tags' must define env.IMAGE_TAGS");
  }

  const rawRun = manifestStep.run;
  if (!rawRun.includes(downloadPath)) {
    fail(`jobs.merge.steps 'Create multi-arch manifest and tags' run script does not read from download path '${downloadPath}'`);
  }
  if (!rawRun.includes('${{ matrix.target }}')) {
    fail("jobs.merge.steps 'Create multi-arch manifest and tags' run script must reference '${{ matrix.target }}'");
  }

  const TEST_TARGET = 'worker';
  const TEST_IMAGE = `ghcr.io/archway-ai/flows-${TEST_TARGET}`;
  const TEST_TAGS = ['sha-0123456789abcdef0123456789abcdef01234567', 'edge', 'v0.2.0'];
  const TEST_IMAGE_TAGS = TEST_TAGS.join(' ');
  const SYNTHETIC_DIGESTS = [
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    '1111111122222222333333334444444455555555666666667777777788888888',
    'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  ];

  const baseTmpCandidate = os.tmpdir();
  const baseTmp = /\s/.test(baseTmpCandidate) ? '/tmp' : baseTmpCandidate;
  const sandboxRoot = fs.mkdtempSync(path.join(baseTmp, 'flows-merge-guard-'));
  try {
    const stubBinDir = path.join(sandboxRoot, 'bin');
    fs.mkdirSync(stubBinDir, { recursive: true });
    const stubJsPath = path.join(stubBinDir, 'stub-docker.js');
    fs.writeFileSync(
      stubJsPath,
      [
        "'use strict';",
        "const fs = require('node:fs');",
        'const logPath = process.env.STUB_DOCKER_LOG;',
        'if (!logPath) process.exit(2);',
        "fs.appendFileSync(logPath, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');",
        '',
      ].join('\n'),
      'utf8',
    );
    const stubDockerPath = path.join(stubBinDir, 'docker');
    fs.writeFileSync(
      stubDockerPath,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(stubJsPath)} "$@"\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(stubDockerPath, 0o755);

    const systemPath = process.env.PATH && process.env.PATH.trim() !== '' ? process.env.PATH : '/usr/bin:/bin';

    for (const digestCount of [0, 1, 2, 3]) {
      const caseDir = path.join(sandboxRoot, `case-${digestCount}`);
      const digestsDir = path.join(caseDir, 'digests');
      fs.mkdirSync(digestsDir, { recursive: true });
      const activeDigests = SYNTHETIC_DIGESTS.slice(0, digestCount);
      for (const digest of activeDigests) {
        fs.writeFileSync(path.join(digestsDir, digest), '', 'utf8');
      }

      const renderedScript = rawRun
        .split('${{ matrix.target }}')
        .join(TEST_TARGET)
        .split(downloadPath)
        .join(digestsDir);

      if (/\$\{\{[^}]+\}\}/.test(renderedScript)) {
        fail(
          `jobs.merge.steps 'Create multi-arch manifest and tags' contains unexpected GitHub expression after substitution`,
        );
      }

      const scriptPath = path.join(caseDir, 'run.sh');
      fs.writeFileSync(scriptPath, renderedScript, { mode: 0o700 });
      const dockerLogPath = path.join(caseDir, 'docker.log');

      const res = spawnSync(bashBin, ['--noprofile', '--norc', scriptPath], {
        cwd: caseDir,
        env: {
          PATH: `${stubBinDir}:${systemPath}`,
          IMAGE_TAGS: TEST_IMAGE_TAGS,
          STUB_DOCKER_LOG: dockerLogPath,
        },
        encoding: 'utf8',
        timeout: 10000,
      });

      if (res.error) {
        fail(
          `jobs.merge.steps must enforce digest count guard (case ${digestCount} digest(s) failed to execute: ${res.error.message})`,
        );
      }

      const dockerCalls = fs.existsSync(dockerLogPath)
        ? fs
            .readFileSync(dockerLogPath, 'utf8')
            .split('\n')
            .filter(line => line.trim() !== '')
            .map(line => JSON.parse(line))
        : [];

      if (digestCount !== EXPECTED_ARCHES.length) {
        if (res.status === 0 || dockerCalls.length > 0) {
          fail(
            `jobs.merge.steps must enforce digest count guard (case ${digestCount} digest(s): expected non-zero exit and 0 docker calls, got exit=${res.status}, dockerCalls=${dockerCalls.length})`,
          );
        }
        continue;
      }

      if (res.status !== 0) {
        fail(
          `jobs.merge.steps must enforce digest count guard (case ${digestCount} digests: expected exit=0, got exit=${res.status}, stderr=${(res.stderr || '').trim()})`,
        );
      }
      if (dockerCalls.length !== 1) {
        fail(
          `jobs.merge.steps must enforce digest count guard (case ${digestCount} digests: expected exactly 1 docker call, got ${dockerCalls.length})`,
        );
      }

      const args = dockerCalls[0];
      if (args[0] !== 'buildx' || args[1] !== 'imagetools' || args[2] !== 'create') {
        fail(
          `jobs.merge.steps must invoke 'docker buildx imagetools create', got: docker ${args.join(' ')}`,
        );
      }

      const actualTags = [];
      const actualSources = [];
      for (let i = 3; i < args.length; i++) {
        if (args[i] === '-t') {
          if (i + 1 >= args.length) {
            fail(`jobs.merge.steps passed dangling -t flag to docker buildx imagetools create`);
          }
          actualTags.push(args[++i]);
        } else {
          actualSources.push(args[i]);
        }
      }

      const expectedTagArgs = TEST_TAGS.map(t => `${TEST_IMAGE}:${t}`);
      if (
        actualTags.length !== expectedTagArgs.length ||
        actualTags.some((val, idx) => val !== expectedTagArgs[idx])
      ) {
        fail(
          `jobs.merge.steps docker tag args mismatch: expected [${expectedTagArgs.join(', ')}], got [${actualTags.join(', ')}]`,
        );
      }

      const expectedSourceArgs = activeDigests.map(d => `${TEST_IMAGE}@sha256:${d}`).sort();
      const sortedActualSources = [...actualSources].sort();
      if (
        sortedActualSources.length !== expectedSourceArgs.length ||
        sortedActualSources.some((val, idx) => val !== expectedSourceArgs[idx])
      ) {
        fail(
          `jobs.merge.steps docker digest source args mismatch: expected [${expectedSourceArgs.join(', ')}], got [${sortedActualSources.join(', ')}]`,
        );
      }
    }
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

try {
  let doc;
  try {
    doc = parseYaml(fs.readFileSync(wfPath, 'utf8'));
  } catch (err) {
    fail(`failed to parse YAML: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isPlainObject(doc) || !isPlainObject(doc.jobs)) {
    fail('missing top-level jobs mapping');
  }

  const buildJob = doc.jobs.build;
  const mergeJob = doc.jobs.merge;
  if (!isPlainObject(buildJob)) fail('missing jobs.build');
  if (!isPlainObject(mergeJob)) fail('missing jobs.merge');

  const buildMatrix = buildJob.strategy?.matrix;
  const mergeMatrix = mergeJob.strategy?.matrix;
  if (!isPlainObject(buildMatrix)) fail('missing jobs.build.strategy.matrix');
  if (!isPlainObject(mergeMatrix)) fail('missing jobs.merge.strategy.matrix');

  assertExactStringSet(buildMatrix.target, EXPECTED_TARGETS, 'jobs.build.strategy.matrix.target');
  assertExactStringSet(mergeMatrix.target, EXPECTED_TARGETS, 'jobs.merge.strategy.matrix.target');
  assertExactStringSet(buildMatrix.arch, EXPECTED_ARCHES, 'jobs.build.strategy.matrix.arch');

  // Effective GitHub Actions matrix expansion for jobs.build (cartesian product - exclude + include).
  const buildExpanded = expandGitHubActionsMatrix(
    buildMatrix,
    'jobs.build.strategy.matrix',
    ['arch', 'target'],
  );
  const expectedBuildCount = EXPECTED_TARGETS.length * EXPECTED_ARCHES.length;
  const effectiveBuildByPair = new Map();
  for (const tuple of buildExpanded.combinations) {
    if (typeof tuple.target !== 'string' || typeof tuple.arch !== 'string') {
      fail(`jobs.build.strategy.matrix effective tuple missing string target/arch: ${JSON.stringify(tuple)}`);
    }
    const pairKey = `${tuple.target}/${tuple.arch}`;
    if (effectiveBuildByPair.has(pairKey)) {
      fail(`jobs.build.strategy.matrix effective expansion produced duplicate tuple '${pairKey}'`);
    }
    effectiveBuildByPair.set(pairKey, tuple);
  }

  const missingBuildPairs = [];
  for (const target of EXPECTED_TARGETS) {
    for (const arch of EXPECTED_ARCHES) {
      const pairKey = `${target}/${arch}`;
      if (!effectiveBuildByPair.has(pairKey)) {
        missingBuildPairs.push(pairKey);
      }
    }
  }
  if (missingBuildPairs.length > 0 || buildExpanded.combinations.length !== expectedBuildCount) {
    fail(
      `jobs.build.strategy.matrix effective expansion mismatch: expected ${expectedBuildCount} (target, arch) tuples, got ${buildExpanded.combinations.length}` +
        (missingBuildPairs.length > 0 ? ` (missing: ${missingBuildPairs.join(', ')})` : ''),
    );
  }

  for (const target of EXPECTED_TARGETS) {
    for (const arch of EXPECTED_ARCHES) {
      const tuple = effectiveBuildByPair.get(`${target}/${arch}`);
      const expectedPlatform = EXPECTED_PLATFORMS[arch];
      if (tuple.platform === undefined || tuple.platform === null) {
        fail(
          `jobs.build.strategy.matrix effective tuple (${target}, ${arch}) is missing required platform (expected '${expectedPlatform}')`,
        );
      }
      if (tuple.platform !== expectedPlatform) {
        fail(
          `jobs.build.strategy.matrix.include platform mismatch for (${target}, ${arch}): expected '${expectedPlatform}', got '${tuple.platform}'`,
        );
      }
      if (typeof tuple.runner !== 'string' || tuple.runner.trim() === '') {
        fail(
          `jobs.build.strategy.matrix effective tuple (${target}, ${arch}) must define a non-empty string runner`,
        );
      }
    }
  }

  // Effective GitHub Actions matrix expansion for jobs.merge (must cover all 5 targets with zero exclusions).
  const mergeExpanded = expandGitHubActionsMatrix(
    mergeMatrix,
    'jobs.merge.strategy.matrix',
    ['target'],
  );
  const effectiveMergeTargets = new Set();
  for (const tuple of mergeExpanded.combinations) {
    if (typeof tuple.target !== 'string' || tuple.target.trim() === '') {
      fail(`jobs.merge.strategy.matrix effective tuple missing string target: ${JSON.stringify(tuple)}`);
    }
    if (effectiveMergeTargets.has(tuple.target)) {
      fail(`jobs.merge.strategy.matrix effective expansion produced duplicate target '${tuple.target}'`);
    }
    effectiveMergeTargets.add(tuple.target);
  }
  const missingMergeTargets = EXPECTED_TARGETS.filter(t => !effectiveMergeTargets.has(t));
  if (
    mergeExpanded.excludedCount > 0 ||
    missingMergeTargets.length > 0 ||
    mergeExpanded.combinations.length !== EXPECTED_TARGETS.length
  ) {
    fail(
      `jobs.merge.strategy.matrix effective expansion mismatch: expected ${EXPECTED_TARGETS.length} targets with zero exclusions, got ${mergeExpanded.combinations.length} (excluded: ${mergeExpanded.excludedCount}` +
        (missingMergeTargets.length > 0 ? `, missing: ${missingMergeTargets.join(', ')}` : '') +
        ')',
    );
  }

  const mergeSteps = mergeJob.steps;
  if (!Array.isArray(mergeSteps)) {
    fail('jobs.merge.steps must be an array');
  }

  // Executable verification of the actual extracted merge manifest/digest-guard shell script.
  verifyMergeDigestGuardExecutable(mergeSteps);
} catch (err) {
  if (err instanceof ValidationError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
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

# Negative 7: weakened merge digest count guard (-eq 1) -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg7-bad-digest-guard.yml" \
  "return src.replace('[[ \${#SOURCES[@]} -eq 2 ]]', '[[ \${#SOURCES[@]} -eq 1 ]]');"
assert_publish_wf_rejected "weakened merge digest count guard (-eq 1)" \
  "${TMP_DIR}/neg7-bad-digest-guard.yml" 'jobs\.merge\.steps must enforce digest count guard'

# Negative 8: build.strategy.matrix.exclude drops worker -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg8-build-exclude-worker.yml" \
  "return src.replace('arch: [amd64, arm64]', 'arch: [amd64, arm64]\\n        exclude: [{ target: worker }]');"
assert_publish_wf_rejected "build.strategy.matrix.exclude drops worker" \
  "${TMP_DIR}/neg8-build-exclude-worker.yml" 'jobs\.build\.strategy\.matrix effective expansion mismatch.*worker/amd64.*worker/arm64'

# Negative 9: merge.strategy.matrix.exclude drops api -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg9-merge-exclude-api.yml" \
  "const marker = 'target: [api, studio, worker, commerce-mcp, agent-worker]'; const idx = src.lastIndexOf(marker); return idx === -1 ? src : src.slice(0, idx) + marker + '\\n        exclude: [{ target: api }]' + src.slice(idx + marker.length);"
assert_publish_wf_rejected "merge.strategy.matrix.exclude drops api" \
  "${TMP_DIR}/neg9-merge-exclude-api.yml" 'jobs\.merge\.strategy\.matrix effective expansion mismatch.*missing: api'

# Negative 10: target-restricted include entry (arm64 restricted to target: api) -> MUST FAIL!
mutate_publish_wf "${TMP_DIR}/neg10-target-restricted-include.yml" \
  "return src.replace('- arch: arm64\\n            platform: linux/arm64\\n            runner: ubuntu-24.04-arm', '- arch: arm64\\n            target: api\\n            platform: linux/arm64\\n            runner: ubuntu-24.04-arm');"
assert_publish_wf_rejected "target-restricted include entry restricts arm64 to api only" \
  "${TMP_DIR}/neg10-target-restricted-include.yml" 'jobs\.build\.strategy\.matrix effective tuple \(agent-worker, arm64\) is missing required platform'

# Negative 11: weakened merge digest guard with || true -> MUST FAIL when executed with 1 synthetic digest!
mutate_publish_wf "${TMP_DIR}/neg11-digest-guard-or-true.yml" \
  "return src.replace('[[ \${#SOURCES[@]} -eq 2 ]] || { echo \"Expected an image digest for each architecture\"; exit 1; }', '[[ \${#SOURCES[@]} -eq 2 ]] || true');"
assert_publish_wf_rejected "weakened merge digest guard with || true bypass" \
  "${TMP_DIR}/neg11-digest-guard-or-true.yml" 'jobs\.merge\.steps must enforce digest count guard \(case 1 digest\(s\): expected non-zero exit and 0 docker calls, got exit=0, dockerCalls=1\)'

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
