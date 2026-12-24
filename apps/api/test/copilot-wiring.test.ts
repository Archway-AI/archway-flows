import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

test('server.ts resolves the provider from process.env and hands it to createApp', async () => {
  const source = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(source, /resolveCopilotProviderFromEnv\(process\.env\)/);
  assert.match(source, /\.\.\.\(copilotProvider \? \{ copilotProvider \} : \{\}\)/);
});
