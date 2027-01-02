#!/usr/bin/env node
/**
 * Automated verification for:
 *   1. All cloud deployment manifests in deploy/cloud/
 *      (fly.toml, render.yaml, digitalocean-app.yaml, railway.json + README.md),
 *      including SSRF-safe HTTPS Connect/MCP topology checks matching GuardedDns.
 *   2. Real live worker-protocol HTTP execution against the built commerce-mcp sidecar
 *      (unauthenticated 401 fail-closed, JSON-RPC initialize -> tools/list 88 tools ->
 *      tools/call shopify_get_order with x-archway-org-id / x-archway-connect-profile).
 *   3. Rendered Docker Compose parity (docker-compose.prebuilt.yml === compose.ghcr.yml)
 *      and required env-var forwarding (TEMPORAL_ADDRESS, TEMPORAL_PORT/FLOWS_TEMPORAL_PORT,
 *      ARCHWAY_CONNECT_TOKEN_DEMO, drain flags, and agent-worker governance vars).
 *   4. Single-host deploy/single-host/up.sh pull-vs-startup failure contract,
 *      multi-org ARCHWAY_FLOWS_INGRESS_TARGETS_JSON non-conflict, Temporal port alias,
 *      and edge 5-image main channel defaults.
 *
 * Exercises the ACTUAL compiled parseIngressConfig() and proxy/forwarded-IP parsers
 * from apps/api/dist/ plus exact mirrors of crates/flows-worker/src/main.rs startup checks
 * (configure_blob_store, connect_bindings, ConnectEndpointResolver::validate_names,
 * configure_standalone_approvals) and crates/flows-worker/src/outbound.rs GuardedDns rules.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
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

function isPrivateOrNonPublicIp(host) {
  const normalized = host.replace(/^\[|\]$/g, '');
  const version = isIP(normalized);
  if (version === 4) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (version === 6) {
    const lower = normalized.toLowerCase();
    if (lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Enforces crates/flows-worker/src/outbound.rs GuardedDns safety on cloud Connect/MCP URLs:
 * split-container cloud templates MUST use public TLS https:// with a multi-label public
 * hostname (never http://, *.internal, *.railway.internal, single-label service names, or
 * RFC 1918 / link-local / ULA IPs). Colocated loopback http://127.0.0.1:4105/api/mcp is
 * permitted ONLY when explicitly flagged with allowLoopback=true.
 */
function assertSsrfSafeCloudConnectUrl(rawUrl, label, { allowLoopback = false } = {}) {
  assert.ok(typeof rawUrl === 'string' && rawUrl.trim().length > 0, `${label}: Connect URL must be non-empty`);
  const trimmed = rawUrl.trim();
  if (allowLoopback && trimmed === 'http://127.0.0.1:4105/api/mcp') {
    return;
  }
  const substituted = trimmed.replace(/<[^>]+>/g, (match) =>
    match.includes('domain') ? 'example-app.ondigitalocean.app' : 'example-service',
  );
  let parsed;
  try {
    parsed = new URL(substituted);
  } catch {
    throw new Error(`${label}: invalid Connect URL "${rawUrl}"`);
  }
  assert.equal(
    parsed.protocol,
    'https:',
    `${label}: split-container cloud Connect URL must use https:// (found "${rawUrl}")`,
  );
  const host = parsed.hostname.toLowerCase();
  assert.ok(
    host.includes('.'),
    `${label}: cloud Connect URL must use a public multi-label hostname, not single-label private host "${parsed.hostname}" ("${rawUrl}")`,
  );
  for (const forbiddenSuffix of ['.internal', '.local', '.localhost', '.home.arpa']) {
    assert.equal(
      host.endsWith(forbiddenSuffix),
      false,
      `${label}: cloud Connect URL must not use private hostname suffix "${forbiddenSuffix}" ("${rawUrl}") — GuardedDns blocks private IPs with SsrfBlocked`,
    );
  }
  assert.equal(
    isPrivateOrNonPublicIp(host),
    false,
    `${label}: cloud Connect URL must not target a private, loopback, or metadata IP ("${rawUrl}")`,
  );
}

/**
 * Minimal strict YAML parser for deploy/cloud/render.yaml and deploy/cloud/digitalocean-app.yaml.
 * Extracts top-level `services:` with `name`, `type`, `httpPort`, `healthCheckPath`,
 * `disk` (mountPath/name), `internalPorts`, and `envVars` / `envs` entry objects.
 */
