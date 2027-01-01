import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationPlayground } from '../../components/MigrationPlayground';
import { evaluatePlaygroundWorkflow } from '../playground-engine';
import { getPlaygroundSample, type PlaygroundEvaluationResponse } from '../playground-samples';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;
const pendingFetches = new Set<Promise<unknown>>();

function installLivePlaygroundFetch(options?: { readonly defer?: () => Promise<void> }) {
  pendingFetches.clear();
  const fetchSpy = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const task = (async () => {
      if (options?.defer) {
        await options.defer();
      }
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
    })();
    pendingFetches.add(task);
    void task.finally(() => pendingFetches.delete(task));
    return task;
  });
  vi.stubGlobal('fetch', fetchSpy);
  return fetchSpy;
}

async function flushPendingFetches(): Promise<void> {
  while (pendingFetches.size > 0) {
    await act(async () => {
      await Promise.all([...pendingFetches]);
      await Promise.resolve();
    });
  }
  await act(async () => {
    await Promise.resolve();
  });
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

async function click(element: Element | null | undefined, waitForFetches = true) {
  if (!element) throw new Error('Expected clickable element');
  await act(async () => {
    (element as HTMLElement).click();
  });
  if (waitForFetches) {
    await flushPendingFetches();
  } else {
    await act(async () => {
      await Promise.resolve();
    });
  }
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
  await flushPendingFetches();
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
    expect(host.querySelector('[data-code-execution-disabled="true"]')?.textContent).toContain(
      'archway-flows test <file> --dry-run --strict',
    );
    expect(host.textContent).not.toMatch(/\bflows\s+dry-run\b/);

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
    expect(host.textContent).toContain('Translated source steps');
    expect(host.textContent).toContain('3 / 4');

    // 4. Click Sample 4 (n8n Order Paid + Code) -> public code execution disabled cleanly
    const n8nSampleBtn = findButtonByText(host, 'n8n Order Paid + Code');
    expect(n8nSampleBtn).toBeDefined();
    await click(n8nSampleBtn);

    expect(host.textContent).toContain('Order Paid -> Code Transform -> Slack + Klaviyo');
    expect(host.querySelector('[data-role="code"]')?.textContent).toBe('Code');
    expect(host.querySelector('[data-code-execution-disabled="true"]')?.textContent).toContain(
      'archway-flows test <file> --dry-run --strict',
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

    expect(host.textContent).toContain('Required provider accounts');
    expect(host.textContent).toContain('#ops-orders');
    expect(host.textContent).toContain('Klaviyo');
    expect(host.textContent).toContain('Slack');
    expect(host.textContent).toContain('External write steps');

    // Inspect Export & Run Locally tab and verify local CLI note, CLI copy, and flow+trigger downloads
    const exportTab = findButtonByText(host, 'Export & Run Locally');
    expect(exportTab).toBeDefined();
    await click(exportTab);

    expect(host.textContent).toContain('node packages/cli/dist/index.js test');
    expect(host.textContent).toContain('--trigger ./trigger.json');
    expect(host.textContent).toContain('--dry-run --strict');
    expect(host.querySelector('[data-local-cli-note="true"]')?.textContent).toContain(
      'local bounded JS evaluator',
    );

    const writeText = vi.fn(async () => {});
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

  it('stages a chosen .flow file locally WITHOUT auto-submitting, transitions through submitting, and clears "Not yet submitted" after evaluation completes', async () => {
    let releaseFetch!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    const fetchSpy = installLivePlaygroundFetch({ defer: () => gate });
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

    // 1. Staged locally: must NOT have auto-submitted, and MUST show "Not yet submitted."
    expect(fetchSpy).not.toHaveBeenCalled();
    const stagedNotice = host.querySelector('[data-staged-file="true"]');
    expect(stagedNotice).not.toBeNull();
    expect(stagedNotice?.getAttribute('data-submission-state')).toBe('staged');
    expect(stagedNotice?.textContent).toContain(holdSample.filename);
    expect(stagedNotice?.textContent).toContain('Not yet submitted.');

    // 2. Deliberately click Import & Simulate -> transitions immediately to submitting (clearing "Not yet submitted.")
    const submitBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(submitBtn).toBeDefined();
    await click(submitBtn, false);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-staged-file="true"]')?.getAttribute('data-submission-state')).toBe(
      'submitting',
    );
    expect(host.querySelector('[data-staged-file="true"]')?.textContent).toContain(
      'Submitting to /api/playground/evaluate...',
    );
    expect(host.textContent).not.toContain('Not yet submitted');

    // 3. Complete submission -> transitions to submitted disclosure and NEVER shows stale "Not yet submitted."
    releaseFetch();
    await flushPendingFetches();

    const submittedNotice = host.querySelector('[data-staged-file="true"]');
    expect(submittedNotice).not.toBeNull();
    expect(submittedNotice?.getAttribute('data-submission-state')).toBe('submitted');
    expect(submittedNotice?.textContent).toContain(
      'Submitted to /api/playground/evaluate (stateless, no database storage).',
    );
    expect(host.textContent).not.toContain('Not yet submitted');
    expect(host.textContent).toContain('High-Value Order Hold + 60m Wait');
    expect(host.textContent).toContain('Automatic post-wait refresh inserted');
    expect(host.textContent).toContain('0 external writes performed');
  });

  it('preserves File B as "Not yet submitted." and discards stale File A results when File B is staged while File A is still in flight (P2-14-05)', async () => {
    const releaseGates: Array<() => void> = [];
    const fetchSpy = installLivePlaygroundFetch({
      defer: () =>
        new Promise<void>(resolve => {
          releaseGates.push(resolve);
        }),
    });

    const host = await mountPlayground(null);
    const sampleA = getPlaygroundSample('shopify-vip-order-tag')!;
    const sampleB = getPlaygroundSample('shopify-high-value-hold-wait')!;
    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    async function stageFile(filename: string, contents: string) {
      const file = new File([contents], filename, { type: 'application/octet-stream' });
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
    }

    // 1. Stage File A and click Import & Simulate with its fetch held in flight.
    await stageFile(sampleA.filename, sampleA.source);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-staged-file="true"]')?.getAttribute('data-submission-state')).toBe(
      'staged',
    );

    const submitBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(submitBtn).toBeDefined();
    await click(submitBtn, false);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(releaseGates.length).toBe(1);
    expect(host.querySelector('[data-staged-file="true"]')?.getAttribute('data-submission-state')).toBe(
      'submitting',
    );

    // 2. While File A is STILL in flight, stage File B.
    await stageFile(sampleB.filename, sampleB.source);
    const stagedB = host.querySelector('[data-staged-file="true"]');
    expect(stagedB).not.toBeNull();
    expect(stagedB?.getAttribute('data-submission-state')).toBe('staged');
    expect(stagedB?.textContent).toContain(sampleB.filename);
    expect(stagedB?.textContent).toContain('Not yet submitted.');

    // 3. Resolve File A's deferred promise -> File B MUST STILL say "Not yet submitted." and stale File A result MUST be discarded!
    releaseGates[0]!();
    await flushPendingFetches();

    const afterStaleResolve = host.querySelector('[data-staged-file="true"]');
    expect(afterStaleResolve).not.toBeNull();
    expect(afterStaleResolve?.getAttribute('data-submission-state')).toBe('staged');
    expect(afterStaleResolve?.textContent).toContain(sampleB.filename);
    expect(afterStaleResolve?.textContent).toContain('Not yet submitted.');
    expect(afterStaleResolve?.textContent).not.toContain('Submitted to /api/playground/evaluate');
    expect(host.textContent).not.toContain('VIP Order Tagging & Slack Alert');

    // 4. Explicitly clicking Import & Simulate now submits File B and updates File B to submitted.
    const submitFileBBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(submitFileBBtn).toBeDefined();
    expect(submitFileBBtn?.disabled).toBe(false);
    await click(submitFileBBtn, false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(releaseGates.length).toBe(2);
    releaseGates[1]!();
    await flushPendingFetches();

    const submittedB = host.querySelector('[data-staged-file="true"]');
    expect(submittedB?.getAttribute('data-submission-state')).toBe('submitted');
    expect(submittedB?.textContent).toContain(sampleB.filename);
    expect(host.textContent).toContain('High-Value Order Hold + 60m Wait');
  });

  it('disables submission and clears File A payload while replacement File B is still reading (P2-14-05 / P2-15-01)', async () => {
    const fetchSpy = installLivePlaygroundFetch();
    const host = await mountPlayground(null);
    const sampleA = getPlaygroundSample('shopify-vip-order-tag')!;
    const sampleB = getPlaygroundSample('shopify-high-value-hold-wait')!;
    const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement;
    const sourceTextarea = host.querySelectorAll('textarea')[0] as HTMLTextAreaElement;
    expect(fileInput).toBeTruthy();
    expect(sourceTextarea).toBeTruthy();

    // 1. Stage File A first.
    const fileA = new File([sampleA.source], sampleA.filename, {
      type: 'application/octet-stream',
    });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [fileA],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('[data-staged-file="true"]')?.getAttribute('data-submission-state')).toBe(
      'staged',
    );
    expect(host.querySelector('[data-staged-file="true"]')?.textContent).toContain(sampleA.filename);
    expect(sourceTextarea.value).toBe(sampleA.source);

    // 2. Select replacement File B whose arrayBuffer() stays pending until explicitly released.
    let resolveFileBRead!: (buffer: ArrayBuffer) => void;
    const pendingRead = new Promise<ArrayBuffer>(resolve => {
      resolveFileBRead = resolve;
    });
    const fileBBytes = new TextEncoder().encode(sampleB.source);
    const fileB = new File([fileBBytes], sampleB.filename, {
      type: 'application/octet-stream',
    });
    Object.defineProperty(fileB, 'arrayBuffer', {
      configurable: true,
      value: () => pendingRead,
    });
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [fileB],
    });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // While File B is reading: File A payload is cleared, state is reading ("Reading file..."), and Import & Simulate is disabled.
    const readingNotice = host.querySelector('[data-staged-file="true"]');
    expect(readingNotice).not.toBeNull();
    expect(readingNotice?.getAttribute('data-submission-state')).toBe('reading');
    expect(readingNotice?.textContent).toContain(sampleB.filename);
    expect(readingNotice?.textContent).toContain('Reading file...');
    expect(readingNotice?.textContent).not.toContain(sampleA.filename);
    expect(readingNotice?.textContent).not.toContain('Not yet submitted.');
    expect(sourceTextarea.value).toBe('');

    const submitWhileReadingBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(submitWhileReadingBtn).toBeDefined();
    expect(submitWhileReadingBtn?.disabled).toBe(true);

    // Clicking Import & Simulate while File B is reading MUST NOT submit File A!
    await click(submitWhileReadingBtn, false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 3. Resolve File B arrayBuffer() -> transitions to staged ("Not yet submitted."), button re-enables.
    await act(async () => {
      resolveFileBRead(
        fileBBytes.buffer.slice(fileBBytes.byteOffset, fileBBytes.byteOffset + fileBBytes.byteLength),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const stagedB = host.querySelector('[data-staged-file="true"]');
    expect(stagedB).not.toBeNull();
    expect(stagedB?.getAttribute('data-submission-state')).toBe('staged');
    expect(stagedB?.textContent).toContain(sampleB.filename);
    expect(stagedB?.textContent).toContain('Not yet submitted.');
    expect(sourceTextarea.value).toBe(sampleB.source);

    const submitFileBBtn = findButtonByText(host, 'Import & Simulate (0 external writes)');
    expect(submitFileBBtn).toBeDefined();
    expect(submitFileBBtn?.disabled).toBe(false);

    // 4. Clicking Import & Simulate submits File B (never File A)!
    await click(submitFileBBtn);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const submittedBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? '{}')) as {
      source?: string;
    };
    expect(submittedBody.source).toBe(sampleB.source);
    expect(submittedBody.source).not.toBe(sampleA.source);

    const submittedB = host.querySelector('[data-staged-file="true"]');
    expect(submittedB?.getAttribute('data-submission-state')).toBe('submitted');
    expect(submittedB?.textContent).toContain(sampleB.filename);
    expect(host.textContent).toContain('High-Value Order Hold + 60m Wait');
    expect(host.textContent).not.toContain('VIP Order Tagging & Slack Alert');
  });
});
