import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { LlmGatewayConfigError } from '@archwayai/flows-extensions';
import { resolveCopilotProviderFromEnv } from '../dist/copilot-wiring.js';

const apiKey = ['live', 'gateway', 'key'].join('-').padEnd(40, 'k');
const configured = {
  ARCHWAY_FLOWS_LLM_PROVIDER: 'anthropic',
  ARCHWAY_FLOWS_LLM_MODEL: 'claude-sonnet-5-5',
  ARCHWAY_FLOWS_LLM_API_KEY: apiKey,
};

test('server wiring builds a live Copilot provider for every configured gateway provider', () => {
  for (const provider of ['anthropic', 'openai', 'openrouter', 'gateway']) {
    const endpoint = provider === 'gateway' ? { ARCHWAY_FLOWS_LLM_ENDPOINT_URL: 'https://gateway.example.com/v1/chat/completions' } : {};
    const resolved = resolveCopilotProviderFromEnv({ ...configured, ...endpoint, ARCHWAY_FLOWS_LLM_PROVIDER: provider });
    assert.equal(typeof resolved, 'function', provider);
  }
});

test('server wiring falls back to the deterministic Copilot when the gateway is unset or blank', () => {
  assert.equal(resolveCopilotProviderFromEnv({}), undefined);
  assert.equal(resolveCopilotProviderFromEnv({ PATH: '/usr/bin', ARCHWAY_FLOWS_LLM_API_KEY: '   ' }), undefined);
  assert.equal(resolveCopilotProviderFromEnv({ OPENAI_API_KEY: apiKey }), undefined);
});

test('server wiring fails closed on a partial or invalid gateway configuration', () => {
  assert.throws(() => resolveCopilotProviderFromEnv({ ARCHWAY_FLOWS_LLM_API_KEY: apiKey }), LlmGatewayConfigError);
  assert.throws(() => resolveCopilotProviderFromEnv({ ...configured, ARCHWAY_FLOWS_LLM_PROVIDER: 'mystery' }), LlmGatewayConfigError);
  assert.throws(() => resolveCopilotProviderFromEnv({ ...configured, ARCHWAY_FLOWS_LLM_TIMEOUT_MS: 'soon' }), LlmGatewayConfigError);
});

