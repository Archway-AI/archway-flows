#!/usr/bin/env node
/**
 * Automated verification for all cloud deployment manifests in deploy/cloud/
 * (fly.toml, render.yaml, digitalocean-app.yaml, railway.json + README.md)
 * and the single-host deploy/single-host/up.sh pull-vs-startup failure contract.
 *
 * Exercises the ACTUAL compiled parseIngressConfig() and proxy/forwarded-IP parsers
 * from apps/api/dist/ plus exact mirrors of crates/flows-worker/src/main.rs startup checks
 * (configure_blob_store, connect_bindings, ConnectEndpointResolver::validate_names,
 * configure_standalone_approvals).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseIngressConfig } from '../apps/api/dist/ingress-config.js';
import {
  parseForwardedClientSecrets,
  parseTrustedProxyHeader,
  parseTrustedProxyHops,
} from '../apps/api/dist/client-address.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PLACEHOLDER_DB_URL = 'postgresql://flows_app:0123456789abcdef0123456789abcdef@db.internal:5432/archway_flows';
const PLACEHOLDER_TEMPORAL = 'temporal.internal:7233';

function placeholderSecretFor(key) {
  return createHash('sha256').update(`cloud-manifest-test:${key}`).digest('hex');
}

function isDirectExecution(argv1, moduleUrl) {
  if (!argv1) return false;
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

function unquoteScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return JSON.parse(trimmed);
  }
  return trimmed;
}

/**
 * Minimal strict YAML parser for deploy/cloud/render.yaml and deploy/cloud/digitalocean-app.yaml.
 * Extracts top-level `services:` with `name`, `type`, `disk` (mountPath/name), `internal_ports`,
 * and `envVars` / `envs` entry objects (`key`, `value`, `sync`, `generateValue`, `type`).
 */
function parseCloudServicesYaml(text, fileLabel) {
  const lines = text.split(/\r?\n/);
  const services = [];
  let inServices = false;
  let currentService = null;
  let currentSection = null; // 'env' | 'disk' | 'internal_ports' | null
  let currentEnv = null;

  const flushEnv = () => {
    if (currentEnv && currentService) {
      currentService.envs.push(currentEnv);
      currentEnv = null;
    }
  };
  const flushService = () => {
    flushEnv();
    if (currentService) {
      services.push(currentService);
      currentService = null;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      flushService();
      currentSection = null;
      inServices = trimmed === 'services:';
      continue;
    }
    if (!inServices) continue;

    if (indent === 2 && trimmed.startsWith('- ')) {
      flushService();
      currentSection = null;
      currentService = {
        name: null,
        type: null,
        disk: null,
        internalPorts: [],
        envs: [],
      };
      const rest = trimmed.slice(2).trim();
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(rest);
      if (kv) {
        const [, k, v] = kv;
        if (k === 'name') currentService.name = unquoteScalar(v);
        if (k === 'type') currentService.type = unquoteScalar(v);
      }
      continue;
    }

    if (!currentService) continue;

    if (indent === 4) {
      flushEnv();
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      assert.ok(kv, `${fileLabel}:${i + 1}: unexpected service key "${trimmed}"`);
      const [, k, v] = kv;
      if (k === 'name') {
        currentService.name = unquoteScalar(v);
        currentSection = null;
      } else if (k === 'type') {
        currentService.type = unquoteScalar(v);
        currentSection = null;
      } else if (k === 'envVars' || k === 'envs') {
        currentSection = 'env';
      } else if (k === 'disk') {
        currentService.disk = {};
        currentSection = 'disk';
      } else if (k === 'internal_ports') {
        currentSection = 'internal_ports';
      } else {
        currentSection = null;
      }
      continue;
    }

    if (currentSection === 'disk' && indent === 6) {
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      if (kv && currentService.disk) {
        currentService.disk[kv[1]] = unquoteScalar(kv[2]);
      }
      continue;
    }

    if (currentSection === 'internal_ports' && indent === 6 && trimmed.startsWith('- ')) {
      currentService.internalPorts.push(Number(unquoteScalar(trimmed.slice(2))));
      continue;
    }

    if (currentSection === 'env' && indent === 6 && trimmed.startsWith('- ')) {
      flushEnv();
      currentEnv = {};
      const rest = trimmed.slice(2).trim();
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(rest);
      assert.ok(kv, `${fileLabel}:${i + 1}: unexpected env entry "${trimmed}"`);
      currentEnv[kv[1]] = unquoteScalar(kv[2]);
      continue;
    }

    if (currentSection === 'env' && indent === 8 && currentEnv) {
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      assert.ok(kv, `${fileLabel}:${i + 1}: unexpected env property "${trimmed}"`);
      currentEnv[kv[1]] = unquoteScalar(kv[2]);
    }
  }

  flushService();
  return services;
}

