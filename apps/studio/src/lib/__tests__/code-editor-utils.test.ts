import { simulateFlowDryRun, validateFlowDefinition, type FlowDefinition } from '@archwayai/flows-config';
import { exportTop25ConnectTools } from '@archwayai/flows-extensions';
import { describe, expect, it } from 'vitest';
import {
  buildPreviewInput,
  executeCodePreview,
  resolveCodePreviewInput,
  runCodePreview,
} from '../code-editor-utils';
import {
  buildCodeContextChips,
  collectExpressionSuggestions,
} from '../expression-autocomplete';
import type { StudioFlow } from '../types';

const inlineRunner = async (req: Parameters<typeof executeCodePreview>[0]) => executeCodePreview(req);

function assertValidParityFlow(flow: StudioFlow): void {
  const validation = validateFlowDefinition(flow as unknown as FlowDefinition);
  const errors = validation.findings.filter(finding => finding.severity === 'error');
  expect(errors, JSON.stringify(errors)).toHaveLength(0);
  expect(validation.ok, JSON.stringify(validation.findings)).toBe(true);
}

describe('Code preview input parity (V20-P1-07 & V20-P2-03)', () => {
  it('V20-P1-07: omitted Code node input resolves to null matching worker code.rs, never silently injecting pinned trigger', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'imported-code-omitted-input',
      title: 'Imported code node',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'calc',
          type: 'code',
          title: 'Extract ID',
          language: 'javascript',
          sideEffects: 'none',
          code: 'export default function run(input) {\n  return input.id;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'calc' }],
      pinData: {
        start: { id: 'ord_991', total_price: '120.00' },
      },
    };
    assertValidParityFlow(flow);

    const omittedState = resolveCodePreviewInput(flow, 'calc');
    expect(omittedState).toEqual({ kind: 'omitted', value: null });
    expect(buildPreviewInput(flow, 'calc')).toBeNull();

    const omittedRun = await runCodePreview(
      String(flow.nodes[0]!.code),
      'javascript',
      omittedState.value,
      { runner: inlineRunner },
    );
    expect(omittedRun.stage).toBe('run');
    expect(omittedRun.ok).toBe(false);
    if (omittedRun.stage === 'run') {
      expect(omittedRun.error).toMatch(/TypeError/i);
    }

    const boundFlow: StudioFlow = {
      ...flow,
      nodes: [{ ...flow.nodes[0]!, input: { $expr: 'trigger' } }],
    };
    assertValidParityFlow(boundFlow);
    const boundState = resolveCodePreviewInput(boundFlow, 'calc');
    expect(boundState).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger',
      value: { id: 'ord_991', total_price: '120.00' },
    });
    expect(buildPreviewInput(boundFlow, 'calc')).toEqual({ id: 'ord_991', total_price: '120.00' });

    const boundRun = await runCodePreview(
      String(boundFlow.nodes[0]!.code),
      'javascript',
      boundState.value,
      { runner: inlineRunner },
    );
    expect(boundRun.stage).toBe('run');
    expect(boundRun.ok).toBe(true);
    if (boundRun.stage === 'run') {
      expect(boundRun.returnJson).toBe('"ord_991"');
    }
  });

  it('V20-P2-03: unpinned upstream Code binding flags null preview input, emits null-safe optional-chaining chips with zero TypeError, and evaluates real values once pinned', async () => {
    const getOrderTool = exportTop25ConnectTools().find(tool => tool.name === 'shopify_get_order')!;
    const unpinnedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-bound-unpinned-shopify',
      title: 'Unpinned Shopify lookup into Code',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'start',
        type: 'webhook',
        provider: 'shopify',
        secretRef: 'env:SHOPIFY_WEBHOOK_SECRET',
        eventTypes: ['orders/paid'],
        title: 'Order paid',
      },
      nodes: [
        {
          id: 'fetch',
          type: 'connect_tool',
          tool: 'shopify_get_order',
          schemaHash: getOrderTool.schemaHash,
          args: { order_id: { $expr: 'trigger.payload.id' } },
          sideEffects: 'none',
          title: 'Fetch order',
        },
        {
          id: 'format',
          type: 'code',
          title: 'Format order',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'steps.fetch.output' },
          code: 'export default function run(input) {\n  return input?.order_id ?? null;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch' },
        { from: 'fetch', port: 'out', to: 'format' },
      ],
    };
    assertValidParityFlow(unpinnedFlow);

    const unpinnedState = resolveCodePreviewInput(unpinnedFlow, 'format');
    expect(unpinnedState).toEqual({
      kind: 'bound_unpinned',
      expr: 'steps.fetch.output',
      value: null,
      sourceId: 'fetch',
    });
    expect(buildPreviewInput(unpinnedFlow, 'format')).toBeNull();

    const suggestions = collectExpressionSuggestions(unpinnedFlow, 'format');
    const unpinnedChips = buildCodeContextChips(suggestions, unpinnedState.value, 'steps.fetch.output');
    expect(unpinnedChips.length).toBeGreaterThan(1);
    expect(unpinnedChips.some(chip => chip.insertText === 'input?.order_id')).toBe(true);
    expect(unpinnedChips.some(chip => chip.insertText === 'input.order_id')).toBe(false);

    for (const chip of unpinnedChips) {
      const bareExec = await runCodePreview(
        `export default function run(input) {\n  return ${chip.insertText};\n}`,
        'javascript',
        unpinnedState.value,
        { runner: inlineRunner },
      );
      expect(bareExec.stage, chip.insertText).toBe('run');
      if (bareExec.stage === 'run') {
        expect(bareExec.error ?? '', chip.insertText).not.toMatch(/TypeError/i);
      }

      const coalescedExec = await runCodePreview(
        `export default function run(input) {\n  const val = ${chip.insertText};\n  return val === undefined ? null : val;\n}`,
        'javascript',
        unpinnedState.value,
        { runner: inlineRunner },
      );
      expect(coalescedExec.stage, chip.insertText).toBe('run');
      expect(coalescedExec.ok, `${chip.insertText}: ${coalescedExec.ok ? '' : coalescedExec.error}`).toBe(true);
      if (coalescedExec.stage === 'run') {
        expect(coalescedExec.returnJson).toBe('null');
      }
    }

    const pinnedFlow: StudioFlow = {
      ...unpinnedFlow,
      pinData: {
        fetch: {
          order_id: '5678904821',
          order_number: '#4821',
          total_price: '420.00',
        },
      },
    };
    const pinnedState = resolveCodePreviewInput(pinnedFlow, 'format');
    expect(pinnedState).toEqual({
      kind: 'bound_pinned',
      expr: 'steps.fetch.output',
      value: {
        order_id: '5678904821',
        order_number: '#4821',
        total_price: '420.00',
      },
    });

    const pinnedRun = await runCodePreview(
      'export default function run(input) {\n  return input.order_id;\n}',
      'javascript',
      pinnedState.value,
      { runner: inlineRunner },
    );
    expect(pinnedRun.stage).toBe('run');
    expect(pinnedRun.ok).toBe(true);
    if (pinnedRun.stage === 'run') {
      expect(pinnedRun.returnJson).toBe('"5678904821"');
    }
  });
});

