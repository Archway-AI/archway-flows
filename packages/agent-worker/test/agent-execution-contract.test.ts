import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  runAgentLoop,
  runBoundedAgent,
  type AgentLoopRequest,
  type AgentModelProvider,
  type AgentRunRequest,
  type AgentToolExecutor,
} from '../dist/index.js';

interface WorkerContractVector {
  readonly id: string;
  readonly description: string;
  readonly kind: 'agent' | 'agent_loop';
  readonly request: Record<string, unknown>;
  readonly expectOk: boolean;
  readonly expectedCode?: string;
}

interface ContractSuite {
  readonly schema: string;
  readonly agentWorkerVectors: readonly WorkerContractVector[];
}

const fixturesPath = fileURLToPath(
  new URL('../../../tests/conformance/agent-execution-contract-vectors.json', import.meta.url),
);
const suite = JSON.parse(readFileSync(fixturesPath, 'utf8')) as ContractSuite;

test('agent-worker matches every shared execution contract vector with zero provider or tool calls on rejects', async () => {
  assert.equal(suite.schema, 'archway.flows.agent-execution-contract-vectors.v1');
  assert.ok(suite.agentWorkerVectors.length >= 30);

  for (const vector of suite.agentWorkerVectors) {
    let providerCalls = 0;
    let toolListCalls = 0;
    let toolExecCalls = 0;

    const provider: AgentModelProvider = {
      system: 'test',
      defaultModel: 'fallback-default-model',
      async complete() {
        providerCalls += 1;
        return {
          content: '{"answer":"ok"}',
          usage: { inputTokens: 10, outputTokens: 5 },
          finishReason: 'stop',
        };
      },
    };
    const toolExecutor: AgentToolExecutor = {
      async listTools() {
        toolListCalls += 1;
        return [
          {
            name: 'shopify_get_order',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          },
        ];
      },
      async callTool() {
        toolExecCalls += 1;
        throw new Error('unexpected tool call');
      },
    };

    const result =
      vector.kind === 'agent'
        ? await runBoundedAgent(vector.request as unknown as AgentRunRequest, { provider, toolExecutor })
        : await runAgentLoop(vector.request as unknown as AgentLoopRequest, { provider, toolExecutor });

    assert.equal(
      result.ok,
      vector.expectOk,
      `[${vector.id}] ${vector.description}: expected ok=${vector.expectOk}, got ${JSON.stringify(result)}`,
    );

    if (!vector.expectOk) {
      assert.equal(providerCalls, 0, `[${vector.id}] invalid request must make 0 provider calls`);
      assert.equal(toolListCalls, 0, `[${vector.id}] invalid request must make 0 listTools calls`);
      assert.equal(toolExecCalls, 0, `[${vector.id}] invalid request must make 0 tool calls`);
      if (vector.expectedCode && !result.ok) {
        assert.equal(result.code, vector.expectedCode, `[${vector.id}] error code mismatch`);
      }
    } else {
      assert.equal(providerCalls, 1, `[${vector.id}] valid request should invoke provider once`);
    }
  }
});