test('server.js resolves the provider from process.env and hands it to createApp', () => {
  const serverUrl = new URL('../dist/server.js', import.meta.url).href;
  const indexUrl = new URL('../dist/index.js', import.meta.url).href;
  const SERVE_MARKER = '__SERVE_CALLED__';
  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL: 'postgres://flows_app:test@127.0.0.1:5432/flows_test',
    ARCHWAY_FLOWS_TOKEN: 'tok_test_server_wiring',
    ARCHWAY_FLOWS_ORG_ID: 'org_test_wiring',
    ARCHWAY_FLOWS_WEBHOOK_SECRET: 'whsec_test_server_wiring_secret',
    ARCHWAY_FLOWS_INTERNAL_SECRET: 'intsec_test_server_wiring_secret',
    ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '1',
    PORT: '3999',
  };

  const probeScript = [
    "import { registerHooks } from 'node:module';",
    `const realIndexUrl = ${JSON.stringify(indexUrl)};`,
    `const serveMarker = ${JSON.stringify(SERVE_MARKER)};`,
    'const capture = { createAppCalls: [], serveCalls: [] };',
    'globalThis.__TEST_SERVER_CAPTURE__ = capture;',
    'registerHooks({',
    '  resolve(specifier, context, next) {',
    "    if (specifier === '@hono/node-server') return { url: 'stub://hono-node-server', format: 'module', shortCircuit: true };",
    "    if (specifier === '@archwayai/flows-db' && context.parentURL?.endsWith('/dist/server.js')) return { url: 'stub://flows-db', format: 'module', shortCircuit: true };",
    "    if (specifier === './index.js' && context.parentURL?.endsWith('/dist/server.js')) {",
    "      return { url: 'stub://api-index', format: 'module', shortCircuit: true };",
    '    }',
    '    return next(specifier, context);',
    '  },',
    '  load(url, context, next) {',
    "    if (url === 'stub://hono-node-server') {",
    '      return {',
    "        format: 'module',",
    '        shortCircuit: true,',
    '        source: `import { writeSync } from "node:fs"; export function serve(opts) { writeSync(2, ${JSON.stringify(serveMarker + "\\n")}); globalThis.__TEST_SERVER_CAPTURE__.serveCalls.push({ port: opts.port, hostname: opts.hostname }); return { close(cb) { cb?.(); } }; }`,',
    '      };',
    '    }',
    "    if (url === 'stub://flows-db') {",
    '      return {',
    "        format: 'module',",
    '        shortCircuit: true,',
    '        source: `export function createPool() { return { async end() {} }; } export async function assertPostgresVersionSupported() { return { serverVersionNum: 180000, serverVersion: "18.0" }; } export async function assertNonPrivilegedRuntimeRole() {} export async function assertEncKvWebhookSecretRefSupported() {}`,',
    '      };',
    '    }',
    "    if (url === 'stub://api-index') {",
    '      return {',
    "        format: 'module',",
    '        shortCircuit: true,',
    '        source: `import * as real from ${JSON.stringify(realIndexUrl)}; export * from ${JSON.stringify(realIndexUrl)}; export function createApp(opts) { globalThis.__TEST_SERVER_CAPTURE__.createAppCalls.push({ hasCopilotKey: Object.prototype.hasOwnProperty.call(opts, "copilotProvider"), copilotType: typeof opts.copilotProvider, hasIngressRateLimiter: Object.prototype.hasOwnProperty.call(opts, "ingressRateLimiter"), rateLimiterClasses: opts.rateLimiters ? Object.keys(opts.rateLimiters).sort() : [] }); return { fetch: async () => new Response("ok") }; }`,',
    '      };',
    '    }',
    '    return next(url, context);',
    '  },',
    '});',
    `await import(${JSON.stringify(serverUrl)});`,
    'process.stdout.write(JSON.stringify(capture));',
  ].join('\n');

  const runServer = (extraEnv: Record<string, string>) =>
    spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      env: { ...baseEnv, ...extraEnv },
      encoding: 'utf8',
    });

  // 1. Configured LLM gateway -> server.js passes live copilotProvider function to createApp and starts HTTP server
  const configuredRes = runServer(configured);
  assert.equal(configuredRes.status, 0, configuredRes.stderr);
  assert.equal(configuredRes.stderr.includes(SERVE_MARKER), true, 'expected serve stub marker on configured startup');
  const configuredOut = JSON.parse(configuredRes.stdout) as {
    createAppCalls: Array<{ hasCopilotKey: boolean; copilotType: string; hasIngressRateLimiter: boolean; rateLimiterClasses: string[] }>;
    serveCalls: Array<{ port: number; hostname: string }>;
  };
  assert.deepEqual(configuredOut.createAppCalls, [
    {
      hasCopilotKey: true,
      copilotType: 'function',
      hasIngressRateLimiter: false,
      rateLimiterClasses: ['blobs', 'connections', 'ledger', 'mcp', 'test_step', 'webhook'],
    },
  ]);
  assert.deepEqual(configuredOut.serveCalls, [{ port: 3999, hostname: '127.0.0.1' }]);

  // 2. Unset LLM gateway -> server.js omits copilotProvider so deterministic Copilot runs and starts HTTP server
  const unsetRes = runServer({});
  assert.equal(unsetRes.status, 0, unsetRes.stderr);
  assert.equal(unsetRes.stderr.includes(SERVE_MARKER), true, 'expected serve stub marker on unset startup');
  const unsetOut = JSON.parse(unsetRes.stdout) as {
    createAppCalls: Array<{ hasCopilotKey: boolean; copilotType: string; hasIngressRateLimiter: boolean; rateLimiterClasses: string[] }>;
    serveCalls: Array<{ port: number; hostname: string }>;
  };
  assert.deepEqual(unsetOut.createAppCalls, [
    {
      hasCopilotKey: false,
      copilotType: 'undefined',
      hasIngressRateLimiter: false,
      rateLimiterClasses: ['blobs', 'connections', 'ledger', 'mcp', 'test_step', 'webhook'],
    },
  ]);
  assert.deepEqual(unsetOut.serveCalls, [{ port: 3999, hostname: '127.0.0.1' }]);

  // 3. Partial/invalid LLM gateway config -> server.js fails closed before starting HTTP server
  const invalidRes = runServer({ ARCHWAY_FLOWS_LLM_API_KEY: apiKey });
  assert.ok(invalidRes.status !== null && invalidRes.status !== 0, `expected nonzero exit code, got ${invalidRes.status}`);
  assert.match(invalidRes.stderr, /LlmGatewayConfigError/);
  assert.equal(
    invalidRes.stderr.includes(SERVE_MARKER),
    false,
    `expected server startup to abort before serve(), stderr=${invalidRes.stderr}`,
  );
});
