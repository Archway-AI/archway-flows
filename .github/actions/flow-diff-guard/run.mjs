#!/usr/bin/env node
/**
 * Archway Flows PR Diff Guard runtime.
 *
 * Compares changed *.flow.json and archway.flows.config.json files between two
 * Git commits using @archwayai/flows-config's envelope-capable diffFlowDocuments
 * engine, renders a Markdown governance report for $GITHUB_STEP_SUMMARY and PR
 * comments, writes structured outputs to $GITHUB_OUTPUT, and exits with status 2
 * when fail-on-risk is enabled and one or more risk flags are detected.
 *
 * Zero external runtime dependencies beyond Node.js built-ins and
 * @archwayai/flows-config. All Git commands run via execFileSync with argv
 * arrays (no shell interpolation).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STICKY_COMMENT_MARKER = '<!-- archway-flows-diff-guard -->';
export const DEFAULT_PATHS = '**/*.flow.json,**/archway.flows.config.json';
const MAX_BLOB_BYTES = 10 * 1024 * 1024;
const MAX_COMMENT_PAGES = 50;
const EMPTY_FLOW = Object.freeze({ nodes: [], edges: [] });
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const JSON_INTEGER_TOKEN_RE = /^-?(?:0|[1-9]\d*)$/;

function parseDiffMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'merge-base';
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'merge-base' || norm === 'direct') return norm;
  throw new Error(`Invalid diff-mode "${raw}": expected "merge-base" or "direct"`);
}

function parseBool(raw, defaultValue) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  throw new Error(`Invalid boolean value: "${raw}"`);
}

function parseJsonPreservingUnsafeIds(raw) {
  const initial = JSON.parse(raw);
  if (!/\d{16}/.test(raw)) return initial;

  let out = '';
  let lastCopied = 0;
  let mutated = false;
  let i = 0;
  const len = raw.length;

  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x22) {
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x5c) {
          i += 2;
        } else if (c === 0x22) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const start = i;
      if (raw.charCodeAt(i) === 0x2d) i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c >= 0x30 && c <= 0x39) i += 1;
        else break;
      }
      let isInteger = true;
      if (i < len && raw.charCodeAt(i) === 0x2e) {
        isInteger = false;
        i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x39) i += 1;
      }
      if (i < len && (raw.charCodeAt(i) === 0x65 || raw.charCodeAt(i) === 0x45)) {
        isInteger = false;
        i += 1;
        if (i < len && (raw.charCodeAt(i) === 0x2b || raw.charCodeAt(i) === 0x2d)) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x39) i += 1;
      }
      if (isInteger) {
        const token = raw.slice(start, i);
        const digitLen = token.startsWith('-') ? token.length - 1 : token.length;
        if (digitLen >= 16 && JSON_INTEGER_TOKEN_RE.test(token)) {
          const big = BigInt(token);
          if (big < MIN_SAFE_BIGINT || big > MAX_SAFE_BIGINT) {
            out += raw.slice(lastCopied, start);
            out += `"${token}"`;
            lastCopied = i;
            mutated = true;
          }
        }
      }
      continue;
    }
    i += 1;
  }

  if (!mutated) return initial;
  out += raw.slice(lastCopied);
  return JSON.parse(out);
}