describe('Code preview evaluates full kernel expression language (V21-P2-07)', () => {
  it('evaluates concat("INV-", trigger.id) with pinned trigger { id: 12 } to "INV-12" matching strict simulation', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-concat',
      title: 'Code kernel expression concat',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'format_invoice',
          type: 'code',
          title: 'Format invoice',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'concat("INV-", trigger.id)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'format_invoice' }],
      pinData: {
        start: { id: 12 },
      },
    };
    assertValidParityFlow(flow);

    const resolved = resolveCodePreviewInput(flow, 'format_invoice');
    expect(resolved).toEqual({
      kind: 'bound_pinned',
      expr: 'concat("INV-", trigger.id)',
      value: 'INV-12',
    });
    expect(buildPreviewInput(flow, 'format_invoice')).toBe('INV-12');

    const previewRun = await runCodePreview(
      String(flow.nodes[0]!.code),
      'javascript',
      resolved.value,
      { runner: inlineRunner },
    );
    expect(previewRun.stage).toBe('run');
    expect(previewRun.ok).toBe(true);
    if (previewRun.stage === 'run') {
      expect(previewRun.returnJson).toBe('"INV-12"');
    }

    const dryRun = await simulateFlowDryRun(flow as unknown as FlowDefinition, {
      strictKernelExpr: true,
      triggerPayload: { id: 12 },
    });
    expect(dryRun.ok, JSON.stringify(dryRun)).toBe(true);
    const simStep = dryRun.steps.find(step => step.nodeId === 'format_invoice');
    expect(simStep?.output).toBe('INV-12');

    // Without pinned trigger, classifies cleanly as bound_unpinned naming the trigger
    const { pinData: _omitted, ...unpinnedFlow } = flow;
    expect(resolveCodePreviewInput(unpinnedFlow, 'format_invoice')).toEqual({
      kind: 'bound_unpinned',
      expr: 'concat("INV-", trigger.id)',
      value: null,
      sourceId: 'start',
    });
  });

  it('evaluates add(steps.fetch.output.total, 5) when fetch is pinned and reports bound_unpinned when fetch is unpinned', async () => {
    const baseFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-add',
      title: 'Code kernel expression add',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'fetch',
          type: 'http_request',
          method: 'GET',
          url: 'https://api.example.com/total',
          sideEffects: 'none',
          title: 'Fetch total',
        },
        {
          id: 'calc',
          type: 'code',
          title: 'Add handling fee',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'add(steps.fetch.output.total, 5)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch' },
        { from: 'fetch', port: 'out', to: 'calc' },
      ],
    };
    assertValidParityFlow(baseFlow);

    expect(resolveCodePreviewInput(baseFlow, 'calc')).toEqual({
      kind: 'bound_unpinned',
      expr: 'add(steps.fetch.output.total, 5)',
      value: null,
      sourceId: 'fetch',
    });

    const pinnedFlow: StudioFlow = {
      ...baseFlow,
      pinData: {
        fetch: { total: 37 },
      },
    };
    assertValidParityFlow(pinnedFlow);
    expect(resolveCodePreviewInput(pinnedFlow, 'calc')).toEqual({
      kind: 'bound_pinned',
      expr: 'add(steps.fetch.output.total, 5)',
      value: 42,
    });

    const dryRun = await simulateFlowDryRun(pinnedFlow as unknown as FlowDefinition, {
      strictKernelExpr: true,
    });
    expect(dryRun.ok, JSON.stringify(dryRun)).toBe(true);
    expect(dryRun.steps.find(step => step.nodeId === 'calc')?.output).toBe(42);
  });

  it('validates parity fixtures cleanly for vars defaults, constant expressions, nested literal $expr, and reports parse/eval errors without falsely returning bound_unpinned', async () => {
    const validParityFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-vars',
      title: 'Code kernel expression vars & parity',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'with_vars',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'concat(coalesce(vars.prefix, "ORD"), "-", trigger.id)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'const_expr',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'concat("INV-", "99")' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'nested_literal',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { code: { $expr: 'concat("INV-", trigger.id)' }, fixed: true },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'with_vars' },
        { from: 'with_vars', port: 'out', to: 'const_expr' },
        { from: 'const_expr', port: 'out', to: 'nested_literal' },
      ],
      pinData: {
        start: { id: 12 },
      },
    };
    assertValidParityFlow(validParityFlow);

    expect(resolveCodePreviewInput(validParityFlow, 'with_vars')).toEqual({
      kind: 'bound_pinned',
      expr: 'concat(coalesce(vars.prefix, "ORD"), "-", trigger.id)',
      value: 'ORD-12',
    });

    expect(resolveCodePreviewInput(validParityFlow, 'const_expr')).toEqual({
      kind: 'bound_pinned',
      expr: 'concat("INV-", "99")',
      value: 'INV-99',
    });

    expect(resolveCodePreviewInput(validParityFlow, 'nested_literal')).toEqual({
      kind: 'literal',
      value: { code: 'INV-12', fixed: true },
    });

    const dryRun = await simulateFlowDryRun(validParityFlow as unknown as FlowDefinition, {
      strictKernelExpr: true,
      triggerPayload: { id: 12 },
    });
    expect(dryRun.ok, JSON.stringify(dryRun)).toBe(true);
    expect(dryRun.steps.find(step => step.nodeId === 'with_vars')?.output).toBe('ORD-12');
    expect(dryRun.steps.find(step => step.nodeId === 'const_expr')?.output).toBe('INV-99');
    expect(dryRun.steps.find(step => step.nodeId === 'nested_literal')?.output).toEqual({
      code: 'INV-12',
      fixed: true,
    });

    const evalErrorFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-eval-err',
      title: 'Code kernel expression eval error',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'eval_err',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'add(trigger.badNum, 5)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'eval_err' }],
      pinData: {
        start: { badNum: 'not-a-number' },
      },
    };
    assertValidParityFlow(evalErrorFlow);

    const evalResult = resolveCodePreviewInput(evalErrorFlow, 'eval_err');
    expect(evalResult.kind).not.toBe('bound_unpinned');
    expect(evalResult.kind).toBe('bound_pinned');
    expect(evalResult.value).toBeNull();
    if (evalResult.kind === 'bound_pinned') {
      expect(evalResult.error).toMatch(/finite numbers/i);
    }

    const syntaxErrorDraftFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-syntax-err',
      title: 'Code kernel expression syntax error draft',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'syntax_err',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'concat("INV-", trigger.id' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'syntax_err' }],
      pinData: {
        start: { id: 12 },
      },
    };
    const syntaxResult = resolveCodePreviewInput(syntaxErrorDraftFlow, 'syntax_err');
    expect(syntaxResult.kind).not.toBe('bound_unpinned');
    expect(syntaxResult.kind).toBe('bound_pinned');
    expect(syntaxResult.value).toBeNull();
    if (syntaxResult.kind === 'bound_pinned') {
      expect(syntaxResult.error).toMatch(/invalid expression/i);
    }
  });
});