/**
 * Builds a runtime process.env object from manifest env definitions, substituting valid
 * non-empty placeholders for platform-managed secrets / generated values while keeping
 * optional blank Console OAuth / Action Ledger vars omitted when empty.
 */
function buildMockEnvFromEntries(entries, { fillSecrets = true } = {}) {
  const env = {};
  const optionalEmptyKeys = new Set([
    'ARCHWAY_CONSOLE_ISSUER',
    'ARCHWAY_CONSOLE_JWKS_URL',
    'ARCHWAY_CONSOLE_RESOURCE_URI',
    'ARCHWAY_CONSOLE_ALLOWED_CLIENT_IDS',
    'ARCHWAY_CONSOLE_FIRST_PARTY_CLIENT_IDS',
    'ARCHWAY_CONSOLE_URL',
    'ARCHWAY_CONSOLE_CLIENT_ID',
    'ARCHWAY_CONSOLE_REDIRECT_URI',
    'ARCHWAY_CONSOLE_COOKIE_KEYS',
    'ARCHWAY_FLOWS_STUDIO_ALLOWED_HOSTS',
    'COMMERCE_MCP_CREDENTIALS_FILE',
    'COMMERCE_MCP_MASTER_KEY',
    'ACTION_LEDGER_URL',
    'ACTION_LEDGER_API_KEY',
  ]);

  for (const entry of entries) {
    const key = entry.key;
    assert.ok(typeof key === 'string' && key.length > 0, `Invalid env entry: ${JSON.stringify(entry)}`);
    assert.equal(Object.hasOwn(env, key), false, `Duplicate env key "${key}"`);

    const isGenerated = entry.generateValue === 'true' || entry.generateValue === true;
    const isSyncFalse = entry.sync === 'false' || entry.sync === false;
    const isSecret = entry.type === 'SECRET';
    const rawVal = entry.value;

    if (rawVal !== undefined && rawVal !== '') {
      env[key] = String(rawVal);
      continue;
    }

    if (optionalEmptyKeys.has(key)) {
      continue;
    }

    if (fillSecrets && (isGenerated || isSyncFalse || isSecret || key === 'TEMPORAL_ADDRESS')) {
      if (key === 'DATABASE_URL') env[key] = PLACEHOLDER_DB_URL;
      else if (key === 'TEMPORAL_ADDRESS') env[key] = PLACEHOLDER_TEMPORAL;
      else env[key] = placeholderSecretFor(key);
    }
  }
  return env;
}

function validateApiStartupEnv(env, label) {
  assert.ok(env.DATABASE_URL && env.DATABASE_URL.trim().length > 0, `${label}: DATABASE_URL is required`);
  assert.ok(
    env.ARCHWAY_FLOWS_INTERNAL_SECRET && env.ARCHWAY_FLOWS_INTERNAL_SECRET.trim().length >= 32,
    `${label}: ARCHWAY_FLOWS_INTERNAL_SECRET (>=32 bytes) is required`,
  );

  const hasStatic = Boolean(env.ARCHWAY_FLOWS_TOKEN?.trim() && env.ARCHWAY_FLOWS_ORG_ID?.trim());
  const hasConsole = Boolean(
    env.ARCHWAY_CONSOLE_ISSUER?.trim() &&
    env.ARCHWAY_CONSOLE_JWKS_URL?.trim() &&
    env.ARCHWAY_CONSOLE_RESOURCE_URI?.trim(),
  );
  assert.ok(
    hasStatic || hasConsole,
    `${label}: either (ARCHWAY_FLOWS_TOKEN + ARCHWAY_FLOWS_ORG_ID) or Console JWT vars are required`,
  );

  const port = Number(env.PORT ?? 3000);
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535, `${label}: invalid PORT "${env.PORT}"`);

  // Run the ACTUAL compiled apps/api/dist/ingress-config.js parser!
  const ingress = parseIngressConfig(env);
  const expectedSlug = env.ARCHWAY_FLOWS_INGRESS_ORG_SLUG ?? env.ARCHWAY_FLOWS_ORG_ID;
  const resolved = ingress.ingressResolver(expectedSlug);
  assert.ok(
    resolved && resolved.orgId === env.ARCHWAY_FLOWS_ORG_ID && resolved.webhookSecret.length >= 32,
    `${label}: parseIngressConfig failed to resolve ingress slug "${expectedSlug}"`,
  );

  // Run the ACTUAL compiled proxy & forwarded-IP parsers from apps/api/dist/client-address.js!
  const proxyHeader = parseTrustedProxyHeader(env.ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER);
  const proxyHops = parseTrustedProxyHops(env.ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS);
  assert.ok(
    Boolean(proxyHeader) || proxyHops !== undefined,
    `${label}: must configure ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER or ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS`,
  );
  const forwardedSecrets = parseForwardedClientSecrets(env, [env.ARCHWAY_FLOWS_INTERNAL_SECRET]);
  assert.ok(forwardedSecrets.length >= 1, `${label}: ARCHWAY_FLOWS_FORWARDED_IP_SECRET must yield a valid secret`);
}

