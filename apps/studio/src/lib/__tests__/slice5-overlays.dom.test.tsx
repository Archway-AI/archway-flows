import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FlowAnalyticsDailyPoint, TriggerAnomalyReport } from '@archwayai/flows-config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import { ReentryPolicyField } from '../../components/ReentryPolicyField';
import type { ReentryDraftEntry } from '../reentry-policy';
import { TriggerAnomalyChart } from '../../components/TriggerAnomalyChart';
import type { StudioDataSource, StudioFlow, StudioNode } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let active: { root: Root; host: HTMLElement } | null = null;

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
});

afterEach(async () => {
  if (active) {
    const current = active;
    active = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
  vi.unstubAllGlobals();
});

async function render(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  active = { root, host };
  await act(async () => {
    root.render(element);
  });
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return host;
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('Nothing to click');
  await act(async () => {
    (element as HTMLElement).click();
  });
}

async function type(element: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    element.focus();
    setter?.call(element, text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function byText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(item => (item.textContent ?? '').trim() === text);
  if (!found) throw new Error(`No button ${text}`);
  return found;
}

const series: FlowAnalyticsDailyPoint[] = [
  { date: '2026-12-20', runs: 40, succeeded: 38, failed: 2 },
  { date: '2026-12-21', runs: 44, succeeded: 44, failed: 0 },
  { date: '2026-12-22', runs: 3, succeeded: 3, failed: 0 },
];

const anomaly: TriggerAnomalyReport = {
  detected: true,
  severity: 'warning',
  baselineDailyAvg: 44.4,
  recentDailyAvg: 3,
  dropPercent: 93,
  message: 'Fewer starts than usual',
  windowDays: 30,
};

describe('Canvas controls', () => {
  async function renderCanvas() {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    const flow = {
      schema: 'flows/v1',
      slug: 'dom-flow',
      ui: { direction: 'down' },
      title: 'Dom flow',
      trigger: { id: 'start', type: 'connections_event', eventName: 'order.created' },
      nodes: [{ id: 'a', type: 'noop', title: 'Tag order' }],
      edges: [{ from: 'start', port: 'out', to: 'a' }],
    } as unknown as StudioFlow;
    const fetchFlowAnalytics = vi.fn(async () => ({
      status: 'ok' as const,
      data: { flowSlug: 'dom-flow', windowDays: 30, totalRuns: 87, nodes: [], dailySeries: series },
    }));
    const dataSource = {
      listFlowSummaries: async () => [{ slug: flow.slug, title: flow.title, status: 'active' }],
      listFlows: async () => [flow],
      getFlow: async () => flow,
      saveDraft: async (next: StudioFlow) => next,
      publishFlow: async () => undefined,
      listRuns: async () => [],
      getRun: async () => {
        throw new Error('none');
      },
      getRunSteps: async () => [],
      replayRun: async () => ({}),
      listExtensions: async () => [],
      fetchFlowAnalytics,
    } as unknown as StudioDataSource;
    const host = await render(<FlowsStudioWorkspace initialFlow={flow} dataSource={dataSource} initialQuery={{ mode: 'edit' } as never} />);
    return { host, fetchFlowAnalytics };
  }

  it('keeps Numbers and Add step in the zoom menu before the direction switch', async () => {
    const { host } = await renderCanvas();
    const toolbar = host.querySelector('[role="toolbar"][aria-label="Canvas controls"]')!;
    const menu = toolbar.querySelector('details')!;
    const zoom = menu.querySelector('summary')!;
    expect(zoom.textContent).toMatch(/^\d+%$/);
    await click(zoom);
    expect(menu.open).toBe(true);
    const labels = (scope: Element) => Array.from(scope.querySelectorAll('button, summary'),
      control => control.getAttribute('aria-label') ?? control.textContent?.trim());
    const options = ['Zoom out', `Zoom ${zoom.textContent}, show at 100%`, 'Zoom in', 'Numbers', 'Add step'];
    expect(labels(menu)).toEqual([zoom.textContent, ...options]);
    expect(labels(toolbar)).toEqual(['Fit', zoom.textContent, ...options, 'Left to right']);
    await click(zoom);
    expect(menu.open).toBe(false);

    const canvas = toolbar.closest('[data-direction]')!;
    expect(canvas.getAttribute('data-direction')).toBe('down');
    await click(byText(toolbar, 'Left to right'));
    expect(canvas.getAttribute('data-direction')).toBe('right');
    expect(labels(toolbar).at(-1)).toBe('Top to bottom');
    await click(byText(toolbar, 'Top to bottom'));
    expect(canvas.getAttribute('data-direction')).toBe('down');
    expect(labels(toolbar).at(-1)).toBe('Left to right');
  });

  it('turns metrics on and off and survives localStorage throwing', async () => {
    const { host, fetchFlowAnalytics } = await renderCanvas();
    const numbers = byText(host, 'Numbers');
    expect(numbers.getAttribute('aria-pressed')).toBe('false');
    await click(numbers);
    expect(byText(host, 'Numbers').getAttribute('aria-pressed')).toBe('true');
    expect(byText(host, 'Numbers').classList.contains('is-active')).toBe(true);
    expect(fetchFlowAnalytics).toHaveBeenCalledTimes(1);
    await click(byText(host, 'Numbers'));
    expect(byText(host, 'Numbers').getAttribute('aria-pressed')).toBe('false');
    expect(byText(host, 'Numbers').classList.contains('is-active')).toBe(false);
    expect(host.querySelector('.studio-canvas-controls')).not.toBeNull();
  });
});

describe('TriggerAnomalyChart', () => {
  it('scrubs with the arrow keys and switches to a table', async () => {
    const host = await render(<TriggerAnomalyChart anomaly={anomaly} series={series} />);
    expect(host.textContent).toContain('Fewer starts than usual');
    expect(host.textContent).toContain('Usual: 44 a day');
    const scrub = host.querySelector<HTMLElement>('.studio-anomaly-scrub')!;
    const readout = host.querySelector('.studio-anomaly-readout')!;
    const press = async (key: string) =>
      act(async () => {
        scrub.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      });
    expect(readout.textContent).toBe('');
    await press('ArrowRight');
    const first = readout.textContent;
    expect(first).toContain('Dec 20');
    await press('ArrowRight');
    expect(readout.textContent).toContain('Dec 21');
    await press('ArrowLeft');
    expect(readout.textContent).toBe(first);
    await click(byText(host, 'Show as table'));
    expect(host.querySelectorAll('.studio-anomaly-table tbody tr')).toHaveLength(3);
    expect(host.querySelector('.studio-anomaly-scrub')).toBeNull();
    await click(byText(host, 'Show as chart'));
    expect(host.querySelector('.studio-anomaly-scrub')).not.toBeNull();
  });
});

describe('ReentryPolicyField', () => {
  it('puts back a valid Again after value when the amount was cleared', async () => {
    const node = { id: 'n', type: 'noop', reentryPolicy: { kind: 'cooldown', seconds: 7200 } } as StudioNode;
    const changes: StudioNode[] = [];
    const Harness = () => {
      const [current, setCurrent] = useState<StudioNode>(node);
      const [draft, setDraft] = useState<ReentryDraftEntry | undefined>(undefined);
      return (
        <ReentryPolicyField
          node={current}
          disabled={false}
          draft={draft}
          onDraftChange={setDraft}
          onChange={next => {
            changes.push(next);
            setCurrent(next);
          }}
        />
      );
    };
    const host = await render(<Harness />);
    const radios = () => Array.from(host.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const amount = () => host.querySelector<HTMLInputElement>('.studio-reentry-amount')!;
    expect(radios().map(radio => radio.checked)).toEqual([false, false, true]);
    await type(amount(), '');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await click(radios()[1]!);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await click(radios()[2]!);
    expect(radios()[2]!.checked).toBe(true);
    expect(amount().value).not.toBe('');
    expect(Number(amount().value)).toBeGreaterThan(0);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(JSON.stringify(changes.at(-1))).toContain('reentryPolicy');
  });
});
