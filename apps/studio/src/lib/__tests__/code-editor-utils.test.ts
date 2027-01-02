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