export function compileGlob(pattern) {
  const normalized = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    if (/[.+^$()|[\]{}\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function buildPathMatcher(rawPaths) {
  const tokens = String(rawPaths || DEFAULT_PATHS)
    .split(/[\n,]/)
    .map(part => part.trim())
    .filter(Boolean);

  const positive = [];
  const negative = [];
  for (const token of tokens) {
    if (token.startsWith('!')) {
      const inner = token.slice(1).trim();
      if (inner) negative.push(compileGlob(inner));
    } else {
      positive.push(compileGlob(token));
    }
  }
  if (positive.length === 0) {
    for (const defToken of DEFAULT_PATHS.split(',')) {
      positive.push(compileGlob(defToken));
    }
  }
  return (filePath) => {
    const posixPath = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!positive.some(re => re.test(posixPath))) return false;
    if (negative.some(re => re.test(posixPath))) return false;
    return true;
  };
}

function validateGitRef(ref, label) {
  if (typeof ref !== 'string' || ref.trim().length === 0) {
    throw new Error(`${label} is required and must be a non-empty Git ref`);
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`${label} must not start with "-": "${trimmed}"`);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${label} contains invalid control characters`);
  }
  return trimmed;
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BLOB_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveCommitSha(ref, label, cwd) {
  const safeRef = validateGitRef(ref, label);
  try {
    const sha = runGit(['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`], cwd).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
      throw new Error(`Unexpected commit hash for ${label}: "${sha}"`);
    }
    return sha;
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '').trim() : '';
    throw new Error(`Failed to resolve ${label} (${safeRef}) as a Git commit${stderr ? `: ${stderr}` : ''}`);
  }
}

function resolveMergeBaseSha(baseSha, headSha, cwd) {
  try {
    const sha = runGit(['merge-base', baseSha, headSha], cwd).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
      throw new Error(`Unexpected merge-base commit hash: "${sha}"`);
    }
    return sha;
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '').trim() : '';
    throw new Error(
      `Failed to compute git merge-base between ${baseSha.slice(0, 8)} and ${headSha.slice(0, 8)} (ensure actions/checkout uses fetch-depth: 0, or pass --diff-mode direct)${stderr ? `: ${stderr}` : ''}`,
    );
  }
}

export function parseGitDiffNameStatusZ(raw) {
  const tokens = raw.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) break;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ status: code, oldPath, path: newPath });
      }
    } else {
      const filePath = tokens[i++];
      if (filePath !== undefined) {
        entries.push({ status: code, oldPath: filePath, path: filePath });
      }
    }
  }
  return entries;
}

function readGitBlob(commitSha, filePath, cwd) {
  return runGit(['show', `${commitSha}:${filePath}`], cwd);
}

