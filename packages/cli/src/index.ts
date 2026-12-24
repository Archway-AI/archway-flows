#!/usr/bin/env node
import { readFile, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFlowsConfigEnvelope, importN8nWorkflow, importShopifyFlow, scanRawSecrets, simulateFlowDryRun, validateFlowDefinition, validateFlowsConfig } from '@archwayai/flows-config';
import { exportTop25ConnectTools, generateConnectPackFromOpenApi, hasMintedFlowsCredential, parseOpenApiDocument, verifyRunProvenanceBundle, type OpenApiAuthKind } from '@archwayai/flows-extensions';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

type Options = {
  path?: string;
  api?: string;
  token?: string;
  out?: string;
  flow?: string;
  limit?: string;
  expectedRevision?: string;
  trigger?: string;
  from?: string;
  slug?: string;
  profile?: string;
  payload?: string;
  mode?: string;
  idempotencyKey?: string;
  waitTimeoutMs?: string;
  kind?: string;
  secretRef?: string;
  prefix?: string;
  auth?: string;
  maxTools?: string;
  hmacKeyEnv?: string;
  expectedKeyId?: string;
  timezone?: string;
  stdout: boolean;
  prune: boolean;
  live: boolean;
  dryRun: boolean;
  overridePolicy: boolean;
  refresh: boolean;
  json: boolean;
  allowUnsigned: boolean;
};

const valueOptions = new Map<string, 'api' | 'token' | 'out' | 'flow' | 'limit' | 'expectedRevision' | 'trigger' | 'from' | 'slug' | 'profile' | 'payload' | 'mode' | 'idempotencyKey' | 'waitTimeoutMs' | 'kind' | 'secretRef' | 'prefix' | 'auth' | 'maxTools' | 'hmacKeyEnv' | 'expectedKeyId' | 'timezone'>([
  ['--api', 'api'], ['--token', 'token'], ['--out', 'out'], ['--flow', 'flow'],
  ['--limit', 'limit'], ['--expected-revision', 'expectedRevision'],
  ['--trigger', 'trigger'], ['--from', 'from'], ['--slug', 'slug'], ['--profile', 'profile'],
  ['--payload', 'payload'], ['--mode', 'mode'], ['--idempotency-key', 'idempotencyKey'],
  ['--wait-timeout-ms', 'waitTimeoutMs'], ['--kind', 'kind'], ['--secret-ref', 'secretRef'],
  ['--prefix', 'prefix'], ['--auth', 'auth'], ['--max-tools', 'maxTools'],
  ['--hmac-key-env', 'hmacKeyEnv'], ['--expected-key-id', 'expectedKeyId'], ['--timezone', 'timezone'],
] as const);
const flagOptions = new Map<string, 'stdout' | 'prune' | 'live' | 'dryRun' | 'overridePolicy' | 'refresh' | 'json' | 'allowUnsigned'>([
  ['--stdout', 'stdout'], ['--prune', 'prune'], ['--live', 'live'],
  ['--dry-run', 'dryRun'], ['--override-policy', 'overridePolicy'], ['--refresh', 'refresh'],
  ['--json', 'json'], ['--allow-unsigned', 'allowUnsigned'],
] as const);

function parseOptions(args: readonly string[]): Options {
  const options: Options = { stdout: false, prune: false, live: false, dryRun: false, overridePolicy: false, refresh: false, json: false, allowUnsigned: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const valueOption = valueOptions.get(arg);
    if (valueOption) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options[valueOption] = value;
    } else {
      const flag = flagOptions.get(arg);
      if (flag) options[flag] = true;
      else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
      else if (options.path) throw new Error('Unexpected positional argument');
      else options.path = arg;
    }
  }
  return options;
}

const starter = {
  schema: 'archway.flows.definition.v1', slug: 'starter-flow', title: 'Starter flow',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'done' }],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(path: string | undefined): Promise<unknown> {
  if (!path) throw new Error('A JSON file path is required');
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

function validationResult(value: unknown) {
  if (isRecord(value) && value.schema === 'archway.flows.definition.v1') return validateFlowDefinition(value);
  return validateFlowsConfig(value);
}

function packFromInput(value: unknown) {
  if (isRecord(value) && value.schema === 'archway.flows.definition.v1') {
    return buildFlowsConfigEnvelope({ flows: [value] });
  }
  return value;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function responseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try { return JSON.parse(text) as unknown; }
  catch {
    if (response.ok) throw new Error('Invalid JSON response');
    return { ok: false, status: response.status, error: text };
  }
}

const OPENAPI_MAX_SPEC_BYTES = 2 * 1024 * 1024;
const OPENAPI_AUTH_KINDS: readonly OpenApiAuthKind[] = ['oauth2', 'api_key', 'connection_string', 'signed_webhook'];
const OPENAPI_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'out', 'prefix', 'slug', 'auth', 'maxTools']);

