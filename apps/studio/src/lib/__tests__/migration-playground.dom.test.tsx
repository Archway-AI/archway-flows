import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationPlayground } from '../../components/MigrationPlayground';
import { evaluatePlaygroundWorkflow } from '../playground-engine';
import { getPlaygroundSample, type PlaygroundEvaluationResponse } from '../playground-samples';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

function installLivePlaygroundFetch() {
  const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Parameters<
      typeof evaluatePlaygroundWorkflow
    >[0];
    const outcome = await evaluatePlaygroundWorkflow(parsed);
    return new Response(JSON.stringify(outcome.body), {
      status: outcome.httpStatus,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
  vi.stubGlobal('fetch', fetchSpy);
  return fetchSpy;
}

async function mountPlayground(initialResult?: PlaygroundEvaluationResponse | null) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  await act(async () => {
    root.render(<MigrationPlayground initialResult={initialResult ?? null} />);
  });
  return host;
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('Expected clickable element');
  await act(async () => {
    (element as HTMLElement).click();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function findButtonByText(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll('button')].find(btn =>
    btn.textContent?.toLowerCase().includes(text.toLowerCase()),
  ) as HTMLButtonElement | undefined;
}

beforeEach(() => {
  installLivePlaygroundFetch();
});

afterEach(async () => {
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MigrationPlayground interactive UI', () => {
  it('switches across all sample workflows, renders Migration Assessment, visual graph roles, dry-run provenance trace, checklist, and export/CLI actions', async () => {
    const sample1 = getPlaygroundSample('shopify-vip-order-tag')!;
    const initial = await evaluatePlaygroundWorkflow({
      format: 'auto',
      source: sample1.source,
      triggerInputJson: sample1.triggerInputJson,
    });

    const host = await mountPlayground(initial.body);

    // 1. Initial SSR-hydrated Sample 1 assessment, honesty badges, and server-side disclosure (no "in your browser" claim)
    expect(host.textContent).toContain('Archway Flows · Migration Playground');
    expect(host.textContent).toContain('Migration complete');
    expect(host.textContent).toContain('0 external writes performed');
    expect(host.textContent).toContain('Simulated decision path: Unverified');
    expect(host.textContent).toContain('Live provider: Not verified');
    expect(host.textContent?.toLowerCase()).not.toContain('in your browser');
    expect(host.querySelector('[data-privacy-disclosure="true"]')?.textContent).toContain('/api/playground/evaluate');
    expect(host.querySelector('[data-privacy-disclosure="true"]')?.textContent).toContain('Cache-Control: no-store');

    // 2. Click Sample 2 (High-Value Hold + 60m Wait) -> auto-inserted post-wait refresh highlighted & helper steps reported separately
    const holdSampleBtn = findButtonByText(host, 'High-Value Hold + 60m Wait');
    expect(holdSampleBtn).toBeDefined();
    await click(holdSampleBtn);

    expect(host.textContent).toContain('Automatic post-wait refresh inserted');
    expect(host.textContent).toContain('Auto-inserted post-wait refresh');
    expect(host.textContent).toContain('Generated helper steps');
    expect(host.querySelector('[data-role="refresh"]')?.textContent).toBe('Refresh');
    expect(host.querySelector('[data-role="wait"]')?.textContent).toBe('Wait');
    expect(host.textContent).toContain('Goes to:');

    // 3. Click Sample 3 (Payment Capture Guard) -> durable manualReviewRequired activation blocker & authoritative 3 / 4 translated count
    const captureSampleBtn = findButtonByText(host, 'Payment Capture Guard');
    expect(captureSampleBtn).toBeDefined();
    await click(captureSampleBtn);

    expect(host.textContent).toContain('Activation blocked');
    expect(host.textContent).toContain('SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW');
    expect(host.textContent).toContain('Manual review required');
    expect(host.textContent).toContain('3 / 4');

    // 4. Click Sample 4 (n8n Order Paid + Code) -> public code execution disabled cleanly
    const n8nSampleBtn = findButtonByText(host, 'n8n Order Paid + Code');
    expect(n8nSampleBtn).toBeDefined();
    await click(n8nSampleBtn);

    expect(host.textContent).toContain('Order Paid -> Code Transform -> Slack + Klaviyo');
    expect(host.querySelector('[data-role="code"]')?.textContent).toBe('Code');
    expect(host.querySelector('[data-code-execution-disabled="true"]')?.textContent).toContain(
      'Custom JavaScript',
    );
    expect(host.textContent).toContain('Simulated decision path: Unverified');

    // Inspect Simulation Trace tab
    const traceTab = findButtonByText(host, 'Simulation Trace');
    expect(traceTab).toBeDefined();
    await click(traceTab);

    expect(host.textContent).toContain('Simulated');
    expect(host.textContent).toContain('Suppressed');
    expect(host.textContent).toContain('code_execution_disabled_in_public_playground');

    // Inspect Pre-Activation Checklist tab
    const checklistTab = findButtonByText(host, 'Pre-Activation Checklist');
    expect(checklistTab).toBeDefined();
    await click(checklistTab);

    expect(host.textContent).toContain('#ops-orders');
    expect(host.textContent).toContain('Klaviyo');
    expect(host.textContent).toContain('Slack');

    // Inspect Export & Run Locally tab and exercise Download (.flow.json + trigger.json) + Copy CLI actions
    const exportTab = findButtonByText(host, 'Export & Run Locally');
    expect(exportTab).toBeDefined();
    await click(exportTab);

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const copyCliBtn = findButtonByText(host, 'Copy CLI command');
    expect(copyCliBtn).toBeDefined();
    await click(copyCliBtn);
    expect(writeText).toHaveBeenCalledWith(
      expect.stringMatching(
        /^node packages\/cli\/dist\/index\.js test [a-z0-9-]+\.flow\.json --trigger \.\/trigger\.json --dry-run --strict$/,
      ),
    );

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:playground-test');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const downloadFlowBtn = findButtonByText(host, '.flow.json');
    expect(downloadFlowBtn).toBeDefined();
    await click(downloadFlowBtn);
    const downloadTriggerBtn = findButtonByText(host, 'Download trigger.json');
    expect(downloadTriggerBtn).toBeDefined();
    await click(downloadTriggerBtn);
    expect(createObjectURL).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:playground-test');
  });

  it('supports pasting a workflow, toggling Ignore static pins, and surfacing fail-closed raw secret errors', async () => {
    const host = await mountPlayground(null);
    const textareas = host.querySelectorAll('textarea');
    expect(textareas.length).toBe(2);
    const sourceTextarea = textareas[0]!;

    const secretLiteral = ['sk', 'live', '51SyntheticNeverEchoed1234567890'].join('_');
    const taintedFlow = JSON.stringify({
      name: 'Secret Test',
      nodes: [
        { id: 'w1', name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'x' } },
        {
          id: 's1',
          name: 'Slack',
          type: 'n8n-nodes-base.slack',
          parameters: { channelId: '#ops-orders', text: `secret=${secretLiteral}` },
        },
      ],
      connections: { Webhook: { main: [[{ node: 'Slack', type: 'main', index: 0 }]] } },
    });

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(sourceTextarea, taintedFlow);
      sourceTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const ignorePinsCheckbox = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(ignorePinsCheckbox).toBeTruthy();
    await click(ignorePinsCheckbox);
    expect(ignorePinsCheckbox.checked).toBe(true);

    const evalBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(evalBtn).toBeDefined();
    await click(evalBtn);

    expect(host.textContent).toContain('Raw secret blocked');
    expect(host.textContent).toContain('Secret scan findings');
    // The alert never echoes the raw secret literal
    const alertBanner = host.querySelector('[role="alert"]');
    expect(alertBanner?.textContent).not.toContain(secretLiteral);
  });

  it('stages a chosen .flow file locally WITHOUT auto-submitting, and only submits after explicit Import & Simulate click', async () => {
    const fetchSpy = installLivePlaygroundFetch();
    const host = await mountPlayground(null);
    const holdSample = getPlaygroundSample('shopify-high-value-hold-wait')!;
    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    const file = new File([holdSample.source], holdSample.filename, {
      type: 'application/octet-stream',
    });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [file],
    });

    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must NOT have auto-submitted to /api/playground/evaluate
    expect(fetchSpy).not.toHaveBeenCalled();
    const stagedNotice = host.querySelector('[data-staged-file="true"]');
    expect(stagedNotice).not.toBeNull();
    expect(stagedNotice?.textContent).toContain(holdSample.filename);
    expect(stagedNotice?.textContent).toContain('Not yet submitted');

    // Now deliberately click Import & Simulate
    const submitBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(submitBtn).toBeDefined();
    await click(submitBtn);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('High-Value Order Hold + 60m Wait');
    expect(host.textContent).toContain('Automatic post-wait refresh inserted');
    expect(host.textContent).toContain('0 external writes performed');
  });
});
