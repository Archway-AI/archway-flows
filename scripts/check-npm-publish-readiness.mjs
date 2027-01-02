#!/usr/bin/env node
/**
 * Verifies public npm packaging readiness for all publishable Archway Flows packages:
 *   - @archwayai/flows-config
 *   - @archwayai/flows-extensions
 *   - @archwayai/flows-cli
 *   - @archwayai/flows-commerce-mcp
 *
 * Checks required package.json metadata, Apache-2.0 licensing, clean files globs,
 * valid built main/types/bin/exports targets (including Node shebangs on bin files),
 * runtime dependency publishability, and packs each tarball into a temporary directory
 * via `pnpm pack` to inspect the exact archive contents and rewritten package.json
 * (verifying zero workspace:* protocol leaks and zero test/secret/buildinfo leakage).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const PUBLISHABLE_PACKAGES = [
  { dir: 'packages/config', name: '@archwayai/flows-config' },
  { dir: 'packages/extensions', name: '@archwayai/flows-extensions' },
  { dir: 'packages/cli', name: '@archwayai/flows-cli' },
  { dir: 'packages/commerce-mcp', name: '@archwayai/flows-commerce-mcp' },
];

const PUBLISHABLE_NAME_SET = new Set(PUBLISHABLE_PACKAGES.map(pkg => pkg.name));

const EXPECTED_REPO_URL = 'https://github.com/Archway-AI/archway-flows.git';
const EXPECTED_HOMEPAGE = 'https://github.com/Archway-AI/archway-flows#readme';
const EXPECTED_BUGS_URL = 'https://github.com/Archway-AI/archway-flows/issues';

const FORBIDDEN_TARBALL_PATTERNS = [
  { id: 'tsbuildinfo', re: /\.tsbuildinfo$/i },
  { id: 'dotenv', re: /(?:^|\/)\.env(?:\.|$)/i },
  { id: 'private-key', re: /\.(?:pem|key|p12|pfx)$/i },
  { id: 'vault-file', re: /(?:^|\/)vault[^/]*\.json$/i },
  { id: 'test-dir', re: /(?:^|\/)(?:test|tests|__tests__)\//i },
  { id: 'test-file', re: /\.(?:test|spec)\.[cm]?[jt]sx?$/i },
  { id: 'src-dir', re: /(?:^|\/)src\//i },
  { id: 'node-modules', re: /(?:^|\/)node_modules\//i },
  { id: 'ds-store', re: /(?:^|\/)\.DS_Store$/ },
  { id: 'tsconfig', re: /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/i },
];

function collectExportTargets(exportsField, out = new Set()) {
  if (typeof exportsField === 'string') {
    out.add(exportsField);
    return out;
  }
  if (Array.isArray(exportsField)) {
    for (const item of exportsField) collectExportTargets(item, out);
    return out;
  }
  if (exportsField && typeof exportsField === 'object') {
    for (const value of Object.values(exportsField)) {
      collectExportTargets(value, out);
    }
  }
  return out;
}

function normalizeRelativeTarget(target) {
  return String(target).replace(/^\.\//, '');
}

function validateManifest(pkgSpec, pkgDir, pkgJson, errors) {
  const prefix = `[${pkgSpec.name}]`;

  if (pkgJson.name !== pkgSpec.name) {
    errors.push(`${prefix} Expected name "${pkgSpec.name}", found "${pkgJson.name}".`);
  }
  if (pkgJson.private === true) {
    errors.push(`${prefix} Publishable package must not set "private": true.`);
  }
  if (typeof pkgJson.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkgJson.version)) {
    errors.push(`${prefix} Invalid or missing semver version: "${pkgJson.version}".`);
  }
  if (typeof pkgJson.description !== 'string' || pkgJson.description.trim().length < 16) {
    errors.push(`${prefix} Missing or too-short "description".`);
  }
  if (pkgJson.license !== 'Apache-2.0') {
    errors.push(`${prefix} Expected license "Apache-2.0", found "${pkgJson.license}".`);
  }
  if (pkgJson.type !== 'module') {
    errors.push(`${prefix} Expected "type": "module", found "${pkgJson.type}".`);
  }
  if (pkgJson.publishConfig?.access !== 'public') {
    errors.push(`${prefix} Expected publishConfig.access === "public".`);
  }
  if (
    pkgJson.repository?.type !== 'git' ||
    pkgJson.repository?.url !== EXPECTED_REPO_URL ||
    pkgJson.repository?.directory !== pkgSpec.dir
  ) {
    errors.push(
      `${prefix} repository must be { type: "git", url: "${EXPECTED_REPO_URL}", directory: "${pkgSpec.dir}" }.`,
    );
  }
  if (pkgJson.homepage !== EXPECTED_HOMEPAGE) {
    errors.push(`${prefix} Expected homepage "${EXPECTED_HOMEPAGE}", found "${pkgJson.homepage}".`);
  }
  const bugsUrl = typeof pkgJson.bugs === 'string' ? pkgJson.bugs : pkgJson.bugs?.url;
  if (bugsUrl !== EXPECTED_BUGS_URL) {
    errors.push(`${prefix} Expected bugs.url "${EXPECTED_BUGS_URL}", found "${bugsUrl}".`);
  }
  if (!Array.isArray(pkgJson.keywords) || pkgJson.keywords.length < 3) {
    errors.push(`${prefix} Expected at least 3 npm keywords.`);
  }
  if (typeof pkgJson.engines?.node !== 'string' || !pkgJson.engines.node.trim()) {
    errors.push(`${prefix} Missing engines.node constraint.`);
  }
  if (!Array.isArray(pkgJson.files) || pkgJson.files.length === 0) {
    errors.push(`${prefix} Must declare an explicit "files" allowlist.`);
  } else {
    if (!pkgJson.files.includes('dist')) {
      errors.push(`${prefix} "files" must include "dist".`);
    }
    const excludesBuildInfo = pkgJson.files.some(entry => entry.includes('tsbuildinfo') && entry.startsWith('!'));
    if (!excludesBuildInfo) {
      errors.push(`${prefix} "files" must exclude *.tsbuildinfo artifacts (for example "!dist/**/*.tsbuildinfo").`);
    }
    for (const entry of pkgJson.files) {
      if (entry.startsWith('!')) continue;
      const fullPath = path.join(pkgDir, entry);
      if (!existsSync(fullPath)) {
        errors.push(`${prefix} "files" entry "${entry}" does not exist on disk.`);
      }
    }
  }

  // Runtime dependencies on @archwayai/* must all be publishable packages (devDependencies may reference workspace-only tools).
  for (const [depName] of Object.entries(pkgJson.dependencies ?? {})) {
    if (depName.startsWith('@archwayai/') && !PUBLISHABLE_NAME_SET.has(depName)) {
      errors.push(`${prefix} Runtime dependency "${depName}" is not in the publishable package set.`);
    }
  }

  // Verify declared entrypoints (main, types, bin, exports) exist on disk after build.
  const requiredTargets = new Set();
  if (typeof pkgJson.main === 'string') requiredTargets.add(pkgJson.main);
  else errors.push(`${prefix} Missing "main" entrypoint.`);

  if (typeof pkgJson.types === 'string') requiredTargets.add(pkgJson.types);
  else errors.push(`${prefix} Missing "types" entrypoint.`);

  if (pkgJson.exports !== undefined) {
    for (const target of collectExportTargets(pkgJson.exports)) {
      requiredTargets.add(target);
    }
  }

  const binEntries = typeof pkgJson.bin === 'string'
    ? { [pkgSpec.name]: pkgJson.bin }
    : (pkgJson.bin ?? {});
  for (const [binName, binTarget] of Object.entries(binEntries)) {
    requiredTargets.add(binTarget);
    const absBin = path.join(pkgDir, binTarget);
    if (existsSync(absBin)) {
      const firstLine = readFileSync(absBin, 'utf8').split('\n')[0]?.trim() ?? '';
      if (!firstLine.startsWith('#!/usr/bin/env node')) {
        errors.push(`${prefix} bin "${binName}" (${binTarget}) must start with "#!/usr/bin/env node".`);
      }
    }
  }

  for (const target of requiredTargets) {
    const abs = path.join(pkgDir, target);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      errors.push(`${prefix} Declared entrypoint "${target}" is missing on disk (run pnpm run build:js first).`);
    }
  }

  return requiredTargets;
}

