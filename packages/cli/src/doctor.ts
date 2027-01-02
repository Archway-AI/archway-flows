import { access, chmod, lstat, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { constants as fsConstants, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildFlowsConfigEnvelope,
  evaluateKernelExpr,
  getKernelExprCacheStats,
  MAX_EXPR_CACHE_ENTRIES,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '@archwayai/flows-config';

export const DOCTOR_MIN_NODE_MAJOR = 22;
export const DOCTOR_RECOMMENDED_NODE_MAJOR = 24;

const DEFAULT_PORT_TIMEOUT_MS = 120;
const DEFAULT_DOCKER_PING_TIMEOUT_MS = 120;

const REQUIRED_ENV_KEYS = [
  'POSTGRES_ADMIN_PASSWORD',
  'FLOWS_APP_PASSWORD',
  'ARCHWAY_FLOWS_INTERNAL_SECRET',
  'ARCHWAY_FLOWS_BRIDGE_SECRET',
  'ARCHWAY_FLOWS_TOKEN',
  'COMMERCE_MCP_TOKEN',
] as const;

const DOCTOR_PROBE_FLOW = {
  schema: 'archway.flows.definition.v1',
  slug: 'doctor-probe',
  title: 'Doctor health probe',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [
    { id: 'greet', type: 'transform', output: { msg: { $expr: 'concat("ok:", trigger.id)' } } },
  ],
  edges: [{ from: 'start', port: 'out', to: 'greet' }],
} as const;

const STARTER_FLOW = {
  schema: 'archway.flows.definition.v1',
  slug: 'starter-flow',
  title: 'Starter flow',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'done' }],
} as const;

export interface DoctorWasmReport {
  readonly available: boolean;
  readonly ok: boolean;
  readonly required: false;
  readonly probeValid: boolean | null;
  readonly probeUs: number | null;
  readonly initMs: number | null;
  readonly source?: string;
  readonly reason?: string;
  readonly hint?: string;
}

export interface DoctorToolEntry {
  readonly available: boolean;
  readonly required: false;
  readonly path: string | null;
  readonly purpose: string;
}

export type DoctorPortService = 'api' | 'studio' | 'commerce-mcp' | 'temporal' | 'postgres';
export type DoctorPortStatus = 'available' | 'in_use' | 'skipped' | 'unknown';

export interface DoctorPortEntry {
  readonly service: DoctorPortService;
  readonly label: string;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly status: DoctorPortStatus;
  readonly detail?: string;
}

export interface DoctorDockerDaemonReport {
  readonly checked: boolean;
  readonly running: boolean;
  readonly required: false;
  readonly endpoint?: string;
  readonly reason?: string;
}

export interface DoctorEnvFileReport {
  readonly path: string;
  readonly exists: boolean;
  readonly permissionsOk: boolean | null;
  readonly mode: string | null;
  readonly missingRequiredKeys: readonly string[];
  readonly ingressConfigured: boolean | null;
  readonly ingressError?: string;
  readonly fixed?: boolean;
}

export interface DoctorRemediation {
  readonly id: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
  readonly command?: string;
  readonly autoFixable?: boolean;
}

export interface DoctorFixApplied {
  readonly kind: 'chmod_env' | 'scaffold_config';
  readonly path: string;
  readonly summary: string;
  readonly beforeMode?: string;
  readonly afterMode?: string;
  readonly verified?: boolean;
}

export interface DoctorProbeOverrides {
  readonly checkPort?: (port: number, host: string) => Promise<{ readonly status: DoctorPortStatus; readonly detail?: string }>;
  readonly checkDockerDaemon?: () => Promise<DoctorDockerDaemonReport>;
}