function optionFlag(key: keyof Options): string {
  for (const [flag, name] of valueOptions) if (name === key) return flag;
  for (const [flag, name] of flagOptions) if (name === key) return flag;
  return key;
}

async function importOpenApi(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !OPENAPI_ALLOWED_OPTIONS.has(key)) throw new Error(`${optionFlag(key)} is not supported by import-openapi`);
  }
  if (!options.path) throw new Error('import-openapi requires an OpenAPI spec file path');
  if (options.auth !== undefined && !OPENAPI_AUTH_KINDS.includes(options.auth as OpenApiAuthKind)) throw new Error('--auth must be oauth2, api_key, connection_string, or signed_webhook');
  if (options.prefix !== undefined && !/^[a-z][a-z0-9_]{0,31}$/.test(options.prefix)) throw new Error('--prefix must match ^[a-z][a-z0-9_]{0,31}$');
  if (options.slug !== undefined && !/^[a-z][a-z0-9-]{1,62}$/.test(options.slug)) throw new Error('--slug must match ^[a-z][a-z0-9-]{1,62}$');
  if (options.maxTools !== undefined && (!/^[1-9]\d{0,2}$/.test(options.maxTools) || Number(options.maxTools) > 200)) throw new Error('--max-tools must be an integer between 1 and 200');
  const info = await stat(options.path);
  if (!info.isFile()) throw new Error('OpenAPI spec path must be a file');
  if (info.size > OPENAPI_MAX_SPEC_BYTES) throw new Error(`OpenAPI spec exceeds ${OPENAPI_MAX_SPEC_BYTES} bytes`);
  const document = parseOpenApiDocument(await readFile(options.path, 'utf8'));
  const { pack, report } = generateConnectPackFromOpenApi(document, {
    ...(options.prefix ? { prefix: options.prefix } : {}),
    ...(options.slug ? { slug: options.slug } : {}),
    ...(options.auth ? { authKind: options.auth as OpenApiAuthKind } : {}),
    ...(options.maxTools ? { maxTools: Number(options.maxTools) } : {}),
  });
  if (options.out) {
    await writeFile(options.out, json(pack), { flag: 'wx' });
    io.stdout(json({ ok: true, out: options.out, report }));
  } else {
    io.stdout(json({ ok: true, pack, report }));
  }
  return 0;
}

const SHOPIFY_FLOW_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SHOPIFY_FLOW_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'slug', 'profile', 'timezone', 'out', 'json']);
const SHOPIFY_FLOW_USAGE = 'archway-flows import-shopify-flow <file> [--slug <slug>] [--profile <profile>] [--timezone <tz>] [--out <path>] [--json]';

