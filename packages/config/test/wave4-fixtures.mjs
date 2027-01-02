import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initKernel } from '../../kernel-wasm/src/index.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const wasmTarget = 'wasm32-unknown-unknown';
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function newestKernelSourceMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestKernelSourceMtimeMs(full));
    } else if (entry.isFile()) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

function isFreshWasmArtifact(wasmPath) {
  try {
    if (!existsSync(wasmPath)) return false;
    if (process.env.FLOWS_USE_PREBUILT_WASM === '1') return true;
    const kernelDir = resolve(repoRoot, 'crates/flows-kernel');
    const newestSource = Math.max(
      statSync(resolve(kernelDir, 'Cargo.toml')).mtimeMs,
      newestKernelSourceMtimeMs(resolve(kernelDir, 'src')),
    );
    return statSync(wasmPath).mtimeMs >= newestSource;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function buildKernelWasm() {
  const targetWasmPath = resolve(repoRoot, process.env.CARGO_TARGET_DIR ?? 'target', wasmTarget, 'release/flows_kernel.wasm');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0 || !isFreshWasmArtifact(targetWasmPath)) {
      try {
        execFileSync('cargo', ['build', '-p', 'flows-kernel', '--target', wasmTarget, '--release'], { cwd: repoRoot, stdio: 'pipe' });
      } catch (error) {
        if (error.code === 'ENOENT' && process.env.FLOWS_REQUIRE_WASM !== '1') return null;
        throw error;
      }
    }
    try {
      return readFileSync(resolve(repoRoot, process.env.CARGO_TARGET_DIR ?? 'target', wasmTarget, 'release/flows_kernel.wasm'));
    } catch (error) {
      if (error && error.code === 'ENOENT' && attempt < 2) {
        Atomics.wait(sleepBuf, 0, 0, 150);
        continue;
      }
      throw error;
    }
  }
  return null;
}

const distWasmPath = resolve(repoRoot, 'packages/kernel-wasm/dist/flows_kernel.wasm');
const wasmBytes = isFreshWasmArtifact(distWasmPath) ? undefined : buildKernelWasm();
export const kernel = wasmBytes === null ? null : await initKernel(wasmBytes);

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