function parseCloudServicesYaml(text, fileLabel) {
  const lines = text.split(/\r?\n/);
  const services = [];
  let inServices = false;
  let currentService = null;
  let currentSection = null; // 'env' | 'disk' | 'internal_ports' | 'health_check' | null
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
        httpPort: null,
        healthCheckPath: null,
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
      } else if (k === 'http_port') {
        currentService.httpPort = Number(unquoteScalar(v));
        currentSection = null;
      } else if (k === 'healthCheckPath') {
        currentService.healthCheckPath = unquoteScalar(v);
        currentSection = null;
      } else if (k === 'health_check') {
        currentSection = 'health_check';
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

    if (currentSection === 'health_check' && indent === 6) {
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      if (kv && kv[1] === 'http_path') {
        currentService.healthCheckPath = unquoteScalar(kv[2]);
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
 * Extracts documented JSON ARCHWAY_FLOWS_CONNECT_BINDINGS examples from YAML comments
 * so operator-supplied `sync: false` / `type: SECRET` templates are parsed and validated
 * against the real worker binding schema and GuardedDns HTTPS rules.
 */
function extractDocumentedBindingsExample(text, fileLabel) {
  const match = /^\s*#\s+(\[\{"orgId":[^\n]+\])\s*$/m.exec(text);
  assert.ok(match, `${fileLabel}: missing documented ARCHWAY_FLOWS_CONNECT_BINDINGS JSON template in comments`);
  return match[1];
}

function buildMockEnvFromEntries(entries, { fillSecrets = true, overrides = {} } = {}) {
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

    if (Object.hasOwn(overrides, key)) {
      env[key] = overrides[key];
      continue;
    }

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
 * Exact behavioral mirror of crates/flows-worker/src/main.rs startup checks +
 * crates/flows-worker/src/outbound.rs GuardedDns URL requirements:
 *   - required("ARCHWAY_FLOWS_INTERNAL_SECRET")
 *   - configure_blob_store()
 *   - connect_bindings() + ConnectEndpointResolver::validate_names() + resolve("org_demo", "store-primary")
 *   - GuardedDns SSRF check on every Connect binding URL & ARCHWAY_CONNECT_URL
 *   - configure_standalone_approvals()
 */
function validateWorkerStartupEnv(
  env,
  label,
  { expectedOrg = 'org_demo', expectedProfile = 'store-primary', diskMountPath = null, requireHttpsConnect = true } = {},
) {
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
      if (requireHttpsConnect) {
        assertSsrfSafeCloudConnectUrl(url, `${label}: ARCHWAY_FLOWS_CONNECT_BINDINGS[${orgId}/${profileSlug}].url`, {
          allowLoopback: singleTenantDev,
        });
      }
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

  if (requireHttpsConnect && env.ARCHWAY_CONNECT_URL?.trim()) {
    assertSsrfSafeCloudConnectUrl(env.ARCHWAY_CONNECT_URL, `${label}: ARCHWAY_CONNECT_URL`, {
      allowLoopback: singleTenantDev,
    });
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

function assertNoPrivateCloudConnectUrls(rawText, fileLabel) {
  const forbiddenPatterns = [
    { re: /http:\/\/(?:archway-flows-)?commerce-mcp(?::\d+)?\/api\/mcp/i, desc: 'private single-label HTTP commerce-mcp URL' },
    { re: /https?:\/\/[^"'\s]*\.internal(?::\d+)?\/api\/mcp/i, desc: 'private .internal Connect/MCP URL' },
    { re: /https?:\/\/[^"'\s]*\.railway\.internal(?::\d+)?\/api\/mcp/i, desc: 'private .railway.internal Connect/MCP URL' },
  ];
  for (const { re, desc } of forbiddenPatterns) {
    const m = re.exec(rawText);
    assert.equal(
      m,
      null,
      `${fileLabel} must not contain ${desc} (matched "${m?.[0]}"); GuardedDns blocks private IPs with SsrfBlocked`,
    );
  }

  // Any JSON Connect binding anywhere in cloud manifests/docs must use https:// (or explicit loopback 127.0.0.1:4105).
  for (const m of rawText.matchAll(/"url"\s*:\s*"([^"]+)"/g)) {
    const candidate = m[1];
    if (candidate.includes('/api/mcp')) {
      assertSsrfSafeCloudConnectUrl(candidate, `${fileLabel}: inline Connect binding URL`, { allowLoopback: true });
    }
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
    if (inWorker && (/^\d+\./.test(content) || content.startsWith('Topology B'))) {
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

function parseDotenvFile(filePath) {
  const env = {};
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[key] = val;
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

    const runCase = (args, overrides = {}, targetEnvFile = envFile) => {
      writeFileSync(logFile, '', 'utf8');
      const env = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        FLOWS_ENV_FILE: targetEnvFile,
        FAKE_DOCKER_LOG: logFile,
        FAKE_MANIFEST_EXIT: '0',
        FAKE_PULL_EXIT: '0',
        FAKE_PREBUILT_UP_EXIT: '0',
        FAKE_BUILD_UP_EXIT: '0',
      };
      delete env.FLOWS_IMAGE_TAG;
      delete env.ARCHWAY_FLOWS_IMAGE_TAG;
      delete env.TEMPORAL_PORT;
      delete env.FLOWS_TEMPORAL_PORT;
      delete env.ARCHWAY_FLOWS_INGRESS_TARGETS_JSON;
      Object.assign(env, overrides);

      const res = spawnSync('bash', [upSh, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env,
      });
      return {
        status: res.status,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        dockerCalls: readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean),
      };
    };

    // Case 1: auto mode, manifest inspect fails -> falls back to compose.quickstart.yml --build
    // AND verifies default tag is :edge (the 5-image main channel; never :v0.1.0 or unproduced :latest)!
    const c1 = runCase([], { FAKE_MANIFEST_EXIT: '1' });
    assert.equal(c1.status, 0, `case1 failed: ${c1.stderr}`);
    assert.ok(
      c1.dockerCalls.some(line => line.includes('manifest inspect ghcr.io/archway-ai/flows-api:edge')),
      `case1 must probe default :edge tag, got: ${JSON.stringify(c1.dockerCalls)}`,
    );
    assert.equal(
      c1.dockerCalls.some(line => line.includes(':v0.1.0') || line.includes(':latest')),
      false,
      `case1 must NEVER default to :v0.1.0 or :latest, got: ${JSON.stringify(c1.dockerCalls)}`,
    );
    assert.ok(c1.dockerCalls.some(line => line.includes('compose.quickstart.yml') && line.includes('--build')), 'case1 must fall back to --build');

    // Case 2: auto mode, manifest OK, docker compose pull fails -> falls back to compose.quickstart.yml --build
    const c2 = runCase([], { FAKE_MANIFEST_EXIT: '0', FAKE_PULL_EXIT: '1' });
    assert.equal(c2.status, 0, `case2 failed: ${c2.stderr}`);
    assert.ok(
      c2.dockerCalls.some(line => line.includes('manifest inspect ghcr.io/archway-ai/flows-commerce-mcp:edge')),
      'case2 must inspect flows-commerce-mcp:edge',
    );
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

    // Case 6 (V24-P2-04): Pre-existing .env with non-blank ARCHWAY_FLOWS_INGRESS_TARGETS_JSON
    // containing slug "demo" and NO ARCHWAY_FLOWS_WEBHOOK_SECRET must NOT auto-generate
    // ARCHWAY_FLOWS_WEBHOOK_SECRET (which would crash parseIngressConfig at API startup!).
    const multiOrgEnvFile = path.join(sandbox, '.env.multiorg');
    const demoTargetSecret = placeholderSecretFor('multi-org-demo-secret');
    const acmeTargetSecret = placeholderSecretFor('multi-org-acme-secret');
    const targetsJson = JSON.stringify({
      demo: { orgId: 'org_demo', webhookSecret: demoTargetSecret },
      acme: { orgId: 'org_acme', webhookSecret: acmeTargetSecret },
    });
    writeFileSync(
      multiOrgEnvFile,
      [
        `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=${targetsJson}`,
        'ARCHWAY_FLOWS_WEBHOOK_SECRET=',
      ].join('\n') + '\n',
      'utf8',
    );
    const c6 = runCase(['--build'], {}, multiOrgEnvFile);
    assert.equal(c6.status, 0, `case6 multi-org up.sh failed: ${c6.stderr}`);
    const parsedMultiOrg = parseDotenvFile(multiOrgEnvFile);
    assert.equal(
      parsedMultiOrg.ARCHWAY_FLOWS_WEBHOOK_SECRET ?? '',
      '',
      'case6: up.sh must NOT auto-generate ARCHWAY_FLOWS_WEBHOOK_SECRET when ARCHWAY_FLOWS_INGRESS_TARGETS_JSON is non-blank',
    );
    const ingress = parseIngressConfig(parsedMultiOrg);
    assert.equal(ingress.ingressResolver('demo')?.orgId, 'org_demo');
    assert.equal(ingress.ingressResolver('acme')?.orgId, 'org_acme');

    // Also verify omitting ARCHWAY_FLOWS_WEBHOOK_SECRET entirely in multi-org .env does not append it.
    const multiOrgOmittedEnvFile = path.join(sandbox, '.env.multiorg-omitted');
    writeFileSync(multiOrgOmittedEnvFile, `ARCHWAY_FLOWS_INGRESS_TARGETS_JSON=${targetsJson}\n`, 'utf8');
    const c6b = runCase(['--build'], {}, multiOrgOmittedEnvFile);
    assert.equal(c6b.status, 0, `case6b multi-org omitted up.sh failed: ${c6b.stderr}`);
    const parsedOmitted = parseDotenvFile(multiOrgOmittedEnvFile);
    assert.equal(parsedOmitted.ARCHWAY_FLOWS_WEBHOOK_SECRET, undefined, 'case6b: up.sh must not append ARCHWAY_FLOWS_WEBHOOK_SECRET');
    assert.equal(parseIngressConfig(parsedOmitted).ingressResolver('demo')?.orgId, 'org_demo');

    // Case 7 (V24-P2-05): Temporal port alias (TEMPORAL_PORT > FLOWS_TEMPORAL_PORT > 7233)
    const temporalAliasEnvFile = path.join(sandbox, '.env.temporal-alias');
    writeFileSync(temporalAliasEnvFile, 'FLOWS_TEMPORAL_PORT=7299\n', 'utf8');
    const c7a = runCase(['--build'], {}, temporalAliasEnvFile);
    assert.equal(c7a.status, 0, `case7a failed: ${c7a.stderr}`);
    assert.match(c7a.stdout, /Temporal gRPC\s+127\.0\.0\.1:7299/, `case7a must honor FLOWS_TEMPORAL_PORT=7299: ${c7a.stdout}`);

    const c7b = runCase(['--build'], { TEMPORAL_PORT: '7288' }, temporalAliasEnvFile);
    assert.equal(c7b.status, 0, `case7b failed: ${c7b.stderr}`);
    assert.match(c7b.stdout, /Temporal gRPC\s+127\.0\.0\.1:7288/, `case7b must prefer TEMPORAL_PORT=7288 over FLOWS_TEMPORAL_PORT=7299: ${c7b.stdout}`);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/**
 * Boots the REAL built packages/commerce-mcp/dist/main.js in demo mode on an ephemeral port
 * and exercises the exact worker JSON-RPC MCP protocol:
 *   - unauthenticated requests fail closed with HTTP 401 (both missing and invalid Bearer)
 *   - initialize -> tools/list (asserting 88 tools + connect-tool-digest/v1 hashes)
 *   - tools/call (shopify_get_order, read-only) with x-archway-org-id & x-archway-connect-profile
 */
async function verifyLiveCommerceMcpProtocol() {
  const mainJs = path.join(REPO_ROOT, 'packages/commerce-mcp/dist/main.js');
  assert.ok(existsSync(mainJs), `Missing built commerce-mcp entrypoint ${mainJs} (run pnpm run build:js first)`);

  const bearerToken = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [mainJs], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      COMMERCE_MCP_MODE: 'demo',
      COMMERCE_MCP_TOKEN: bearerToken,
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
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for commerce-mcp listen log (stderr: ${stderr.trim() || '<empty>'})`));
      }, 10_000);

      const onData = chunk => {
        stderr += chunk;
        for (const line of stderr.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed.service === 'archway-commerce-mcp' && typeof parsed.listen === 'string') {
              const p = Number(parsed.listen.split(':').pop());
              if (Number.isInteger(p) && p > 0) {
                clearTimeout(timer);
                child.stderr.off('data', onData);
                resolve(p);
                return;
              }
            }
          } catch {
            // Wait for full JSON log line.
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
        reject(new Error(`commerce-mcp exited prematurely (code=${code}, signal=${signal}, stdout=${stdout}, stderr=${stderr})`));
      });
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const mcpUrl = `${baseUrl}/api/mcp`;

    // 1. /healthz reports 88 demo tools
    const healthResp = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(healthResp.status, 200, 'commerce-mcp /healthz must return 200');
    const health = await healthResp.json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'demo');
    assert.equal(health.availableToolCount, 88, `Expected 88 tools on /healthz, got ${health.availableToolCount}`);

    // 2. Unauthenticated requests MUST fail closed with HTTP 401
    const noAuthResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(noAuthResp.status, 401, `Missing Authorization header must return 401, got ${noAuthResp.status}`);

    const wrongAuthResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer definitely-wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(wrongAuthResp.status, 401, `Wrong Bearer token must return 401, got ${wrongAuthResp.status}`);

    const authHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${bearerToken}`,
      'x-archway-org-id': 'org_demo',
      'x-archway-connect-profile': 'store-primary',
    };

    // 3. JSON-RPC initialize
    const initResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'flows-worker-protocol-check', version: '1.0.0' },
        },
      }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(initResp.status, 200, `initialize failed with HTTP ${initResp.status}`);
    const sessionId = initResp.headers.get('mcp-session-id');
    assert.ok(sessionId && sessionId.length > 0, 'initialize must return mcp-session-id header');
    const initBody = await initResp.json();
    assert.equal(initBody.id, 10);
    assert.equal(initBody.result?.serverInfo?.name, 'archway-commerce-mcp');

    // 4. JSON-RPC tools/list -> assert 88 tools + schema digests
    const listResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'mcp-session-id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(listResp.status, 200, `tools/list failed with HTTP ${listResp.status}`);
    const listBody = await listResp.json();
    assert.equal(listBody.id, 11);
    const tools = listBody.result?.tools;
    assert.ok(Array.isArray(tools) && tools.length === 88, `Expected 88 tools from tools/list, got ${tools?.length}`);
    const getOrderTool = tools.find(t => t.name === 'shopify_get_order');
    assert.ok(getOrderTool, 'tools/list must include shopify_get_order');
    assert.match(getOrderTool._meta?.digest ?? '', /^sha256:[a-f0-9]{64}$/, 'shopify_get_order must include sha256 digest');

    // 5. JSON-RPC tools/call (shopify_get_order, read-only)
    const callResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'mcp-session-id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'shopify_get_order',
          arguments: { order_id: '5678904821' },
        },
      }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(callResp.status, 200, `tools/call failed with HTTP ${callResp.status}`);
    const callBody = await callResp.json();
    assert.equal(callBody.id, 12);
    assert.equal(callBody.result?.isError, false, `shopify_get_order returned tool error: ${JSON.stringify(callBody)}`);
    assert.equal(callBody.result?.structuredContent?.order_id, '5678904821');
    assert.equal(callBody.result?._meta?.simulated, true);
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

/**
 * Verifies rendered Docker Compose parity between docker-compose.prebuilt.yml and
 * compose.ghcr.yml (both default and --profile agents) plus required env forwarding
 * across docker-compose.prebuilt.yml and compose.quickstart.yml when docker CLI is installed.
 */
function verifyRenderedComposeParityAndEnvForwards() {
  const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (probe.status !== 0) {
    return { skipped: true };
  }

  const sandbox = mkdtempSync(path.join(tmpdir(), 'flows-compose-parity-'));
  try {
    const envPath = path.join(sandbox, '.env');
    writeFileSync(
      envPath,
      [
        `POSTGRES_ADMIN_PASSWORD=${placeholderSecretFor('pg-admin')}`,
        `FLOWS_APP_PASSWORD=${placeholderSecretFor('pg-app')}`,
        `ARCHWAY_FLOWS_INTERNAL_SECRET=${placeholderSecretFor('internal')}`,
        `ARCHWAY_FLOWS_BRIDGE_SECRET=${placeholderSecretFor('bridge')}`,
        `ARCHWAY_FLOWS_TOKEN=${placeholderSecretFor('token')}`,
        `COMMERCE_MCP_TOKEN=${placeholderSecretFor('mcp')}`,
        'TEMPORAL_ADDRESS=temporal.override.example:7233',
        'FLOWS_TEMPORAL_PORT=7299',
        'ARCHWAY_CONNECT_TOKEN_DEMO=demo-connect-token-123',
        'ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED=1',
        'ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE=1',
        'ACTION_LEDGER_URL=https://ledger.example',
        'ACTION_LEDGER_API_KEY=ledger-secret-123',
      ].join('\n') + '\n',
      'utf8',
    );

    const cleanEnv = { ...process.env };
    delete cleanEnv.FLOWS_IMAGE_TAG;
    delete cleanEnv.ARCHWAY_FLOWS_IMAGE_TAG;
    delete cleanEnv.TEMPORAL_PORT;
    delete cleanEnv.FLOWS_TEMPORAL_PORT;
    delete cleanEnv.TEMPORAL_ADDRESS;
    delete cleanEnv.ARCHWAY_CONNECT_TOKEN_DEMO;
    delete cleanEnv.ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED;
    delete cleanEnv.ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE;
    delete cleanEnv.ACTION_LEDGER_URL;
    delete cleanEnv.ACTION_LEDGER_API_KEY;

    const renderCompose = (composeFile, { composeArgs = [], configArgs = [], envOverrides = {} } = {}) =>
      execFileSync(
        'docker',
        ['compose', '--env-file', envPath, '-f', composeFile, ...composeArgs, 'config', ...configArgs],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: { ...cleanEnv, ...envOverrides },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

    // 1. Exact parity between docker-compose.prebuilt.yml and compose.ghcr.yml (default + --profile agents)
    const prebuiltDefault = renderCompose('docker-compose.prebuilt.yml');
    const ghcrDefault = renderCompose('compose.ghcr.yml');
    assert.equal(ghcrDefault, prebuiltDefault, 'compose.ghcr.yml must render identically to docker-compose.prebuilt.yml (default profile)');

    const prebuiltAgents = renderCompose('docker-compose.prebuilt.yml', { composeArgs: ['--profile', 'agents'] });
    const ghcrAgents = renderCompose('compose.ghcr.yml', { composeArgs: ['--profile', 'agents'] });
    assert.equal(ghcrAgents, prebuiltAgents, 'compose.ghcr.yml must render identically to docker-compose.prebuilt.yml (--profile agents)');

    // 2. JSON inspection of required image tags, Temporal port fallback/precedence, and env forwarding
    for (const file of ['docker-compose.prebuilt.yml', 'compose.quickstart.yml']) {
      const parsed = JSON.parse(
        renderCompose(file, { composeArgs: ['--profile', 'agents'], configArgs: ['--format', 'json'] }),
      );
      const services = parsed.services;
      assert.ok(services?.['flows-worker'], `${file}: missing flows-worker service`);
      assert.ok(services?.['agent-worker'], `${file}: missing agent-worker service under --profile agents`);
      assert.ok(services?.temporal, `${file}: missing temporal service`);

      if (file === 'docker-compose.prebuilt.yml') {
        for (const [svc, img] of [
          ['flows-api', 'ghcr.io/archway-ai/flows-api:edge'],
          ['commerce-mcp', 'ghcr.io/archway-ai/flows-commerce-mcp:edge'],
          ['flows-worker', 'ghcr.io/archway-ai/flows-worker:edge'],
          ['agent-worker', 'ghcr.io/archway-ai/flows-agent-worker:edge'],
          ['flows-studio', 'ghcr.io/archway-ai/flows-studio:edge'],
        ]) {
          assert.equal(services[svc].image, img, `${file}: ${svc} must default to ${img}`);
        }
      }

      const workerEnv = services['flows-worker'].environment;
      assert.equal(workerEnv.TEMPORAL_ADDRESS, 'temporal.override.example:7233', `${file}: flows-worker must forward TEMPORAL_ADDRESS`);
      assert.equal(workerEnv.ARCHWAY_CONNECT_TOKEN_DEMO, 'demo-connect-token-123', `${file}: flows-worker must forward ARCHWAY_CONNECT_TOKEN_DEMO`);
      assert.equal(workerEnv.ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED, '1', `${file}: flows-worker must forward ARCHWAY_FLOWS_DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED`);
      assert.equal(workerEnv.ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE, '1', `${file}: flows-worker must forward ARCHWAY_FLOWS_DRAIN_CONFIRM_DEFAULT_QUEUE`);

      const agentEnv = services['agent-worker'].environment;
      assert.equal(agentEnv.ARCHWAY_FLOWS_API_URL, 'http://flows-api:3000', `${file}: agent-worker must forward ARCHWAY_FLOWS_API_URL`);
      assert.equal(agentEnv.ARCHWAY_FLOWS_STANDALONE_APPROVALS, '1', `${file}: agent-worker must forward ARCHWAY_FLOWS_STANDALONE_APPROVALS`);
      assert.equal(agentEnv.ACTION_LEDGER_URL, 'https://ledger.example', `${file}: agent-worker must forward ACTION_LEDGER_URL`);
      assert.equal(agentEnv.ACTION_LEDGER_API_KEY, 'ledger-secret-123', `${file}: agent-worker must forward ACTION_LEDGER_API_KEY`);

      const temporalGrpcPort = services.temporal.ports.find(p => Number(p.target) === 7233);
      assert.equal(String(temporalGrpcPort?.published), '7299', `${file}: temporal must honor FLOWS_TEMPORAL_PORT=7299 when TEMPORAL_PORT is unset`);

      const overrideParsed = JSON.parse(
        renderCompose(file, { configArgs: ['--format', 'json'], envOverrides: { TEMPORAL_PORT: '7288' } }),
      );
      const overridePort = overrideParsed.services.temporal.ports.find(p => Number(p.target) === 7233);
      assert.equal(String(overridePort?.published), '7288', `${file}: temporal must prefer TEMPORAL_PORT=7288 over FLOWS_TEMPORAL_PORT=7299`);
    }

    return { skipped: false };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

export async function testCloudManifests() {
  // 0. Negative self-checks proving our real validators fail on Astra v23/v24 bugs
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
            '[{"orgId":"org_demo","profileSlug":"store-primary","url":"https://commerce-mcp.example.com/api/mcp","tokenEnv":"ARCHWAY_CONNECT_TOKEN_DEMO"}]',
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
          ARCHWAY_CONNECT_URL: 'https://commerce-mcp.example.com/api/mcp',
          ARCHWAY_CONNECT_TOKEN: placeholderSecretFor('ARCHWAY_CONNECT_TOKEN'),
        },
        'negative-missing-bindings',
      ),
    /CONNECT_PROFILE_UNCONFIGURED/,
  );
  for (const badUrl of [
    'http://commerce-mcp:4105/api/mcp',
    'http://archway-flows-commerce-mcp:4105/api/mcp',
    'http://archway-flows-commerce-mcp.internal:4105/api/mcp',
    'http://commerce-mcp.railway.internal:4105/api/mcp',
    'https://commerce-mcp.internal/api/mcp',
    'https://169.254.169.254/api/mcp',
  ]) {
    assert.throws(
      () => assertSsrfSafeCloudConnectUrl(badUrl, 'negative-ssrf-check'),
      `assertSsrfSafeCloudConnectUrl must reject ${badUrl}`,
    );
  }

  // 1. Render Blueprint (deploy/cloud/render.yaml)
  const renderRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/render.yaml'), 'utf8');
  assertNoPrivateCloudConnectUrls(renderRaw, 'deploy/cloud/render.yaml');
  for (const img of ['flows-api', 'flows-studio', 'flows-commerce-mcp', 'flows-worker']) {
    assert.ok(
      renderRaw.includes(`ghcr.io/archway-ai/${img}:edge`),
      `deploy/cloud/render.yaml must default ${img} to :edge`,
    );
  }
  assert.equal(/ghcr\.io\/archway-ai\/flows-[a-z-]+:latest\b/.test(renderRaw), false, 'deploy/cloud/render.yaml must not default to :latest');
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

  const renderMcp = renderByName.get('archway-flows-commerce-mcp');
  assert.equal(renderMcp.type, 'web', 'render.yaml archway-flows-commerce-mcp must be an authenticated TLS web service (not unreachable pserv)');
  assert.equal(renderMcp.healthCheckPath, '/healthz', 'render.yaml archway-flows-commerce-mcp must set healthCheckPath: /healthz');
  const renderMcpEnv = buildMockEnvFromEntries(renderMcp.envs);
  assert.ok(renderMcpEnv.COMMERCE_MCP_TOKEN, 'render.yaml archway-flows-commerce-mcp must declare COMMERCE_MCP_TOKEN');
  assert.equal(renderMcpEnv.PORT, '4105');

  const renderWorker = renderByName.get('archway-flows-worker');
  assert.equal(renderWorker.type, 'pserv', 'render.yaml archway-flows-worker must remain private type: pserv');
  assert.ok(renderWorker.disk?.mountPath, 'render.yaml archway-flows-worker must attach a durable Render Disk for ARCHWAY_FLOWS_BLOB_DIR');
  const renderBindingsEntry = renderWorker.envs.find(e => e.key === 'ARCHWAY_FLOWS_CONNECT_BINDINGS');
  assert.equal(renderBindingsEntry?.sync, 'false', 'render.yaml ARCHWAY_FLOWS_CONNECT_BINDINGS must be sync: false (operator-supplied public TLS URL)');
  const renderBindingsTemplate = extractDocumentedBindingsExample(renderRaw, 'deploy/cloud/render.yaml');
  const renderWorkerEnv = buildMockEnvFromEntries(renderWorker.envs, {
    overrides: {
      ARCHWAY_FLOWS_CONNECT_BINDINGS: renderBindingsTemplate,
      ARCHWAY_CONNECT_URL: 'https://<your-commerce-mcp-service>.onrender.com/api/mcp',
    },
  });
  validateWorkerStartupEnv(renderWorkerEnv, 'deploy/cloud/render.yaml:archway-flows-worker', {
    diskMountPath: renderWorker.disk.mountPath,
  });

  // 2. DigitalOcean App Platform (deploy/cloud/digitalocean-app.yaml)
  const doRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/digitalocean-app.yaml'), 'utf8');
  assertNoPrivateCloudConnectUrls(doRaw, 'deploy/cloud/digitalocean-app.yaml');
  const doEdgeMatches = doRaw.match(/^\s+tag:\s*edge\s*$/gm) ?? [];
  assert.equal(doEdgeMatches.length, 4, 'deploy/cloud/digitalocean-app.yaml must set tag: edge on all 4 GHCR services');
  assert.equal(/^\s+tag:\s*latest\s*$/m.test(doRaw), false, 'deploy/cloud/digitalocean-app.yaml must not set tag: latest');
  const doServices = parseCloudServicesYaml(doRaw, 'deploy/cloud/digitalocean-app.yaml');
  const doByName = new Map(doServices.map(s => [s.name, s]));
  for (const name of ['flows-api', 'flows-studio', 'commerce-mcp', 'flows-worker']) {
    assert.ok(doByName.has(name), `digitalocean-app.yaml missing service "${name}"`);
  }
  const doApiEnv = buildMockEnvFromEntries(doByName.get('flows-api').envs);
  assert.equal(doApiEnv.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'digitalocean-app.yaml flows-api must leave ARCHWAY_FLOWS_BLOB_DIR unset on ephemeral storage');
  validateApiStartupEnv(doApiEnv, 'deploy/cloud/digitalocean-app.yaml:flows-api');

  const doMcp = doByName.get('commerce-mcp');
  assert.equal(doMcp.httpPort, 4105, 'digitalocean-app.yaml commerce-mcp must expose http_port: 4105 for authenticated TLS routing');
  assert.equal(doMcp.healthCheckPath, '/healthz', 'digitalocean-app.yaml commerce-mcp must configure /healthz health_check');
  assert.deepEqual(doMcp.internalPorts, [], 'digitalocean-app.yaml commerce-mcp must not be trapped on internal_ports');

  const doWorker = doByName.get('flows-worker');
  assert.deepEqual(doWorker.internalPorts, [7234], 'digitalocean-app.yaml flows-worker must remain on internal_ports: [7234]');
  const doBindingsEntry = doWorker.envs.find(e => e.key === 'ARCHWAY_FLOWS_CONNECT_BINDINGS');
  assert.equal(doBindingsEntry?.type, 'SECRET', 'digitalocean-app.yaml ARCHWAY_FLOWS_CONNECT_BINDINGS must be operator-supplied type: SECRET');
  assert.equal(doBindingsEntry?.value ?? '', '', 'digitalocean-app.yaml ARCHWAY_FLOWS_CONNECT_BINDINGS must not hardcode a broken private URL');
  const doBindingsTemplate = extractDocumentedBindingsExample(doRaw, 'deploy/cloud/digitalocean-app.yaml');
  const doWorkerEnv = buildMockEnvFromEntries(doWorker.envs, {
    overrides: {
      ARCHWAY_FLOWS_CONNECT_BINDINGS: doBindingsTemplate,
      ARCHWAY_CONNECT_URL: 'https://<your-app-domain>/commerce-mcp/api/mcp',
    },
  });
  assert.equal(doWorkerEnv.ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS, '1', 'digitalocean-app.yaml flows-worker must opt in to ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS=1 on ephemeral storage');
  validateWorkerStartupEnv(doWorkerEnv, 'deploy/cloud/digitalocean-app.yaml:flows-worker');

  // 3. Fly.io (deploy/cloud/fly.toml)
  const flyRaw = readFileSync(path.join(REPO_ROOT, 'deploy/cloud/fly.toml'), 'utf8');
  assertNoPrivateCloudConnectUrls(flyRaw, 'deploy/cloud/fly.toml');
  const flyToml = parseFlyToml(flyRaw);
  assert.equal(flyToml.build?.image, 'ghcr.io/archway-ai/flows-api:edge', 'deploy/cloud/fly.toml [build].image must default to :edge');
  assert.equal(/ghcr\.io\/archway-ai\/flows-[a-z-]+:latest\b/.test(flyRaw), false, 'deploy/cloud/fly.toml must not reference :latest');
  assert.equal(flyToml.mounts, undefined, 'fly.toml split-app flows-api must not declare an unshared [mounts] volume');
  assert.equal(flyToml.env?.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'fly.toml split-app flows-api must leave ARCHWAY_FLOWS_BLOB_DIR unset');
  const flySecrets = extractFlyDocumentedSecrets(flyRaw);
  const flyApiEnv = { ...(flyToml.env ?? {}), ...flySecrets };
  validateApiStartupEnv(flyApiEnv, 'deploy/cloud/fly.toml:archway-flows-api');
  assert.match(flyRaw, /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON/, 'fly.toml must note ARCHWAY_FLOWS_INGRESS_TARGETS_JSON for multi-org production');
  assert.match(flyRaw, /http:\/\/127\.0\.0\.1:4105\/api\/mcp/, 'fly.toml must document colocated single-machine loopback Topology B');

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
  assertNoPrivateCloudConnectUrls(cloudReadme, 'deploy/cloud/README.md');
  assert.match(cloudReadme, /ARCHWAY_FLOWS_INGRESS_TARGETS_JSON/, 'deploy/cloud/README.md must document ARCHWAY_FLOWS_INGRESS_TARGETS_JSON');
  assert.match(cloudReadme, /GuardedDns/, 'deploy/cloud/README.md must explain GuardedDns SSRF protection');
  const railwayApiEnv = extractTaggedDotenvBlock(cloudReadme, 'railway:flows-api');
  assert.equal(railwayApiEnv.HOST, '0.0.0.0', 'Railway flows-api env must bind HOST=0.0.0.0');
  assert.equal(railwayApiEnv.ARCHWAY_FLOWS_BLOB_DIR, undefined, 'Railway flows-api env must leave ARCHWAY_FLOWS_BLOB_DIR unset');
  validateApiStartupEnv(railwayApiEnv, 'deploy/cloud/README.md:railway:flows-api');

  const railwayWorkerEnv = extractTaggedDotenvBlock(cloudReadme, 'railway:flows-worker');
  validateWorkerStartupEnv(railwayWorkerEnv, 'deploy/cloud/README.md:railway:flows-worker');

  // 5. Single-host up.sh fallback, multi-org ingress non-conflict, Temporal port alias, and :edge default
  verifySingleHostUpShFallback();

  // 6. Live worker-protocol HTTP execution test against built commerce-mcp (401 fail-closed + initialize + 88 tools + shopify_get_order)
  await verifyLiveCommerceMcpProtocol();

  // 7. Rendered Docker Compose parity & env forwarding (when docker CLI is installed)
  const composeResult = verifyRenderedComposeParityAndEnvForwards();
  return composeResult;
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  const composeResult = await testCloudManifests();
  console.log(
    `Cloud manifest, live MCP protocol, Compose parity (${composeResult.skipped ? 'docker skipped' : 'verified'}), and single-host up.sh checks OK.`,
  );
}