/**
 * Exact behavioral mirror of crates/flows-worker/src/main.rs startup checks:
 *   - required("ARCHWAY_FLOWS_INTERNAL_SECRET")
 *   - configure_blob_store()
 *   - connect_bindings() + ConnectEndpointResolver::validate_names() + resolve("org_demo", "store-primary")
 *   - configure_standalone_approvals()
 */
function validateWorkerStartupEnv(env, label, { expectedOrg = 'org_demo', expectedProfile = 'store-primary', diskMountPath = null } = {}) {
  assert.ok(
    env.ARCHWAY_FLOWS_INTERNAL_SECRET && env.ARCHWAY_FLOWS_INTERNAL_SECRET.trim().length > 0,
    `${label}: ARCHWAY_FLOWS_INTERNAL_SECRET is required`,
  );
  assert.ok(
    env.ARCHWAY_FLOWS_API_URL && /^https?:\/\//.test(env.ARCHWAY_FLOWS_API_URL),
    `${label}: ARCHWAY_FLOWS_API_URL must be an http(s) URL`,
  );
  assert.ok(
    env.TEMPORAL_ADDRESS && env.TEMPORAL_ADDRESS.trim().length > 0,
    `${label}: TEMPORAL_ADDRESS is required`,
  );

  const singleTenantDev = env.ARCHWAY_FLOWS_SINGLE_TENANT_DEV === '1';

  // 1. configure_blob_store (crates/flows-worker/src/main.rs:227-248)
  const blobDir = env.ARCHWAY_FLOWS_BLOB_DIR;
  const allowInMemory = env.ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS === '1';
  if (blobDir !== undefined) {
    assert.ok(blobDir.length > 0, `${label}: ARCHWAY_FLOWS_BLOB_DIR cannot be empty`);
    if (diskMountPath !== null) {
      assert.equal(
        blobDir,
        diskMountPath,
        `${label}: ARCHWAY_FLOWS_BLOB_DIR (${blobDir}) must match attached disk mountPath (${diskMountPath})`,
      );
    }
  } else if (!allowInMemory && !singleTenantDev) {
    throw new Error(
      `${label}: ARCHWAY_FLOWS_BLOB_DIR is required (or set ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1 for ephemeral dev)`,
    );
  }

  // 2. connect_bindings + ConnectEndpointResolver::resolve (crates/flows-worker/src/main.rs:73-110, connect.rs:265-285)
  const rawBindings = env.ARCHWAY_FLOWS_CONNECT_BINDINGS?.trim() ?? '';
  const staticBindings = new Map();
  if (rawBindings.length > 0) {
    let entries;
    try {
      entries = JSON.parse(rawBindings);
    } catch {
      throw new Error(`${label}: invalid ARCHWAY_FLOWS_CONNECT_BINDINGS JSON`);
    }
    assert.ok(Array.isArray(entries) && entries.length > 0, `${label}: ARCHWAY_FLOWS_CONNECT_BINDINGS must be a non-empty array`);
    const allowedFields = new Set(['orgId', 'profileSlug', 'url', 'tokenEnv']);
    for (const entry of entries) {
      assert.ok(entry && typeof entry === 'object' && !Array.isArray(entry), `${label}: binding entry must be object`);
      for (const k of Object.keys(entry)) {
        assert.ok(allowedFields.has(k), `${label}: unknown field "${k}" in ARCHWAY_FLOWS_CONNECT_BINDINGS (deny_unknown_fields)`);
      }
      const { orgId, profileSlug, url, tokenEnv } = entry;
      assert.ok(typeof orgId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(orgId), `${label}: invalid orgId "${orgId}"`);
      assert.ok(
        typeof profileSlug === 'string' && /^[a-z][a-z0-9_-]{1,62}$/.test(profileSlug),
        `${label}: invalid profileSlug "${profileSlug}"`,
      );
      assert.ok(typeof url === 'string' && /^https?:\/\/.+/.test(url), `${label}: invalid Connect binding url "${url}"`);
      assert.ok(
        typeof tokenEnv === 'string' && /^ARCHWAY_CONNECT_TOKEN_[A-Za-z0-9_]+$/.test(tokenEnv),
        `${label}: tokenEnv "${tokenEnv}" must match ARCHWAY_CONNECT_TOKEN_*`,
      );
      const tokenVal = env[tokenEnv]?.trim() ?? '';
      assert.ok(tokenVal.length > 0, `${label}: referenced tokenEnv "${tokenEnv}" is missing or empty`);
      const mapKey = `${orgId}\0${profileSlug}`;
      assert.equal(staticBindings.has(mapKey), false, `${label}: duplicate Connect binding (${orgId}, ${profileSlug})`);
      staticBindings.set(mapKey, { url, bearer: tokenVal });
    }
  } else if (!singleTenantDev) {
    throw new Error(
      `${label}: CONNECT_PROFILE_UNCONFIGURED — outside ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1, ARCHWAY_FLOWS_CONNECT_BINDINGS is required to bind (${expectedOrg}, ${expectedProfile}) to the commerce-mcp sidecar`,
    );
  }

  if (!singleTenantDev) {
    const resolved = staticBindings.get(`${expectedOrg}\0${expectedProfile}`);
    assert.ok(
      resolved && resolved.url.length > 0 && resolved.bearer.length > 0,
      `${label}: CONNECT_PROFILE_UNCONFIGURED — missing binding for (${expectedOrg}, ${expectedProfile})`,
    );
  }

  // 3. configure_standalone_approvals (crates/flows-worker/src/main.rs:285-322)
  const standaloneRaw = env.ARCHWAY_FLOWS_STANDALONE_APPROVALS?.trim().toLowerCase();
  if (standaloneRaw !== undefined && standaloneRaw !== '') {
    assert.ok(
      ['1', 'true', 'yes', '0', 'false', 'no'].includes(standaloneRaw),
      `${label}: invalid ARCHWAY_FLOWS_STANDALONE_APPROVALS "${env.ARCHWAY_FLOWS_STANDALONE_APPROVALS}"`,
    );
  }
}

