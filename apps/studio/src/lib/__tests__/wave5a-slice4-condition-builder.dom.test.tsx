import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeInspector } from '../../components/NodeInspector';
import { switchCaseDraftKey } from '../code-input-draft';
import type { StudioDataSource, StudioFlow, StudioNode } from '../types';

type FilterDraftMap = NonNullable<Parameters<typeof NodeInspector>[0]['filterDrafts']>;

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

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('NodeInspector switch-case and trigger draft channel in DOM', () => {
  it('routes switch case and trigger JSON draft edits through filterDrafts using switchCaseDraftKey and node.id', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    active = { root, host };

    const condition = { op: 'gte', path: 'trigger.total', value: 5 };
    const switchNode = {
      id: 'route',
      type: 'switch',
      cases: [{ port: 'vip', condition }],
    } as unknown as StudioNode;
    const flow = {
      schema: 'flows/v1',
      slug: 'switch-draft-dom-flow',
      title: 'Switch Draft DOM Flow',
      trigger: { id: 'start', type: 'webhook', filter: condition },
      nodes: [switchNode],
      edges: [],
    } as unknown as StudioFlow;
    const ds = {} as StudioDataSource;

    let latestDrafts: FilterDraftMap = {};

    function Harness({ isTrigger }: { isTrigger: boolean }) {
      const [drafts, setDrafts] = useState<FilterDraftMap>({});
      latestDrafts = drafts;
      return (
        <NodeInspector
          node={isTrigger ? (flow.trigger as unknown as StudioNode) : switchNode}
          flow={flow}
          dataSource={ds}
          manifests={[]}
          runSteps={[]}
          commitFlow={vi.fn()}
          isTrigger={isTrigger}
          palette={[]}
          pickers={[]}
          findings={[]}
          disabled={false}
          filterDrafts={drafts}
          onFilterDraftsChange={updater =>
            setDrafts(current => (typeof updater === 'function' ? updater(current) : updater))
          }
          onChange={vi.fn()}
          onClose={vi.fn()}
        />
      );
    }

    await act(async () => {
      root.render(<Harness isTrigger={false} />);
    });
    const switchJsonBtn = Array.from(host.querySelectorAll('button')).find(
      btn => btn.textContent?.trim() === 'JSON',
    ) as HTMLButtonElement | undefined;
    expect(switchJsonBtn).toBeDefined();
    await act(async () => {
      switchJsonBtn!.click();
    });
    const switchTextarea = host.querySelector('.studio-condition-builder textarea') as HTMLTextAreaElement | null;
    expect(switchTextarea).not.toBeNull();
    await act(async () => {
      setTextareaValue(switchTextarea!, '{broken');
    });
    const caseKey = switchCaseDraftKey('route', 0);
    expect(latestDrafts[caseKey]?.raw).toBe('{broken');
    expect(latestDrafts[caseKey]?.error).toBeTruthy();

    await act(async () => {
      root.render(<Harness isTrigger />);
    });
    const triggerJsonBtn = Array.from(host.querySelectorAll('button')).find(
      btn => btn.textContent?.trim() === 'JSON',
    ) as HTMLButtonElement | undefined;
    expect(triggerJsonBtn).toBeDefined();
    await act(async () => {
      triggerJsonBtn!.click();
    });
    const triggerTextarea = host.querySelector('.studio-condition-builder textarea') as HTMLTextAreaElement | null;
    expect(triggerTextarea).not.toBeNull();
    await act(async () => {
      setTextareaValue(triggerTextarea!, '{bad-trigger');
    });
    expect(latestDrafts.start?.raw).toBe('{bad-trigger');
    expect(latestDrafts.start?.error).toBeTruthy();
  });
});