function isIanaTimeZone(value: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function shopifyToolDescriptors() {
  return exportTop25ConnectTools().map(tool => ({
    name: tool.name,
    schemaHash: tool.schemaHash,
    inputSchema: tool.inputSchema as Record<string, unknown>,
    readOnly: tool.sideEffects === 'none',
    idempotent: tool.sideEffects === 'idempotent',
    nonIdempotent: tool.sideEffects === 'non_idempotent',
  }));
}

async function importShopifyFlowFile(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !SHOPIFY_FLOW_ALLOWED_OPTIONS.has(key)) throw new Error(`${optionFlag(key)} is not supported by import-shopify-flow`);
  }
  if (!options.path) throw new Error(`import-shopify-flow requires a Shopify Flow export file path (usage: ${SHOPIFY_FLOW_USAGE})`);
  if (options.slug !== undefined && !/^[a-z][a-z0-9-]{1,62}$/.test(options.slug)) throw new Error('--slug must match ^[a-z][a-z0-9-]{1,62}$');
  if (options.profile !== undefined && !/^[a-z][a-z0-9_-]{1,62}$/.test(options.profile)) throw new Error('--profile must match ^[a-z][a-z0-9_-]{1,62}$');
  if (options.timezone !== undefined && !isIanaTimeZone(options.timezone)) throw new Error('--timezone must be a valid IANA time zone');
  const info = await stat(options.path);
  if (!info.isFile()) throw new Error('Shopify Flow path must be a file');
  if (info.size > SHOPIFY_FLOW_MAX_FILE_BYTES) throw new Error(`Shopify Flow file exceeds ${SHOPIFY_FLOW_MAX_FILE_BYTES} bytes`);
  let raw: unknown;
  try { raw = JSON.parse(await readFile(options.path, 'utf8')) as unknown; }
  catch { throw new Error('Shopify Flow file is not valid JSON'); }
  const imported = importShopifyFlow(raw, {
    ...(options.slug ? { slug: options.slug } : {}),
    ...(options.profile ? { connectProfileSlug: options.profile } : {}),
    ...(options.timezone ? { timezone: options.timezone } : {}),
    toolDescriptors: shopifyToolDescriptors(),
  });
  const leakedSecrets = scanRawSecrets(imported.definition).length + scanRawSecrets(imported.report).length;
  const ok = imported.ok && leakedSecrets === 0;
  const slug = typeof imported.definition.slug === 'string' ? imported.definition.slug : null;
  const { report } = imported;
  const safeSourceName = sanitizeUntrustedText(report.sourceName) ?? 'Untitled';
  if (ok && options.out) await writeFile(options.out, json(imported.definition), { flag: 'wx' });
  if (options.json) {
    if (leakedSecrets > 0) {
      io.stdout(json({
        ok: false,
        slug: null,
        error: 'raw_secrets_forbidden',
        leakedSecrets,
        counts: {
          mappedNodes: report.mappedNodes,
          fallbackNodes: report.fallbackNodes,
          totalSourceNodes: report.totalSourceNodes,
          strippedCredentials: report.strippedCredentials,
        },
      }));
      return 1;
    }
    io.stdout(json({
      ok,
      slug,
      ...(ok && options.out ? { out: options.out } : {}),
      ...(ok && !options.out ? { definition: imported.definition } : {}),
      report,
    }));
    return ok ? 0 : 1;
  }
  if (leakedSecrets > 0) {
    io.stderr(
      [
        `Failed to import Shopify Flow "${safeSourceName}"`,
        'Refused: raw secrets were detected in the imported flow or report; output withheld',
        'Nothing written',
      ].join('\n') + '\n',
    );
    return 1;
  }
  const errors = report.validation.findings.filter(finding => finding.severity === 'error');
  const lines = [
    `${ok ? 'Imported' : 'Failed to import'} Shopify Flow "${safeSourceName}"${slug ? ` as ${slug}` : ''}`,
    `Nodes: ${report.mappedNodes} mapped, ${report.fallbackNodes} fallback, ${report.totalSourceNodes} source`,
    `Expressions translated: ${report.translatedExpressions}; credentials stripped: ${report.strippedCredentials}; cycles dropped: ${report.droppedCycles}`,
    ...(errors.length ? [`Errors (${errors.length}):`, ...errors.map(finding => `  - ${finding.rule} ${sanitizeUntrustedText(finding.path) ?? ''}: ${sanitizeUntrustedText(finding.message) ?? ''}`)] : []),
    ...(report.warnings.length ? [`Warnings (${report.warnings.length}):`, ...report.warnings.map(warning => `  - ${warning.code}: ${sanitizeUntrustedText(warning.message) ?? ''}`)] : []),
    ok ? (options.out ? `Wrote ${options.out}` : 'Pass --out <path> to write the definition or --json to print it') : 'Nothing written',
  ];
  (ok ? io.stdout : io.stderr)(`${lines.join('\n')}\n`);
  return ok ? 0 : 1;
}

const BUNDLE_MAX_FILE_BYTES = 10 * 1024 * 1024;
const VERIFY_BUNDLE_ALLOWED_OPTIONS = new Set<keyof Options>(['path', 'json', 'hmacKeyEnv', 'expectedKeyId', 'allowUnsigned']);