function parseFlyToml(text) {
  const sections = {};
  let current = 'root';
  sections[current] = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = /^\[+([^\]]+)\]+$/.exec(line);
    if (secMatch) {
      current = secMatch[1].trim();
      sections[current] = sections[current] ?? {};
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (kv) {
      const valRaw = kv[2].replace(/\s+#.*$/, '').trim();
      sections[current][kv[1]] = unquoteScalar(valRaw);
    }
  }
  return sections;
}

function extractFlyDocumentedSecrets(text) {
  const secrets = {};
  const lines = text.split(/\r?\n/);
  let inSecretsBlock = false;
  for (const rawLine of lines) {
    const match = /^#\s*(.*)$/.exec(rawLine);
    if (!match) {
      inSecretsBlock = false;
      continue;
    }
    const content = match[1].trim();
    if (content.startsWith('fly secrets set')) {
      inSecretsBlock = true;
      continue;
    }
    if (inSecretsBlock) {
      const kv = /^([A-Z][A-Z0-9_]+)=/.exec(content);
      if (kv) {
        const key = kv[1];
        secrets[key] = key === 'DATABASE_URL' ? PLACEHOLDER_DB_URL : placeholderSecretFor(key);
      }
      if (!content.endsWith('\\')) {
        inSecretsBlock = false;
      }
    }
  }
  return secrets;
}

