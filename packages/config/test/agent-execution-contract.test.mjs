import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGENT_EXECUTION_LIMITS,
  AGENT_LOOP_EXECUTION_LIMITS,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '../dist/index.js';

const fixturesPath = fileURLToPath(
  new URL('../../../tests/conformance/agent-execution-contract-vectors.json', import.meta.url),
);
const suite = JSON.parse(readFileSync(fixturesPath, 'utf8'));

test('shared agent execution limits match canonical contract bounds', () => {
  assert.equal(AGENT_EXECUTION_LIMITS.minSteps, 1);
  assert.equal(AGENT_EXECUTION_LIMITS.maxSteps, 25);
  assert.equal(AGENT_EXECUTION_LIMITS.minTimeoutMs, 100);
  assert.equal(AGENT_EXECUTION_LIMITS.maxTimeoutMs, 300_000);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.maxInstructionCodePoints, 16_000);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.minTurns, 1);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.maxTurns, 25);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.minTokens, 512);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.maxTokens, 200_000);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.minTimeoutMs, 1_000);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.maxTimeoutMs, 300_000);
});

test('TS validator matches every shared agent execution contract vector', () => {
  assert.equal(suite.schema, 'archway.flows.agent-execution-contract-vectors.v1');
  assert.ok(suite.flowValidationVectors.length >= 40);

  for (const vector of suite.flowValidationVectors) {
    const result = validateFlowDefinition(vector.flow, { strict: true });
    assert.equal(
      result.ok,
      vector.expectValid,
      `[${vector.id}] ${vector.description}: expected ok=${vector.expectValid}, got ${JSON.stringify(result.findings)}`,
    );
    if (!vector.expectValid && Array.isArray(vector.expectedTsRules)) {
      const rules = new Set(result.findings.map(f => f.rule));
      for (const expectedRule of vector.expectedTsRules) {
        assert.ok(
          rules.has(expectedRule),
          `[${vector.id}] expected TS rule ${expectedRule}, got ${JSON.stringify([...rules])}`,
        );
      }
    }
  }
});

test('strict simulator enforces dynamic instructions, idempotencyKey, warrants, and governed+native-llm guards', async () => {
  const passthroughValidator = { validateFlow: () => ({ ok: true, findings: [] }) };
  const simVectors = suite.flowValidationVectors.filter(v => v.simulation !== undefined);
  assert.ok(simVectors.length >= 12);

  for (const vector of simVectors) {
    const sim = await simulateFlowDryRun(vector.flow, {
      strictKernelExpr: true,
      triggerPayload: vector.simulation.triggerPayload,
      // For statically invalid governed+native-llm vectors, also verify runtime simulator guard directly
      ...(vector.expectValid ? {} : { validator: passthroughValidator }),
    });
    assert.equal(
      sim.ok,
      vector.simulation.expectOk,
      `[${vector.id}] expected simulation ok=${vector.simulation.expectOk}, got ${JSON.stringify(sim)}`,
    );
    if (!vector.simulation.expectOk && vector.simulation.expectedError) {
      const haystack = JSON.stringify(sim);
      assert.ok(
        haystack.includes(vector.simulation.expectedError),
        `[${vector.id}] expected simulation output to mention ${vector.simulation.expectedError}, got ${haystack}`,
      );
    }
  }
});

test('legacy replay opt-outs preserve backward compatibility for governed+native-llm and agent_loop rules', () => {
  const governedLlm = suite.flowValidationVectors.find(v => v.id === 'governed_agent_with_native_llm_rejected');
  const warrantedLoopLlm = suite.flowValidationVectors.find(v => v.id === 'warranted_agent_loop_with_native_llm_rejected');
  assert.ok(governedLlm && warrantedLoopLlm);

  for (const vector of [governedLlm, warrantedLoopLlm]) {
    assert.equal(validateFlowDefinition(vector.flow, { allowLegacyApprovals: true }).ok, true, `${vector.id} allowLegacyApprovals`);
    assert.equal(validateFlowDefinition(vector.flow, { allowLegacyWave4: true }).ok, true, `${vector.id} allowLegacyWave4`);
  }
});