function inspectPackedTarball(pkgSpec, pkgDir, requiredTargets, errors) {
  const prefix = `[${pkgSpec.name}]`;
  const packDir = mkdtempSync(path.join(tmpdir(), 'flows-npm-pack-'));
  try {
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const tarballs = readdirSync(packDir).filter(file => file.endsWith('.tgz'));
    if (tarballs.length !== 1) {
      errors.push(`${prefix} Expected exactly 1 packed .tgz tarball, found ${tarballs.length}.`);
      return { fileCount: 0, tarballBytes: 0 };
    }

    const tgzPath = path.join(packDir, tarballs[0]);
    const tarballBytes = statSync(tgzPath).size;
    const rawEntries = execFileSync('tar', ['-tzf', tgzPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entries = rawEntries
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);

    const entrySet = new Set(entries);
    for (const entry of entries) {
      const rel = entry.replace(/^package\//, '');
      for (const rule of FORBIDDEN_TARBALL_PATTERNS) {
        if (rule.re.test(rel)) {
          errors.push(`${prefix} Packed tarball leaks forbidden ${rule.id} artifact: "${rel}".`);
        }
      }
    }

    for (const target of requiredTargets) {
      const packedTarget = `package/${normalizeRelativeTarget(target)}`;
      if (!entrySet.has(packedTarget)) {
        errors.push(`${prefix} Packed tarball is missing declared entrypoint "${packedTarget}".`);
      }
    }

    const packedPkgRaw = execFileSync('tar', ['-xOf', tgzPath, 'package/package.json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const packedPkg = JSON.parse(packedPkgRaw);
    for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [depName, depRange] of Object.entries(packedPkg[depField] ?? {})) {
        if (typeof depRange === 'string' && depRange.startsWith('workspace:')) {
          errors.push(
            `${prefix} Packed package.json still contains unresolved "${depName}": "${depRange}" in ${depField}.`,
          );
        }
      }
    }

    return { fileCount: entries.length, tarballBytes };
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '').trim() : '';
    errors.push(
      `${prefix} pnpm pack verification failed: ${err instanceof Error ? err.message : String(err)}${stderr ? ` (${stderr})` : ''}`,
    );
    return { fileCount: 0, tarballBytes: 0 };
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

export function checkNpmPublishReadiness(root = REPO_ROOT) {
  const errors = [];
  const summary = [];

  for (const pkgSpec of PUBLISHABLE_PACKAGES) {
    const pkgDir = path.join(root, pkgSpec.dir);
    const pkgPath = path.join(pkgDir, 'package.json');
    if (!existsSync(pkgPath)) {
      errors.push(`[${pkgSpec.name}] Missing ${pkgSpec.dir}/package.json.`);
      continue;
    }
    let pkgJson;
    try {
      pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch (err) {
      errors.push(`[${pkgSpec.name}] Failed to parse package.json: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const requiredTargets = validateManifest(pkgSpec, pkgDir, pkgJson, errors);
    const packInfo = inspectPackedTarball(pkgSpec, pkgDir, requiredTargets, errors);
    summary.push({
      name: pkgSpec.name,
      version: pkgJson.version,
      files: packInfo.fileCount,
      bytes: packInfo.tarballBytes,
    });
  }

  return { errors, summary };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const { errors, summary } = checkNpmPublishReadiness(REPO_ROOT);
  if (errors.length > 0) {
    for (const msg of errors) console.error(msg);
    process.exit(1);
  }
  const detail = summary
    .map(item => `${item.name}@${item.version} (${item.files} files, ${(item.bytes / 1024).toFixed(1)} KiB)`)
    .join(', ');
  console.log(`npm publish readiness OK (${summary.length}/4 packages verified): ${detail}.`);
}