function resolveNodeModulesConfigEntry(cwd) {
  let dir = path.resolve(cwd);
  while (true) {
    const pkgDir = path.join(dir, 'node_modules', '@archwayai', 'flows-config');
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
        const dotExport = pkg?.exports?.['.'];
        const entryRel =
          (typeof dotExport === 'string' ? dotExport : dotExport?.import ?? dotExport?.default) ??
          (typeof pkg?.main === 'string' ? pkg.main : 'dist/index.js');
        const entryAbs = path.resolve(pkgDir, entryRel);
        if (existsSync(entryAbs)) return entryAbs;
      } catch {
        // Fall through to default dist entry check.
      }
      const fallbackEntry = path.join(pkgDir, 'dist/index.js');
      if (existsSync(fallbackEntry)) return fallbackEntry;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function loadConfigModule(cwd, explicitPackage) {
  const candidates = [];
  const hasExplicit = Boolean(explicitPackage && explicitPackage.trim());
  if (hasExplicit) {
    const trimmed = explicitPackage.trim();
    if (trimmed.startsWith('.') || path.isAbsolute(trimmed)) {
      candidates.push(pathToFileURL(path.resolve(cwd, trimmed)).href);
    } else {
      candidates.push(trimmed);
    }
  } else {
    const repoFromAction = path.resolve(__dirname, '../../..', 'packages/config/dist/index.js');
    if (existsSync(repoFromAction)) {
      candidates.push(pathToFileURL(repoFromAction).href);
    }

    const repoFromCwd = path.resolve(cwd, 'packages/config/dist/index.js');
    if (existsSync(repoFromCwd) && repoFromCwd !== repoFromAction) {
      candidates.push(pathToFileURL(repoFromCwd).href);
    }

    const nmEntry = resolveNodeModulesConfigEntry(cwd);
    if (nmEntry) {
      const nmUrl = pathToFileURL(nmEntry).href;
      if (!candidates.includes(nmUrl)) {
        candidates.push(nmUrl);
      }
    }

    try {
      const req = createRequire(path.join(cwd, 'package.json'));
      const resolved = req.resolve('@archwayai/flows-config');
      const resolvedUrl = pathToFileURL(resolved).href;
      if (!candidates.includes(resolvedUrl)) {
        candidates.push(resolvedUrl);
      }
    } catch {
      // Fall through to ambient ESM import.
    }

    candidates.push('@archwayai/flows-config');
  }

  let lastError;
  for (const specifier of candidates) {
    try {
      const mod = await import(specifier);
      if (typeof mod.diffFlowDocuments === 'function') {
        return mod;
      }
      lastError = new Error(
        `Candidate "${specifier}" does not export diffFlowDocuments (legacy diffFlowDefinitions-only modules are unsupported)`,
      );
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    `Unable to load envelope-capable @archwayai/flows-config exporting diffFlowDocuments. Build packages/config or install a current @archwayai/flows-config. Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

function escapeMarkdownCell(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export function renderMarkdownReport({
  baseSha,
  headSha,
  results,
  riskCount,
  failOnRisk,
}) {
  const shortBase = baseSha.slice(0, 8);
  const shortHead = headSha.slice(0, 8);
  const changedCount = results.length;
  const lines = [STICKY_COMMENT_MARKER, '## Archway Flows Diff Guard', ''];

  if (changedCount === 0) {
    lines.push(
      `PASS: No matching flow files changed between \`${shortBase}\` and \`${shortHead}\`.`,
      '',
    );
    return lines.join('\n');
  }

  const verdict = riskCount === 0
    ? `PASS: \`${changedCount}\` flow file(s) inspected between \`${shortBase}\` and \`${shortHead}\` with \`0\` risk flags.`
    : `${failOnRisk ? 'BLOCKED' : 'WARNING'}: Detected \`${riskCount}\` governance risk flag(s) across \`${changedCount}\` flow file(s) (\`${shortBase}..${shortHead}\`).`;

  lines.push(verdict, '');
  lines.push('| Flow | Change | Nodes (+ / - / ~) | Edges (+ / -) | Risk Flags | Status |');
  lines.push('| --- | --- | --- | --- | ---: | --- |');

  for (const item of results) {
    const label = item.oldPath && item.oldPath !== item.path
      ? `${item.oldPath} -> ${item.path}`
      : item.path;
    const s = item.diff.summary;
    const nodesCell = `+${s.addedNodes} / -${s.removedNodes} / ~${s.modifiedNodes}`;
    const edgesCell = `+${s.addedEdges} / -${s.removedEdges}`;
    const statusCell = s.riskCount > 0 ? (failOnRisk ? 'RISK (blocked)' : 'RISK (warn)') : 'SAFE';
    lines.push(
      `| \`${escapeMarkdownCell(label)}\` | ${escapeMarkdownCell(item.changeType)} | ${nodesCell} | ${edgesCell} | ${s.riskCount} | ${statusCell} |`,
    );
  }

  const allRisks = results.flatMap(item =>
    item.diff.riskFlags.map(flag => ({
      flow: item.path,
      ...flag,
    })),
  );

  if (allRisks.length > 0) {
    lines.push('', '### Governance Risk Flags', '');
    lines.push('| Severity | Flow | Kind | Target | Detail |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const risk of allRisks) {
      lines.push(
        `| \`${escapeMarkdownCell(risk.severity.toUpperCase())}\` | \`${escapeMarkdownCell(risk.flow)}\` | \`${escapeMarkdownCell(risk.kind)}\` | \`${escapeMarkdownCell(risk.target)}\` | ${escapeMarkdownCell(risk.message)} |`,
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

function writeGitHubOutput(outputPath, values) {
  if (!outputPath) return;
  const chunks = [];
  for (const [key, rawValue] of Object.entries(values)) {
    const value = String(rawValue);
    if (value.includes('\n') || value.includes('\r')) {
      const delimiter = `EOF_${randomBytes(12).toString('hex')}`;
      chunks.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
    } else {
      chunks.push(`${key}=${value}\n`);
    }
  }
  appendFileSync(outputPath, chunks.join(''), 'utf8');
}

function writeGitHubStepSummary(summaryPath, markdown) {
  if (!summaryPath) return;
  appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
}

function parseNextLinkUrl(linkHeader, expectedOrigin) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*[^,]*\brel\s*=\s*["']?next["']?/i.exec(part);
    if (!match) continue;
    try {
      const parsed = new URL(match[1], expectedOrigin);
      if (parsed.origin === expectedOrigin) {
        return parsed.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function upsertPrComment(markdown, env) {
  const token = env.GITHUB_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  const eventPath = env.GITHUB_EVENT_PATH;
  const apiUrl = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const apiOrigin = new URL(apiUrl).origin;

  if (!token || !repository || !eventPath || !existsSync(eventPath)) {
    process.stderr.write('flow-diff-guard: skipping PR comment (missing GITHUB_TOKEN, GITHUB_REPOSITORY, or pull_request event payload).\n');
    return;
  }

  let prNumber = null;
  try {
    const payload = JSON.parse(readFileSync(eventPath, 'utf8'));
    if (typeof payload?.pull_request?.number === 'number') {
      prNumber = payload.pull_request.number;
    } else if (typeof payload?.number === 'number' && payload?.pull_request) {
      prNumber = payload.number;
    }
  } catch (err) {
    process.stderr.write(`flow-diff-guard: skipping PR comment (failed to parse GITHUB_EVENT_PATH: ${err instanceof Error ? err.message : String(err)}).\n`);
    return;
  }

  if (!prNumber) {
    process.stderr.write('flow-diff-guard: skipping PR comment (event is not a pull_request).\n');
    return;
  }

  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'user-agent': 'archway-flows-diff-guard',
    'x-github-api-version': '2022-11-28',
  };

  let existing;
  let page = 1;
  let nextUrl = `${apiUrl}/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=1`;
  const visitedUrls = new Set();

  while (nextUrl && page <= MAX_COMMENT_PAGES) {
    if (visitedUrls.has(nextUrl)) break;
    visitedUrls.add(nextUrl);

    const listRes = await fetch(nextUrl, { headers });
    if (!listRes.ok) {
      throw new Error(`Failed to list PR comments (HTTP ${listRes.status})`);
    }
    const comments = await listRes.json();
    if (!Array.isArray(comments)) break;

    const match = comments.find(
      comment => typeof comment?.body === 'string' && comment.body.includes(STICKY_COMMENT_MARKER),
    );
    if (match) {
      existing = match;
      break;
    }

    const linkHeader = listRes.headers?.get?.('link') ?? null;
    if (linkHeader !== null && linkHeader.trim().length > 0) {
      nextUrl = parseNextLinkUrl(linkHeader, apiOrigin);
    } else if (comments.length >= 100) {
      page += 1;
      nextUrl = `${apiUrl}/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`;
      continue;
    } else {
      nextUrl = null;
    }
    page += 1;
  }

  if (existing && typeof existing.id === 'number') {
    const updateUrl = `${apiUrl}/repos/${repository}/issues/comments/${existing.id}`;
    const updateRes = await fetch(updateUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body: markdown }),
    });
    if (!updateRes.ok) {
      throw new Error(`Failed to update PR comment #${existing.id} (HTTP ${updateRes.status})`);
    }
  } else {
    const createUrl = `${apiUrl}/repos/${repository}/issues/${prNumber}/comments`;
    const createRes = await fetch(createUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: markdown }),
    });
    if (!createRes.ok) {
      throw new Error(`Failed to create PR comment (HTTP ${createRes.status})`);
    }
  }
}

function parseCliArgs(argv, env) {
  const opts = {
    baseRef: env.INPUT_BASE_REF || 'HEAD~1',
    headRef: env.INPUT_HEAD_REF || 'HEAD',
    diffMode: parseDiffMode(env.INPUT_DIFF_MODE || 'merge-base'),
    paths: env.INPUT_PATHS || DEFAULT_PATHS,
    failOnRisk: parseBool(env.INPUT_FAIL_ON_RISK, true),
    includeLayout: parseBool(env.INPUT_INCLUDE_LAYOUT, false),
    commentPr: parseBool(env.INPUT_COMMENT_PR, false),
    cwd: path.resolve(env.INPUT_WORKING_DIRECTORY || process.cwd()),
    configPackage: env.INPUT_CONFIG_PACKAGE || '',
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === '--base-ref') opts.baseRef = nextValue();
    else if (arg === '--head-ref') opts.headRef = nextValue();
    else if (arg === '--diff-mode') opts.diffMode = parseDiffMode(nextValue());
    else if (arg === '--paths') opts.paths = nextValue();
    else if (arg === '--fail-on-risk') opts.failOnRisk = true;
    else if (arg === '--no-fail-on-risk') opts.failOnRisk = false;
    else if (arg === '--include-layout') opts.includeLayout = true;
    else if (arg === '--comment-pr') opts.commentPr = true;
    else if (arg === '--cwd') opts.cwd = path.resolve(nextValue());
    else if (arg === '--config-package') opts.configPackage = nextValue();
    else if (arg === '--json') opts.json = true;
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        'Usage: node .github/actions/flow-diff-guard/run.mjs [--base-ref <ref>] [--head-ref <ref>] [--diff-mode merge-base|direct] [--paths <globs>] [--fail-on-risk|--no-fail-on-risk] [--include-layout] [--comment-pr] [--cwd <dir>] [--json]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

export async function runFlowDiffGuard(options, env = process.env) {
  const configMod = await loadConfigModule(options.cwd, options.configPackage);
  const diffFlowDocuments = configMod.diffFlowDocuments;
  if (typeof diffFlowDocuments !== 'function') {
    throw new Error('Loaded @archwayai/flows-config module does not export diffFlowDocuments');
  }
  const requestedBaseSha = resolveCommitSha(options.baseRef, 'base-ref', options.cwd);
  const headSha = resolveCommitSha(options.headRef, 'head-ref', options.cwd);
  const diffMode = parseDiffMode(options.diffMode ?? 'merge-base');
  const baseSha =
    diffMode === 'merge-base'
      ? resolveMergeBaseSha(requestedBaseSha, headSha, options.cwd)
      : requestedBaseSha;
  const matchesPath = buildPathMatcher(options.paths);

  const rawNameStatus = runGit(
    ['diff', '--name-status', '-M', '-z', baseSha, headSha, '--'],
    options.cwd,
  );
  const entries = parseGitDiffNameStatusZ(rawNameStatus);

  const results = [];
  for (const entry of entries) {
    const oldMatched = matchesPath(entry.oldPath);
    const newMatched = matchesPath(entry.path);
    if (!oldMatched && !newMatched) continue;

    let changeType;
    let beforeDoc;
    let afterDoc;
    let displayPath = entry.path;
    let displayOldPath = entry.oldPath;

    if (entry.status === 'A' || (entry.status === 'C' && newMatched) || (entry.status === 'R' && !oldMatched && newMatched)) {
      changeType = 'added';
      beforeDoc = EMPTY_FLOW;
      const rawAfter = readGitBlob(headSha, entry.path, options.cwd);
      try {
        afterDoc = parseJsonPreservingUnsafeIds(rawAfter);
      } catch (err) {
        throw new Error(`Invalid JSON in added flow ${entry.path} at ${headSha.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      displayOldPath = entry.path;
    } else if (entry.status === 'D' || (entry.status === 'R' && oldMatched && !newMatched)) {
      changeType = 'deleted';
      const rawBefore = readGitBlob(baseSha, entry.oldPath, options.cwd);
      try {
        beforeDoc = parseJsonPreservingUnsafeIds(rawBefore);
      } catch (err) {
        throw new Error(`Invalid JSON in deleted flow ${entry.oldPath} at ${baseSha.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      afterDoc = EMPTY_FLOW;
      displayPath = entry.oldPath;
      displayOldPath = entry.oldPath;
    } else {
      changeType = entry.status === 'R' ? 'renamed' : 'modified';
      const rawBefore = readGitBlob(baseSha, entry.oldPath, options.cwd);
      const rawAfter = readGitBlob(headSha, entry.path, options.cwd);
      try {
        beforeDoc = parseJsonPreservingUnsafeIds(rawBefore);
      } catch (err) {
        throw new Error(`Invalid JSON in baseline flow ${entry.oldPath} at ${baseSha.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        afterDoc = parseJsonPreservingUnsafeIds(rawAfter);
      } catch (err) {
        throw new Error(`Invalid JSON in updated flow ${entry.path} at ${headSha.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const diff = diffFlowDocuments(beforeDoc, afterDoc, {
      includeLayout: options.includeLayout,
    });
    results.push({
      path: displayPath,
      oldPath: displayOldPath,
      changeType,
      diff,
    });
  }

  results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const changedCount = results.length;
  const riskCount = results.reduce((sum, item) => sum + item.diff.summary.riskCount, 0);
  const hasRiskFlags = riskCount > 0;
  const summaryMarkdown = renderMarkdownReport({
    baseSha,
    headSha,
    results,
    riskCount,
    failOnRisk: options.failOnRisk,
  });

  writeGitHubStepSummary(env.GITHUB_STEP_SUMMARY, summaryMarkdown);
  writeGitHubOutput(env.GITHUB_OUTPUT, {
    'changed-count': String(changedCount),
    'risk-count': String(riskCount),
    'has-risk-flags': hasRiskFlags ? 'true' : 'false',
    'summary-markdown': summaryMarkdown,
  });

  let commentWarning = null;
  if (options.commentPr) {
    try {
      await upsertPrComment(summaryMarkdown, env);
    } catch (err) {
      commentWarning = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `flow-diff-guard: warning: failed to post/update PR comment (${commentWarning}); preserving governance exit status.\n`,
      );
    }
  }

  const exitCode = options.failOnRisk && hasRiskFlags ? 2 : 0;
  return {
    baseSha,
    requestedBaseSha,
    headSha,
    diffMode,
    changedCount,
    riskCount,
    hasRiskFlags,
    failOnRisk: options.failOnRisk,
    exitCode,
    commentWarning,
    summaryMarkdown,
    results,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const argvPath = path.resolve(process.argv[1]);
  if (argvPath === __filename) return true;
  try {
    return realpathSync(argvPath) === realpathSync(__filename);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const options = parseCliArgs(process.argv.slice(2), process.env);
    const report = await runFlowDiffGuard(options, process.env);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({
        ok: report.exitCode === 0,
        baseSha: report.baseSha,
        headSha: report.headSha,
        changedCount: report.changedCount,
        riskCount: report.riskCount,
        hasRiskFlags: report.hasRiskFlags,
        files: report.results.map(item => ({
          path: item.path,
          oldPath: item.oldPath,
          changeType: item.changeType,
          summary: item.diff.summary,
          riskFlags: item.diff.riskFlags,
        })),
      }, null, 2)}\n`);
    } else {
      process.stdout.write(report.summaryMarkdown);
    }
    if (report.exitCode === 2) {
      process.stderr.write(`flow-diff-guard: risk gate failed with ${report.riskCount} governance risk flag(s).\n`);
    }
    process.exit(report.exitCode);
  } catch (err) {
    process.stderr.write(`flow-diff-guard error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