function extractFlySiblingWorkerEnv(text) {
  const env = {};
  const lines = text.split(/\r?\n/);
  let inWorker = false;
  let subSection = null;
  for (const rawLine of lines) {
    const m = /^#\s*(.*)$/.exec(rawLine);
    if (!m) break;
    const content = m[1].trim();
    if (content.startsWith('- archway-flows-worker')) {
      inWorker = true;
      subSection = null;
      continue;
    }
    if (inWorker && (/^\d+\./.test(content) || content.startsWith('- archway-flows-'))) {
      break;
    }
    if (!inWorker) continue;
    if (content === 'env:') {
      subSection = 'env';
      continue;
    }
    if (content === 'secrets:') {
      subSection = 'secrets';
      continue;
    }
    if (subSection) {
      const kv = /^([A-Z][A-Z0-9_]+)=(.+)$/.exec(content);
      if (kv) {
        const [, key, rawVal] = kv;
        const val = unquoteScalar(rawVal);
        if (subSection === 'secrets' || val.startsWith('<')) {
          env[key] = key === 'TEMPORAL_ADDRESS' ? PLACEHOLDER_TEMPORAL : placeholderSecretFor(key);
        } else {
          env[key] = val;
        }
      }
    }
  }
  return env;
}

function extractTaggedDotenvBlock(markdown, tag) {
  const re = new RegExp('```dotenv\\s*\\n#\\s*' + tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\n([\\s\\S]*?)```');
  const match = re.exec(markdown);
  assert.ok(match, `deploy/cloud/README.md is missing fenced dotenv block "# ${tag}"`);
  const env = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    assert.ok(idx > 0, `Invalid dotenv line in # ${tag}: "${line}"`);
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();
    if (rawVal.startsWith('<') || rawVal.includes('<password>') || rawVal.includes('<temporal-host>')) {
      if (key === 'DATABASE_URL') env[key] = PLACEHOLDER_DB_URL;
      else if (key === 'TEMPORAL_ADDRESS') env[key] = PLACEHOLDER_TEMPORAL;
      else env[key] = placeholderSecretFor(key);
    } else {
      env[key] = rawVal;
    }
  }
  return env;
}

