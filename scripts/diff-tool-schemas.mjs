#!/usr/bin/env node
/**
 * Release-time connector tool schema pin diff helper.
 *
 * Compares current `exportTop25ConnectTools()` (`connect-tool-digest/v1`) schema
 * hashes against either a baseline Git commit/ref (`--base <git-ref>`) or a JSON
 * snapshot file (`--snapshot <path>`), reporting added, removed, and re-hashed
 * connector tools so breaking `SCHEMA_HASH_MISMATCH` migrations are documented
 * explicitly before release.
 *
 * Usage:
 *   node scripts/diff-tool-schemas.mjs [--base <git-ref>] [--json] [--fail-on-change]
 *   node scripts/diff-tool-schemas.mjs --snapshot <path> [--json] [--fail-on-change]
 *   node scripts/diff-tool-schemas.mjs --write-snapshot <path>
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_GIT_BYTES = 16 * 1024 * 1024;
const ALGORITHM = 'connect-tool-digest/v1';

function usage() {
  return [
    'Usage: node scripts/diff-tool-schemas.mjs [options]',
    '',
    'Options:',
    '  --base <git-ref>          Compare current tools against a baseline Git ref/commit (default: HEAD)',
    '  --snapshot <path>         Compare current tools against a JSON snapshot file',
    '  --write-snapshot <path>   Write the current tool digest snapshot to a JSON file and exit',
    '  --json                    Print structured JSON output',
    '  --fail-on-change          Exit with status 2 if any tool was added, removed, or re-hashed',
    '  -h, --help                Show this help text',
    '',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    baseRef: undefined,
    snapshotPath: undefined,
    writeSnapshotPath: undefined,
    json: false,
    failOnChange: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    if (arg === '--base') opts.baseRef = nextValue();
    else if (arg === '--snapshot') opts.snapshotPath = nextValue();
    else if (arg === '--write-snapshot') opts.writeSnapshotPath = nextValue();
    else if (arg === '--json') opts.json = true;
    else if (arg === '--fail-on-change') opts.failOnChange = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (opts.baseRef && opts.snapshotPath) {
    throw new Error('--base and --snapshot are mutually exclusive');
  }
  if (!opts.baseRef && !opts.snapshotPath && !opts.writeSnapshotPath) {
    opts.baseRef = 'HEAD';
  }
  return opts;
}

function validateGitRef(ref) {
  if (typeof ref !== 'string' || ref.trim().length === 0) {
    throw new Error('Baseline git ref must be a non-empty string');
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('-')) {
    throw new Error(`Baseline git ref must not start with "-": "${trimmed}"`);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('Baseline git ref contains invalid control characters');
  }
  return trimmed;
}

function runGit(args, cwd = REPO_ROOT) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveCommitSha(ref, cwd = REPO_ROOT) {
  const safeRef = validateGitRef(ref);
  try {
    const sha = runGit(['rev-parse', '--verify', '--end-of-options', `${safeRef}^{commit}`], cwd).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
      throw new Error(`Unexpected commit hash for ${safeRef}: "${sha}"`);
    }
    return sha;
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '').trim() : '';
    throw new Error(`Failed to resolve --base ${safeRef} as a Git commit${stderr ? `: ${stderr}` : ''}`);
  }
}

function loadTypeScript() {
  const probeBases = [
    path.join(REPO_ROOT, 'packages/extensions/package.json'),
    path.join(REPO_ROOT, 'packages/config/package.json'),
    path.join(REPO_ROOT, 'package.json'),
  ];
  for (const pkgPath of probeBases) {
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      const ts = req('typescript');
      if (typeof ts?.transpileModule === 'function') return ts;
    } catch {
      // Try next workspace package.
    }
  }
  throw new Error('Unable to load TypeScript compiler from workspace node_modules. Run `pnpm install` first.');
}

function normalizeTools(rawTools) {
  if (!Array.isArray(rawTools)) {
    throw new Error('Expected an array of connector tool descriptors');
  }
  const map = new Map();
  for (const item of rawTools) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || typeof item.schemaHash !== 'string') {
      throw new Error('Invalid connector tool descriptor: requires string "name" and "schemaHash"');
    }
    if (map.has(item.name)) {
      throw new Error(`Duplicate connector tool descriptor: "${item.name}"`);
    }
    map.set(item.name, {
      name: item.name,
      schemaHash: item.schemaHash,
      connectorSlug: typeof item.connectorSlug === 'string' ? item.connectorSlug : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
      inputSchema: item.inputSchema,
      outputSchema: item.outputSchema,
      annotations: item.annotations,
    });
  }
  return map;
}

export async function loadCurrentTop25Tools(repoRoot = REPO_ROOT) {
  const distPath = path.join(repoRoot, 'packages/extensions/dist/index.js');
  if (!existsSync(distPath)) {
    throw new Error(
      `Missing ${path.relative(repoRoot, distPath)}. Run \`pnpm run build:js\` or \`pnpm --filter @archwayai/flows-extensions build\` first.`,
    );
  }
  const mod = await import(pathToFileURL(distPath).href);
  if (typeof mod.exportTop25ConnectTools !== 'function') {
    throw new Error('Built @archwayai/flows-extensions does not export exportTop25ConnectTools()');
  }
  return normalizeTools(mod.exportTop25ConnectTools());
}

export async function loadBaselineToolsFromGitRef(ref, repoRoot = REPO_ROOT) {
  const sha = resolveCommitSha(ref, repoRoot);
  const configPkgDir = path.join(repoRoot, 'packages/config');
  if (!existsSync(path.join(configPkgDir, 'dist/index.js'))) {
    throw new Error('Missing packages/config/dist/index.js. Run `pnpm run build:js` first.');
  }

  const listed = runGit(
    ['ls-tree', '-r', '--name-only', sha, '--', 'packages/extensions/src'],
    repoRoot,
  )
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.endsWith('.ts') && !line.endsWith('.d.ts'));

  const top25Rel = 'packages/extensions/src/connectors/top25.ts';
  if (!listed.includes(top25Rel)) {
    throw new Error(`Baseline commit ${sha.slice(0, 12)} does not contain ${top25Rel}`);
  }

  const ts = loadTypeScript();
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'archway-diff-tool-schemas-'));
  try {
    const outRoot = path.join(tempRoot, 'dist');
    mkdirSync(outRoot, { recursive: true });
    writeFileSync(path.join(tempRoot, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');

    const scopeDir = path.join(tempRoot, 'node_modules', '@archwayai');
    mkdirSync(scopeDir, { recursive: true });
    symlinkSync(configPkgDir, path.join(scopeDir, 'flows-config'), process.platform === 'win32' ? 'junction' : 'dir');

    const prefix = 'packages/extensions/src/';
    for (const relPath of listed) {
      if (!relPath.startsWith(prefix)) continue;
      const source = runGit(['show', `${sha}:${relPath}`], repoRoot);
      const subPath = relPath.slice(prefix.length);
      const outFile = path.join(outRoot, subPath.replace(/\.ts$/, '.js'));
      mkdirSync(path.dirname(outFile), { recursive: true });
      const transpiled = ts.transpileModule(source, {
        fileName: relPath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          esModuleInterop: true,
        },
      });
      writeFileSync(outFile, transpiled.outputText, 'utf8');
    }

    const top25Out = path.join(outRoot, 'connectors/top25.js');
    const mod = await import(`${pathToFileURL(top25Out).href}?sha=${sha}`);
    if (typeof mod.exportTop25ConnectTools !== 'function') {
      throw new Error(`Baseline commit ${sha.slice(0, 12)} does not export exportTop25ConnectTools()`);
    }
    return {
      baseline: { kind: 'git', ref, sha },
      tools: normalizeTools(mod.exportTop25ConnectTools()),
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function loadBaselineToolsFromSnapshot(snapshotPath) {
  const absPath = path.resolve(snapshotPath);
  const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
  let tools;
  if (Array.isArray(parsed)) {
    tools = normalizeTools(parsed);
  } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tools)) {
    tools = normalizeTools(parsed.tools);
  } else if (parsed && typeof parsed === 'object') {
    const entries = Object.entries(parsed).map(([name, schemaHash]) => ({ name, schemaHash }));
    tools = normalizeTools(entries);
  } else {
    throw new Error(`Unsupported snapshot format in ${absPath}`);
  }
  return {
    baseline: { kind: 'snapshot', path: absPath },
    tools,
  };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
}

function detectChangedFields(before, after) {
  const fields = [];
  for (const key of ['description', 'inputSchema', 'outputSchema', 'annotations']) {
    if (before[key] === undefined && after[key] === undefined) continue;
    if (stableJson(before[key]) !== stableJson(after[key])) {
      fields.push(key);
    }
  }
  return fields;
}

export function diffToolMaps(beforeMap, afterMap) {
  const allNames = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const added = [];
  const removed = [];
  const changed = [];

  for (const name of allNames) {
    const before = beforeMap.get(name);
    const after = afterMap.get(name);
    if (!before && after) {
      added.push({
        name,
        connectorSlug: after.connectorSlug,
        schemaHash: after.schemaHash,
      });
    } else if (before && !after) {
      removed.push({
        name,
        connectorSlug: before.connectorSlug,
        schemaHash: before.schemaHash,
      });
    } else if (before && after && before.schemaHash !== after.schemaHash) {
      changed.push({
        name,
        connectorSlug: after.connectorSlug ?? before.connectorSlug,
        oldSchemaHash: before.schemaHash,
        newSchemaHash: after.schemaHash,
        changedFields: detectChangedFields(before, after),
      });
    }
  }

  return {
    algorithm: ALGORITHM,
    totalBefore: beforeMap.size,
    totalAfter: afterMap.size,
    hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0,
    added,
    removed,
    changed,
  };
}

function formatTextReport(baseline, diff) {
  const baseLabel =
    baseline.kind === 'git'
      ? `${baseline.ref} (${baseline.sha.slice(0, 12)})`
      : baseline.path;
  const lines = [
    `Connector tool schema diff (${diff.algorithm})`,
    `Baseline: ${baseLabel} (${diff.totalBefore} tools) -> Current (${diff.totalAfter} tools)`,
  ];

  if (!diff.hasChanges) {
    lines.push('No connector tool schema hash changes detected (0 added, 0 removed, 0 re-hashed).');
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    `Summary: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} re-hashed`,
  );

  if (diff.changed.length > 0) {
    lines.push('', 'Re-hashed tools (existing pinned flows require repin):');
    for (const item of diff.changed) {
      const fieldsNote = item.changedFields.length > 0 ? ` [${item.changedFields.join(', ')}]` : '';
      lines.push(`  - ${item.name}${fieldsNote}`);
      lines.push(`      old: ${item.oldSchemaHash}`);
      lines.push(`      new: ${item.newSchemaHash}`);
    }
  }

  if (diff.added.length > 0) {
    lines.push('', 'Added tools:');
    for (const item of diff.added) {
      lines.push(`  + ${item.name} (${item.schemaHash})`);
    }
  }

  if (diff.removed.length > 0) {
    lines.push('', 'Removed tools:');
    for (const item of diff.removed) {
      lines.push(`  - ${item.name} (${item.schemaHash})`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usage());
    return 0;
  }

  const currentTools = await loadCurrentTop25Tools(REPO_ROOT);

  if (opts.writeSnapshotPath) {
    const outPath = path.resolve(opts.writeSnapshotPath);
    const snapshot = {
      algorithm: ALGORITHM,
      count: currentTools.size,
      tools: [...currentTools.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    };
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, path: outPath, count: currentTools.size }, null, 2)}\n`);
    } else {
      process.stdout.write(`Wrote ${currentTools.size} connector tool digests to ${outPath}\n`);
    }
    return 0;
  }

  const { baseline, tools: baselineTools } = opts.snapshotPath
    ? loadBaselineToolsFromSnapshot(opts.snapshotPath)
    : await loadBaselineToolsFromGitRef(opts.baseRef, REPO_ROOT);

  const diff = diffToolMaps(baselineTools, currentTools);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ baseline, ...diff }, null, 2)}\n`);
  } else {
    process.stdout.write(formatTextReport(baseline, diff));
  }

  if (opts.failOnChange && diff.hasChanges) {
    return 2;
  }
  return 0;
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
  main()
    .then(code => {
      process.exit(code);
    })
    .catch(err => {
      process.stderr.write(`diff-tool-schemas error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
