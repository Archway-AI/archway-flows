import { evaluateKernelExpr, simulateFlowDryRun, validateFlowDefinition, type FlowDefinition } from '@archwayai/flows-config';
import { exportTop25ConnectTools } from '@archwayai/flows-extensions';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeNodeEditor } from '../../components/CodeNodeEditor';
import { ExpressionInput, TemplateExpressionField } from '../../components/ExpressionInput';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { NodeInspector } from '../../components/NodeInspector';
import { executeCodePreview, resolveCodePreviewInput, runCodePreview } from '../code-editor-utils';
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
        provider: 'shopify',
        eventType: 'orders/paid',
        deliveryId: 'del_777',
        shopDomain: 'demo-shop.myshopify.com',
        verified: true,
        receivedAt: '2026-12-30T00:00:00.000Z',
        payload: {
          id: 'ord_777',
          order_number: 1099,
          total_price: '620.00',
          customer: { email: 'buyer@shop.test', id: 'cust_55' },
          line_items: [{ sku: 'SKU-42', quantity: 2 }],
        },
      },
      fetch_order: {
        order_id: 'ord_777',
        order_number: '#1099',
        total_price: '620.00',
        fulfillment_status: 'unfulfilled',
        email: 'buyer@shop.test',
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

    await setControlValue(input, 'Order {{ trigger.payload.customer.');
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

    await setControlValue(input, 'steps.fetch_order.output.fulfill');
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();
    await pressKey(input, 'Tab');
    expect(input.value).toBe('steps.fetch_order.output.fulfillment_status');
  });

  it('P2-05: Ctrl+Space before an existing word inserts {{ ... }} without consuming the word and leaves text clean on Escape', async () => {
    const flow = demoShopifyFlow();
    const suggestions = collectExpressionSuggestions(flow, 'notify_http');

    function Harness() {
      const [val, setVal] = useState('Hello world');
      return (
        <ExpressionInput
          ariaLabel="Greeting template"
          mode="template"
          value={val}
          suggestions={suggestions}
          onChange={setVal}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const input = host.querySelector<HTMLInputElement>('[aria-label="Greeting template"]')!;

    await act(async () => {
      input.focus();
      input.setSelectionRange(6, 6);
    });
    await pressKey(input, ' ', { ctrlKey: true, code: 'Space' });
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();
    expect(input.value).toBe('Hello world');

    // Escape closes without leaving stray "{{ "
    await pressKey(input, 'Escape');
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(input.value).toBe('Hello world');

    // Re-open with Ctrl+Space right before "world" and accept first suggestion
    await act(async () => {
      input.focus();
      input.setSelectionRange(6, 6);
    });
    await pressKey(input, ' ', { ctrlKey: true, code: 'Space' });
    const firstPath = host.querySelector('.studio-expr-option-path')!.textContent!;
    await pressKey(input, 'Enter');
    expect(input.value).toBe(`Hello {{ ${firstPath} }}world`);
  });

  it('P2-06: ArrowDown and ArrowUp scroll the active autocomplete option into view with wraparound', async () => {
    const flow = demoShopifyFlow();
    const suggestions = collectExpressionSuggestions(flow, 'notify_http');
    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      function Harness() {
        const [val, setVal] = useState('');
        return (
          <ExpressionInput
            ariaLabel="Scroll test"
            mode="template"
            value={val}
            suggestions={suggestions}
            onChange={setVal}
          />
        );
      }

      const host = await mountNode(<Harness />);
      const input = host.querySelector<HTMLInputElement>('[aria-label="Scroll test"]')!;
      await setControlValue(input, '{{ ');
      const options = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="option"]'));
      expect(options.length).toBeGreaterThan(2);

      scrollIntoViewSpy.mockClear();
      await pressKey(input, 'ArrowDown');
      expect(options[1]!.getAttribute('aria-selected')).toBe('true');
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrollIntoViewSpy.mock.instances[0]).toBe(options[1]);

      // ArrowUp back to index 0, then ArrowUp wraps around to the last option
      scrollIntoViewSpy.mockClear();
      await pressKey(input, 'ArrowUp');
      expect(options[0]!.getAttribute('aria-selected')).toBe('true');
      await pressKey(input, 'ArrowUp');
      expect(options[options.length - 1]!.getAttribute('aria-selected')).toBe('true');
      expect(scrollIntoViewSpy.mock.instances[scrollIntoViewSpy.mock.instances.length - 1]).toBe(
        options[options.length - 1],
      );
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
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
    await setControlValue(urlInput, 'https://api.example.com/orders/{{ trigger.payload.order_num');
    // Mid-typing unclosed template surfaces inline hint and does NOT overwrite node with literal "{{ ..."
    expect(http.host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(http.getCurrent().url).toBe('https://api.example.com/notify');
    expect(http.host.querySelector('[role="listbox"]')).not.toBeNull();
    await pressKey(urlInput, 'Enter');
    expect(http.getCurrent().url).toEqual({
      $expr: 'concat("https://api.example.com/orders/", trigger.payload.order_number)',
    });
    expect(urlInput.value).toBe('https://api.example.com/orders/{{ trigger.payload.order_number }}');

    const bodyInput = http.host.querySelector<HTMLTextAreaElement>('[data-expression-input="http-body"]')!;
    await setControlValue(bodyInput, '{"email":"{{ trigger.payload.customer.em"}', 40);
    await pressKey(bodyInput, 'Enter');
    expect(http.getCurrent().body).toEqual({
      $expr: 'concat("{\\"email\\":\\"", trigger.payload.customer.email, "\\"}")',
    });
    expect(bodyInput.value).toBe('{"email":"{{ trigger.payload.customer.email }}"}');

    const branch = await mountInspectorFor(flow.nodes[1]!);
    const condInput = branch.host.querySelector<HTMLInputElement>('[data-expression-input="branch-condition"]')!;
    await setControlValue(condInput, 'steps.fetch_order.output.total_p');
    await pressKey(condInput, 'Enter');
    expect(branch.getCurrent().condition).toEqual({ $expr: 'steps.fetch_order.output.total_price' });

    const llm = await mountInspectorFor(flow.nodes[4]!);
    // Consolidated into ONE single instructions editor (no duplicate instructions textarea)
    expect(llm.host.querySelectorAll('[data-expression-input="llm-instructions"]')).toHaveLength(1);
    const llmInstr = llm.host.querySelector<HTMLTextAreaElement>('[data-expression-input="llm-instructions"]')!;
    await setControlValue(llmInstr, 'Review order {{ trigger.payload.order_num');
    await pressKey(llmInstr, 'Enter');
    expect(llm.getCurrent().instructions).toEqual({
      $expr: 'concat("Review order ", trigger.payload.order_number)',
    });

    const tagTool = exportTop25ConnectTools().find(tool => tool.name === 'shopify_add_order_tag')!;
    const connectNode: StudioNode = {
      id: 'tag_order',
      type: 'connect_tool',
      tool: 'shopify_add_order_tag',
      schemaHash: tagTool.schemaHash,
      sideEffects: 'idempotent',
      args: { order_id: '', tag: '' },
    };
    const connect = await mountInspectorFor(connectNode);
    const orderIdInput = connect.host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-order_id"]')!;
    await setControlValue(orderIdInput, '{{ trigger.payload.id }}');
    expect((connect.getCurrent().args as Record<string, unknown>).order_id).toEqual({ $expr: 'trigger.payload.id' });

    const tagInput = connect.host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-tag"]')!;
    await setControlValue(tagInput, 'vip-{{ trigger.payload.customer.em');
    await pressKey(tagInput, 'Enter');
    expect((connect.getCurrent().args as Record<string, unknown>).tag).toEqual({
      $expr: 'concat("vip-", trigger.payload.customer.email)',
    });

    // End-to-end execution proof: feed the DOM-authored nodes directly into validateFlowDefinition + simulateFlowDryRun
    const authoredFlow: FlowDefinition = {
      schema: 'archway.flows.definition.v1',
      slug: 'dom-authored-proof',
      title: 'DOM authored proof',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          ...(connect.getCurrent() as unknown as FlowDefinition['nodes'][number]),
          id: 'tag_order',
        },
        {
          ...(http.getCurrent() as unknown as FlowDefinition['nodes'][number]),
          id: 'notify_http',
          sideEffects: 'idempotent',
          idempotencyKey: { $expr: 'concat("notify:", trigger.payload.id)' },
        },
        {
          ...(llm.getCurrent() as unknown as FlowDefinition['nodes'][number]),
          id: 'summarize_llm',
          sideEffects: 'none',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'tag_order' },
        { from: 'tag_order', port: 'out', to: 'notify_http' },
        { from: 'notify_http', port: 'out', to: 'summarize_llm' },
      ],
    };

    const validation = validateFlowDefinition(authoredFlow, {
      strict: true,
      toolSchemas: new Map([
        [
          tagTool.name,
          {
            name: tagTool.name,
            schemaHash: tagTool.schemaHash,
            inputSchema: tagTool.inputSchema as Record<string, unknown>,
            outputSchema: tagTool.outputSchema as Record<string, unknown>,
            idempotent: true,
          },
        ],
      ]),
    });
    expect(validation.ok, JSON.stringify(validation.findings)).toBe(true);

    const sim = await simulateFlowDryRun(authoredFlow, {
      strictKernelExpr: true,
      triggerPayload: {
        provider: 'shopify',
        eventType: 'orders/paid',
        payload: {
          id: 'gid://shopify/Order/1001',
          order_number: 1099,
          customer: { email: 'ada@example.com' },
        },
      },
    });
    expect(sim.ok, JSON.stringify(sim)).toBe(true);
    expect(sim.finalStatus).toBe('succeeded');

    const tagArgs = (sim.steps.find(step => step.nodeId === 'tag_order')?.output as Record<string, unknown>)
      .args as Record<string, unknown>;
    expect(tagArgs).toEqual({
      order_id: 'gid://shopify/Order/1001',
      tag: 'vip-ada@example.com',
    });

    const httpArgs = (sim.steps.find(step => step.nodeId === 'notify_http')?.output as Record<string, unknown>)
      .args as Record<string, unknown>;
    expect(httpArgs.url).toBe('https://api.example.com/orders/1099');
    expect(httpArgs.body).toBe('{"email":"ada@example.com"}');

    const llmOut = sim.steps.find(step => step.nodeId === 'summarize_llm')?.output as Record<string, unknown>;
    expect(llmOut.instructions).toBe('Review order 1099');
    expect(JSON.stringify(sim.steps)).not.toContain('{{');
  });

  it('P1-06: preserves $expr instructions and system prompt when editing LLM model, provider, and budget', async () => {
    const flow = demoShopifyFlow();
    const palette = buildNodePalette([], []);
    const dataSource = createStandaloneDataSource();
    let latest: StudioNode = {
      id: 'summarize_llm',
      type: 'llm',
      provider: 'openai',
      model: 'gpt-4o-mini',
      system: { $expr: 'concat("Role: ", trigger.customer.email)' },
      instructions: 'Summarize order',
      sideEffects: 'none',
      title: 'Summarize order',
    };

    function Harness() {
      const [node, setNode] = useState(latest);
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
            latest = next;
            setNode(next);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const instrArea = host.querySelector<HTMLTextAreaElement>('[aria-label="LLM instructions"]')!;
    await setControlValue(instrArea, 'Review order {{ trigger.order_number }} for {{ trigger.customer.email }}');
    const expectedExpr = {
      $expr: 'concat("Review order ", trigger.order_number, " for ", trigger.customer.email)',
    };
    expect(latest.instructions).toEqual(expectedExpr);

    // Edit model
    const modelInput = host.querySelector<HTMLInputElement>('[aria-label="LLM model"]')!;
    await setControlValue(modelInput, 'claude-sonnet-4-20250514');
    expect(latest.model).toBe('claude-sonnet-4-20250514');
    expect(latest.instructions).toEqual(expectedExpr);
    expect(latest.system).toEqual({ $expr: 'concat("Role: ", trigger.customer.email)' });

    // Edit max tokens, temperature, and budget (maxCostUsd)
    await setControlValue(host.querySelector<HTMLInputElement>('[aria-label="Max tokens"]')!, '2048');
    await setControlValue(host.querySelector<HTMLInputElement>('[aria-label="Temperature"]')!, '0.3');
    await setControlValue(host.querySelector<HTMLInputElement>('[aria-label="Max cost (USD)"]')!, '1.25');
    expect(latest.maxTokens).toBe(2048);
    expect(latest.temperature).toBe(0.3);
    expect(latest.maxCostUsd).toBe(1.25);
    expect(latest.instructions).toEqual(expectedExpr);
    expect(latest.system).toEqual({ $expr: 'concat("Role: ", trigger.customer.email)' });
  });

  it('P2-07 & P1-03 Literal mode: preserves expressions across $expr / Template / Literal mode switches on URL, body, instructions, and connector args', async () => {
    const flow = demoShopifyFlow();
    const palette = buildNodePalette([], []);
    const dataSource = createStandaloneDataSource();

    const mountNodeFor = async (initialNode: StudioNode) => {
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

    const clickMode = async (host: HTMLElement, groupLabel: string, buttonText: 'Template' | '$expr' | 'Literal') => {
      const group = host.querySelector(`[role="group"][aria-label="${groupLabel}"]`)!;
      const btn = Array.from(group.querySelectorAll<HTMLButtonElement>('button')).find(
        b => b.textContent?.trim() === buttonText,
      )!;
      await act(async () => {
        btn.click();
      });
    };

    // HTTP URL + Body starting from $expr
    const http = await mountNodeFor({
      id: 'notify_http',
      type: 'http_request',
      method: 'POST',
      url: { $expr: 'concat("https://api.example.com/orders/", trigger.order_number)' },
      body: { $expr: 'trigger.customer.email' },
      title: 'Notify ERP',
    });

    // URL: $expr -> Template -> Literal -> $expr never clears
    await clickMode(http.host, 'URL mode', 'Template');
    expect(http.host.querySelector<HTMLInputElement>('[data-expression-input="http-url"]')!.value).toBe(
      'https://api.example.com/orders/{{ trigger.order_number }}',
    );
    expect(http.getCurrent().url).toEqual({
      $expr: 'concat("https://api.example.com/orders/", trigger.order_number)',
    });
    await clickMode(http.host, 'URL mode', 'Literal');
    expect(http.getCurrent().url).toBe('https://api.example.com/orders/{{ trigger.order_number }}');
    await clickMode(http.host, 'URL mode', '$expr');
    expect(http.getCurrent().url).toEqual({
      $expr: 'concat("https://api.example.com/orders/", trigger.order_number)',
    });

    // Body: $expr -> Template -> $expr never clears
    await clickMode(http.host, 'Request body template mode', 'Template');
    expect(http.host.querySelector<HTMLTextAreaElement>('[data-expression-input="http-body"]')!.value).toBe(
      '{{ trigger.customer.email }}',
    );
    expect(http.getCurrent().body).toEqual({ $expr: 'trigger.customer.email' });
    await clickMode(http.host, 'Request body template mode', '$expr');
    expect(http.getCurrent().body).toEqual({ $expr: 'trigger.customer.email' });

    // Connect tool arg: $expr -> Template -> Literal -> $expr, plus intentional literal "{{ raw }}"
    const connect = await mountNodeFor({
      id: 'tag_order',
      type: 'connect_tool',
      tool: 'shopify_add_order_tag',
      args: { tag: { $expr: 'concat("vip-", trigger.customer.email)' } },
    });
    await clickMode(connect.host, 'Tag mode', 'Template');
    expect(connect.host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-tag"]')!.value).toBe(
      'vip-{{ trigger.customer.email }}',
    );
    expect((connect.getCurrent().args as Record<string, unknown>).tag).toEqual({
      $expr: 'concat("vip-", trigger.customer.email)',
    });
    await clickMode(connect.host, 'Tag mode', 'Literal');
    const tagInput = connect.host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-tag"]')!;
    await setControlValue(tagInput, 'literal {{ keep-me }}');
    expect(connect.host.querySelector('[role="listbox"]')).toBeNull();
    expect((connect.getCurrent().args as Record<string, unknown>).tag).toBe('literal {{ keep-me }}');

    // Switching from Template mode with an uncompilable draft to Literal preserves and commits the draft verbatim
    const draftConnect = await mountNodeFor({
      id: 'tag_order_draft',
      type: 'connect_tool',
      tool: 'shopify_add_order_tag',
      args: { tag: '' },
    });
    const draftInput = draftConnect.host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-tag"]')!;
    await setControlValue(draftInput, 'raw {{ literal-text }}');
    expect(draftConnect.host.querySelector('[data-template-error="true"]')).not.toBeNull();
    await clickMode(draftConnect.host, 'Tag mode', 'Literal');
    expect((draftConnect.getCurrent().args as Record<string, unknown>).tag).toBe('raw {{ literal-text }}');

    // LLM instructions: $expr -> Template -> $expr never clears
    const llm = await mountNodeFor({
      id: 'summarize_llm',
      type: 'llm',
      provider: 'openai',
      model: 'gpt-4o-mini',
      instructions: { $expr: 'concat("Summarize ", trigger.order_number)' },
      sideEffects: 'none',
    });
    await clickMode(llm.host, 'Instructions mode', 'Template');
    expect(llm.host.querySelector<HTMLTextAreaElement>('[data-expression-input="llm-instructions"]')!.value).toBe(
      'Summarize {{ trigger.order_number }}',
    );
    expect(llm.getCurrent().instructions).toEqual({
      $expr: 'concat("Summarize ", trigger.order_number)',
    });
    await clickMode(llm.host, 'Instructions mode', '$expr');
    expect(llm.getCurrent().instructions).toEqual({
      $expr: 'concat("Summarize ", trigger.order_number)',
    });
  });

  it('inserts only valid input.* quick-insert chips in CodeNodeEditor and rebinds cleanly to upstream steps', async () => {
    const flow = demoShopifyFlow();
    const suggestions = collectExpressionSuggestions(flow, 'notify_http');
    let latest = 'export default function run(input) {\n  return ';
    let boundExpr = 'trigger';

    function Harness() {
      const [code, setCode] = useState(latest);
      const [inputExpr, setInputExpr] = useState(boundExpr);
      const preview =
        inputExpr === 'steps.fetch_order.output'
          ? { order_id: 'ord_777', total_price: '620.00' }
          : { id: 'ord_777', order_number: 1099 };
      return (
        <CodeNodeEditor
          value={code}
          language="javascript"
          previewInput={preview}
          contextSuggestions={suggestions}
          inputExpr={inputExpr}
          onBindInputExpr={next => {
            boundExpr = next;
            setInputExpr(next);
          }}
          onChange={next => {
            latest = next;
            setCode(next);
          }}
          onLanguageChange={vi.fn()}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const initialChips = Array.from(host.querySelectorAll<HTMLButtonElement>('.studio-code-chip'));
    expect(initialChips.length).toBeGreaterThan(0);
    // ZERO undefined steps.*/trigger.*/vars.*/loop.* global identifiers
    for (const button of initialChips) {
      const label = button.querySelector('span')!.textContent!;
      expect(label).toMatch(/^input($|\.|\[)/);
    }

    const textarea = host.querySelector<HTMLTextAreaElement>('.w5c-code-input')!;
    await act(async () => {
      textarea.focus();
      textarea.setSelectionRange(latest.length, latest.length);
    });

    const chip = initialChips.find(button => button.textContent?.includes('input.order_number'));
    expect(chip).toBeDefined();

    await act(async () => {
      chip!.click();
    });
    expect(latest).toBe('export default function run(input) {\n  return input.order_number');

    // Rebind code input to upstream fetch_order step -> chips update to input.order_id / input.total_price
    const bindSelect = host.querySelector<HTMLSelectElement>('[aria-label="Bind code input"]')!;
    expect(bindSelect).not.toBeNull();
    await act(async () => {
      bindSelect.value = 'steps.fetch_order.output';
      bindSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(boundExpr).toBe('steps.fetch_order.output');
    const reboundLabels = Array.from(host.querySelectorAll<HTMLButtonElement>('.studio-code-chip')).map(
      btn => btn.querySelector('span')!.textContent!,
    );
    expect(reboundLabels).toContain('input.total_price');
    expect(reboundLabels.every(label => /^input($|\.|\[)/.test(label))).toBe(true);

    // Execute generated expression inside runCodePreview
    const previewRun = await runCodePreview(
      'export default function run(input) {\n  return input.total_price;\n}',
      'javascript',
      { order_id: 'ord_777', total_price: '620.00' },
      { runner: async req => executeCodePreview(req) },
    );
    expect(previewRun.stage).toBe('run');
    expect(previewRun.ok).toBe(true);
    if (previewRun.stage === 'run') {
      expect(previewRun.returnJson).toBe('"620.00"');
    }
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

  it('P2-06: scrolls the active Jump-to-step option into view on ArrowDown and ArrowUp wraparound', async () => {
    const flow = demoShopifyFlow();
    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      const host = await mountNode(
        <FlowsStudioWorkspace
          initialFlow={flow}
          dataSource={makeWorkspaceDataSource(flow)}
          initialQuery={{ mode: 'edit' }}
        />,
      );

      await pressKey(document.body, '/');
      const dialog = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Jump to step"]')!;
      const searchInput = dialog.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      const options = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="option"]'));
      expect(options.length).toBeGreaterThan(2);

      scrollIntoViewSpy.mockClear();
      await pressKey(searchInput, 'ArrowDown');
      expect(options[1]!.getAttribute('aria-selected')).toBe('true');
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' });
      expect(scrollIntoViewSpy.mock.instances[0]).toBe(options[1]);

      // ArrowUp to index 0, then ArrowUp wraps to the last option
      scrollIntoViewSpy.mockClear();
      await pressKey(searchInput, 'ArrowUp');
      expect(options[0]!.getAttribute('aria-selected')).toBe('true');
      await pressKey(searchInput, 'ArrowUp');
      expect(options[options.length - 1]!.getAttribute('aria-selected')).toBe('true');
      expect(scrollIntoViewSpy.mock.instances[scrollIntoViewSpy.mock.instances.length - 1]).toBe(
        options[options.length - 1],
      );
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});

describe('Astra v20 Studio authoring, preview, envelope, and round-trip parity (DOM)', () => {
  it('V20-P1-07: imported Code node with omitted input previews null with inline banner, fails return input.id like worker, and succeeds after Bind code input -> trigger', async () => {
    const baseFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v20-p1-07-omitted-input',
      title: 'Imported Code node',
      trigger: { id: 'start', type: 'manual', title: 'Order trigger' },
      nodes: [
        {
          id: 'code_step',
          type: 'code',
          title: 'Read order ID',
          language: 'javascript',
          code: 'export default function run(input) {\n  return input.id;\n}',
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'code_step' }],
      pinData: {
        start: { id: 'ord_777', amount: 42 },
      },
    };
    const palette = buildNodePalette([], []);
    const dataSource = createStandaloneDataSource();
    let currentFlow = baseFlow;

    function Harness() {
      const [flowState, setFlowState] = useState(baseFlow);
      const codeNode = flowState.nodes[0]!;
      return (
        <NodeInspector
          node={codeNode}
          flow={flowState}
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
            const updated: StudioFlow = { ...flowState, nodes: [next] };
            currentFlow = updated;
            setFlowState(updated);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const omittedBanner = host.querySelector('[data-code-input-banner="omitted"]');
    expect(omittedBanner).not.toBeNull();
    expect(omittedBanner?.textContent).toContain('runtime input is null');

    const initialPreview = resolveCodePreviewInput(currentFlow, 'code_step');
    expect(initialPreview).toEqual({ kind: 'omitted', value: null });
    const failedRun = await runCodePreview(
      String(currentFlow.nodes[0]!.code),
      'javascript',
      initialPreview.value,
      { runner: async req => executeCodePreview(req) },
    );
    expect(failedRun.stage).toBe('run');
    expect(failedRun.ok).toBe(false);
    if (failedRun.stage === 'run') {
      expect(failedRun.error).toMatch(/TypeError/i);
    }

    // Bind code input -> trigger persists explicit { $expr: 'trigger' } even when trigger is the only upstream source
    const bindSelect = host.querySelector<HTMLSelectElement>('[aria-label="Bind code input"]')!;
    expect(bindSelect).not.toBeNull();
    expect(bindSelect.value).toBe('');
    await act(async () => {
      bindSelect.value = 'trigger';
      bindSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(currentFlow.nodes[0]!.input).toEqual({ $expr: 'trigger' });
    expect(host.querySelector('[data-code-input-banner="omitted"]')).toBeNull();

    const boundPreview = resolveCodePreviewInput(currentFlow, 'code_step');
    expect(boundPreview).toEqual({
      kind: 'bound_pinned',
      expr: 'trigger',
      value: { id: 'ord_777', amount: 42 },
    });
    const okRun = await runCodePreview(
      String(currentFlow.nodes[0]!.code),
      'javascript',
      boundPreview.value,
      { runner: async req => executeCodePreview(req) },
    );
    expect(okRun.stage).toBe('run');
    expect(okRun.ok).toBe(true);
    if (okRun.stage === 'run') {
      expect(okRun.returnJson).toBe('"ord_777"');
    }
  });

  it('V20-P1-08: Shopify orders/paid webhook ExpressionInput suggests trigger.payload.* (never trigger.customer.email) and executes in strict dry run', async () => {
    const tagTool = exportTop25ConnectTools().find(tool => tool.name === 'shopify_add_order_tag')!;
    const productionEnvelope = {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_4821',
      shopDomain: 'demo-shop.myshopify.com',
      verified: true,
      receivedAt: '2026-12-30T10:00:00.000Z',
      payload: {
        id: '5678904821',
        name: '#4821',
        order_number: 4821,
        total_price: '610.00',
        currency: 'USD',
        financial_status: 'paid',
        fulfillment_status: 'unfulfilled',
        email: 'buyer@shop.test',
        customer: { id: 'cust_55', email: 'buyer@shop.test' },
        line_items: [{ sku: 'SKU-42', quantity: 2 }],
        tags: 'vip',
        created_at: '2026-12-30T09:59:59Z',
      },
    };
    const webhookFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v20-p1-08-shopify-webhook',
      title: 'Shopify webhook DOM authoring',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'on_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
        title: 'Order paid',
      },
      nodes: [
        {
          id: 'tag_order',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: tagTool.schemaHash,
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'trigger.payload.id' }, tag: '' },
        },
      ],
      edges: [{ from: 'on_order_paid', port: 'out', to: 'tag_order' }],
      pinData: { on_order_paid: productionEnvelope },
    };

    const palette = buildNodePalette([], []);
    const dataSource = createStandaloneDataSource();
    let latestNode = webhookFlow.nodes[0]!;

    function Harness() {
      const [node, setNode] = useState(latestNode);
      return (
        <NodeInspector
          node={node}
          flow={webhookFlow}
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
            latestNode = next;
            setNode(next);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const tagInput = host.querySelector<HTMLInputElement>('[data-expression-input="connect-arg-tag"]')!;
    await setControlValue(tagInput, 'vip-{{ trigger.payload.customer.em');
    const optionPaths = Array.from(host.querySelectorAll('.studio-expr-option-path')).map(el => el.textContent);
    expect(optionPaths).toContain('trigger.payload.customer.email');
    expect(optionPaths).not.toContain('trigger.customer.email');

    await pressKey(tagInput, 'Enter');
    expect(tagInput.value).toBe('vip-{{ trigger.payload.customer.email }}');
    expect((latestNode.args as Record<string, unknown>).tag).toEqual({
      $expr: 'concat("vip-", trigger.payload.customer.email)',
    });

    const executable: FlowDefinition = {
      schema: 'archway.flows.definition.v1',
      slug: webhookFlow.slug,
      title: webhookFlow.title,
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'on_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [latestNode as unknown as FlowDefinition['nodes'][number]],
      edges: [{ from: 'on_order_paid', port: 'out', to: 'tag_order' }],
    };
    const sim = await simulateFlowDryRun(executable, {
      strictKernelExpr: true,
      triggerPayload: productionEnvelope,
    });
    expect(sim.ok, JSON.stringify(sim)).toBe(true);
    const args = (sim.steps.find(step => step.nodeId === 'tag_order')?.output as Record<string, unknown>)
      .args as Record<string, unknown>;
    expect(args).toEqual({
      order_id: '5678904821',
      tag: 'vip-buyer@shop.test',
    });
  });

  it('V20-P2-01: TemplateExpressionField keeps concat("", trigger.id) string coercion intact across mode switches', async () => {
    let stored: string | { readonly $expr: string } | undefined = { $expr: 'concat("", trigger.id)' };

    function Harness() {
      const [val, setVal] = useState<string | { readonly $expr: string } | undefined>(stored);
      return (
        <TemplateExpressionField
          fieldKey="step-1-tag"
          label="Order tag"
          ariaLabel="Order tag"
          value={val}
          suggestions={[]}
          onChange={next => {
            stored = next;
            setVal(next);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const clickMode = async (label: 'Template' | '$expr' | 'Literal') => {
      const btn = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Order tag mode"] button')).find(
        b => b.textContent?.trim() === label,
      )!;
      await act(async () => {
        btn.click();
      });
    };

    await clickMode('Template');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(stored).toEqual({ $expr: 'concat("", trigger.id)' });

    // Even switching Template -> Literal -> Template preserves exact string "12" evaluation, NEVER number 12
    await clickMode('Literal');
    await clickMode('Template');
    expect(stored).toEqual({ $expr: 'concat("", trigger.id)' });
    const evaluated = evaluateKernelExpr((stored as { $expr: string }).$expr, { trigger: { id: 12 } });
    expect(evaluated).toBe('12');
    expect(typeof evaluated).toBe('string');
  });

  it('V20-P2-02: switching expr -> Literal (edit) -> expr -> Literal preserves intentional literal edit', async () => {
    let stored: string | { readonly $expr: string } | undefined = { $expr: 'trigger.oldUrl' };

    function Harness() {
      const [val, setVal] = useState<string | { readonly $expr: string } | undefined>(stored);
      return (
        <TemplateExpressionField
          fieldKey="http-1-url"
          label="URL"
          ariaLabel="URL"
          value={val}
          suggestions={[]}
          dataAttribute="v20-url"
          onChange={next => {
            stored = next;
            setVal(next);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const clickMode = async (label: 'Template' | '$expr' | 'Literal') => {
      const btn = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="URL mode"] button')).find(
        b => b.textContent?.trim() === label,
      )!;
      await act(async () => {
        btn.click();
      });
    };

    const getInput = () => host.querySelector<HTMLInputElement>('[data-expression-input="v20-url"]')!;
    expect(getInput().value).toBe('trigger.oldUrl');

    await clickMode('Literal');
    await setControlValue(getInput(), 'https://new.example/hook');
    expect(stored).toBe('https://new.example/hook');

    await clickMode('$expr');
    expect(stored).toEqual({ $expr: '"https://new.example/hook"' });

    await clickMode('Literal');
    expect(getInput().value).toBe('https://new.example/hook');
    expect(stored).toBe('https://new.example/hook');

    // Also verify editing $expr separately does not clobber the user's literal draft when switching back
    await clickMode('$expr');
    await setControlValue(getInput(), 'trigger.brandNewUrl');
    expect(stored).toEqual({ $expr: 'trigger.brandNewUrl' });

    await clickMode('Literal');
    expect(getInput().value).toBe('https://new.example/hook');
    expect(stored).toBe('https://new.example/hook');

    await clickMode('$expr');
    expect(getInput().value).toBe('trigger.brandNewUrl');
    expect(stored).toEqual({ $expr: 'trigger.brandNewUrl' });
  });

  it('V20-P2-03: Code node bound to unpinned upstream step displays unpinned banner and every clickable chip runs with zero TypeError, then evaluates real data once pinned', async () => {
    const baseFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v20-p2-03-unpinned-code',
      title: 'Unpinned upstream into Code',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'], title: 'Order paid' },
      nodes: [
        { id: 'fetch_order', type: 'connect_tool', tool: 'shopify_get_order', title: 'Fetch order details' },
        {
          id: 'transform_code',
          type: 'code',
          title: 'Transform order',
          language: 'javascript',
          input: { $expr: 'steps.fetch_order.output' },
          code: 'export default function run(input) {\n  return ',
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch_order' },
        { from: 'fetch_order', port: 'out', to: 'transform_code' },
      ],
    };
    const palette = buildNodePalette([], []);
    const dataSource = createStandaloneDataSource();
    let setExternalFlow: ((next: StudioFlow) => void) | null = null;
    let latestCode = String(baseFlow.nodes[1]!.code);

    function Harness() {
      const [flowState, setFlowState] = useState(baseFlow);
      setExternalFlow = setFlowState;
      const codeNode = flowState.nodes[1]!;
      return (
        <NodeInspector
          node={codeNode}
          flow={flowState}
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
            latestCode = String(next.code ?? '');
            setFlowState({ ...flowState, nodes: [flowState.nodes[0]!, next] });
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const unpinnedBanner = host.querySelector('[data-code-input-banner="unpinned"]');
    expect(unpinnedBanner).not.toBeNull();
    expect(unpinnedBanner?.textContent).toContain('Fetch order details');
    expect(unpinnedBanner?.textContent).toContain('null');

    const moreBtn = host.querySelector<HTMLButtonElement>('.studio-code-chip-more');
    if (moreBtn) {
      await act(async () => {
        moreBtn.click();
      });
    }

    const chips = Array.from(host.querySelectorAll<HTMLButtonElement>('.studio-code-chip'));
    expect(chips.length).toBeGreaterThan(1);
    const chipTexts = chips.map(btn => btn.querySelector('span')!.textContent!);
    expect(chipTexts).toContain('input?.order_id');
    expect(chipTexts).not.toContain('input.order_id');

    // Click and execute every generated chip against the actual unpinned preview input (null)
    const previewInput = resolveCodePreviewInput(baseFlow, 'transform_code').value;
    expect(previewInput).toBeNull();
    for (const chipText of chipTexts) {
      const exec = await runCodePreview(
        `export default function run(input) {\n  return ${chipText};\n}`,
        'javascript',
        previewInput,
        { runner: async req => executeCodePreview(req) },
      );
      expect(exec.stage, chipText).toBe('run');
      if (exec.stage === 'run') {
        expect(exec.error ?? '', chipText).not.toMatch(/TypeError/i);
      }
    }

    // Clicking the chip in DOM inserts the null-safe expression
    const orderIdChip = chips.find(btn => btn.querySelector('span')?.textContent === 'input?.order_id')!;
    const textarea = host.querySelector<HTMLTextAreaElement>('.w5c-code-input')!;
    await act(async () => {
      textarea.focus();
      textarea.setSelectionRange(latestCode.length, latestCode.length);
    });
    await act(async () => {
      orderIdChip.click();
    });
    expect(latestCode).toBe('export default function run(input) {\n  return input?.order_id');

    // Pinning a sample on fetch_order removes the unpinned banner and evaluates real order_id
    const pinnedFlow: StudioFlow = {
      ...baseFlow,
      nodes: [baseFlow.nodes[0]!, { ...baseFlow.nodes[1]!, code: `${latestCode};\n}` }],
      pinData: {
        fetch_order: { order_id: '5678904821', total_price: '420.00' },
      },
    };
    await act(async () => {
      setExternalFlow?.(pinnedFlow);
    });
    expect(host.querySelector('[data-code-input-banner="unpinned"]')).toBeNull();
    const pinnedPreview = resolveCodePreviewInput(pinnedFlow, 'transform_code');
    expect(pinnedPreview.kind).toBe('bound_pinned');
    const pinnedRun = await runCodePreview(
      String(pinnedFlow.nodes[1]!.code),
      'javascript',
      pinnedPreview.value,
      { runner: async req => executeCodePreview(req) },
    );
    expect(pinnedRun.stage).toBe('run');
    expect(pinnedRun.ok).toBe(true);
    if (pinnedRun.stage === 'run') {
      expect(pinnedRun.returnJson).toBe('"5678904821"');
    }
  });

  it('V21-P2-08: preserves invalid template draft across Template -> $expr -> Template switches and clears it on direct $expr edit or fieldKey change', async () => {
    let stored: string | { readonly $expr: string } | undefined = { $expr: 'trigger.payload.id' };
    let setExternalFieldKey: ((next: string) => void) | null = null;

    function Harness() {
      const [val, setVal] = useState<string | { readonly $expr: string } | undefined>(stored);
      const [fieldKey, setFieldKey] = useState('step-1-tag');
      setExternalFieldKey = setFieldKey;
      return (
        <TemplateExpressionField
          fieldKey={fieldKey}
          label="Order tag"
          ariaLabel="Order tag"
          value={val}
          suggestions={[]}
          dataAttribute="v21-template-draft"
          onChange={next => {
            stored = next;
            setVal(next);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const clickMode = async (label: 'Template' | '$expr' | 'Literal') => {
      const btn = Array.from(
        host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Order tag mode"] button'),
      ).find(b => b.textContent?.trim() === label)!;
      await act(async () => {
        btn.click();
      });
    };
    const getInput = () => host.querySelector<HTMLInputElement>('[data-expression-input="v21-template-draft"]')!;

    // Start in $expr with trigger.payload.id
    expect(getInput().value).toBe('trigger.payload.id');

    // Switch to Template and type an invalid/incomplete template
    await clickMode('Template');
    expect(getInput().value).toBe('{{ trigger.payload.id }}');
    await setControlValue(getInput(), 'vip-{{ trigger.');
    expect(getInput().value).toBe('vip-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(stored).toEqual({ $expr: 'trigger.payload.id' });

    // Switch to $expr (without editing $expr) -> stored $expr stays visible with no error
    await clickMode('$expr');
    expect(getInput().value).toBe('trigger.payload.id');
    expect(host.querySelector('[data-template-error="true"]')).toBeNull();
    expect(stored).toEqual({ $expr: 'trigger.payload.id' });

    // Switch back to Template -> invalid draft and error banner are restored intact
    await clickMode('Template');
    expect(getInput().value).toBe('vip-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(stored).toEqual({ $expr: 'trigger.payload.id' });

    // A second round-trip still preserves the uncompiled draft
    await clickMode('$expr');
    await clickMode('Template');
    expect(getInput().value).toBe('vip-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();

    // Direct edit in $expr clears the stale invalid template draft
    await clickMode('$expr');
    await setControlValue(getInput(), 'trigger.payload.name');
    expect(stored).toEqual({ $expr: 'trigger.payload.name' });
    await clickMode('Template');
    expect(getInput().value).toBe('{{ trigger.payload.name }}');
    expect(host.querySelector('[data-template-error="true"]')).toBeNull();

    // Changing fieldKey (selecting another node/field) clears any dirty template draft
    await setControlValue(getInput(), 'broken-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    await clickMode('$expr');
    await act(async () => {
      setExternalFieldKey?.('step-2-tag');
    });
    await clickMode('Template');
    expect(getInput().value).toBe('{{ trigger.payload.name }}');
    expect(host.querySelector('[data-template-error="true"]')).toBeNull();
  });

  it('V22-P2-08: preserves invalid template draft across stored $expr -> Template -> $expr -> Literal (no edit) -> Template and clears it only on active edit', async () => {
    let stored: string | { readonly $expr: string } | undefined = { $expr: 'trigger.payload.id' };

    function Harness() {
      const [val, setVal] = useState<string | { readonly $expr: string } | undefined>(stored);
      return (
        <TemplateExpressionField
          fieldKey="v22-step-tag"
          label="Order tag"
          ariaLabel="Order tag"
          value={val}
          suggestions={[]}
          dataAttribute="v22-3mode-draft"
          onChange={next => {
            stored = next;
            setVal(next);
          }}
        />
      );
    }

    const host = await mountNode(<Harness />);
    const clickMode = async (label: 'Template' | '$expr' | 'Literal') => {
      const btn = Array.from(
        host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Order tag mode"] button'),
      ).find(b => b.textContent?.trim() === label)!;
      await act(async () => {
        btn.click();
      });
    };
    const getInput = () => host.querySelector<HTMLInputElement>('[data-expression-input="v22-3mode-draft"]')!;

    // 1. Start from stored $expr
    expect(getInput().value).toBe('trigger.payload.id');

    // 2. Switch to Template and type invalid draft 'vip-{{ trigger.'
    await clickMode('Template');
    await setControlValue(getInput(), 'vip-{{ trigger.');
    expect(getInput().value).toBe('vip-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(stored).toEqual({ $expr: 'trigger.payload.id' });

    // 3. Switch to $expr (no edit)
    await clickMode('$expr');
    expect(getInput().value).toBe('trigger.payload.id');
    expect(host.querySelector('[data-template-error="true"]')).toBeNull();

    // 4. Switch to Literal (no edit)
    await clickMode('Literal');
    expect(getInput().value).toBe('{{ trigger.payload.id }}');
    expect(host.querySelector('[data-template-error="true"]')).toBeNull();

    // 5. Return to Template -> invalid draft and error MUST still be intact and stored $expr preserved
    await clickMode('Template');
    expect(getInput().value).toBe('vip-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(stored).toEqual({ $expr: 'trigger.payload.id' });

    // Another passive 3-mode cycle ($expr -> Literal -> Template) still preserves the invalid draft
    await clickMode('$expr');
    expect(getInput().value).toBe('trigger.payload.id');
    await clickMode('Literal');
    await clickMode('Template');
    expect(getInput().value).toBe('vip-{{ trigger.');
    expect(host.querySelector('[data-template-error="true"]')).not.toBeNull();
    expect(stored).toEqual({ $expr: 'trigger.payload.id' });

    // Actively editing in Literal clears the dirty template draft
    await clickMode('$expr');
    await clickMode('Literal');
    await setControlValue(getInput(), 'plain-vip-tag');
    expect(stored).toBe('plain-vip-tag');
    await clickMode('Template');
    expect(getInput().value).toBe('plain-vip-tag');
    expect(host.querySelector('[data-template-error="true"]')).toBeNull();
  });
});
