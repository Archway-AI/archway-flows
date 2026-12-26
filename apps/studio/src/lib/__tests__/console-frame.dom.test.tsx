import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopilotPanel } from '../../components/CopilotPanel';
import { FlowsAppFrame } from '../../components/FlowsAppFrame';
import { FlowsStudioWorkspace } from '../../components/FlowsStudioWorkspace';
import type { ServerFrameContext } from '../server-frame';
import type { StudioDataSource, StudioFlow } from '../types';

vi.mock('next/navigation', () => ({
  usePathname: () => '/flows/frame-test-flow',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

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

const SAMPLE_FLOW: StudioFlow = {
  schema: 'flows/v1',
  slug: 'frame-test-flow',
  title: 'Frame Test Flow',
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'step_1', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'step_1' }],
} as unknown as StudioFlow;

function makeDataSource(): StudioDataSource {
  return {
    listFlowSummaries: async () => [],
    listFlows: async () => [SAMPLE_FLOW],
    getFlow: async () => SAMPLE_FLOW,
    saveDraft: async (next: StudioFlow) => next,
    publishFlow: async () => undefined,
    listRuns: async () => [],
    getRun: async () => {
      throw new Error('none');
    },
    getRunSteps: async () => [],
    listConnectTools: async () => [],
    listExtensions: async () => [],
    draftWithCopilot: async () => ({
      definition: SAMPLE_FLOW,
      summary: 'noop',
      warnings: [],
    }),
  } as unknown as StudioDataSource;
}

const FRAME_CONTEXT: ServerFrameContext = {
  appName: 'Automations',
  consoleConfigured: false,
  consoleState: 'none',
  signedIn: false,
};

describe('FlowsAppFrame and CopilotPanel in-frame assistant layout', () => {
  it('omits the duplicate panel header and sets data-in-frame when CopilotPanel renders inFrame', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };
    const ds = makeDataSource();

    await act(async () => {
      root.render(
        <CopilotPanel
          flow={SAMPLE_FLOW}
          flowFingerprint="fp-1"
          dataSource={ds}
          editable
          onApply={vi.fn()}
          onClose={vi.fn()}
          inFrame={false}
        />,
      );
    });
    const standaloneAside = host.querySelector('aside[aria-label="Schema-locked flow copilot"]');
    expect(standaloneAside).not.toBeNull();
    expect(standaloneAside?.hasAttribute('data-in-frame')).toBe(false);
    expect(standaloneAside?.querySelector('.studio-panel-header h2')?.textContent).toBe('Flow copilot');
    expect(standaloneAside?.querySelector('button[aria-label="Close copilot"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <CopilotPanel
          flow={SAMPLE_FLOW}
          flowFingerprint="fp-1"
          dataSource={ds}
          editable
          onApply={vi.fn()}
          onClose={vi.fn()}
          inFrame
        />,
      );
    });
    const framedAside = host.querySelector('aside[aria-label="Schema-locked flow copilot"]');
    expect(framedAside).not.toBeNull();
    expect(framedAside?.hasAttribute('data-in-frame')).toBe(true);
    expect(framedAside?.querySelector('.studio-panel-header')).toBeNull();
  });

  it('mounts CopilotPanel inside studio-frame-body without a duplicate header when opened from FlowsAppFrame', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };
    const ds = makeDataSource();

    await act(async () => {
      root.render(
        <FlowsAppFrame initialContext={FRAME_CONTEXT}>
          <FlowsStudioWorkspace
            dataSource={ds}
            initialFlow={SAMPLE_FLOW}
          />
        </FlowsAppFrame>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const copilotTrigger = Array.from(host.querySelectorAll('button')).find(btn =>
      btn.textContent?.includes('Copilot'),
    );
    expect(copilotTrigger).toBeDefined();

    await act(async () => {
      copilotTrigger!.click();
    });

    const assistantAside = host.querySelector('aside[aria-label="Schema-locked flow copilot"]');
    expect(assistantAside).not.toBeNull();
    expect(assistantAside?.hasAttribute('data-in-frame')).toBe(true);
    expect(assistantAside?.closest('.studio-frame-body')).not.toBeNull();
    expect(assistantAside?.querySelector('.studio-panel-header')).toBeNull();
  });
});
