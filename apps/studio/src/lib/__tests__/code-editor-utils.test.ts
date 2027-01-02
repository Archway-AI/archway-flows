import { simulateFlowDryRun, type FlowDefinition } from '@archwayai/flows-config';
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

describe('Code preview input parity (V20-P1-07 & V20-P2-03)', () => {
  it('V20-P1-07: omitted Code node input resolves to null matching worker code.rs, never silently injecting pinned trigger', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'imported-code-omitted-input',
      title: 'Imported code node',
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        {
          id: 'calc',
          type: 'code',
          title: 'Extract ID',
          language: 'javascript',
          code: 'export default function run(input) {\n  return input.id;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'calc' }],
      pinData: {
        start: { id: 'ord_991', total_price: '120.00' },
      },
    };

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
    const unpinnedFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-bound-unpinned-shopify',
      title: 'Unpinned Shopify lookup into Code',
      trigger: {
        id: 'start',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
        title: 'Order paid',
      },
      nodes: [
        { id: 'fetch', type: 'connect_tool', tool: 'shopify_get_order', title: 'Fetch order' },
        {
          id: 'format',
          type: 'code',
          title: 'Format order',
          language: 'javascript',
          input: { $expr: 'steps.fetch.output' },
          code: 'export default function run(input) {\n  return input?.order_id ?? null;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch' },
        { from: 'fetch', port: 'out', to: 'format' },
      ],
    };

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

  it('evaluates add(steps.fetch.output.total, 5) when fetch is pinned and reports bound_unpinned when fetch is unpinned', () => {
    const baseFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-add',
      title: 'Code kernel expression add',
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      nodes: [
        { id: 'fetch', type: 'http_request', method: 'GET', url: 'https://api.example.com/total', title: 'Fetch total' },
        {
          id: 'calc',
          type: 'code',
          title: 'Add handling fee',
          language: 'javascript',
          input: { $expr: 'add(steps.fetch.output.total, 5)' },
          code: 'export default function run(input) {\n  return input;\n}',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch' },
        { from: 'fetch', port: 'out', to: 'calc' },
      ],
    };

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
    expect(resolveCodePreviewInput(pinnedFlow, 'calc')).toEqual({
      kind: 'bound_pinned',
      expr: 'add(steps.fetch.output.total, 5)',
      value: 42,
    });
  });

  it('supports vars defaults, constant expressions, nested literal $expr, and reports parse/eval errors without falsely returning bound_unpinned', () => {
    const flowWithVars: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-kernel-expr-vars',
      title: 'Code kernel expression vars & errors',
      trigger: { id: 'start', type: 'manual', title: 'Start' },
      vars: { prefix: 'ORD' },
      nodes: [
        {
          id: 'with_vars',
          type: 'code',
          language: 'javascript',
          input: { $expr: 'concat(vars.prefix, "-", trigger.id)' },
        },
        {
          id: 'const_expr',
          type: 'code',
          language: 'javascript',
          input: { $expr: 'concat("INV-", "99")' },
        },
        {
          id: 'nested_literal',
          type: 'code',
          language: 'javascript',
          input: { code: { $expr: 'concat("INV-", trigger.id)' }, fixed: true },
        },
        {
          id: 'syntax_err',
          type: 'code',
          language: 'javascript',
          input: { $expr: 'concat("INV-", trigger.id' },
        },
        {
          id: 'eval_err',
          type: 'code',
          language: 'javascript',
          input: { $expr: 'add(trigger.badNum, 5)' },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'with_vars' },
        { from: 'start', port: 'out', to: 'const_expr' },
        { from: 'start', port: 'out', to: 'nested_literal' },
        { from: 'start', port: 'out', to: 'syntax_err' },
        { from: 'start', port: 'out', to: 'eval_err' },
      ],
      pinData: {
        start: { id: 12, badNum: 'not-a-number' },
      },
    };

    expect(resolveCodePreviewInput(flowWithVars, 'with_vars')).toEqual({
      kind: 'bound_pinned',
      expr: 'concat(vars.prefix, "-", trigger.id)',
      value: 'ORD-12',
    });

    expect(resolveCodePreviewInput(flowWithVars, 'const_expr')).toEqual({
      kind: 'bound_pinned',
      expr: 'concat("INV-", "99")',
      value: 'INV-99',
    });

    expect(resolveCodePreviewInput(flowWithVars, 'nested_literal')).toEqual({
      kind: 'literal',
      value: { code: 'INV-12', fixed: true },
    });

    const syntaxResult = resolveCodePreviewInput(flowWithVars, 'syntax_err');
    expect(syntaxResult.kind).not.toBe('bound_unpinned');
    expect(syntaxResult.kind).toBe('bound_pinned');
    expect(syntaxResult.value).toBeNull();
    if (syntaxResult.kind === 'bound_pinned') {
      expect(syntaxResult.error).toMatch(/invalid expression/i);
    }

    const evalResult = resolveCodePreviewInput(flowWithVars, 'eval_err');
    expect(evalResult.kind).not.toBe('bound_unpinned');
    expect(evalResult.kind).toBe('bound_pinned');
    expect(evalResult.value).toBeNull();
    if (evalResult.kind === 'bound_pinned') {
      expect(evalResult.error).toMatch(/finite numbers/i);
    }
  });
});
