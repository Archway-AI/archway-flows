import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGENT_EXECUTION_LIMITS,
  AGENT_LOOP_EXECUTION_LIMITS,
  AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS,
  STANDALONE_LLM_INSTRUCTIONS_MAX_CODE_POINTS,
  canonicalizeJson,
  collectFilterStepRefs,
  collectValueStepRefs,
  diffFlowDefinitions,
  sha256Hex,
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
  assert.equal(AGENT_LOOP_STOP_PHRASE_MAX_CODE_POINTS, 256);
  assert.equal(AGENT_LOOP_EXECUTION_LIMITS.maxStopPhraseCodePoints, 256);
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
      ...(vector.simulation.pinData ? { pinData: vector.simulation.pinData } : {}),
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
    if (vector.simulation.expectOk) {
      const inconclusiveSteps = sim.provenanceSummary?.inconclusive ?? [];
      if (vector.simulation.expectInconclusive === true) {
        assert.ok(
          inconclusiveSteps.length > 0,
          `[${vector.id}] expected inconclusive steps, got ${JSON.stringify(sim.provenanceSummary)}`,
        );
        if (Array.isArray(vector.simulation.expectedInconclusiveSteps)) {
          for (const stepId of vector.simulation.expectedInconclusiveSteps) {
            assert.ok(
              inconclusiveSteps.includes(stepId),
              `[${vector.id}] expected inconclusive step ${stepId}, got ${JSON.stringify(inconclusiveSteps)}`,
            );
          }
        }
        if (Array.isArray(vector.simulation.expectedSyntheticDeps)) {
          const observedDeps = new Set(
            sim.steps.flatMap(step => step.dependsOnSyntheticSteps ?? []),
          );
          for (const depId of vector.simulation.expectedSyntheticDeps) {
            assert.ok(
              observedDeps.has(depId),
              `[${vector.id}] expected synthetic dependency ${depId}, got ${JSON.stringify([...observedDeps])}`,
            );
          }
        }
      } else if (vector.simulation.expectInconclusive === false) {
        assert.equal(
          inconclusiveSteps.length,
          0,
          `[${vector.id}] expected zero inconclusive steps, got ${JSON.stringify(inconclusiveSteps)}`,
        );
      }
      if (Array.isArray(vector.simulation.expectedReachedSteps)) {
        const reached = new Set(sim.steps.map(s => s.nodeId));
        for (const stepId of vector.simulation.expectedReachedSteps) {
          assert.ok(
            reached.has(stepId),
            `[${vector.id}] expected reached step ${stepId}, got ${JSON.stringify([...reached])}`,
          );
        }
      }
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

  for (const id of [
    'standalone_llm_instructions_static_expr_number_rejected',
    'standalone_llm_instructions_static_expr_null_rejected',
    'standalone_llm_instructions_static_expr_blank_rejected',
  ]) {
    const vector = suite.flowValidationVectors.find(v => v.id === id);
    assert.ok(vector, `missing vector ${id}`);
    assert.equal(validateFlowDefinition(vector.flow, { allowLegacyWave4: true }).ok, true, `${id} allowLegacyWave4`);
    assert.equal(validateFlowDefinition(vector.flow, { allowLegacyApprovals: true }).ok, true, `${id} allowLegacyApprovals`);
  }
});

function computeLocalToolDigest(descriptor) {
  const picked = {};
  for (const key of ['annotations', 'description', 'inputSchema', 'name', 'outputSchema']) {
    if (Object.hasOwn(descriptor, key) && descriptor[key] !== undefined) {
      picked[key] = descriptor[key];
    }
  }
  return `sha256:${sha256Hex(canonicalizeJson(picked))}`;
}

