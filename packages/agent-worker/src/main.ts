#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConnectMcpToolExecutor, type AgentToolExecutor } from './connect-tools.js';
import {
  createGovernanceAdapter,
  type GovernanceMode,
  type StandaloneActionCompletionRecord,
} from './governance.js';
import { AgentError, OpenAiCompatibleProvider } from './provider.js';
import { createAgentActivityServer } from './server.js';

export interface AgentWorkerRuntimeConfig {
  readonly host: string;
  readonly port: number;
  readonly internalAuthSecret: string;
  readonly llmBaseUrl: string;
  readonly llmApiKey?: string;
  readonly llmModel?: string;
  readonly connectUrl?: string;
  readonly connectToken?: string;
  readonly actionLedgerUrl?: string;
  readonly actionLedgerApiKey?: string;
  readonly standaloneApprovals?: boolean;
  readonly allowLoopbackHttp: boolean;
  readonly maxConcurrentRuns: number;
  readonly requestTimeoutMs: number;
}

export interface StartedAgentWorkerServer {
  readonly url: string;
  readonly port: number;
  readonly governanceMode: GovernanceMode;
  readonly getStandaloneRecord?: (actionId: string) => StandaloneActionCompletionRecord | undefined;
  readonly close: () => Promise<void>;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string, max: number): number {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be between 1 and ${max}`);
  }
  return parsed;
}

function parsePort(value: string | undefined, fallback: number): number {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error('PORT must be a non-negative integer');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error('PORT must be between 0 and 65535');
  }
  return parsed;
}

function parseBoolFlag(value: string | undefined): boolean {
  const norm = value?.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

function parseStrictBoolFlag(value: string | undefined, fallback: boolean, name: string): boolean {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  const norm = raw.toLowerCase();
  if (norm === '1' || norm === 'true' || norm === 'yes') return true;
  if (norm === '0' || norm === 'false' || norm === 'no') return false;
  throw new Error(`${name} must be 1/true/yes or 0/false/no`);
}

function isDirectExecution(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

export function loadAgentWorkerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AgentWorkerRuntimeConfig {
  const internalAuthSecret = nonEmpty(env.ARCHWAY_FLOWS_INTERNAL_SECRET);
  if (!internalAuthSecret) throw new Error('ARCHWAY_FLOWS_INTERNAL_SECRET is required');
  const llmBaseUrl = nonEmpty(env.ARCHWAY_AGENT_LLM_BASE_URL);
  if (!llmBaseUrl) throw new Error('ARCHWAY_AGENT_LLM_BASE_URL is required');
  const connectUrl = nonEmpty(env.ARCHWAY_CONNECT_URL);
  const connectToken = nonEmpty(env.ARCHWAY_CONNECT_TOKEN);
  if (connectUrl && !connectToken) {
    throw new Error('ARCHWAY_CONNECT_TOKEN is required when ARCHWAY_CONNECT_URL is set');
  }
  const actionLedgerUrl = nonEmpty(env.ACTION_LEDGER_URL);
  const actionLedgerApiKey = nonEmpty(env.ACTION_LEDGER_API_KEY);
  if ((actionLedgerUrl && !actionLedgerApiKey) || (!actionLedgerUrl && actionLedgerApiKey)) {
    throw new Error('ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY must either both be set or both be unset');
  }
  const standaloneApprovals = actionLedgerUrl
    ? false
    : parseStrictBoolFlag(env.ARCHWAY_FLOWS_STANDALONE_APPROVALS, true, 'ARCHWAY_FLOWS_STANDALONE_APPROVALS');

  return {
    host: nonEmpty(env.HOST) ?? '0.0.0.0',
    port: parsePort(env.PORT, 4106),
    internalAuthSecret,
    llmBaseUrl,
    ...(nonEmpty(env.ARCHWAY_AGENT_LLM_API_KEY) ? { llmApiKey: nonEmpty(env.ARCHWAY_AGENT_LLM_API_KEY) } : {}),
    ...(nonEmpty(env.ARCHWAY_AGENT_LLM_MODEL) ? { llmModel: nonEmpty(env.ARCHWAY_AGENT_LLM_MODEL) } : {}),
    ...(connectUrl ? { connectUrl, connectToken } : {}),
    ...(actionLedgerUrl && actionLedgerApiKey ? { actionLedgerUrl, actionLedgerApiKey } : {}),
    standaloneApprovals,
    allowLoopbackHttp: parseBoolFlag(env.ARCHWAY_AGENT_ALLOW_LOOPBACK_HTTP),
    maxConcurrentRuns: parsePositiveInt(env.ARCHWAY_AGENT_MAX_CONCURRENT_RUNS, 16, 'ARCHWAY_AGENT_MAX_CONCURRENT_RUNS', 256),
    requestTimeoutMs: parsePositiveInt(env.ARCHWAY_AGENT_REQUEST_TIMEOUT_MS, 30_000, 'ARCHWAY_AGENT_REQUEST_TIMEOUT_MS', 300_000),
  };
}

function createDisabledToolExecutor(): AgentToolExecutor {
  return {
    async listTools() {
      return [];
    },
    async callTool() {
      throw new AgentError('AGENT_TOOL_NOT_ALLOWED', 'Connect MCP tool server is not configured');
    },
  };
}

export async function startAgentWorkerServer(
  config: AgentWorkerRuntimeConfig = loadAgentWorkerConfigFromEnv(),
): Promise<StartedAgentWorkerServer> {
  const provider = new OpenAiCompatibleProvider({
    baseUrl: config.llmBaseUrl,
    ...(config.llmApiKey ? { apiKey: config.llmApiKey } : {}),
    ...(config.llmModel ? { defaultModel: config.llmModel } : {}),
    allowLoopbackHttp: config.allowLoopbackHttp,
    requestTimeoutMs: config.requestTimeoutMs,
  });

  const governance = createGovernanceAdapter({
    internalAuthSecret: config.internalAuthSecret,
    actionLedgerUrl: config.actionLedgerUrl,
    actionLedgerApiKey: config.actionLedgerApiKey,
    standaloneApprovals: config.standaloneApprovals,
    allowLoopbackHttp: config.allowLoopbackHttp,
    requestTimeoutMs: config.requestTimeoutMs,
  });

  const toolExecutor: AgentToolExecutor = config.connectUrl && config.connectToken
    ? new ConnectMcpToolExecutor({
        baseUrl: config.connectUrl,
        tokenResolver: () => config.connectToken!,
        ...(governance.warrantVerifier ? { warrantVerifier: governance.warrantVerifier } : {}),
        ...(governance.completeAction ? { completeAction: governance.completeAction } : {}),
        allowLoopbackHttp: config.allowLoopbackHttp,
        requestTimeoutMs: config.requestTimeoutMs,
      })
    : createDisabledToolExecutor();

  const server = createAgentActivityServer({
    internalAuthSecret: config.internalAuthSecret,
    maxConcurrentRuns: config.maxConcurrentRuns,
    deps: { provider, toolExecutor },
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  const url = `http://${displayHost}:${actualPort}`;
  process.stderr.write(`${JSON.stringify({
    level: 'info',
    service: 'archway-flows-agent-worker',
    listen: `${config.host}:${actualPort}`,
    connectConfigured: Boolean(config.connectUrl),
    governanceMode: governance.mode,
    defaultModel: config.llmModel ?? null,
  })}\n`);

  const close = () => new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()));
  });
  return {
    url,
    port: actualPort,
    governanceMode: governance.mode,
    ...(governance.getStandaloneRecord ? { getStandaloneRecord: governance.getStandaloneRecord } : {}),
    close,
  };
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  const started = await startAgentWorkerServer();
  const shutdown = (): void => {
    void started.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