export interface RunDoctorParams {
  readonly json: boolean;
  readonly fix: boolean;
  readonly init: boolean;
  readonly skipPorts: boolean;
  readonly workDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: (text: string) => void;
  readonly sanitize: (value: unknown) => string | null;
  readonly probes?: DoctorProbeOverrides;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatOctalMode(mode: number): string {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable(
  binaryName: string,
  envPath: string,
  extraCandidates: readonly string[] = [],
): Promise<string | null> {
  const dirs = envPath.split(delimiter).filter(Boolean);
  const candidates: string[] = [];
  for (const dir of dirs) {
    candidates.push(join(dir, binaryName));
    if (process.platform === 'win32') {
      candidates.push(join(dir, `${binaryName}.exe`));
      candidates.push(join(dir, `${binaryName}.cmd`));
    }
  }
  for (const extra of extraCandidates) {
    candidates.push(extra);
  }
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

async function probeWasmKernel(sanitize: (value: unknown) => string | null): Promise<DoctorWasmReport> {
  const candidates: Array<{ readonly label: string; readonly load: () => Promise<unknown> }> = [];
  const siblingUrl = new URL('../../kernel-wasm/dist/index.js', import.meta.url);
  try {
    const info = await stat(siblingUrl);
    if (info.isFile()) {
      candidates.push({ label: fileURLToPath(siblingUrl), load: () => import(siblingUrl.href) });
    }
  } catch {
    // Workspace sibling dist not present.
  }
  const wasmPkgName = '@archwayai/flows-kernel-wasm';
  candidates.push({ label: wasmPkgName, load: () => import(wasmPkgName) });

  let lastReason: string | undefined;
  for (const candidate of candidates) {
    try {
      const mod = (await candidate.load()) as {
        initKernel?: () => Promise<{ validateFlow: (flow: unknown) => { valid?: unknown } }>;
        validateFlow?: (flow: unknown) => Promise<{ valid?: unknown }>;
      };
      const initStart = process.hrtime.bigint();
      let probeValid = false;
      let probeUs = 0;
      let initMs = 0;
      if (typeof mod.initKernel === 'function') {
        const kernel = await mod.initKernel();
        initMs = roundOneDecimal(Number(process.hrtime.bigint() - initStart) / 1_000_000);
        const probeStart = process.hrtime.bigint();
        const report = kernel.validateFlow(DOCTOR_PROBE_FLOW);
        probeUs = roundOneDecimal(Number(process.hrtime.bigint() - probeStart) / 1_000);
        probeValid = report?.valid === true;
      } else if (typeof mod.validateFlow === 'function') {
        const report = await mod.validateFlow(DOCTOR_PROBE_FLOW);
        const elapsedNs = Number(process.hrtime.bigint() - initStart);
        initMs = roundOneDecimal(elapsedNs / 1_000_000);
        probeUs = roundOneDecimal(elapsedNs / 1_000);
        probeValid = report?.valid === true;
      } else {
        continue;
      }
      return {
        available: true,
        ok: probeValid,
        required: false,
        probeValid,
        probeUs,
        initMs,
        source: candidate.label,
      };
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    available: false,
    ok: false,
    required: false,
    probeValid: null,
    probeUs: null,
    initMs: null,
    ...(lastReason ? { reason: sanitize(lastReason) ?? 'unavailable' } : {}),
    hint: 'Run `pnpm run wasm:build` (requires Rust wasm32-unknown-unknown) to enable compiled Rust WASM parity.',
  };
}

export async function probeTcpPort(
  port: number,
  host = '127.0.0.1',
  timeoutMs = DEFAULT_PORT_TIMEOUT_MS,
): Promise<{ readonly status: DoctorPortStatus; readonly detail?: string }> {
  return await new Promise(resolvePromise => {
    let settled = false;
    const finish = (result: { readonly status: DoctorPortStatus; readonly detail?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(result);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ status: 'in_use' }));
    socket.once('timeout', () => finish({ status: 'unknown', detail: 'timeout' }));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'EHOSTUNREACH') {
        finish({ status: 'available' });
      } else {
        finish({ status: 'unknown', detail: error.code ?? error.message });
      }
    });
  });
}