function verifySingleHostUpShFallback() {
  const upSh = path.join(REPO_ROOT, 'deploy/single-host/up.sh');
  assert.ok(existsSync(upSh), 'Missing deploy/single-host/up.sh');
  execFileSync('bash', ['-n', upSh], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const sandbox = mkdtempSync(path.join(tmpdir(), 'flows-up-sh-test-'));
  try {
    const binDir = path.join(sandbox, 'bin');
    const envFile = path.join(sandbox, '.env');
    const logFile = path.join(sandbox, 'docker.log');
    execFileSync('mkdir', ['-p', binDir]);

    const fakeDockerPath = path.join(binDir, 'docker');
    writeFileSync(
      fakeDockerPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'printf "%s\\n" "$*" >> "${FAKE_DOCKER_LOG}"',
        'if [[ "${1:-}" == "compose" && "${2:-}" == "version" ]]; then',
        '  echo "Docker Compose version v2.29.0"',
        '  exit 0',
        'fi',
        'if [[ "${1:-}" == "manifest" && "${2:-}" == "inspect" ]]; then',
        '  exit "${FAKE_MANIFEST_EXIT:-0}"',
        'fi',
        'if [[ "${1:-}" == "compose" ]]; then',
        '  for arg in "$@"; do',
        '    if [[ "${arg}" == "pull" ]]; then',
        '      exit "${FAKE_PULL_EXIT:-0}"',
        '    fi',
        '    if [[ "${arg}" == "up" ]]; then',
        '      for a2 in "$@"; do',
        '        if [[ "${a2}" == "--build" ]]; then',
        '          exit "${FAKE_BUILD_UP_EXIT:-0}"',
        '        fi',
        '      done',
        '      exit "${FAKE_PREBUILT_UP_EXIT:-0}"',
        '    fi',
        '  done',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
      'utf8',
    );
    chmodSync(fakeDockerPath, 0o755);

    const runCase = (args, overrides) => {
      writeFileSync(logFile, '', 'utf8');
      const res = spawnSync('bash', [upSh, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          FLOWS_ENV_FILE: envFile,
          FAKE_DOCKER_LOG: logFile,
          FAKE_MANIFEST_EXIT: '0',
          FAKE_PULL_EXIT: '0',
          FAKE_PREBUILT_UP_EXIT: '0',
          FAKE_BUILD_UP_EXIT: '0',
          ...overrides,
        },
      });
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        dockerCalls: readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean),
      };
    };

    // Case 1: auto mode, manifest inspect fails -> falls back to compose.quickstart.yml --build
    const c1 = runCase([], { FAKE_MANIFEST_EXIT: '1' });
    assert.equal(c1.status, 0, `case1 failed: ${c1.stderr}`);
    assert.ok(c1.dockerCalls.some(line => line.includes('compose.quickstart.yml') && line.includes('--build')), 'case1 must fall back to --build');

    // Case 2: auto mode, manifest OK, docker compose pull fails -> falls back to compose.quickstart.yml --build
    const c2 = runCase([], { FAKE_MANIFEST_EXIT: '0', FAKE_PULL_EXIT: '1' });
    assert.equal(c2.status, 0, `case2 failed: ${c2.stderr}`);
    assert.ok(c2.dockerCalls.some(line => line.includes('pull')), 'case2 must attempt pull');
    assert.ok(c2.dockerCalls.some(line => line.includes('compose.quickstart.yml') && line.includes('--build')), 'case2 must fall back to --build on pull failure');

    // Case 3 (V23-P2-12): auto mode, pull SUCCEEDS, prebuilt `up` FAILS -> MUST exit non-zero immediately, NEVER fall back to --build!
    const c3 = runCase([], { FAKE_MANIFEST_EXIT: '0', FAKE_PULL_EXIT: '0', FAKE_PREBUILT_UP_EXIT: '1' });
    assert.notEqual(c3.status, 0, 'case3 must exit non-zero when prebuilt startup fails');
    assert.equal(
      c3.dockerCalls.some(line => line.includes('--build') || line.includes('compose.quickstart.yml')),
      false,
      `case3 MUST NOT fall back to local --build after pull succeeded; calls: ${JSON.stringify(c3.dockerCalls)}`,
    );
    assert.match(c3.stderr, /logs --tail=100/, 'case3 must print container log hint');
    assert.doesNotMatch(c3.stderr, /Prebuilt GHCR image pull failed/, 'case3 must not misclassify startup failure as pull failure');

    // Case 4 (V23-P2-12): --prebuilt mode, pull SUCCEEDS, prebuilt `up` FAILS -> MUST exit non-zero with log hints (not pull error)
    const c4 = runCase(['--prebuilt'], { FAKE_PULL_EXIT: '0', FAKE_PREBUILT_UP_EXIT: '1' });
    assert.notEqual(c4.status, 0, 'case4 must exit non-zero when --prebuilt startup fails');
    assert.equal(c4.dockerCalls.some(line => line.includes('--build')), false, 'case4 must never invoke --build');
    assert.match(c4.stderr, /logs --tail=100/, 'case4 must print container log hint');
    assert.doesNotMatch(c4.stderr, /Failed to pull prebuilt/, 'case4 must not misclassify startup failure as pull failure');

    // Case 5: --prebuilt mode, pull FAILS -> exits non-zero and explains pull failure
    const c5 = runCase(['--prebuilt'], { FAKE_PULL_EXIT: '1' });
    assert.notEqual(c5.status, 0, 'case5 must exit non-zero when --prebuilt pull fails');
    assert.match(c5.stderr, /Failed to pull prebuilt/, 'case5 must report pull failure');
    assert.equal(c5.dockerCalls.some(line => line.includes(' up ')), false, 'case5 must not run up after pull failure');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

