import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_EXECUTION_LIMITS, AGENT_LOOP_EXECUTION_LIMITS } from '@archwayai/flows-config';
import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { DataAndCoreNodeFields } from '../../components/ExtendedNodeFields';
import type { StudioNode } from '../types';

const mounted: Array<{ root: Root; host: HTMLElement }> = [];

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
});

function makeConnectTools(count: number): PinnedConnectToolDescriptor[] {
  return Array.from({ length: count }, (_, idx) => ({
    name: `commerce_tool_${String(idx + 1).padStart(3, '0')}`,
    description: `Tool ${idx + 1}`,
    inputSchema: { type: 'object', properties: {} },
    schemaHash: `sha256:${String(idx + 1).padStart(64, '0')}`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }));
}

async function mountFields(
  initialNode: StudioNode,
  connectTools: PinnedConnectToolDescriptor[] = [],
  disabled = false,
) {
  let latest = initialNode;
  const onChange = vi.fn((next: StudioNode) => {
    latest = next;
    root.render(
      <DataAndCoreNodeFields
        node={latest}
        disabled={disabled}
        connectProfileSlug="store-primary"
        connectTools={connectTools}
        exprCtx={{
          expressionPaths: [],
          allowedIds: new Set(),
          previewContext: {},
          wasmKernel: null,
        }}
        onChange={onChange}
      />,
    );
  });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  mounted.push({ root, host });
  await act(async () => {
    root.render(
      <DataAndCoreNodeFields
        node={latest}
        disabled={disabled}
        connectProfileSlug="store-primary"
        connectTools={connectTools}
        exprCtx={{
          expressionPaths: [],
          allowedIds: new Set(),
          previewContext: {},
          wasmKernel: null,
        }}
        onChange={onChange}
      />,
    );
  });
  return { host, getNode: () => latest, onChange };
}