test('V30-P2-02: TS descriptor-backed validation rejects stale governed agent, agent_loop, and approval schema pins', () => {
  assert.ok(Array.isArray(suite.descriptorPinVectors) && suite.descriptorPinVectors.length >= 7);
  for (const vector of suite.descriptorPinVectors) {
    const toolSchemas = new Map(
      Object.entries(vector.descriptors).map(([name, desc]) => [
        name,
        {
          name,
          schemaHash: computeLocalToolDigest(desc),
          inputSchema: desc.inputSchema ?? { type: 'object' },
          readOnly: desc.annotations?.readOnlyHint === true && desc.annotations?.destructiveHint !== true,
          idempotent: desc.annotations?.idempotentHint === true && desc.annotations?.destructiveHint !== true,
          nonIdempotent: desc.annotations?.destructiveHint === true,
        },
      ]),
    );
    const result = validateFlowDefinition(vector.flow, { strict: true, toolSchemas });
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

test('V30-P2-01: semantic diff flags approval binding mutations (governedArgs, target, ledgerAction, expiresInSec) without cosmetic false positives', () => {
  const docAgent = suite.flowValidationVectors.find(v => v.id === 'doc_governed_agent_positive')?.flow;
  assert.ok(docAgent);

  // 1. All 4 Astra v30 approval mutations must emit approval_gate_modified risk flag
  const mutations = [
    ['governedArgs.amount', f => { f.nodes[0].governedArgs.amount = '0.50'; }],
    ['target', f => { f.nodes[0].target = 'gid://shopify/Order/9999'; }],
    ['ledgerAction', f => { f.nodes[0].ledgerAction = 'shopify.order.noop'; }],
    ['expiresInSec', f => { f.nodes[0].expiresInSec = 7200; }],
    ['expiresInSec removed (reverts to 86400)', f => { delete f.nodes[0].expiresInSec; }],
  ];
  for (const [label, mutate] of mutations) {
    const mutated = structuredClone(docAgent);
    mutate(mutated);
    const diff = diffFlowDefinitions(docAgent, mutated);
    assert.equal(diff.summary.hasRiskFlags, true, `[${label}] expected hasRiskFlags=true`);
    assert.ok(
      diff.riskFlags.some(f => f.kind === 'approval_gate_modified' && f.target === 'approve_capture'),
      `[${label}] expected approval_gate_modified on approve_capture, got ${JSON.stringify(diff.riskFlags)}`,
    );
  }

  // 2. Unchanged approval + purely cosmetic title/description changes must NOT emit risk flags
  const cosmetic = structuredClone(docAgent);
  cosmetic.nodes[0].title = 'Approve capture (updated title)';
  cosmetic.nodes[0].description = 'Cosmetic copy update only';
  const cosmeticDiff = diffFlowDefinitions(docAgent, cosmetic);
  assert.equal(cosmeticDiff.summary.hasRiskFlags, false, JSON.stringify(cosmeticDiff.riskFlags));

  // 3. V31-P2-01: Relocating top-level governance fields into input.* or unsupported aliases MUST trigger approval_gate_modified
  //    because crates/flows-worker/src/workflow/approval.rs reads them strictly at top-level (defaulting expiresInSec to 86400 and risk to "standard").
  const baseApproval = structuredClone(docAgent);
  baseApproval.nodes[0].risk = 'high';
  baseApproval.nodes[0].currency = 'USD';
  baseApproval.nodes[0].subject = 'Capture order #1042';
  baseApproval.nodes[0].amountCents = 92000;

  const relocationMutations = [
    ['expiresInSec moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), expiresInSec: 3600 }; delete f.nodes[0].expiresInSec; }],
    ['expiresInSec renamed to unsupported timeoutSec', f => { f.nodes[0].timeoutSec = 3600; delete f.nodes[0].expiresInSec; }],
    ['ledgerAction renamed to unsupported action', f => { f.nodes[0].action = f.nodes[0].ledgerAction; delete f.nodes[0].ledgerAction; }],
    ['ledgerAction moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), ledgerAction: f.nodes[0].ledgerAction }; delete f.nodes[0].ledgerAction; }],
    ['risk moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), risk: 'high' }; delete f.nodes[0].risk; }],
    ['currency moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), currency: 'USD' }; delete f.nodes[0].currency; }],
    ['subject moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), subject: 'Capture order #1042' }; delete f.nodes[0].subject; }],
    ['amountCents moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), amountCents: 92000 }; delete f.nodes[0].amountCents; }],
    ['target moved into input', f => { f.nodes[0].input = { ...(f.nodes[0].input ?? {}), target: f.nodes[0].target }; delete f.nodes[0].target; }],
  ];
  for (const [label, mutate] of relocationMutations) {
    const mutated = structuredClone(baseApproval);
    mutate(mutated);
    const diff = diffFlowDefinitions(baseApproval, mutated);
    assert.equal(diff.summary.hasRiskFlags, true, `[${label}] expected hasRiskFlags=true`);
    assert.ok(
      diff.riskFlags.some(f => f.kind === 'approval_gate_modified' && f.target === 'approve_capture'),
      `[${label}] expected approval_gate_modified, got ${JSON.stringify(diff.riskFlags)}`,
    );
  }

  // 4. Genuine approval.rs runtime-equivalent forms MUST remain exit-0 / zero risk flags:
  //    - omitted expiresInSec === 86400, omitted risk === "standard", omitted input === {}
  //    - top-level governedTool/governedArgs === input.governedTool/input.governedArgs
  const defaultBase = structuredClone(docAgent);
  delete defaultBase.nodes[0].expiresInSec;
  delete defaultBase.nodes[0].risk;
  delete defaultBase.nodes[0].input;
  const explicitDefaults = structuredClone(defaultBase);
  explicitDefaults.nodes[0].expiresInSec = 86400;
  explicitDefaults.nodes[0].risk = 'standard';
  explicitDefaults.nodes[0].input = {};
  const defaultDiff = diffFlowDefinitions(defaultBase, explicitDefaults);
  assert.equal(defaultDiff.summary.hasRiskFlags, false, JSON.stringify(defaultDiff.riskFlags));

  const promotedInInput = structuredClone(docAgent);
  promotedInInput.nodes[0].input = {
    ...(promotedInInput.nodes[0].input ?? {}),
    governedTool: promotedInInput.nodes[0].governedTool,
    governedArgs: structuredClone(promotedInInput.nodes[0].governedArgs),
  };
  delete promotedInInput.nodes[0].governedTool;
  delete promotedInInput.nodes[0].governedArgs;
  const promotedDiff = diffFlowDefinitions(docAgent, promotedInInput);
  assert.equal(promotedDiff.summary.hasRiskFlags, false, JSON.stringify(promotedDiff.riskFlags));
});

test('V31-P1-02 & V31-P2-03: schema-position dependency extractor preserves op/path siblings and exports standalone LLM limit', () => {
  assert.equal(STANDALONE_LLM_INSTRUCTIONS_MAX_CODE_POINTS, 100_000);

  // Value position object with op/path MUST NOT drop sibling $expr references
  const valueDeps = collectValueStepRefs({
    op: 'copy',
    path: 'order',
    financial_status: { $expr: 'steps.lookup_order.output.financial_status' },
  });
  assert.deepEqual(
    valueDeps.stepRefs.map(r => r.stepId),
    ['lookup_order'],
  );

  // Filter position object extracts path AND nested children/value refs
  const filterDeps = collectFilterStepRefs({
    op: 'and',
    children: [
      { op: 'eq', path: 'steps.shape_patch.output.financial_status', value: 'paid' },
      { op: 'eq', path: 'trigger.kind', value: { $expr: 'steps.other_step.output.kind' } },
    ],
  });
  assert.deepEqual(
    filterDeps.stepRefs.map(r => r.stepId),
    ['shape_patch', 'other_step'],
  );
});
