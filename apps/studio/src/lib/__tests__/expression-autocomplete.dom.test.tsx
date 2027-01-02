import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeNodeEditor } from '../../components/CodeNodeEditor';
import { ExpressionInput } from '../../components/ExpressionInput';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { NodeInspector } from '../../components/NodeInspector';
import { collectExpressionSuggestions } from '../expression-autocomplete';
import { buildNodePalette } from '../palette';
import { createStandaloneDataSource } from '../standalone-catalog';
import type { StudioDataSource, StudioFlow, StudioNode } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
});

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => entry.root.unmount());
    entry.host.remove();
  }
  vi.unstubAllGlobals();
});

async function mountNode(element: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(element);
  });
  return host;
}

async function setControlValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  nextValue: string,
  cursorPos = nextValue.length,
) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    element.focus();
    setter?.call(element, nextValue);
    try {
      element.setSelectionRange(cursorPos, cursorPos);
    } catch {
      void 0;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pressKey(
  target: EventTarget,
  key: string,
  options: KeyboardEventInit = {},
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

function demoShopifyFlow(): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-authoring-demo',
    title: 'Shopify order triage',
    trigger: {
      id: 'start',
      type: 'webhook',
      provider: 'shopify',
      eventType: 'orders/paid',
      title: 'Order paid',
    },
    nodes: [
      { id: 'fetch_order', type: 'connect_tool', tool: 'shopify_get_order', title: 'Fetch order details' },
      { id: 'check_total', type: 'branch', title: 'High value check', condition: { $expr: 'trigger.total_price' } },
      { id: 'notify_http', type: 'http_request', method: 'POST', url: 'https://api.example.com/notify', title: 'Notify ERP' },
      {
        id: 'each_line',
        type: 'for_each',
        title: 'Each line item',
        items: { $expr: 'trigger.line_items' },
        body: {
          nodes: [{ id: 'tag_sku', type: 'connect_tool', tool: 'shopify_add_order_tag', title: 'Tag line SKU' }],
          edges: [],
        },
      },
      { id: 'summarize_llm', type: 'llm', provider: 'openai', model: 'gpt-4o-mini', instructions: 'Summarize order', sideEffects: 'none', title: 'Summarize order' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch_order' },
      { from: 'fetch_order', port: 'out', to: 'check_total' },
      { from: 'check_total', port: 'true', to: 'notify_http' },
      { from: 'notify_http', port: 'out', to: 'each_line' },
      { from: 'each_line', port: 'done', to: 'summarize_llm' },
    ],
    pinData: {
      start: {
        id: 'ord_777',
        order_number: 1099,
        total_price: '620.00',
        customer: { email: 'buyer@shop.test', id: 'cust_55' },
        line_items: [{ sku: 'SKU-42', quantity: 2 }],
      },
      fetch_order: {
        order: { id: 'ord_777', total_price: '620.00', fulfillment_status: 'unfulfilled' },
      },
    },
  };
}

function makeWorkspaceDataSource(flow: StudioFlow): StudioDataSource {
  return {
    listFlowSummaries: async () => [{ slug: flow.slug, title: flow.title, status: 'active' }],
    listFlows: async () => [flow],
    getFlow: async () => flow,
    saveDraft: async next => next,
    publishFlow: async () => undefined,
    listRuns: async () => [],
    getRun: async () => {
      throw new Error('none');
    },
    getRunSteps: async () => [],
    replayRun: async () => ({}),
    simulateFlow: async () => ({ id: 'run_1', flowSlug: flow.slug, status: 'succeeded', dryRun: true, steps: [] }),
    listExtensions: async () => [],
  };
}

describe('ExpressionInput keyboard autocomplete', () => {
  it('opens on {{ in template mode, cycles with ArrowDown, inserts with Enter, and keeps parent open on Escape', async () => {
    const flow = demoShopifyFlow();
    const suggestions = collectExpressionSuggestions(flow, 'notify_http');
    const parentEscape = vi.fn();

    function Harness() {
      const [val, setVal] = useState('Order ');
      return (
        <div onKeyDown={event => { if (event.key === 'Escape') parentEscape(); }}>
          <ExpressionInput
            ariaLabel="Message template"
            mode="template"
            value={val}
            suggestions={suggestions}
            onChange={setVal}
          />
        </div>
      );
    }

    const host = await mountNode(<Harness />);
    const input = host.querySelector<HTMLInputElement>('[role="combobox"][aria-label="Message template"]')!;
    expect(input.getAttribute('aria-expanded')).toBe('false');

    await setControlValue(input, 'Order {{ trigger.cust');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const listbox = host.querySelector('[role="listbox"]');
    expect(listbox).not.toBeNull();
    const firstActiveId = input.getAttribute('aria-activedescendant');
    expect(firstActiveId).toBeTruthy();

    await pressKey(input, 'Escape');
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);

    await setControlValue(input, 'Order {{ trigger.customer.');
    const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.length).toBeGreaterThanOrEqual(2);
    const secondPath = options[1]!.querySelector('.studio-expr-option-path')!.textContent!;

    await pressKey(input, 'ArrowDown');
    expect(options[1]!.getAttribute('aria-selected')).toBe('true');

    await pressKey(input, 'Enter');
    expect(input.value).toBe(`Order {{ ${secondPath} }}`);
    expect(host.querySelector('[role="listbox"]')).toBeNull();
  });

  it('opens on Ctrl+Space and trigger. in expr mode and inserts via Tab', async () => {
    const flow = demoShopifyFlow();
    const suggestions = collectExpressionSuggestions(flow, 'check_total');

    function Harness() {
      const [val, setVal] = useState('');
      return (
        <ExpressionInput
          ariaLabel="Branch formula"
          mode="expr"
          value={val}
          suggestions={suggestions}
          onChange={setVal}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const input = host.querySelector<HTMLInputElement>('[aria-label="Branch formula"]')!;

    await pressKey(input, ' ', { ctrlKey: true, code: 'Space' });
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();

    await setControlValue(input, 'steps.fetch_order.output.order.fulfill');
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();
    await pressKey(input, 'Tab');
    expect(input.value).toBe('steps.fetch_order.output.order.fulfillment_status');
  });
});

describe('NodeInspector and CodeNodeEditor wiring', () => {
  it('wires ExpressionInput into HTTP URL/body, branch expression, connect_tool string args, and LLM instructions', async () => {
    const flow = demoShopifyFlow();
    const palette = buildNodePalette([], []);
    const dataSource = createStandaloneDataSource();

    const mountInspectorFor = async (initialNode: StudioNode) => {
      let current = initialNode;
      function Harness() {
        const [node, setNode] = useState(initialNode);
        return (
          <NodeInspector
            node={node}
            flow={flow}
            dataSource={dataSource}
            manifests={[]}
            runSteps={[]}
            commitFlow={vi.fn()}
            isTrigger={false}
            palette={palette}
            pickers={[]}
            findings={[]}
            disabled={false}
            onChange={next => {
              current = next;
              setNode(next);
            }}
          />
        );
      }
      const host = await mountNode(<Harness />);
      return { host, getCurrent: () => current };
    };

    const http = await mountInspectorFor(flow.nodes[2]!);
    const urlInput = http.host.querySelector<HTMLInputElement>('[data-expression-input="http-url"]')!;
    await setControlValue(urlInput, 'https://api.example.com/orders/{{ trigger.order_num');
    expect(http.host.querySelector('[role="listbox"]')).not.toBeNull();
    await pressKey(urlInput, 'Enter');
    expect(http.getCurrent().url).toBe('https://api.example.com/orders/{{ trigger.order_number }}');

    const bodyInput = http.host.querySelector<HTMLTextAreaElement>('[data-expression-input="http-body"]')!;
    await setControlValue(bodyInput, '{"email":"{{ trigger.customer.em"}', 32);
    await pressKey(bodyInput, 'Enter');
    expect(http.getCurrent().body).toBe('{"email":"{{ trigger.customer.email }}"}');

    const branch = await mountInspectorFor(flow.nodes[1]!);
    const condInput = branch.host.querySelector<HTMLInputElement>('[data-expression-input="branch-condition"]')!;
    await setControlValue(condInput, 'steps.fetch_order.output.order.total_p');
    await pressKey(condInput, 'Enter');
    expect(branch.getCurrent().condition).toEqual({ $expr: 'steps.fetch_order.output.order.total_price' });

    const llm = await mountInspectorFor(flow.nodes[4]!);
    const llmInstr = llm.host.querySelector<HTMLTextAreaElement>('[data-expression-input="llm-instructions"]')!;
    await setControlValue(llmInstr, 'Review order {{ trigger.order_num');
    await pressKey(llmInstr, 'Enter');
    expect(llm.getCurrent().instructions).toBe('Review order {{ trigger.order_number }}');

    const connectNode: StudioNode = {
      id: 'tag_order',
      type: 'connect_tool',
      tool: 'shopify_add_order_tag',
      args: { tag: '' },
    };
    const connect = await mountInspectorFor(connectNode);
    const tagInput = connect.host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-tag"]')!;
    await setControlValue(tagInput, 'vip-{{ trigger.customer.em');
    await pressKey(tagInput, 'Enter');
    expect((connect.getCurrent().args as Record<string, unknown>).tag).toBe('vip-{{ trigger.customer.email }}');
  });

  it('inserts context-path quick-insert chips cleanly in CodeNodeEditor', async () => {
    const flow = demoShopifyFlow();
    const suggestions = collectExpressionSuggestions(flow, 'notify_http');
    let latest = 'export default function run(input) {\n  return ';

    function Harness() {
      const [code, setCode] = useState(latest);
      return (
        <CodeNodeEditor
          value={code}
          language="javascript"
          previewInput={{ id: 'ord_777', order_number: 1099 }}
          contextSuggestions={suggestions}
          inputExpr="trigger"
          onChange={next => {
            latest = next;
            setCode(next);
          }}
          onLanguageChange={vi.fn()}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const textarea = host.querySelector<HTMLTextAreaElement>('.w5c-code-input')!;
    await act(async () => {
      textarea.focus();
      textarea.setSelectionRange(latest.length, latest.length);
    });

    const chip = Array.from(host.querySelectorAll<HTMLButtonElement>('.studio-code-chip')).find(
      button => button.textContent?.includes('input.order_number'),
    );
    expect(chip).toBeDefined();

    await act(async () => {
      chip!.click();
    });
    expect(latest).toBe('export default function run(input) {\n  return input.order_number');
  });
});

describe('FlowsStudioWorkspace instant canvas Jump to step (/)', () => {
  it('opens on /, ignores / inside editable inputs, filters nested for_each steps, selects on Enter, and preserves Cmd+K', async () => {
    const flow = demoShopifyFlow();
    const host = await mountNode(
      <FlowsStudioWorkspace
        initialFlow={flow}
        dataSource={makeWorkspaceDataSource(flow)}
        initialQuery={{ mode: 'edit' }}
      />,
    );

    await pressKey(document.body, '/');
    const jumpDialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Jump to step"]');
    expect(jumpDialog).not.toBeNull();

    const searchInput = jumpDialog!.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await setControlValue(searchInput, 'shopify_add_order_tag');
    const nestedOption = jumpDialog!.querySelector<HTMLButtonElement>('[role="option"]');
    expect(nestedOption?.textContent).toContain('Tag line SKU');
    expect(nestedOption?.textContent).toContain('in Each line item');

    await pressKey(searchInput, 'Escape');
    expect(host.querySelector('[role="dialog"][aria-label="Jump to step"]')).toBeNull();

    const triggerBtn = host.querySelector<HTMLButtonElement>('.studio-jump-trigger')!;
    await act(async () => {
      triggerBtn.click();
    });
    const reopenedInput = host.querySelector<HTMLInputElement>('[role="dialog"][aria-label="Jump to step"] input[role="combobox"]')!;
    await setControlValue(reopenedInput, 'notify_http');
    await pressKey(reopenedInput, 'ArrowDown');
    await pressKey(reopenedInput, 'Enter');

    expect(host.querySelector('[role="dialog"][aria-label="Jump to step"]')).toBeNull();
    const inspectorHeading = host.querySelector<HTMLElement>('.studio-inspector:not([hidden]) [data-panel-title]');
    expect(inspectorHeading?.textContent).toBe('Notify ERP');

    const stepNameInput = host.querySelector<HTMLInputElement>('.studio-inspector input.studio-input')!;
    await pressKey(stepNameInput, '/');
    expect(host.querySelector('[role="dialog"][aria-label="Jump to step"]')).toBeNull();

    const editableDiv = document.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');
    host.appendChild(editableDiv);
    await pressKey(editableDiv, '/');
    expect(host.querySelector('[role="dialog"][aria-label="Jump to step"]')).toBeNull();

    await pressKey(document.body, 'k', { metaKey: true });
    expect(host.querySelector('.studio-picker')).not.toBeNull();
  });
});