async function setInputNumber(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function setInputText(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('AgentNodeFields execution limits, full tool catalog, and governed LLM guard', () => {
  it('enforces canonical agent maxSteps (1..25) and timeoutMs (100..300000) limits', async () => {
    const { host, getNode } = await mountFields({
      id: 'agent_1',
      type: 'agent',
      instructions: 'Inspect order',
      allowedTools: ['shopify_get_order'],
      maxSteps: 6,
      timeoutMs: 30000,
    });

    const maxStepsInput = host.querySelector<HTMLInputElement>('input[aria-label="Max steps"]');
    const timeoutInput = host.querySelector<HTMLInputElement>('input[aria-label="Agent timeout in milliseconds"]');
    expect(maxStepsInput).not.toBeNull();
    expect(timeoutInput).not.toBeNull();

    expect(maxStepsInput!.min).toBe(String(AGENT_EXECUTION_LIMITS.minSteps));
    expect(maxStepsInput!.max).toBe(String(AGENT_EXECUTION_LIMITS.maxSteps));
    expect(timeoutInput!.min).toBe(String(AGENT_EXECUTION_LIMITS.minTimeoutMs));
    expect(timeoutInput!.max).toBe(String(AGENT_EXECUTION_LIMITS.maxTimeoutMs));

    await setInputNumber(maxStepsInput!, '26');
    expect(getNode().maxSteps).toBe(6);

    await setInputNumber(maxStepsInput!, '25');
    expect(getNode().maxSteps).toBe(25);

    await setInputNumber(timeoutInput!, '99');
    expect(getNode().timeoutMs).toBe(30000);

    await setInputNumber(timeoutInput!, '100');
    expect(getNode().timeoutMs).toBe(100);
  });

  it('enforces canonical agent_loop timeoutMs (1000..300000), maxTurns (1..25), and maxTokens (512..200000)', async () => {
    const { host, getNode } = await mountFields({
      id: 'loop_1',
      type: 'agent_loop',
      instructions: 'Inspect order',
      allowedTools: ['shopify_get_order'],
      maxTurns: 4,
      maxTokens: 4096,
      timeoutMs: 30000,
    });

    const maxTurnsInput = host.querySelector<HTMLInputElement>('input[aria-label="Max turns"]');
    const maxTokensInput = host.querySelector<HTMLInputElement>('input[aria-label="Max tokens"]');
    const timeoutInput = host.querySelector<HTMLInputElement>('input[aria-label="Agent timeout in milliseconds"]');

    expect(maxTurnsInput!.min).toBe(String(AGENT_LOOP_EXECUTION_LIMITS.minTurns));
    expect(maxTurnsInput!.max).toBe(String(AGENT_LOOP_EXECUTION_LIMITS.maxTurns));
    expect(maxTokensInput!.min).toBe(String(AGENT_LOOP_EXECUTION_LIMITS.minTokens));
    expect(maxTokensInput!.max).toBe(String(AGENT_LOOP_EXECUTION_LIMITS.maxTokens));
    expect(timeoutInput!.min).toBe(String(AGENT_LOOP_EXECUTION_LIMITS.minTimeoutMs));
    expect(timeoutInput!.max).toBe(String(AGENT_LOOP_EXECUTION_LIMITS.maxTimeoutMs));

    await setInputNumber(timeoutInput!, '500');
    expect(getNode().timeoutMs).toBe(30000);

    await setInputNumber(timeoutInput!, '1000');
    expect(getNode().timeoutMs).toBe(1000);
  });

  it('exposes all 88+ discovered tools without 80-tool truncation and supports filtering', async () => {
    const tools = makeConnectTools(92);
    const { host, getNode } = await mountFields(
      {
        id: 'agent_catalog',
        type: 'agent',
        instructions: 'Inspect order',
        allowedTools: [],
        maxSteps: 4,
        timeoutMs: 5000,
      },
      tools,
    );

    const combobox = host.querySelector<HTMLButtonElement>('[aria-label="Add discovered tool"]');
    expect(combobox).not.toBeNull();
    await act(async () => {
      combobox!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const optionTexts = Array.from(document.querySelectorAll('[role="option"]')).map(option => option.textContent ?? '');
    // 1 placeholder + all 92 tools (previously truncated at 80)
    expect(optionTexts.length).toBe(93);
    expect(optionTexts).toContain('commerce_tool_081');
    expect(optionTexts).toContain('commerce_tool_088');
    expect(optionTexts).toContain('commerce_tool_092');

    // Close menu, filter to tool 092, reopen, and select it
    await act(async () => {
      combobox!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    const filterInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter discovered tools"]');
    expect(filterInput).not.toBeNull();
    await setInputText(filterInput!, '092');
    await act(async () => {
      combobox!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const filteredOptions = Array.from(document.querySelectorAll('[role="option"]'));
    const filteredTexts = filteredOptions.map(option => option.textContent ?? '');
    expect(filteredTexts).toContain('commerce_tool_092');
    expect(filteredTexts).not.toContain('commerce_tool_001');
    const targetOption = filteredOptions.find(option => option.textContent === 'commerce_tool_092');
    expect(targetOption).toBeDefined();
    await act(async () => {
      targetOption!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(getNode().allowedTools).toEqual(['commerce_tool_092']);
  });

  it('disables direct native LLM checkbox on governed agent and warranted agent_loop nodes', async () => {
    const governedAgent = await mountFields({
      id: 'gov_agent',
      type: 'agent',
      instructions: 'Capture approved payment',
      allowedTools: ['shopify_capture_payment'],
      allowGovernedWrites: true,
      warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
      sideEffects: 'non_idempotent',
      maxSteps: 4,
      timeoutMs: 30000,
    });
    const agentCheckbox = governedAgent.host.querySelector<HTMLButtonElement>('[role="checkbox"]');
    expect(agentCheckbox).not.toBeNull();
    expect(agentCheckbox!.disabled || agentCheckbox!.getAttribute('aria-disabled') === 'true').toBe(true);
    await act(async () => {
      agentCheckbox!.click();
    });
    expect(governedAgent.getNode().llm).toBeUndefined();
    expect(governedAgent.host.textContent).toContain('governed agent worker');

    const warrantedLoop = await mountFields({
      id: 'gov_loop',
      type: 'agent_loop',
      instructions: 'Capture approved payment',
      allowedTools: ['shopify_capture_payment'],
      mutationPolicy: 'warrant_required',
      sideEffects: 'non_idempotent',
      warrants: {
        shopify_capture_payment: {
          warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
          schemaHash: `sha256:${'a'.repeat(64)}`,
        },
      },
      maxTurns: 4,
      maxTokens: 2048,
      timeoutMs: 30000,
    });
    const loopCheckbox = warrantedLoop.host.querySelector<HTMLButtonElement>('[role="checkbox"]');
    expect(loopCheckbox).not.toBeNull();
    expect(loopCheckbox!.disabled || loopCheckbox!.getAttribute('aria-disabled') === 'true').toBe(true);
    await act(async () => {
      loopCheckbox!.click();
    });
    expect(warrantedLoop.getNode().llm).toBeUndefined();
    expect(warrantedLoop.host.textContent).toContain('governed agent worker');
  });

  it('shows inline warning and clear action when an opened governed draft already has direct llm config', async () => {
    const { host, getNode } = await mountFields({
      id: 'gov_agent_with_llm',
      type: 'agent',
      instructions: 'Capture approved payment',
      allowedTools: ['shopify_capture_payment'],
      allowGovernedWrites: true,
      warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
      sideEffects: 'non_idempotent',
      maxSteps: 4,
      timeoutMs: 30000,
      llm: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        credentialRef: 'connect:store-primary/anthropic_api_key',
      },
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('Direct native LLM dispatch cannot be combined');

    const clearBtn = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Remove direct LLM configuration'),
    );
    expect(clearBtn).toBeDefined();
    await act(async () => {
      clearBtn!.click();
    });
    expect(getNode().llm).toBeUndefined();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
