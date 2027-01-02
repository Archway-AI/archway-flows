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
 * runtime dependency publishability, packs each tarball into a temporary directory
 * via `pnpm pack` to inspect the exact archive contents and rewritten package.json
 * (verifying zero workspace:* protocol leaks and zero test/secret/buildinfo leakage),
 * unpacks all 4 tarballs into a clean consumer directory with real node_modules/.bin
 * symlinks, and executes every published bin entrypoint (including booting the
 * symlinked archway-commerce-mcp server on an ephemeral port and asserting /healthz).
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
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

function isDirectExecution(argv1, moduleUrl) {
  if (!argv1) return false;
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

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

function inspectPackedTarball(pkgSpec, pkgDir, requiredTargets, packDir, errors) {
  const prefix = `[${pkgSpec.name}]`;
  try {
    const pkgPackDir = mkdtempSync(path.join(packDir, 'pkg-'));
    execFileSync('pnpm', ['pack', '--pack-destination', pkgPackDir], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const tarballs = readdirSync(pkgPackDir).filter(file => file.endsWith('.tgz'));
    if (tarballs.length !== 1) {
      errors.push(`${prefix} Expected exactly 1 packed .tgz tarball, found ${tarballs.length}.`);
      return { fileCount: 0, tarballBytes: 0, tgzPath: null, packedPkg: null };
    }

    const tgzPath = path.join(pkgPackDir, tarballs[0]);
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

    return { fileCount: entries.length, tarballBytes, tgzPath, packedPkg };
  } catch (err) {
    const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '').trim() : '';
    errors.push(
      `${prefix} pnpm pack verification failed: ${err instanceof Error ? err.message : String(err)}${stderr ? ` (${stderr})` : ''}`,
    );
    return { fileCount: 0, tarballBytes: 0, tgzPath: null, packedPkg: null };
  }
}

function runSymlinkedBinCommand(binPath, args, cwd, env = process.env) {
  return execFileSync(binPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function verifyCommerceMcpServerViaSymlink(binPath, consumerDir, errors) {
  const token = 'npm-pack-symlink-smoke-0123456789';
  const child = spawn(binPath, [], {
    cwd: consumerDir,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_MODE: 'demo',
      COMMERCE_MCP_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });

  try {
    const listenPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for symlinked archway-commerce-mcp startup log (stderr: ${stderr.trim() || '<empty>'})`));
      }, 10_000);

      const onData = chunk => {
        stderr += chunk;
        for (const line of stderr.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed.service === 'archway-commerce-mcp' && typeof parsed.listen === 'string') {
              const portStr = parsed.listen.split(':').pop();
              const port = Number(portStr);
              if (Number.isInteger(port) && port > 0) {
                clearTimeout(timer);
                child.stderr.off('data', onData);
                resolve(port);
                return;
              }
            }
          } catch {
            // Keep reading until complete JSON line arrives.
          }
        }
      };

      child.stderr.on('data', onData);
      child.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Symlinked archway-commerce-mcp exited prematurely before listening (code=${code}, signal=${signal}, stdout=${JSON.stringify(stdout)}, stderr=${JSON.stringify(stderr)})`,
          ),
        );
      });
    });

    const healthResp = await fetch(`http://127.0.0.1:${listenPort}/healthz`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (healthResp.status !== 200) {
      errors.push(`[bin:archway-commerce-mcp] GET /healthz returned HTTP ${healthResp.status}, expected 200.`);
      return;
    }
    const health = await healthResp.json();
    if (health?.ok !== true || health?.availableToolCount !== 88) {
      errors.push(
        `[bin:archway-commerce-mcp] GET /healthz returned unexpected body: ${JSON.stringify(health)} (expected { ok: true, availableToolCount: 88 }).`,
      );
    }
  } catch (err) {
    errors.push(`[bin:archway-commerce-mcp] Symlinked server startup check failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => {
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore already-dead process.
          }
          resolve();
        }, 5_000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-dead process.
      }
      await exited;
    }
  }
}

async function verifyInstalledTarballBins(packedItems, errors) {
  const consumerDir = mkdtempSync(path.join(tmpdir(), 'flows-npm-consumer-'));
  const nodeModulesDir = path.join(consumerDir, 'node_modules');
  const binDir = path.join(nodeModulesDir, '.bin');
  mkdirSync(binDir, { recursive: true });

  try {
    const cliVersionByName = new Map();

    // 1. Unpack all 4 tarballs into consumerDir/node_modules/<name>, wire real external deps & .bin symlinks
    for (const item of packedItems) {
      if (!item.tgzPath || !item.packedPkg) continue;
      const destDir = path.join(nodeModulesDir, item.spec.name);
      mkdirSync(destDir, { recursive: true });
      execFileSync('tar', ['-xzf', item.tgzPath, '--strip-components=1', '-C', destDir], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      cliVersionByName.set(item.spec.name, item.packedPkg.version);

      const pkgRequire = createRequire(path.join(item.pkgDir, 'package.json'));
      for (const depName of Object.keys(item.packedPkg.dependencies ?? {})) {
        if (PUBLISHABLE_NAME_SET.has(depName)) continue;
        const depDest = path.join(nodeModulesDir, depName);
        if (existsSync(depDest)) continue;
        mkdirSync(path.dirname(depDest), { recursive: true });
        const depPkgJsonPath = pkgRequire.resolve(`${depName}/package.json`);
        symlinkSync(realpathSync(path.dirname(depPkgJsonPath)), depDest, 'dir');
      }

      const binEntries = typeof item.packedPkg.bin === 'string'
        ? { [item.spec.name]: item.packedPkg.bin }
        : (item.packedPkg.bin ?? {});
      for (const [binName, binTarget] of Object.entries(binEntries)) {
        const absTarget = path.join(destDir, normalizeRelativeTarget(binTarget));
        chmodSync(absTarget, 0o755);
        const linkPath = path.join(binDir, binName);
        const relTarget = path.relative(binDir, absTarget);
        symlinkSync(relTarget, linkPath);
        if (!lstatSync(linkPath).isSymbolicLink()) {
          errors.push(`[bin:${binName}] Expected ${linkPath} to be a real symlink.`);
        }
      }
    }

    // 2. Execute ALL THREE published symlinked executables
    const flowsBin = path.join(binDir, 'archway-flows');
    const sealBin = path.join(binDir, 'archway-commerce-mcp-seal');
    const mcpBin = path.join(binDir, 'archway-commerce-mcp');

    for (const [name, binPath] of [
      ['archway-flows', flowsBin],
      ['archway-commerce-mcp-seal', sealBin],
      ['archway-commerce-mcp', mcpBin],
    ]) {
      if (!existsSync(binPath)) {
        errors.push(`[bin:${name}] Missing installed .bin symlink at ${binPath}.`);
      }
    }
    if (errors.length > 0) return;

    try {
      const versionOut = runSymlinkedBinCommand(flowsBin, ['--version'], consumerDir).trim();
      const expectedVersion = cliVersionByName.get('@archwayai/flows-cli');
      if (!versionOut || !/^\d+\.\d+\.\d+/.test(versionOut) || (expectedVersion && !versionOut.includes(expectedVersion))) {
        errors.push(`[bin:archway-flows] Expected version output containing "${expectedVersion}", got ${JSON.stringify(versionOut)}.`);
      }
    } catch (err) {
      errors.push(`[bin:archway-flows] Symlinked --version execution failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const sealHelp = runSymlinkedBinCommand(sealBin, ['--help'], consumerDir).trim();
      if (!sealHelp || !sealHelp.includes('Usage:') || !sealHelp.includes('archway-commerce-mcp-seal')) {
        errors.push(`[bin:archway-commerce-mcp-seal] Symlinked --help returned unexpected output: ${JSON.stringify(sealHelp)}.`);
      }
    } catch (err) {
      errors.push(`[bin:archway-commerce-mcp-seal] Symlinked --help execution failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const mcpHelp = runSymlinkedBinCommand(mcpBin, ['--help'], consumerDir).trim();
      if (!mcpHelp || !mcpHelp.includes('Usage:') || !mcpHelp.includes('archway-commerce-mcp')) {
        errors.push(`[bin:archway-commerce-mcp] Symlinked --help returned unexpected output: ${JSON.stringify(mcpHelp)}.`);
      }
    } catch (err) {
      errors.push(`[bin:archway-commerce-mcp] Symlinked --help execution failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Boot archway-commerce-mcp via its symlinked bin on an ephemeral port and verify /healthz
    await verifyCommerceMcpServerViaSymlink(mcpBin, consumerDir, errors);
  } finally {
    rmSync(consumerDir, { recursive: true, force: true });
  }
}

/**
 * Independent clean-consumer installation test using real `npm install --ignore-scripts
 * --no-audit --no-fund --prefer-offline` against the 4 packed `.tgz` tarballs in a brand-new
 * temp directory with zero workspace references. Fails closed unless the caller explicitly
 * opts out via FLOWS_NPM_PACK_OFFLINE_ONLY=1.
 */
async function verifyRealNpmInstallConsumer(packedItems, errors) {
  if (process.env.FLOWS_NPM_PACK_OFFLINE_ONLY === '1') {
    return { ran: false };
  }

  const consumerDir = mkdtempSync(path.join(tmpdir(), 'flows-real-npm-consumer-'));
  try {
    const tgzByName = new Map();
    const versionByName = new Map();

    for (const item of packedItems) {
      if (!item.tgzPath || !item.packedPkg) {
        errors.push(`[real-npm-install] Missing packed tarball for ${item.spec.name}.`);
        return { ran: false };
      }
      tgzByName.set(item.spec.name, item.tgzPath);
      versionByName.set(item.spec.name, item.packedPkg.version);
    }

    // Declare the 4 packed .tgz tarballs as direct dependencies and bind transitive
    // @archwayai/* references via npm's "$<pkg>" override syntax so external deps (zod, pg)
    // resolve through real npm without contacting npmjs.org for unpublished @archwayai/* versions.
    const dependencies = {};
    const overrides = {};
    for (const [pkgName, tgzPath] of tgzByName.entries()) {
      dependencies[pkgName] = `file:${tgzPath}`;
      overrides[pkgName] = `$${pkgName}`;
    }
    writeFileSync(
      path.join(consumerDir, 'package.json'),
      `${JSON.stringify({ name: 'archway-flows-clean-npm-consumer', private: true, type: 'module', dependencies, overrides }, null, 2)}\n`,
      'utf8',
    );

    try {
      execFileSync(
        'npm',
        ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'],
        {
          cwd: consumerDir,
          encoding: 'utf8',
          timeout: 120_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err) {
      const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '').trim() : '';
      errors.push(
        `[real-npm-install] npm install failed in clean consumer directory: ${err instanceof Error ? err.message : String(err)}${stderr ? ` (${stderr})` : ''}`,
      );
      return { ran: true };
    }

    // Confirm installed packages are real unpacked directories (not workspace symlinks)
    for (const pkgSpec of PUBLISHABLE_PACKAGES) {
      const installedDir = path.join(consumerDir, 'node_modules', pkgSpec.name);
      if (!existsSync(installedDir) || lstatSync(installedDir).isSymbolicLink()) {
        errors.push(`[real-npm-install] Expected real unpacked directory at node_modules/${pkgSpec.name}.`);
      }
    }

    const binDir = path.join(consumerDir, 'node_modules', '.bin');
    const flowsBin = path.join(binDir, 'archway-flows');
    const sealBin = path.join(binDir, 'archway-commerce-mcp-seal');
    const mcpBin = path.join(binDir, 'archway-commerce-mcp');

    for (const [name, binPath] of [
      ['archway-flows', flowsBin],
      ['archway-commerce-mcp-seal', sealBin],
      ['archway-commerce-mcp', mcpBin],
    ]) {
      if (!existsSync(binPath)) {
        errors.push(`[real-npm-install:bin:${name}] Missing npm-installed bin at ${binPath}.`);
      }
    }
    if (errors.length > 0) return { ran: true };

    try {
      const versionOut = runSymlinkedBinCommand(flowsBin, ['--version'], consumerDir).trim();
      const expectedVersion = versionByName.get('@archwayai/flows-cli');
      if (!versionOut || !/^\d+\.\d+\.\d+/.test(versionOut) || (expectedVersion && !versionOut.includes(expectedVersion))) {
        errors.push(`[real-npm-install:bin:archway-flows] Expected version containing "${expectedVersion}", got ${JSON.stringify(versionOut)}.`);
      }
    } catch (err) {
      errors.push(`[real-npm-install:bin:archway-flows] --version failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const sealHelp = runSymlinkedBinCommand(sealBin, ['--help'], consumerDir).trim();
      if (!sealHelp || !sealHelp.includes('Usage:') || !sealHelp.includes('archway-commerce-mcp-seal')) {
        errors.push(`[real-npm-install:bin:archway-commerce-mcp-seal] --help returned unexpected output: ${JSON.stringify(sealHelp)}.`);
      }
    } catch (err) {
      errors.push(`[real-npm-install:bin:archway-commerce-mcp-seal] --help failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const mcpHelp = runSymlinkedBinCommand(mcpBin, ['--help'], consumerDir).trim();
      if (!mcpHelp || !mcpHelp.includes('Usage:') || !mcpHelp.includes('archway-commerce-mcp')) {
        errors.push(`[real-npm-install:bin:archway-commerce-mcp] --help returned unexpected output: ${JSON.stringify(mcpHelp)}.`);
      }
    } catch (err) {
      errors.push(`[real-npm-install:bin:archway-commerce-mcp] --help failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    await verifyCommerceMcpServerViaSymlink(mcpBin, consumerDir, errors);
    return { ran: true };
  } finally {
    rmSync(consumerDir, { recursive: true, force: true });
  }
}

export async function checkNpmPublishReadiness(root = REPO_ROOT) {
  const errors = [];
  const summary = [];
  const packRoot = mkdtempSync(path.join(tmpdir(), 'flows-npm-pack-'));
  const packedItems = [];
  let realNpmInstallRan = false;

  try {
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
      const packInfo = inspectPackedTarball(pkgSpec, pkgDir, requiredTargets, packRoot, errors);
      packedItems.push({ spec: pkgSpec, pkgDir, tgzPath: packInfo.tgzPath, packedPkg: packInfo.packedPkg });
      summary.push({
        name: pkgSpec.name,
        version: pkgJson.version,
        files: packInfo.fileCount,
        bytes: packInfo.tarballBytes,
      });
    }

    if (errors.length === 0) {
      await verifyInstalledTarballBins(packedItems, errors);
    }
    if (errors.length === 0) {
      const res = await verifyRealNpmInstallConsumer(packedItems, errors);
      realNpmInstallRan = res.ran;
    }
  } finally {
    rmSync(packRoot, { recursive: true, force: true });
  }

  return { errors, summary, realNpmInstallRan };
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  const { errors, summary, realNpmInstallRan } = await checkNpmPublishReadiness(REPO_ROOT);
  if (errors.length > 0) {
    for (const msg of errors) console.error(msg);
    process.exit(1);
  }
  const detail = summary
    .map(item => `${item.name}@${item.version} (${item.files} files, ${(item.bytes / 1024).toFixed(1)} KiB)`)
    .join(', ');
  const installMode = realNpmInstallRan
    ? 'synthetic symlink + real npm install consumer verified'
    : 'synthetic symlink verified (FLOWS_NPM_PACK_OFFLINE_ONLY=1 skipped real npm install)';
  console.log(
    `npm publish readiness OK (${summary.length}/4 packages, 3 bins + commerce-mcp /healthz 88 tools, ${installMode}): ${detail}.`,
  );
}
