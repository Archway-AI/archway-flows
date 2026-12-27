import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { TriggerTesterModal } from '../../components/TriggerTesterModal';
import type { StudioFlow } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flow = {
  schema: 'flows/v1',
  slug: 'modal-flow',
  title: 'Modal flow',
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
  edges: [{ from: 'start', port: 'out', to: 'done' }],
} as unknown as StudioFlow;

let mounted: { root: Root; host: HTMLElement } | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await act(async () => current.root.unmount());
    current.host.remove();
  }
});

function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" data-testid="reopen" onClick={() => setOpen(true)}>
        reopen
      </button>
      <TriggerTesterModal open={open} flow={flow} editable busy={false} onClose={() => setOpen(false)} onRunSimulation={() => undefined} />
    </>
  );
}

describe('stack item 18: the Your own data modal keeps typed text after Escape', () => {
  it('shows the typed text again when it is reopened', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted = { root, host };
    await act(async () => {
      root.render(<Harness />);
    });
    const area = () => document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
    const field = area();
    expect(field).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(field, '{"order":{"id":"A-1"}}');
      field?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="reopen"]')?.click();
    });
    expect(area()?.value).toBe('{"order":{"id":"A-1"}}');
  });
});

it('visibly labels required test inputs', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  mounted = { root, host };
  const trigger = { id: 'start', type: 'form', fields: [{ name: 'order', label: 'Order', type: 'string', required: true }] };
  await act(() => root.render(<TriggerTesterModal open flow={{ ...flow, trigger }} editable busy={false}
    onClose={() => undefined} onRunSimulation={() => undefined} />));
  const required = [...host.querySelectorAll('span')].find(el => el.textContent === 'Required');
  expect(required).toBeDefined();
  expect(required?.closest('.studio-sr-only')).toBeNull();
});
