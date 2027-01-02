import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initKernel } from '../../kernel-wasm/src/index.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const wasmTarget = 'wasm32-unknown-unknown';

function buildKernelWasm() {
  try {
    execFileSync('cargo', ['build', '-p', 'flows-kernel', '--target', wasmTarget, '--release'], { cwd: repoRoot, stdio: 'pipe' });
  } catch (error) {
    if (error.code === 'ENOENT' && process.env.FLOWS_REQUIRE_WASM !== '1') return null;
    throw error;
  }
  return readFileSync(resolve(repoRoot, process.env.CARGO_TARGET_DIR ?? 'target', wasmTarget, 'release/flows_kernel.wasm'));
}

const wasmBytes = buildKernelWasm();
export const kernel = wasmBytes ? await initKernel(wasmBytes) : null;

export const flow = (trigger, nodes) => ({
  schema: 'archway.flows.definition.v1',
  title: 'Wave four',
  slug: 'wave-four',
  tenant: { connectProfileSlug: 'shop_a' },
  trigger,
  nodes,
  edges: [{ from: 'start', port: 'out', to: nodes[0].id }],
});
export const withNode = node => flow({ type: 'manual', id: 'start' }, [node]);
export const withTrigger = trigger => flow(trigger, [{ id: 'a', type: 'noop' }]);
export const blob = (changes = {}) => ({ $blob: { sha256: 'a'.repeat(64), contentType: 'text/csv', bytes: 1024, filename: 'orders.csv', ...changes } });
export const llm = (changes = {}) => ({ provider: 'anthropic', model: 'claude-sonnet-5-5', credentialRef: 'connect:shop_a/anthropic_key', ...changes });
export const agentLoop = config => ({
  id: 'a', type: 'agent_loop', instructions: 'Summarize the ticket.', allowedTools: ['tickets.lookup'],
  maxTurns: 4, maxTokens: 4096, timeoutMs: 60000, llm: config,
});
export const fileNode = changes => ({ id: 'a', type: 'file_transform', operation: 'csv_parse', source: { $expr: 'trigger.attachment' }, ...changes });
export const trig = changes => withTrigger({ type: 'email', id: 'start', ...changes });

export const kernelCodes = def => kernel.validateFlow(JSON.parse(JSON.stringify(def))).errors.map(issue => issue.code);
export const put = changes => withNode({
  id: 'a', type: 'file_transform', operation: 'blob_put', source: blob(), url: 'https://files.example.com/a',
  idempotencyKey: { $expr: "concat('put:', trigger.event_id)" }, ...changes,
});
export const fetchNode = changes => withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a.csv', ...changes });
export const parseNode = changes => withNode(fileNode(changes));
export const gateway = (changes = {}) => withNode({
  id: 'a', type: 'agent', instructions: 'Run agent.', allowedTools: ['t'], maxSteps: 3, timeoutMs: 1000, outputSchema: { type: 'object' },
  llm: llm({ provider: 'gateway', endpointUrl: 'https://gateway.example.com/v1', credentialRef: 'connect:shop_a/gateway_key', ...changes }),
});