describe('V22-P2-07 nested-loop Code preview preserves outer-to-inner loop context', () => {
  const triggerSample = { groups: [{ lines: [{ price: 6 }] }] };

  it('resolves edge-defined nested for_each loops (outer -> inner -> code) to 7 matching strict dry run', async () => {
    const edgeNestedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'nested-loop-edge-code-preview',
      title: 'Nested edge-defined for_each Code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'outer',
          type: 'for_each',
          title: 'Each group',
          items: { $expr: 'trigger.groups' },
        },
        {
          id: 'inner',
          type: 'for_each',
          title: 'Each line',
          items: { $expr: 'loop.item.lines' },
        },
        {
          id: 'calc',
          type: 'code',
          title: 'Add unit fee',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'add(loop.item.price, 1)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'outer' },
        { from: 'outer', port: 'item', to: 'inner' },
        { from: 'inner', port: 'item', to: 'calc' },
      ],
      pinData: {
        start: triggerSample,
      },
    };
    assertValidParityFlow(edgeNestedFlow);

    const preview = resolveCodePreviewInput(edgeNestedFlow, 'calc');
    expect(preview).toEqual({
      kind: 'bound_pinned',
      expr: 'add(loop.item.price, 1)',
      value: 7,
    });
    expect(buildPreviewInput(edgeNestedFlow, 'calc')).toBe(7);

    const dryRun = await simulateFlowDryRun(edgeNestedFlow as unknown as FlowDefinition, {
      strictKernelExpr: true,
      triggerPayload: triggerSample,
    });
    expect(dryRun.ok, JSON.stringify(dryRun)).toBe(true);
    expect(dryRun.steps.find(step => step.nodeId === 'calc')?.output).toBe(7);
  });

  it('resolves inline for_each.body nested loops (graph-form and array-form) to 7 matching strict dry run', async () => {
    const inlineGraphNestedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'nested-loop-inline-graph-preview',
      title: 'Nested inline graph for_each Code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'outer',
          type: 'for_each',
          title: 'Each group',
          items: { $expr: 'trigger.groups' },
          body: {
            nodes: [
              {
                id: 'inner',
                type: 'for_each',
                title: 'Each line',
                items: { $expr: 'loop.item.lines' },
                body: {
                  nodes: [
                    {
                      id: 'calc',
                      type: 'code',
                      title: 'Add unit fee',
                      language: 'javascript',
                      sideEffects: 'none',
                      input: { $expr: 'add(loop.item.price, 1)' },
                      code: 'export default function run(input) {\n  return input;\n}',
                    },
                  ],
                  edges: [],
                },
              },
            ],
            edges: [],
          },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'outer' }],
      pinData: {
        start: triggerSample,
      },
    };
    assertValidParityFlow(inlineGraphNestedFlow);

    expect(resolveCodePreviewInput(inlineGraphNestedFlow, 'calc')).toEqual({
      kind: 'bound_pinned',
      expr: 'add(loop.item.price, 1)',
      value: 7,
    });

    const inlineGraphDryRun = await simulateFlowDryRun(inlineGraphNestedFlow as unknown as FlowDefinition, {
      strictKernelExpr: true,
      triggerPayload: triggerSample,
    });
    expect(inlineGraphDryRun.ok, JSON.stringify(inlineGraphDryRun)).toBe(true);
    expect(inlineGraphDryRun.steps.find(step => step.nodeId === 'calc')?.output).toBe(7);

    const inlineArrayNestedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'nested-loop-inline-array-preview',
      title: 'Nested inline array for_each Code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'outer',
          type: 'for_each',
          title: 'Each group',
          items: { $expr: 'trigger.groups' },
          body: [
            {
              id: 'inner',
              type: 'for_each',
              title: 'Each line',
              items: { $expr: 'loop.item.lines' },
              body: [
                {
                  id: 'calc',
                  type: 'code',
                  title: 'Add unit fee',
                  language: 'javascript',
                  sideEffects: 'none',
                  input: { $expr: 'add(loop.item.price, 1)' },
                  code: 'export default function run(input) {\n  return input;\n}',
                },
              ],
            },
          ],
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'outer' }],
      pinData: {
        start: triggerSample,
      },
    };
    assertValidParityFlow(inlineArrayNestedFlow);

    expect(resolveCodePreviewInput(inlineArrayNestedFlow, 'calc')).toEqual({
      kind: 'bound_pinned',
      expr: 'add(loop.item.price, 1)',
      value: 7,
    });

    const inlineArrayDryRun = await simulateFlowDryRun(inlineArrayNestedFlow as unknown as FlowDefinition, {
      strictKernelExpr: true,
      triggerPayload: triggerSample,
    });
    expect(inlineArrayDryRun.ok, JSON.stringify(inlineArrayDryRun)).toBe(true);
    expect(inlineArrayDryRun.steps.find(step => step.nodeId === 'calc')?.output).toBe(7);
  });

  it('never leaks outer loop.item when an inner loop has no items and preserves upstream pinned steps inside nested bodies', () => {
    const emptyInnerFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'nested-loop-empty-inner',
      title: 'Nested loop with empty inner array',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        { id: 'outer', type: 'for_each', items: { $expr: 'trigger.groups' } },
        { id: 'inner', type: 'for_each', items: { $expr: 'loop.item.lines' } },
        {
          id: 'calc',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'add(loop.item.price, 1)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'outer' },
        { from: 'outer', port: 'item', to: 'inner' },
        { from: 'inner', port: 'item', to: 'calc' },
      ],
      pinData: {
        start: { groups: [{ price: 99, lines: [] }] },
      },
    };
    assertValidParityFlow(emptyInnerFlow);

    expect(resolveCodePreviewInput(emptyInnerFlow, 'calc')).toEqual({
      kind: 'bound_unpinned',
      expr: 'add(loop.item.price, 1)',
      value: null,
      sourceId: 'inner',
    });

    const { pinData: _omitted, ...unpinnedFlow } = emptyInnerFlow;
    assertValidParityFlow(unpinnedFlow);
    expect(resolveCodePreviewInput(unpinnedFlow, 'calc')).toEqual({
      kind: 'bound_unpinned',
      expr: 'add(loop.item.price, 1)',
      value: null,
      sourceId: 'start',
    });

    const withUpstreamStepInInlineLoop: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'nested-loop-upstream-step',
      title: 'Nested inline loop reading upstream pinned step',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'fetch_fee',
          type: 'http_request',
          method: 'GET',
          url: 'https://api.example.com/fee',
          sideEffects: 'none',
        },
        {
          id: 'outer',
          type: 'for_each',
          items: { $expr: 'trigger.groups' },
          body: [
            {
              id: 'inner',
              type: 'for_each',
              items: { $expr: 'loop.item.lines' },
              body: [
                {
                  id: 'calc',
                  type: 'code',
                  language: 'javascript',
                  sideEffects: 'none',
                  input: { $expr: 'add(loop.item.price, steps.fetch_fee.output.fee)' },
                  code: 'export default function run(input) {\n  return input;\n}',
                },
              ],
            },
          ],
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch_fee' },
        { from: 'fetch_fee', port: 'out', to: 'outer' },
      ],
      pinData: {
        start: triggerSample,
        fetch_fee: { fee: 4 },
      },
    };
    assertValidParityFlow(withUpstreamStepInInlineLoop);
    expect(resolveCodePreviewInput(withUpstreamStepInInlineLoop, 'calc')).toEqual({
      kind: 'bound_pinned',
      expr: 'add(loop.item.price, steps.fetch_fee.output.fee)',
      value: 10,
    });
  });

  it('normalizes explicit-provider webhook pins in Code preview so stripped root keys never leak into input bindings', () => {
    const baseTrigger = {
      id: 'start',
      type: 'webhook' as const,
      provider: 'stripe',
      eventTypes: ['customer.subscription.deleted'],
    };
    const pollutedPin = {
      shopDomain: 'leak.myshopify.com',
      headers: { x: 1 },
      provider: 'stripe',
      eventType: 'customer.subscription.deleted',
      payload: { data: { object: { id: 'sub_1' } } },
    };

    const makeFlow = (input: unknown): StudioFlow => ({
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-code-preview-envelope',
      title: 'Stripe code preview envelope',
      tenant: { connectProfileSlug: 'default' },
      trigger: baseTrigger,
      nodes: [
        {
          id: 'inspect',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input,
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'inspect' }],
      pinData: { start: structuredClone(pollutedPin) },
    });

    expect(resolveCodePreviewInput(makeFlow({ $expr: 'trigger.payload.data.object.id' }), 'inspect')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.data.object.id',
      value: 'sub_1',
    });
    expect(resolveCodePreviewInput(makeFlow({ $expr: 'trigger.shopDomain' }), 'inspect')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.shopDomain',
      value: null,
    });
    expect(resolveCodePreviewInput(makeFlow({ $expr: 'trigger.headers' }), 'inspect')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.headers',
      value: null,
    });
    expect(resolveCodePreviewInput(makeFlow({ $expr: 'trigger' }), 'inspect')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger',
      value: {
        provider: 'stripe',
        eventType: 'customer.subscription.deleted',
        payload: { data: { object: { id: 'sub_1' } } },
      },
    });
  });

  it('V24-P2-08: preserves raw HubSpot/Shopify pins with overlapping marker keys and wraps HubSpot arrays in Code preview', () => {
    const rawHubspotObjectFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'hubspot-raw-object-code-preview',
      title: 'HubSpot raw object code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventTypes: ['contact.creation'] },
      nodes: [
        {
          id: 'inspect',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.objectId' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'inspect' }],
      pinData: {
        start: { eventType: 'contact.creation', objectId: 27 },
      },
    };
    expect(resolveCodePreviewInput(rawHubspotObjectFlow, 'inspect')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.objectId',
      value: 27,
    });

    const rawHubspotArrayFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'hubspot-raw-array-code-preview',
      title: 'HubSpot raw array code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventTypes: ['contact.creation'] },
      nodes: [
        {
          id: 'inspect_items',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.items' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'each_event',
          type: 'for_each',
          items: { $expr: 'trigger.payload.items' },
          body: [
            {
              id: 'inspect_item',
              type: 'code',
              language: 'javascript',
              sideEffects: 'none',
              input: { $expr: 'loop.item.objectId' },
              code: 'export default function run(input) {\n  return input;\n}',
            },
          ],
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'inspect_items' },
        { from: 'start', port: 'out', to: 'each_event' },
      ],
      pinData: {
        start: [{ subscriptionType: 'contact.creation', objectId: 27 }],
      },
    };
    expect(resolveCodePreviewInput(rawHubspotArrayFlow, 'inspect_items')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.items',
      value: [{ subscriptionType: 'contact.creation', objectId: 27 }],
    });
    expect(resolveCodePreviewInput(rawHubspotArrayFlow, 'inspect_item')).toEqual({
      kind: 'bound_pinned',
      expr: 'loop.item.objectId',
      value: 27,
    });

    const rawShopifyObjectFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-raw-object-code-preview',
      title: 'Shopify raw object code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
      nodes: [
        {
          id: 'inspect_id',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.id' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'inspect_price',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.total_price' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'inspect_id' },
        { from: 'start', port: 'out', to: 'inspect_price' },
      ],
      pinData: {
        start: { verified: true, id: 123, total_price: '99.00' },
      },
    };
    expect(resolveCodePreviewInput(rawShopifyObjectFlow, 'inspect_id')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.id',
      value: 123,
    });
    expect(resolveCodePreviewInput(rawShopifyObjectFlow, 'inspect_price')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.total_price',
      value: '99.00',
    });
  });

  it('V25-P2-04: preserves business fields on ambiguous raw HubSpot and Shopify samples containing both payload and overlapping keys in Code preview', () => {
    const ambiguousHubspotFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v25-ambiguous-hubspot-code-preview',
      title: 'Ambiguous raw HubSpot code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventTypes: ['contact.propertyChange'] },
      nodes: [
        {
          id: 'inspect_object_id',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.objectId' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'inspect_nested_x',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.payload.x' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'inspect_whole',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'inspect_object_id' },
        { from: 'start', port: 'out', to: 'inspect_nested_x' },
        { from: 'start', port: 'out', to: 'inspect_whole' },
      ],
      pinData: {
        start: { eventType: 'change', objectId: 42, payload: { x: 1 } },
      },
    };
    expect(resolveCodePreviewInput(ambiguousHubspotFlow, 'inspect_object_id')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.objectId',
      value: 42,
    });
    expect(resolveCodePreviewInput(ambiguousHubspotFlow, 'inspect_nested_x')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.payload.x',
      value: 1,
    });
    expect(resolveCodePreviewInput(ambiguousHubspotFlow, 'inspect_whole')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload',
      value: { eventType: 'change', objectId: 42, payload: { x: 1 } },
    });

    const ambiguousShopifyFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v25-ambiguous-shopify-code-preview',
      title: 'Ambiguous raw Shopify code preview',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
      nodes: [
        {
          id: 'inspect_id',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.id' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'inspect_nested_x',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload.payload.x' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
        {
          id: 'inspect_whole',
          type: 'code',
          language: 'javascript',
          sideEffects: 'none',
          input: { $expr: 'trigger.payload' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'inspect_id' },
        { from: 'start', port: 'out', to: 'inspect_nested_x' },
        { from: 'start', port: 'out', to: 'inspect_whole' },
      ],
      pinData: {
        start: { verified: true, id: 123, payload: { x: 1 } },
      },
    };
    expect(resolveCodePreviewInput(ambiguousShopifyFlow, 'inspect_id')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.id',
      value: 123,
    });
    expect(resolveCodePreviewInput(ambiguousShopifyFlow, 'inspect_nested_x')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload.payload.x',
      value: 1,
    });
    expect(resolveCodePreviewInput(ambiguousShopifyFlow, 'inspect_whole')).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger.payload',
      value: { verified: true, id: 123, payload: { x: 1 } },
    });
  });
});