async function verifyBundleFile(options: Options, io: CliIo): Promise<number> {
  for (const [key, value] of Object.entries(options) as [keyof Options, unknown][]) {
    if (value !== undefined && value !== false && !VERIFY_BUNDLE_ALLOWED_OPTIONS.has(key)) throw new Error(`${optionFlag(key)} is not supported by verify-bundle`);
  }
  if (!options.path) {
    throw new Error('verify-bundle requires a provenance bundle JSON file path (usage: archway-flows verify-bundle <file> [--hmac-key-env <ENV> [--expected-key-id <ID>]] [--allow-unsigned] [--json])');
  }
  if (options.expectedKeyId !== undefined) {
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(options.expectedKeyId)) throw new Error('--expected-key-id must match ^[A-Za-z0-9_.:-]{1,64}$');
    if (options.hmacKeyEnv === undefined) throw new Error('--expected-key-id requires --hmac-key-env');
  }
  if (options.allowUnsigned && options.hmacKeyEnv !== undefined) {
    throw new Error('--allow-unsigned cannot be combined with --hmac-key-env');
  }
  let hmacKey: string | undefined;
  if (options.hmacKeyEnv !== undefined) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(options.hmacKeyEnv)) throw new Error('--hmac-key-env must name an environment variable');
    const value = (io.env ?? process.env)[options.hmacKeyEnv];
    if (!value) throw new Error(`Environment variable ${options.hmacKeyEnv} is not set`);
    hmacKey = value;
  }
  const info = await stat(options.path);
  if (!info.isFile()) throw new Error('Bundle path must be a file');
  if (info.size > BUNDLE_MAX_FILE_BYTES) throw new Error(`Bundle exceeds ${BUNDLE_MAX_FILE_BYTES} bytes`);
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(options.path, 'utf8')) as unknown; }
  catch { throw new Error('Bundle file is not valid JSON'); }
  const document = isRecord(parsed) && parsed.ok === true && isRecord(parsed.bundle) ? parsed.bundle : parsed;
  const hasSignature = isRecord(document) && document.signature !== undefined;
  const verifyOpts =
    hmacKey !== undefined
      ? {
          hmacKey,
          requireSignature: true,
          ...(options.expectedKeyId !== undefined ? { expectedKeyId: options.expectedKeyId } : {}),
        }
      : options.allowUnsigned && !hasSignature
        ? {}
        : { requireSignature: true };
  const result = verifyRunProvenanceBundle(document, verifyOpts);
  const safe = sanitizeVerification(result);
  if (options.json) {
    io.stdout(json({ ok: safe.ok, summary: safe.summary, errors: safe.errors }));
    return result.ok ? 0 : 1;
  }
  const s = safe.summary;
  const signature = s.signatureVerified ? 'verified' : hasSignature ? 'unverified' : 'unsigned';
  io.stdout(`${result.ok ? 'PASS' : 'FAIL'} provenance bundle run=${s.runId ?? '-'} flow=${s.flowSlug ?? '-'} org=${s.orgId ?? '-'} steps=${s.stepCount} actions=${s.actionCount} warrants=${s.warrantCount} receipts=${s.receiptCount} callbacks=${s.callbackCount} signature=${signature} digest=${s.bundleDigest ?? '-'}\n`);
  if (!result.ok) io.stderr(json({ ok: false, errors: safe.errors }));
  return result.ok ? 0 : 1;
}

const SANITIZED_FIELD_MAX_CHARS = 128;
const ANSI_SEQUENCE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
const BIDI_ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function sanitizeUntrustedText(value: unknown, maxChars: number | null = SANITIZED_FIELD_MAX_CHARS): string | null {
  if (typeof value !== 'string') return null;
  const stripped = value
    .replace(ANSI_SEQUENCE_RE, ' ')
    .replace(BIDI_ZERO_WIDTH_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (scanRawSecrets(stripped).length > 0 || scanRawSecrets(value).length > 0 || hasMintedFlowsCredential(stripped) || hasMintedFlowsCredential(value)) return '[redacted]';
  return maxChars !== null && stripped.length > maxChars ? `${stripped.slice(0, maxChars)}...` : stripped;
}

function sanitizeVerification(result: ReturnType<typeof verifyRunProvenanceBundle>): ReturnType<typeof verifyRunProvenanceBundle> {
  const summary = result.summary;
  const maxChars = result.ok ? null : SANITIZED_FIELD_MAX_CHARS;
  return {
    ok: result.ok,
    summary: {
      ...summary,
      orgId: sanitizeUntrustedText(summary.orgId, maxChars),
      flowSlug: sanitizeUntrustedText(summary.flowSlug, maxChars),
      runId: sanitizeUntrustedText(summary.runId, maxChars),
      workflowId: sanitizeUntrustedText(summary.workflowId, maxChars),
      bundleDigest: sanitizeUntrustedText(summary.bundleDigest, maxChars),
    },
    errors: result.errors.map(error => ({
      ...error,
      code: sanitizeUntrustedText(error.code) ?? '',
      path: sanitizeUntrustedText(error.path) ?? '',
      message: sanitizeUntrustedText(error.message) ?? '',
    })),
  };
}

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'start_failed']);

