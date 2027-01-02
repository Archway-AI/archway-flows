import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initKernel } from '../src/index.ts';

const kernel = await initKernel();
const fixturesPath = fileURLToPath(
  new URL('../../../tests/conformance/agent-execution-contract-vectors.json', import.meta.url),
);
const suite = JSON.parse(readFileSync(fixturesPath, 'utf8'));

test('compiled WASM kernel matches every shared agent execution contract vector', () => {
  assert.equal(suite.schema, 'archway.flows.agent-execution-contract-vectors.v1');
  assert.ok(suite.flowValidationVectors.length >= 40);

  for (const vector of suite.flowValidationVectors) {
    const report = kernel.validateFlow(vector.flow);
    assert.equal(
      report.valid,
      vector.expectValid,
      `[${vector.id}] ${vector.description}: expected valid=${vector.expectValid}, got ${JSON.stringify(report.errors)}`,
    );
    if (!vector.expectValid && Array.isArray(vector.expectedKernelCodes)) {
      const codes = new Set(report.errors.map(e => e.code));
      for (const expectedCode of vector.expectedKernelCodes) {
        assert.ok(
          codes.has(expectedCode),
          `[${vector.id}] expected WASM kernel code ${expectedCode}, got ${JSON.stringify([...codes])}`,
        );
      }
    }
  }
});

test('V30-P2-02: compiled WASM kernel rejects stale governed agent, agent_loop, and approval pins against descriptors', () => {
  assert.ok(Array.isArray(suite.descriptorPinVectors) && suite.descriptorPinVectors.length >= 7);

  for (const vector of suite.descriptorPinVectors) {
    const report = kernel.validateFlowWithSchemas(vector.flow, vector.descriptors);
    assert.equal(
      report.valid,
      vector.expectValid,
      `[${vector.id}] ${vector.description}: expected valid=${vector.expectValid}, got ${JSON.stringify(report.errors)}`,
    );
    if (!vector.expectValid && Array.isArray(vector.expectedKernelCodes)) {
      const codes = new Set(report.errors.map(e => e.code));
      for (const expectedCode of vector.expectedKernelCodes) {
        assert.ok(
          codes.has(expectedCode),
          `[${vector.id}] expected WASM kernel code ${expectedCode}, got ${JSON.stringify([...codes])}`,
        );
      }
    }
  }
});