function parsePortOverride(raw: string | undefined, fallback: number): number {
  if (!raw || !/^\d{1,5}$/.test(raw.trim())) return fallback;
  const parsed = Number(raw.trim());
  return parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

async function pingUnixDockerSocket(socketPath: string): Promise<boolean> {
  return await new Promise(resolvePromise => {
    let settled = false;
    let responseHead = '';
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(ok);
    };
    const socket = createConnection({ path: socketPath });
    socket.setTimeout(DEFAULT_DOCKER_PING_TIMEOUT_MS);
    socket.once('connect', () => {
      socket.write('GET /_ping HTTP/1.0\r\nHost: localhost\r\n\r\n');
    });
    socket.on('data', chunk => {
      responseHead += chunk.toString('utf8');
      if (responseHead.includes('200 OK') || responseHead.length > 256) {
        finish(responseHead.includes('200 OK'));
      }
    });
    socket.once('end', () => finish(responseHead.includes('200 OK')));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function probeDockerDaemon(
  dockerPath: string | null,
  env: NodeJS.ProcessEnv,
): Promise<DoctorDockerDaemonReport> {
  if (dockerPath === null) {
    return {
      checked: false,
      running: false,
      required: false,
      reason: 'docker_cli_not_found',
    };
  }
  const dockerHost = env.DOCKER_HOST?.trim();
  if (dockerHost) {
    if (dockerHost.startsWith('unix://')) {
      const sock = dockerHost.slice('unix://'.length);
      const ok = await pingUnixDockerSocket(sock);
      return {
        checked: true,
        running: ok,
        required: false,
        endpoint: dockerHost,
        ...(ok ? {} : { reason: 'daemon_unreachable' }),
      };
    }
    if (dockerHost.startsWith('tcp://') || dockerHost.startsWith('http://') || dockerHost.startsWith('https://')) {
      try {
        const parsed = new URL(dockerHost.replace(/^tcp:\/\//, 'http://'));
        const port = parsed.port ? Number(parsed.port) : 2375;
        const probe = await probeTcpPort(port, parsed.hostname, DEFAULT_DOCKER_PING_TIMEOUT_MS);
        const running = probe.status === 'in_use';
        return {
          checked: true,
          running,
          required: false,
          endpoint: dockerHost,
          ...(running ? {} : { reason: 'daemon_unreachable' }),
        };
      } catch {
        return { checked: true, running: false, required: false, endpoint: dockerHost, reason: 'invalid_docker_host' };
      }
    }
  }
  if (process.platform === 'win32') {
    return { checked: false, running: false, required: false, reason: 'windows_pipe_check_skipped' };
  }
  const socketCandidates = [
    '/var/run/docker.sock',
    join(homedir(), '.docker', 'run', 'docker.sock'),
  ];
  for (const sock of socketCandidates) {
    try {
      await access(sock, fsConstants.F_OK);
    } catch {
      continue;
    }
    if (await pingUnixDockerSocket(sock)) {
      return {
        checked: true,
        running: true,
        required: false,
        endpoint: `unix://${sock}`,
      };
    }
  }
  return {
    checked: true,
    running: false,
    required: false,
    reason: 'daemon_not_running',
  };
}

const RESERVED_INGRESS_SLUGS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_INGRESS_TARGET_FIELDS = new Set(['orgId', 'webhookSecret', 'ledgerWebhookSecret']);
const INGRESS_SLUG_RE = /^[a-z0-9_-]{1,64}$/;
const INGRESS_ORG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isValidSigningSecretValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') >= 32;
}

function parseEnvFileValues(raw: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = withoutExport.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      val = val.slice(1, -1).trim();
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();
    }
    if (val.length > 0) values.set(key, val);
    else values.delete(key);
  }
  return values;
}

function validateEnvIngressConfig(values: ReadonlyMap<string, string>): {
  readonly configured: boolean;
  readonly error?: string;
} {
  const rawTargets = values.get('ARCHWAY_FLOWS_INGRESS_TARGETS_JSON');
  const webhookSecret = values.get('ARCHWAY_FLOWS_WEBHOOK_SECRET');
  if (rawTargets !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawTargets);
    } catch {
      return { configured: false, error: 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must contain valid JSON' };
    }
    if (!isRecord(parsed) || Object.keys(parsed).length === 0) {
      return { configured: false, error: 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON must be a non-empty JSON object' };
    }
    for (const [slug, entry] of Object.entries(parsed)) {
      if (!INGRESS_SLUG_RE.test(slug) || RESERVED_INGRESS_SLUGS.has(slug)) {
        return { configured: false, error: 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON contains an invalid target slug' };
      }
      if (!isRecord(entry) || Object.keys(entry).some(field => !ALLOWED_INGRESS_TARGET_FIELDS.has(field))) {
        return {
          configured: false,
          error: 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON entries must contain only orgId, webhookSecret, and optional ledgerWebhookSecret',
        };
      }
      if (typeof entry.orgId !== 'string' || !INGRESS_ORG_ID_RE.test(entry.orgId.trim())) {
        return { configured: false, error: 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON entries require a valid orgId' };
      }
      if (
        !isValidSigningSecretValue(entry.webhookSecret) ||
        (entry.ledgerWebhookSecret !== undefined && !isValidSigningSecretValue(entry.ledgerWebhookSecret))
      ) {
        return {
          configured: false,
          error: 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON secrets must be non-blank strings of at least 32 bytes',
        };
      }
    }
    return { configured: true };
  }
  if (webhookSecret !== undefined && webhookSecret.trim().length > 0) {
    return { configured: true };
  }
  return {
    configured: false,
    error: 'missing ARCHWAY_FLOWS_WEBHOOK_SECRET or ARCHWAY_FLOWS_INGRESS_TARGETS_JSON',
  };
}

function resolveEnvOverride(
  env: NodeJS.ProcessEnv,
  dotenvValues: ReadonlyMap<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const fromEnv = env[key];
    if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv;
  }
  for (const key of keys) {
    const fromFile = dotenvValues.get(key);
    if (fromFile !== undefined && fromFile.trim().length > 0) return fromFile;
  }
  return undefined;
}

async function inspectEnvFile(
  workDir: string,
  applyFix: boolean,
  fixesApplied: DoctorFixApplied[],
): Promise<{ readonly report: DoctorEnvFileReport; readonly values: ReadonlyMap<string, string> }> {
  const envPath = join(workDir, '.env');
  const emptyValues = new Map<string, string>();
  let linkInfo;
  try {
    linkInfo = await lstat(envPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        report: {
          path: envPath,
          exists: false,
          permissionsOk: null,
          mode: null,
          missingRequiredKeys: [],
          ingressConfigured: null,
        },
        values: emptyValues,
      };
    }
    throw error;
  }
  if (!linkInfo.isFile()) {
    return {
      report: {
        path: envPath,
        exists: false,
        permissionsOk: null,
        mode: null,
        missingRequiredKeys: [],
        ingressConfigured: null,
      },
      values: emptyValues,
    };
  }

  let currentModeNum = linkInfo.mode & 0o777;
  let permissionsOk: boolean | null = process.platform === 'win32' ? null : currentModeNum === 0o600;
  let fixed = false;

  if (applyFix && process.platform !== 'win32' && currentModeNum !== 0o600) {
    const beforeMode = formatOctalMode(currentModeNum);
    await chmod(envPath, 0o600);
    const verifiedModeNum = statSync(envPath).mode & 0o777;
    currentModeNum = verifiedModeNum;
    const verified = verifiedModeNum === 0o600;
    permissionsOk = verified;
    fixed = verified;
    fixesApplied.push({
      kind: 'chmod_env',
      path: envPath,
      beforeMode,
      afterMode: formatOctalMode(verifiedModeNum),
      verified,
      summary: `Tightened .env file permissions from ${beforeMode} to ${formatOctalMode(verifiedModeNum)}`,
    });
  }

  const raw = await readFile(envPath, 'utf8');
  const values = parseEnvFileValues(raw);
  const missingRequiredKeys = REQUIRED_ENV_KEYS.filter(key => !values.has(key));
  const ingress = validateEnvIngressConfig(values);

  return {
    report: {
      path: envPath,
      exists: true,
      permissionsOk,
      mode: process.platform === 'win32' ? null : formatOctalMode(currentModeNum),
      missingRequiredKeys,
      ingressConfigured: ingress.configured,
      ...(ingress.error ? { ingressError: ingress.error } : {}),
      ...(fixed ? { fixed: true } : {}),
    },
    values,
  };
}

async function maybeScaffoldStarterConfig(
  workDir: string,
  allowWithoutEmptyCheck: boolean,
  fixesApplied: DoctorFixApplied[],
): Promise<boolean> {
  const configPath = join(workDir, 'archway.flows.config.json');
  try {
    await stat(configPath);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
  }

  if (!allowWithoutEmptyCheck) {
    try {
      const entries = await readdir(workDir);
      if (entries.length > 0) return false;
    } catch {
      return false;
    }
  }

  const starterContent = `${JSON.stringify(buildFlowsConfigEnvelope({ flows: [STARTER_FLOW] }), null, 2)}\n`;
  try {
    await writeFile(configPath, starterContent, { flag: 'wx' });
    fixesApplied.push({
      kind: 'scaffold_config',
      path: configPath,
      summary: 'Created starter archway.flows.config.json',
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    throw error;
  }
}

export async function runDoctorCommand(params: RunDoctorParams): Promise<number> {
  const startNs = process.hrtime.bigint();
  const { env, workDir } = params;

  const nodeMajor = Number(process.versions.node.split('.')[0] ?? 0);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= DOCTOR_MIN_NODE_MAJOR;
  const nodeReport = {
    ok: nodeOk,
    required: true as const,
    version: process.version,
    major: nodeMajor,
    minimumMajor: DOCTOR_MIN_NODE_MAJOR,
    recommendedMajor: DOCTOR_RECOMMENDED_NODE_MAJOR,
    platform: process.platform,
    arch: process.arch,
  };

  const valStart = process.hrtime.bigint();
  const validation = validateFlowDefinition(DOCTOR_PROBE_FLOW);
  const validateUs = roundOneDecimal(Number(process.hrtime.bigint() - valStart) / 1_000);
  const validatorOk = validation.ok === true;

  const probeExpr = 'concat("doctor:", trigger.id)';
  const firstExprVal = evaluateKernelExpr(probeExpr, { trigger: { id: 'ok' } });
  const hitsAfterFirst = getKernelExprCacheStats().hits;
  const secondExprVal = evaluateKernelExpr(probeExpr, { trigger: { id: 'ok' } });
  const cacheStats = getKernelExprCacheStats();
  const exprCacheOk =
    firstExprVal === 'doctor:ok' &&
    secondExprVal === 'doctor:ok' &&
    cacheStats.hits > hitsAfterFirst &&
    cacheStats.maxSize === MAX_EXPR_CACHE_ENTRIES;

  const simStart = process.hrtime.bigint();
  const simResult = await simulateFlowDryRun(DOCTOR_PROBE_FLOW, { triggerPayload: { id: 'probe' } });
  const simulateUs = roundOneDecimal(Number(process.hrtime.bigint() - simStart) / 1_000);
  const simulatorOk =
    simResult.ok === true &&
    simResult.executedExternalWrites === 0 &&
    isRecord(simResult.steps[0]?.output) &&
    simResult.steps[0].output.msg === 'ok:probe';

  const configOk = validatorOk && exprCacheOk && simulatorOk;
  const configReport = {
    ok: configOk,
    required: true as const,
    validatorOk,
    exprCacheOk,
    simulatorOk,
    cache: cacheStats,
    validateUs,
    simulateUs,
  };

  const envPath = env.PATH !== undefined ? env.PATH : (process.env.PATH ?? '');
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const workerExtras = [
    join(repoRoot, 'target', 'release', 'flows-worker'),
    join(repoRoot, 'target', 'debug', 'flows-worker'),
  ];

  const fixesApplied: DoctorFixApplied[] = [];
  const { report: envFile, values: dotenvValues } = await inspectEnvFile(workDir, params.fix, fixesApplied);

  const portSpecs: readonly { readonly service: DoctorPortService; readonly label: string; readonly port: number }[] = [
    { service: 'api', label: 'Flows API', port: parsePortOverride(resolveEnvOverride(env, dotenvValues, ['FLOWS_API_PORT']), 4101) },
    { service: 'studio', label: 'Flows Studio', port: parsePortOverride(resolveEnvOverride(env, dotenvValues, ['FLOWS_STUDIO_PORT']), 4102) },
    { service: 'commerce-mcp', label: 'Commerce MCP', port: parsePortOverride(resolveEnvOverride(env, dotenvValues, ['COMMERCE_MCP_PORT']), 4105) },
    { service: 'temporal', label: 'Temporal', port: parsePortOverride(resolveEnvOverride(env, dotenvValues, ['FLOWS_TEMPORAL_PORT', 'TEMPORAL_PORT']), 7233) },
    { service: 'postgres', label: 'Postgres', port: parsePortOverride(resolveEnvOverride(env, dotenvValues, ['FLOWS_PG_PORT']), 5439) },
  ];

  const [wasmReport, dockerPath, temporalPath, cargoPath, flowsWorkerPath, ports] = await Promise.all([
    probeWasmKernel(params.sanitize),
    findExecutable('docker', envPath),
    findExecutable('temporal', envPath),
    findExecutable('cargo', envPath),
    findExecutable('flows-worker', envPath, workerExtras),
    params.skipPorts
      ? Promise.resolve<DoctorPortEntry[]>(
          portSpecs.map(spec => ({
            service: spec.service,
            label: spec.label,
            host: '127.0.0.1' as const,
            port: spec.port,
            status: 'skipped' as const,
          })),
        )
      : Promise.all(
          portSpecs.map(async spec => {
            const probed = params.probes?.checkPort
              ? await params.probes.checkPort(spec.port, '127.0.0.1')
              : await probeTcpPort(spec.port, '127.0.0.1');
            return {
              service: spec.service,
              label: spec.label,
              host: '127.0.0.1' as const,
              port: spec.port,
              status: probed.status,
              ...(probed.detail ? { detail: probed.detail } : {}),
            };
          }),
        ),
  ]);

  const dockerDaemon = params.probes?.checkDockerDaemon
    ? await params.probes.checkDockerDaemon()
    : await probeDockerDaemon(dockerPath, env);

  if (params.fix) {
    await maybeScaffoldStarterConfig(workDir, params.init, fixesApplied);
  }

  const tooling: Record<'docker' | 'temporal' | 'cargo' | 'flows-worker', DoctorToolEntry> = {
    docker: {
      available: dockerPath !== null,
      required: false,
      path: dockerPath,
      purpose: 'Self-hosted Postgres/Temporal local stack (docker compose)',
    },
    temporal: {
      available: temporalPath !== null,
      required: false,
      path: temporalPath,
      purpose: 'Local Temporal dev server for durable workflow execution',
    },
    cargo: {
      available: cargoPath !== null,
      required: false,
      path: cargoPath,
      purpose: 'Rust toolchain for building flows-kernel WASM and flows-worker',
    },
    'flows-worker': {
      available: flowsWorkerPath !== null,
      required: false,
      path: flowsWorkerPath,
      purpose: 'Compiled Rust Temporal worker binary',
    },
  };

  const remediations: DoctorRemediation[] = [];
  if (!nodeOk) {
    remediations.push({
      id: 'node_version',
      severity: 'error',
      message: `Upgrade Node.js from ${nodeReport.version} to >=${DOCTOR_MIN_NODE_MAJOR} (recommended >=${DOCTOR_RECOMMENDED_NODE_MAJOR}).`,
      command: 'nvm install 24 && nvm use 24',
    });
  }
  if (!wasmReport.available) {
    remediations.push({
      id: 'wasm_not_built',
      severity: 'info',
      message: 'Compiled Rust WASM kernel parity is not built yet.',
      command: 'pnpm run wasm:build',
    });
  }
  if (dockerPath !== null && dockerDaemon.checked && !dockerDaemon.running) {
    remediations.push({
      id: 'docker_daemon_stopped',
      severity: 'warning',
      message: 'Docker CLI is installed, but the Docker daemon is not responding.',
      command: process.platform === 'darwin' ? 'open -a Docker' : 'sudo systemctl start docker',
    });
  }
  if (envFile.exists && envFile.permissionsOk === false) {
    remediations.push({
      id: 'env_permissions',
      severity: 'warning',
      message: `.env has permissive file mode ${envFile.mode}; tighten to 0600 so secrets are owner-readable only.`,
      command: 'archway-flows doctor --fix  # or: chmod 600 .env',
      autoFixable: true,
    });
  }
  if (envFile.exists && envFile.missingRequiredKeys.length > 0) {
    remediations.push({
      id: 'env_missing_keys',
      severity: 'warning',
      message: `.env is missing required stack keys: ${envFile.missingRequiredKeys.join(', ')}.`,
      command: 'openssl rand -hex 32  # populate missing keys in .env or run ./deploy/single-host/up.sh',
    });
  }
  if (envFile.exists && envFile.ingressConfigured === false) {
    remediations.push({
      id: 'env_missing_ingress',
      severity: 'warning',
      message: envFile.ingressError
        ? `.env API ingress configuration is incomplete or invalid: ${envFile.ingressError}.`
        : '.env must configure API ingress via ARCHWAY_FLOWS_WEBHOOK_SECRET or ARCHWAY_FLOWS_INGRESS_TARGETS_JSON.',
      command: 'openssl rand -hex 32  # set ARCHWAY_FLOWS_WEBHOOK_SECRET or valid ARCHWAY_FLOWS_INGRESS_TARGETS_JSON in .env, or run ./deploy/single-host/up.sh',
    });
  }
  for (const port of ports) {
    if (port.status === 'in_use') {
      remediations.push({
        id: `port_${port.service}_in_use`,
        severity: 'info',
        message: `Local port ${port.port} (${port.label}) is currently in use on 127.0.0.1.`,
        command: `lsof -iTCP:${port.port} -sTCP:LISTEN`,
      });
    }
  }

  const durationMs = roundOneDecimal(Number(process.hrtime.bigint() - startNs) / 1_000_000);
  const readyForLocalAuthoring = nodeOk && configOk;
  const readyForWasmParity = wasmReport.available && wasmReport.ok;
  const report = {
    ok: readyForLocalAuthoring,
    durationMs,
    readyForLocalAuthoring,
    readyForWasmParity,
    node: nodeReport,
    config: configReport,
    wasm: wasmReport,
    tooling,
    dockerDaemon,
    ports,
    envFile,
    remediations,
    fixesApplied,
  };

  if (params.json) {
    params.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  const lines: string[] = [
    `Archway Flows Doctor (${durationMs}ms)`,
    '',
    'Required (local authoring & CLI):',
    `  ${nodeOk ? '✓' : '✗'} Node.js runtime: ${nodeReport.version} (requires >=${DOCTOR_MIN_NODE_MAJOR}, recommended >=${DOCTOR_RECOMMENDED_NODE_MAJOR})`,
    `  ${configOk ? '✓' : '✗'} @archwayai/flows-config: validator=${validatorOk ? 'ok' : 'fail'} (${validateUs}us), simulator=${simulatorOk ? 'ok' : 'fail'} (${simulateUs}us), expr-cache=${exprCacheOk ? 'ok' : 'fail'} (size ${cacheStats.size}/${cacheStats.maxSize})`,
    '',
    'Optional (Rust WASM parity & self-hosted builds):',
    wasmReport.available
      ? `  ${wasmReport.ok ? '✓' : '✗'} @archwayai/flows-kernel-wasm: validateFlow probe ${wasmReport.ok ? 'passed' : 'failed'} (${wasmReport.probeUs}us, init ${wasmReport.initMs}ms)`
      : `  ○ @archwayai/flows-kernel-wasm: not built (${wasmReport.hint})`,
    ...(['docker', 'temporal', 'cargo', 'flows-worker'] as const).map(name => {
      const entry = tooling[name];
      if (name === 'docker' && entry.available) {
        const daemonSuffix = dockerDaemon.checked
          ? (dockerDaemon.running ? ' [daemon running]' : ' [daemon not running]')
          : '';
        return `  ${dockerDaemon.running || !dockerDaemon.checked ? '✓' : '!'} ${name}: ${entry.path}${daemonSuffix} (${entry.purpose})`;
      }
      return entry.available
        ? `  ✓ ${name}: ${entry.path} (${entry.purpose})`
        : `  ○ ${name}: not found (${entry.purpose})`;
    }),
    '',
    'Local environment & stack ports (127.0.0.1):',
    ...ports.map(entry => {
      const icon =
        entry.status === 'available'
          ? '✓'
          : entry.status === 'in_use'
            ? '!'
            : '○';
      const detail = entry.detail ? ` (${entry.detail})` : '';
      return `  ${icon} ${entry.label} (:${entry.port}): ${entry.status.replace('_', ' ')}${detail}`;
    }),
    envFile.exists
      ? `  ${envFile.permissionsOk === false || envFile.missingRequiredKeys.length > 0 || envFile.ingressConfigured === false ? '!' : '✓'} .env: mode=${envFile.mode ?? 'n/a'}${envFile.fixed ? ' (fixed)' : ''}, missingRequiredKeys=${envFile.missingRequiredKeys.length}, ingress=${envFile.ingressConfigured ? 'ok' : 'missing'}`
      : '  ○ .env: not present in working directory (optional for local authoring)',
  ];

  if (fixesApplied.length > 0) {
    lines.push('', 'Fixes applied (--fix):');
    for (const applied of fixesApplied) {
      lines.push(`  ✓ ${applied.summary} (${applied.path})`);
    }
  }

  if (remediations.length > 0) {
    lines.push('', 'Actionable remediations:');
    for (const item of remediations) {
      const tag = item.severity.toUpperCase();
      lines.push(`  [${tag}] ${item.message}`);
      if (item.command) {
        lines.push(`    Run: ${item.command}`);
      }
    }
  }

  lines.push(
    '',
    `Status: ${readyForLocalAuthoring ? 'READY for local authoring and CLI workflows' : 'NOT READY (fix required checks above)'}${readyForLocalAuthoring && readyForWasmParity ? ' (Rust WASM parity enabled)' : ''}.`,
  );
  params.stdout(`${lines.join('\n')}\n`);
  return report.ok ? 0 : 1;
}