function extractRunStatus(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined;
  if (isRecord(parsed.run) && typeof parsed.run.status === 'string') return parsed.run.status;
  if (typeof parsed.status === 'string') return parsed.status;
  return undefined;
}

async function watchRunStream(
  url: URL,
  headers: Record<string, string>,
  io: CliIo,
): Promise<number> {
  const maxReconnects = 60;
  const maxTransientDrops = 3;
  let consecutiveDrops = 0;
  const sleep = (ms: number) =>
    io.fetch
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          setTimeout(resolve, ms);
        });
  for (let attempt = 0; attempt <= maxReconnects; attempt++) {
    let streamResponse: Response;
    try {
      streamResponse = await (io.fetch ?? fetch)(url, {
        headers: { ...headers, accept: 'text/event-stream' },
      });
    } catch (error) {
      if (consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
        consecutiveDrops += 1;
        await sleep(Math.min(1_000, 150 * consecutiveDrops));
        continue;
      }
      throw error;
    }
    if (!streamResponse.ok) {
      if ([502, 503, 504].includes(streamResponse.status) && consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
        consecutiveDrops += 1;
        await sleep(Math.min(1_000, 150 * consecutiveDrops));
        continue;
      }
      io.stdout(json(await responseBody(streamResponse)));
      return 1;
    }
    const reader = streamResponse.body?.getReader();
    let buffer = '';
    let currentEvent = 'message';
    let currentData: string[] = [];
    const watchState: { outcome: 'none' | 'terminal' | 'timeout' | 'shutdown' | 'stream_error' | 'error'; terminalStatus?: string; lastTerminalStatus?: string } = { outcome: 'none' };
    const flushBlock = () => {
      if (currentData.length === 0) {
        currentEvent = 'message';
        return;
      }
      const rawData = currentData.join('\n');
      let parsed: unknown = rawData;
      try { parsed = JSON.parse(rawData); } catch {}
      io.stdout(`${JSON.stringify({ event: currentEvent, data: parsed })}\n`);
      if (currentEvent === 'done') {
        const reason = isRecord(parsed) && typeof parsed.reason === 'string' ? parsed.reason : undefined;
        if (reason === 'terminal') {
          watchState.outcome = 'terminal';
          const status = extractRunStatus(parsed) ?? watchState.lastTerminalStatus;
          if (status !== undefined) watchState.terminalStatus = status;
        } else if (reason === 'timeout') watchState.outcome = 'timeout';
        else if (reason === 'server_shutdown') watchState.outcome = 'shutdown';
        else watchState.outcome = 'error';
      } else if (currentEvent === 'stream_error') {
        watchState.outcome = 'stream_error';
      } else if (currentEvent === 'error') {
        watchState.outcome = isRecord(parsed) && parsed.error === 'stream_error' ? 'stream_error' : 'error';
      } else if (currentEvent === 'run' || currentEvent === 'status' || currentEvent === 'snapshot') {
        const status = extractRunStatus(parsed);
        if (status !== undefined && TERMINAL_RUN_STATUSES.has(status)) {
          watchState.lastTerminalStatus = status;
        }
      }
      currentEvent = 'message';
      currentData = [];
    };
    const feedLines = (lines: readonly string[]) => {
      for (const line of lines) {
        if (line === '') {
          flushBlock();
          if (watchState.outcome !== 'none') return;
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          currentData.push(line.slice(5).trimStart());
        }
      }
    };
    let readFailed = false;
    if (!reader) {
      feedLines((await streamResponse.text()).split(/\r?\n/));
      if (watchState.outcome === 'none') flushBlock();
    } else {
      const decoder = new TextDecoder();
      const readWithDeadline = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          return await Promise.race([
            reader.read(),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('watch_stream_inactivity_timeout')), 35_000);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      try {
        while (watchState.outcome === 'none') {
          const { done, value } = await readWithDeadline();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          feedLines(lines);
        }
        if (watchState.outcome === 'none') {
          buffer += decoder.decode();
          feedLines(buffer.split(/\r?\n/));
          if (watchState.outcome === 'none') flushBlock();
        }
      } catch (error) {
        if (consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
          readFailed = true;
        } else {
          throw error;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    if (watchState.outcome === 'terminal') {
      return watchState.terminalStatus === 'succeeded' ? 0 : 1;
    }
    if ((watchState.outcome === 'timeout' || watchState.outcome === 'shutdown') && attempt < maxReconnects) {
      consecutiveDrops = 0;
      if (watchState.outcome === 'shutdown') await sleep(200);
      continue;
    }
    if ((watchState.outcome === 'none' || watchState.outcome === 'stream_error' || readFailed) && consecutiveDrops < maxTransientDrops && attempt < maxReconnects) {
      consecutiveDrops += 1;
      await sleep(Math.min(1_000, 150 * consecutiveDrops));
      continue;
    }
    io.stderr(json({ ok: false, error: watchState.outcome === 'timeout' ? 'watch_timeout_limit_exceeded' : 'watch_stream_incomplete' }));
    return 1;
  }
  return 1;
}

export async function runCli(argv: readonly string[], io: CliIo = {
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
}): Promise<number> {
  try {
    const [command, ...args] = argv;
    const options = parseOptions(args);
    if (options.dryRun && command !== 'apply' && command !== 'plan' && command !== 'test') throw new Error('--dry-run is only supported by test, plan and apply');
    if (options.overridePolicy && command !== 'replay') throw new Error('--override-policy is only supported by replay');
    if (options.refresh && command !== 'discover-tools') throw new Error('--refresh is only supported by discover-tools');
    if (options.idempotencyKey !== undefined && command !== 'trigger' && command !== 'replay') {
      throw new Error('--idempotency-key is only supported by trigger and replay');
    }
    if (options.dryRun && options.live) throw new Error('--dry-run cannot be combined with --live');
    if ((options.prefix !== undefined || options.auth !== undefined || options.maxTools !== undefined) && command !== 'import-openapi') {
      throw new Error('--prefix, --auth and --max-tools are only supported by import-openapi');
    }
    if (options.json && command !== 'verify-bundle' && command !== 'import-shopify-flow') {
      throw new Error('--json is only supported by verify-bundle and import-shopify-flow');
    }
    if ((options.hmacKeyEnv !== undefined || options.expectedKeyId !== undefined || options.allowUnsigned) && command !== 'verify-bundle') {
      throw new Error('--hmac-key-env, --expected-key-id and --allow-unsigned are only supported by verify-bundle');
    }
    if (options.timezone !== undefined && command !== 'import-shopify-flow') throw new Error('--timezone is only supported by import-shopify-flow');
    if (command === 'import-openapi') return await importOpenApi(options, io);
    if (command === 'import-shopify-flow') return await importShopifyFlowFile(options, io);
    if (command === 'verify-bundle') return await verifyBundleFile(options, io);
    if (command === 'init') {
      const content = json(buildFlowsConfigEnvelope({ flows: [starter] }));
      if (options.stdout) io.stdout(content);
      else {
        const path = options.path ?? 'archway.flows.config.json';
        await writeFile(path, content, { flag: 'wx' });
        io.stdout(json({ ok: true, path }));
      }
      return 0;
    }
    if (command === 'validate') {
      let result;
      try { result = validationResult(await readJson(options.path)); }
      catch (error) {
        result = { ok: false, findings: [{ rule: 'INPUT', severity: 'error', path: '', message: error instanceof Error ? error.message : String(error) }] };
      }
      io.stdout(json(result));
      return result.ok ? 0 : 1;
    }
    if (command === 'test') {
      const definition = await readJson(options.path);
      const result = await simulateFlowDryRun(definition, options.trigger ? { triggerPayload: await readJson(options.trigger) } : {});
      io.stdout(json(result));
      return result.ok ? 0 : 1;
    }
    if (command === 'import-n8n') {
      const raw = await readJson(options.path);
      const imported = importN8nWorkflow(raw, {
        ...(options.slug ? { slug: options.slug } : {}),
        ...(options.profile ? { connectProfileSlug: options.profile } : {}),
      });
      if (options.out) {
        if (imported.ok) {
          await writeFile(options.out, json(imported.definition), { flag: 'wx' });
        }
        io.stdout(json({ ok: imported.ok, ...(imported.ok ? { out: options.out } : {}), report: imported.report }));
      } else {
        io.stdout(json(options.stdout ? imported.definition : imported));
      }
      return imported.ok ? 0 : 1;
    }
    if (!command || !['plan', 'apply', 'export', 'runs', 'replay', 'discover-tools', 'trigger', 'watch', 'mint-token', 'approvals'].includes(command)) {
      throw new Error('Usage: archway-flows <init|validate|test|import-n8n|import-shopify-flow|import-openapi|verify-bundle|plan|apply|export|runs|replay|discover-tools|trigger|watch|mint-token|approvals>');
    }
    const env = io.env ?? process.env;
    const api = options.api ?? env.ARCHWAY_FLOWS_API_URL;
    if (!api) throw new Error('API URL required (--api or ARCHWAY_FLOWS_API_URL)');
    const base = new URL(api.endsWith('/') ? api : `${api}/`);
    if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('API URL must use HTTP or HTTPS');
    const token = options.token ?? env.ARCHWAY_FLOWS_TOKEN;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    let url: URL;
    let request: RequestInit = { headers };
    if (command === 'watch') {
      if (!options.path || !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.path) || options.path === '.' || options.path === '..') {
        throw new Error('Watch requires a valid run ID');
      }
      return await watchRunStream(new URL(`v1/runs/${encodeURIComponent(options.path)}/stream`, base), headers, io);
    }
    if (command === 'discover-tools') {
      const profile = options.profile ?? options.path;
      if (!profile || !/^[a-z][a-z0-9_-]{1,62}$/.test(profile)) throw new Error('discover-tools requires a valid --profile slug');
      url = new URL('v1/connect/tools', base);
      url.searchParams.set('profile', profile);
      if (options.refresh) url.searchParams.set('refresh', 'true');
    } else if (command === 'trigger') {
      const slug = options.slug ?? options.path;
      if (!slug || !/^[a-z][a-z0-9-]{1,62}$/.test(slug)) throw new Error('trigger requires a valid flow slug');
      if (options.mode && options.mode !== 'sync' && options.mode !== 'async') throw new Error('--mode must be sync or async');
      let waitTimeoutMs: number | undefined;
      if (options.waitTimeoutMs !== undefined) {
        if (!/^[1-9]\d*$/.test(options.waitTimeoutMs)) throw new Error('--wait-timeout-ms must be an integer between 100 and 15000');
        waitTimeoutMs = Number(options.waitTimeoutMs);
        if (waitTimeoutMs < 100 || waitTimeoutMs > 15000) throw new Error('--wait-timeout-ms must be an integer between 100 and 15000');
      }
      if (options.idempotencyKey !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.idempotencyKey)) {
        throw new Error('Invalid --idempotency-key');
      }
      let payload: unknown;
      if (options.payload) {
        payload = await readJson(options.payload);
        if (!isRecord(payload)) throw new Error('--payload file must contain a JSON object');
      }
      url = new URL('v1/mcp/agent', base);
      headers['content-type'] = 'application/json';
      request = {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'archway_flows_trigger_run',
            arguments: {
              slug,
              ...(payload !== undefined ? { payload } : {}),
              ...(options.mode ? { mode: options.mode } : {}),
              ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
              ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
            },
          },
        }),
      };
      const triggerResp = await (io.fetch ?? fetch)(url, request);
      const triggerBody: unknown = await responseBody(triggerResp);
      if (isRecord(triggerBody) && isRecord(triggerBody.result)) {
        const structured = isRecord(triggerBody.result.structuredContent)
          ? triggerBody.result.structuredContent
          : null;
        const output = structured ?? triggerBody.result;
        io.stdout(json(output));
        const validAccepted =
          structured !== null &&
          structured.ok !== false &&
          structured.status !== 'pending' &&
          (structured.ok === true ||
            typeof structured.runRecordId === 'string' ||
            typeof structured.workflowId === 'string');
        return triggerResp.ok && triggerBody.result.isError !== true && validAccepted ? 0 : 1;
      }
      io.stdout(json(triggerBody));
      return 1;
    } else if (command === 'mint-token') {
      const slug = options.slug ?? options.path;
      if (!slug || !/^[a-z][a-z0-9-]{1,62}$/.test(slug)) throw new Error('mint-token requires a valid flow slug');
      const kind = options.kind ?? 'webhook';
      if (kind !== 'webhook' && kind !== 'form' && kind !== 'chat') throw new Error('--kind must be webhook, form, or chat');
      url = new URL(`v1/flows/${encodeURIComponent(slug)}/${kind}-token`, base);
      headers['content-type'] = 'application/json';
      request = {
        method: 'POST',
        headers,
        body: JSON.stringify(options.secretRef ? { webhook_secret_ref: options.secretRef } : {}),
      };
    } else if (command === 'approvals') {
      url = new URL('v1/runs', base);
      url.searchParams.set('status', 'waiting_approval');
      if (options.flow) url.searchParams.set('flow', options.flow);
      if (options.limit) {
        if (!/^[1-9]\d*$/.test(options.limit)) throw new Error('--limit must be a positive integer');
        url.searchParams.set('limit', options.limit);
      }
    } else if (command === 'replay') {
      if (!options.path || !options.from) throw new Error('Replay requires a run ID and --from node ID');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.path)) throw new Error('Invalid replay run ID');
      if (options.idempotencyKey !== undefined && !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.idempotencyKey)) {
        throw new Error('Invalid --idempotency-key');
      }
      url = new URL(`v1/runs/${encodeURIComponent(options.path)}/replay`, base);
      headers['content-type'] = 'application/json';
      request = {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fromNodeId: options.from,
          ...(options.overridePolicy ? { overridePolicy: true } : {}),
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        }),
      };
    } else if (command === 'plan' || command === 'apply') {
      const config = packFromInput(await readJson(options.path));
      url = new URL(`v1/config/${command}`, base);
      headers['content-type'] = 'application/json';
      request = { method: 'POST', headers, body: JSON.stringify({
        config, dry_run: command === 'plan' || !options.live, prune: options.prune,
        ...(options.expectedRevision === undefined ? {} : { expected_revision: options.expectedRevision }),
      }) };
      if (command === 'apply' && options.live) {
        const planResponse = await (io.fetch ?? fetch)(new URL('v1/config/plan', base), { method: 'POST', headers, body: JSON.stringify({ config, dry_run: true, prune: options.prune, ...(options.expectedRevision === undefined ? {} : { expected_revision: options.expectedRevision }) }) });
        const planBody: unknown = await responseBody(planResponse);
        if (!planResponse.ok || !isRecord(planBody) || planBody.ok !== true || typeof planBody.before_revision !== 'string' || typeof planBody.plan_hash !== 'string') { io.stdout(json(planBody)); return 1; }
        request = { method: 'POST', headers, body: JSON.stringify({ config, dry_run: false, prune: options.prune, expected_revision: planBody.before_revision, plan_hash: planBody.plan_hash }) };
      }
    } else if (command === 'export') {
      url = new URL('v1/config/export', base);
    } else {
      url = new URL('v1/runs', base);
      if (options.flow) url.searchParams.set('flow', options.flow);
      if (options.limit) {
        if (!/^[1-9]\d*$/.test(options.limit)) throw new Error('--limit must be a positive integer');
        url.searchParams.set('limit', options.limit);
      }
    }
    const response = await (io.fetch ?? fetch)(url, request);
    const body: unknown = await responseBody(response);
    if (command === 'replay' && response.status === 409 && isRecord(body) && body.code === 'REPLAY_NON_IDEMPOTENT_REFUSED' && !options.overridePolicy) io.stderr('Replay refused because it can perform a governed or non-idempotent action. Use --override-policy to authorize it.\n');
    if (command === 'export' && options.out && response.ok) await writeFile(options.out, json(body), { flag: 'wx' });
    else io.stdout(json(body));
    return response.ok && !(command === 'replay' && isRecord(body) && body.ok === false) ? 0 : 1;
  } catch (error) {
    io.stderr(json({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return 1;
  }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await runCli(process.argv.slice(2));
}