export function testCloudManifests() {
  // 0. Negative self-checks proving our real validators fail on the exact Astra v23 bugs
  assert.throws(
    () => parseIngressConfig({ ARCHWAY_FLOWS_ORG_ID: 'org_demo', ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'demo' }),
    /ARCHWAY_FLOWS_WEBHOOK_SECRET/,
  );
  assert.throws(
    () =>
      validateWorkerStartupEnv(
        {
          ARCHWAY_FLOWS_INTERNAL_SECRET: placeholderSecretFor('ARCHWAY_FLOWS_INTERNAL_SECRET'),
          ARCHWAY_FLOWS_API_URL: 'http://flows-api:4101',
          TEMPORAL_ADDRESS: PLACEHOLDER_TEMPORAL,
          ARCHWAY_FLOWS_CONNECT_BINDINGS:
            '[{"orgId":"org_demo","profileSlug":"store-primary","url":"http://commerce-mcp:4105/api/mcp","tokenEnv":"ARCHWAY_CONNECT_TOKEN_DEMO"}]',
          ARCHWAY_CONNECT_TOKEN_DEMO: placeholderSecretFor('ARCHWAY_CONNECT_TOKEN_DEMO'),
        },
        'negative-missing-blobs',
      ),
    /ARCHWAY_FLOWS_BLOB_DIR/,
  );
  assert.throws(
    () =>
      validateWorkerStartupEnv(
        {
          ARCHWAY_FLOWS_INTERNAL_SECRET: placeholderSecretFor('ARCHWAY_FLOWS_INTERNAL_SECRET'),
          ARCHWAY_FLOWS_API_URL: 'http://flows-api:4101',
          TEMPORAL_ADDRESS: PLACEHOLDER_TEMPORAL,
          ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS: '1',
          ARCHWAY_CONNECT_URL: 'http://commerce-mcp:4105/api/mcp',
          ARCHWAY_CONNECT_TOKEN: placeholderSecretFor('ARCHWAY_CONNECT_TOKEN'),
        },
        'negative-missing-bindings',
      ),
    /CONNECT_PROFILE_UNCONFIGURED/,
  );

  // 1. Render Blueprint (deploy/cloud/render.yaml)
  const renderRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/render.yaml'), 'utf8');
  const renderServices = parseCloudServicesYaml(renderRaw, 'deploy/cloud/render.yaml');
  const renderByName = new Map(renderServices.map(s => [s.name, s]));
  for (const name of ['archway-flows-api', 'archway-flows-studio', 'archway-flows-commerce-mcp', 'archway-flows-worker']) {
    assert.ok(renderByName.has(name), `render.yaml missing service "${name}"`);
  }
  const renderApi = renderByName.get('archway-flows-api');
  assert.equal(renderApi.disk, null, 'render.yaml archway-flows-api must not mount an unshared per-service blob disk');
  const renderApiEnv = buildMockEnvFromEntries(renderApi.envs);
  assert.equal(renderApiEnv.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'render.yaml archway-flows-api must leave ARCHWAY_FLOWS_BLOB_DIR unset to prevent split-brain blobs');
  validateApiStartupEnv(renderApiEnv, 'deploy/cloud/render.yaml:archway-flows-api');

  const renderWorker = renderByName.get('archway-flows-worker');
  assert.ok(renderWorker.disk?.mountPath, 'render.yaml archway-flows-worker must attach a durable Render Disk for ARCHWAY_FLOWS_BLOB_DIR');
  const renderWorkerEnv = buildMockEnvFromEntries(renderWorker.envs);
  validateWorkerStartupEnv(renderWorkerEnv, 'deploy/cloud/render.yaml:archway-flows-worker', {
    diskMountPath: renderWorker.disk.mountPath,
  });

  const renderMcpEnv = buildMockEnvFromEntries(renderByName.get('archway-flows-commerce-mcp').envs);
  assert.ok(renderMcpEnv.COMMERCE_MCP_TOKEN, 'render.yaml archway-flows-commerce-mcp must declare COMMERCE_MCP_TOKEN');
  assert.equal(renderMcpEnv.PORT, '4105');

  // 2. DigitalOcean App Platform (deploy/cloud/digitalocean-app.yaml)
  const doRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/digitalocean-app.yaml'), 'utf8');
  const doServices = parseCloudServicesYaml(doRaw, 'deploy/cloud/digitalocean-app.yaml');
  const doByName = new Map(doServices.map(s => [s.name, s]));
  for (const name of ['flows-api', 'flows-studio', 'commerce-mcp', 'flows-worker']) {
    assert.ok(doByName.has(name), `digitalocean-app.yaml missing service "${name}"`);
  }
  const doApiEnv = buildMockEnvFromEntries(doByName.get('flows-api').envs);
  assert.equal(doApiEnv.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'digitalocean-app.yaml flows-api must leave ARCHWAY_FLOWS_BLOB_DIR unset on ephemeral storage');
  validateApiStartupEnv(doApiEnv, 'deploy/cloud/digitalocean-app.yaml:flows-api');

  const doWorker = doByName.get('flows-worker');
  const doWorkerEnv = buildMockEnvFromEntries(doWorker.envs);
  assert.equal(doWorkerEnv.ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS, '1', 'digitalocean-app.yaml flows-worker must opt in to ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1 on ephemeral storage');
  validateWorkerStartupEnv(doWorkerEnv, 'deploy/cloud/digitalocean-app.yaml:flows-worker');
  assert.deepEqual(doByName.get('commerce-mcp').internalPorts, [4105]);
  assert.deepEqual(doWorker.internalPorts, [7234]);

  // 3. Fly.io (deploy/cloud/fly.toml)
  const flyRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/fly.toml'), 'utf8');
  const flyToml = parseFlyToml(flyRaw);
  assert.equal(flyToml.mounts, undefined, 'fly.toml split-app flows-api must not declare an unshared [mounts] volume');
  assert.equal(flyToml.env?.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'fly.toml split-app flows-api must leave ARCHWAY_FLOWS_BLOB_DIR unset');
  const flySecrets = extractFlyDocumentedSecrets(flyRaw);
  const flyApiEnv = { ...(flyToml.env ?? {}), ...flySecrets };
  validateApiStartupEnv(flyApiEnv, 'deploy/cloud/fly.toml:archway-flows-api');
  assert.match(flyRaw, /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON/, 'fly.toml must note ARCHWAY_FLOWS_INGRESS_TARGETS_JSON for multi-org production');

  const flyWorkerEnv = extractFlySiblingWorkerEnv(flyRaw);
  validateWorkerStartupEnv(flyWorkerEnv, 'deploy/cloud/fly.toml:archway-flows-worker');

  // 4. Railway (deploy/cloud/railway.json + deploy/cloud/README.md)
  const railwayRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/railway.json'), 'utf8');
  const railwayJson = JSON.parse(railwayRaw);
  const allowedRailwayTopKeys = new Set(['$schema', 'build', 'deploy', 'environments']);
  for (const key of Object.keys(railwayJson)) {
    assert.ok(allowedRailwayTopKeys.has(key), `railway.json contains unsupported top-level key "${key}"`);
  }
  assert.equal(railwayJson.build?.builder, 'DOCKERFILE');
  assert.ok(
    railwayJson.build?.dockerfilePath && existsSync(path.join(REPO_ROOT, railwayJson.build.dockerfilePath)),
    `railway.json build.dockerfilePath does not exist: ${railwayJson.build?.dockerfilePath}`,
  );
  assert.equal(railwayJson.deploy?.healthcheckPath, '/readyz');
  assert.equal(railwayJson.deploy?.requiredMountPath, undefined, 'railway.json flows-api must not require an unshared local mount');

  const cloudReadme = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/README.md'), 'utf8');
  assert.match(cloudReadme, /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON/, 'deploy/cloud/README.md must document ARCHWAY_FLOWS_INGRESS_TARGETS_JSON');
  const railwayApiEnv = extractTaggedDotenvBlock(cloudReadme, 'railway:flows-api');
  assert.equal(railwayApiEnv.HOST, '0.0.0.0', 'Railway flows-api env must bind HOST=0.0.0.0');
  assert.equal(railwayApiEnv.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'Railway flows-api env must leave ARCHWAY_FLOWS_BLOB_DIR unset');
  validateApiStartupEnv(railwayApiEnv, 'deploy/cloud/README.md:railway:flows-api');

  const railwayWorkerEnv = extractTaggedDotenvBlock(cloudReadme, 'railway:flows-worker');
  validateWorkerStartupEnv(railwayWorkerEnv, 'deploy/cloud/README.md:railway:flows-worker');

  // 5. Single-host up.sh pull-vs-startup fallback contract (V23-P2-12)
  verifySingleHostUpShFallback();
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  testCloudManifests();
  console.log(
    'Cloud manifest & single-host up.sh checks OK (render.yaml, digitalocean-app.yaml, fly.toml, railway.json + README.md, deploy/single-host/up.sh).',
  );
}
