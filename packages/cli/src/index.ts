#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFlowsConfigEnvelope, importN8nWorkflow, simulateFlowDryRun, validateFlowDefinition, validateFlowsConfig } from '@archwayai/flows-config';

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
  stdout: boolean;
  prune: boolean;
  live: boolean;
  dryRun: boolean;
  overridePolicy: boolean;
};

const valueOptions = new Map<string, 'api' | 'token' | 'out' | 'flow' | 'limit' | 'expectedRevision' | 'trigger' | 'from' | 'slug' | 'profile'>([
  ['--api', 'api'], ['--token', 'token'], ['--out', 'out'], ['--flow', 'flow'],
  ['--limit', 'limit'], ['--expected-revision', 'expectedRevision'],
  ['--trigger', 'trigger'], ['--from', 'from'], ['--slug', 'slug'], ['--profile', 'profile'],
] as const);
const flagOptions = new Map<string, 'stdout' | 'prune' | 'live' | 'dryRun' | 'overridePolicy'>([['--stdout', 'stdout'], ['--prune', 'prune'], ['--live', 'live'], ['--dry-run', 'dryRun'], ['--override-policy', 'overridePolicy']] as const);

function parseOptions(args: readonly string[]): Options {
  const options: Options = { stdout: false, prune: false, live: false, dryRun: false, overridePolicy: false };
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

export async function runCli(argv: readonly string[], io: CliIo = {
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
}): Promise<number> {
  try {
    const [command, ...args] = argv;
    const options = parseOptions(args);
    if (options.dryRun && command !== 'apply' && command !== 'plan' && command !== 'test') throw new Error('--dry-run is only supported by test, plan and apply');
    if (options.overridePolicy && command !== 'replay') throw new Error('--override-policy is only supported by replay');
    if (options.dryRun && options.live) throw new Error('--dry-run cannot be combined with --live');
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
    if (!command || !['plan', 'apply', 'export', 'runs', 'replay'].includes(command)) throw new Error('Usage: archway-flows <init|validate|test|import-n8n|plan|apply|export|runs|replay>');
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
    if (command === 'replay') {
      if (!options.path || !options.from) throw new Error('Replay requires a run ID and --from node ID');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(options.path)) throw new Error('Invalid replay run ID');
      url = new URL(`v1/runs/${encodeURIComponent(options.path)}/replay`, base);
      headers['content-type'] = 'application/json';
      request = { method: 'POST', headers, body: JSON.stringify({ fromNodeId: options.from, ...(options.overridePolicy ? { overridePolicy: true } : {}) }) };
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
    return response.ok ? 0 : 1;
  } catch (error) {
    io.stderr(json({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return 1;
  }
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await runCli(process.argv.slice(2));
}
