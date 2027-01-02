import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifySimulationStepExecutionKind as indexClassifySimulationStepExecutionKind,
  enrichSimulationResponse as indexEnrichSimulationResponse,
} from '../dist/index.js';
import {
  MAX_FALLBACK_CODE_EVAL_PASSES,
  SIMULATION_FORBIDDEN_KEYS,
  buildSimulationGraphIndex,
  classifySimulationStepExecutionKind,
  enrichSimulationResponse,
  resolveSimulationProvenanceSummary,
  runSimulationWithCodeEvaluator,
} from '../dist/simulation-enrichment.js';
import {
  SHADOW_REPLAY_MAX_RUNS,
  parseShadowReplayRequest,
} from '../dist/shadow-replay.js';

test('index.ts re-exports simulation-enrichment runtime functions identically', () => {
  assert.equal(indexClassifySimulationStepExecutionKind, classifySimulationStepExecutionKind);
  assert.equal(indexEnrichSimulationResponse, enrichSimulationResponse);
  assert.equal(MAX_FALLBACK_CODE_EVAL_PASSES, 32);
  assert.equal(SIMULATION_FORBIDDEN_KEYS.has('__proto__'), true);
  assert.equal(SIMULATION_FORBIDDEN_KEYS.has('constructor'), true);
  assert.equal(SIMULATION_FORBIDDEN_KEYS.has('prototype'), true);
});

test('simulation-enrichment builds graph index and propagates inconclusive branches from simulated upstream', () => {
  const definition = {
    nodes: [
      { id: 'lookup', type: 'query', resource: 'orders' },
      { id: 'route', type: 'branch', condition: { $expr: 'steps.lookup.total > 100' } },
      { id: 'notify', type: 'connect_tool', tool: 'slack.post_message', sideEffects: 'non_idempotent' },
    ],
    edges: [
      { from: 'lookup', to: 'route' },
      { from: 'route', to: 'notify', port: 'true' },
    ],
  };

  const graph = buildSimulationGraphIndex(definition);
  assert.equal(graph.nodesById.size, 3);
  assert.deepEqual([...(graph.incomingByNodeId.get('route') ?? [])], ['lookup']);

  const enriched = enrichSimulationResponse(
    {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      steps: [
        { nodeId: 'lookup', type: 'query', status: 'succeeded', output: { dryRun: true, simulated: true } },
        { nodeId: 'route', type: 'branch', status: 'succeeded', output: { matched: false } },
        { nodeId: 'notify', type: 'connect_tool', status: 'succeeded', skippedWrite: true },
      ],
    },
    definition,
  );

  assert.equal(enriched.steps[0]?.execution_kind, 'simulated');
  assert.equal(enriched.steps[1]?.execution_kind, 'executed');
  assert.equal(enriched.steps[2]?.execution_kind, 'suppressed');
  assert.deepEqual(enriched.provenance_summary, {
    executed: 1,
    simulated: 1,
    pinned: 0,
    suppressed: 1,
    skipped: 0,
    executed_external_writes: 0,
    inconclusive: ['route'],
  });

  const summary = resolveSimulationProvenanceSummary(
    { executedExternalWrites: 0 },
    enriched.steps,
    definition,
  );
  assert.deepEqual(summary, enriched.provenance_summary);
});

test('runSimulationWithCodeEvaluator invokes codeEvaluator and records executed provenance', async () => {
  const definition = {
    schema: 'archway.flows.definition.v1',
    slug: 'code-eval-unit',
    title: 'Code eval unit',
    tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
    trigger: { id: 'trig', type: 'manual' },
    nodes: [
      {
        id: 'compute',
        type: 'code',
        language: 'js',
        code: 'return { doubled: (input.n || 0) * 2 };',
        input: { n: 21 },
      },
    ],
    edges: [{ from: 'trig', to: 'compute', port: 'out' }],
  };

  let invoked = 0;
  const result = await runSimulationWithCodeEvaluator(
    definition,
    { triggerPayload: {} },
    async (_node, input) => {
      invoked += 1;
      const n = typeof (input as { n?: unknown })?.n === 'number' ? (input as { n: number }).n : 21;
      return { doubled: n * 2 };
    },
  );

  assert.equal(invoked, 1);
  assert.equal(result.ok, true);
  assert.equal(result.executedExternalWrites, 0);
  const enriched = enrichSimulationResponse(result, definition);
  assert.equal(enriched.steps[0]?.execution_kind, 'executed');
  assert.equal(enriched.provenance_summary.executed, 1);
  assert.equal(enriched.provenance_summary.executed_external_writes, 0);
});

test('shadow-replay parseShadowReplayRequest enforces strict schema, bounds, and secret hygiene', () => {
  assert.equal(SHADOW_REPLAY_MAX_RUNS, 20);

  assert.deepEqual(parseShadowReplayRequest(null), { ok: false, error: 'invalid_shadow_replay_request' });
  assert.deepEqual(parseShadowReplayRequest({ extra: true }), { ok: false, error: 'unknown_field' });
  assert.deepEqual(
    parseShadowReplayRequest({ definition: {}, versionId: 'ver_1' }),
    { ok: false, error: 'definition_and_version_conflict' },
  );
  assert.deepEqual(
    parseShadowReplayRequest({ limit: SHADOW_REPLAY_MAX_RUNS + 1 }),
    { ok: false, error: 'invalid_limit' },
  );
  assert.deepEqual(
    parseShadowReplayRequest({ runIds: [] }),
    { ok: false, error: 'invalid_run_ids' },
  );
  assert.deepEqual(
    parseShadowReplayRequest({ versionId: 'bad/id' }),
    { ok: false, error: 'invalid_version_id' },
  );

  const valid = parseShadowReplayRequest({
    versionId: 'ver_123',
    limit: 5,
    runIds: ['run_a', 'run_a', 'run_b'],
  });
  assert.deepEqual(valid, {
    ok: true,
    value: {
      versionId: 'ver_123',
      limit: 5,
      runIds: ['run_a', 'run_b'],
    },
  });
});
