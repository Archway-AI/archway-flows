import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SchemaForm } from '../../components/SchemaForm';
import { CheckPanel } from '../../components/CheckPanel';
import { checkButtonView, type CheckReport } from '../check-findings';

it('reveals an invalid calculation from the field and preserves a saved read-only expression', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onChange = vi.fn();
  try {
    for (const allowExpressions of [true, false]) {
      await act(() => root.render(<SchemaForm label="Order" value={{ $expr: 'steps.removed.output' }}
        expressionPaths={[{ path: 'trigger.order_id', group: 'typed', sourceLabel: 'Order placed', fieldLabel: 'order_id', type: 'string' }]}
        allowExpressions={allowExpressions} schema={{ type: 'string' }} onChange={onChange} />));
      const details = host.querySelector('details')!;
      details.open = false;
      const problem = host.querySelector<HTMLButtonElement>('[role=alert] button')!;
      const earlier = host.querySelector('h3')!;
      expect(earlier.textContent).toBe('Data from earlier steps');
      expect(earlier.closest('details')).toBeNull();
      expect(earlier.parentElement?.textContent).toContain('Order number · text');
      expect(problem.closest('details')).toBeNull();
      expect(problem.textContent).toContain('This field references a step that is no longer available.');
      await act(() => problem.click());
      expect(details.open).toBe(true);
      expect(host.querySelector("[aria-invalid=true]")?.textContent).toContain("Unavailable");
      expect(host.querySelector("[role=listbox]")).toBeNull();
      expect(host.textContent).not.toContain("Unknown upstream step");
      if (allowExpressions) expect(host.textContent).toContain("Fixed value");
      const input = host.querySelector('input')!;
      expect(input.value).toBe('steps.removed.output');
      expect(input.disabled).toBe(!allowExpressions);
      if (allowExpressions) expect(document.activeElement).toBe(input);
    }
    expect(onChange).not.toHaveBeenCalled();
  } finally { await act(() => root.unmount()); host.remove(); }
});

it('links every step in one account warning without blocking publication', async () => {
  const report: CheckReport = {
    state: 'ready', problemCount: 4, mustFix: [], suggestions: [], sameStart: [], suggestionsUnavailable: false,
    worthALook: ['Read', 'Tag', 'Hold', 'Notify'].map(id => ({ id, nodeId: id, code: 'ACCOUNT_STATUS_WARNING',
      message: 'Account not listed in Connected accounts', section: 'worth-a-look', suggestion: '' })),
  };
  expect(checkButtonView(report).label).toBe('4 things to look at');
  const show = vi.fn();
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(() => root.render(<CheckPanel report={report} stepName={id => id} onShowStep={show} onClose={vi.fn()} />));
  expect(host.querySelectorAll('.studio-check-finding')).toHaveLength(1);
  expect(host.textContent).toContain('4 steps use an account');
  host.querySelectorAll<HTMLButtonElement>('.studio-check-finding button').forEach(button => button.click());
  expect(show.mock.calls.flat()).toEqual(['Read', 'Tag', 'Hold', 'Notify']);
  await act(() => root.unmount());
});

it('offers an account action and runs Check again from the findings', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = vi.fn();
  const refresh = vi.fn();
  const report: CheckReport = {
    state: 'ready', problemCount: 1, worthALook: [], suggestions: [], sameStart: [], suggestionsUnavailable: false,
    mustFix: [{ id: 'account', nodeId: 'post', code: 'ACCOUNT_REQUIRED', message: 'No account',
      section: 'must-fix', suggestion: 'Choose an account.' }],
  };
  try {
    await act(() => root.render(<CheckPanel report={report} stepName={() => 'Post'}
      onShowStep={show} onAddStep={vi.fn()} onCheckAgain={refresh} onClose={vi.fn()} />));
    const buttons = Array.from(host.querySelectorAll('button'));
    buttons.find(button => button.textContent === 'Connect')!.click();
    expect(show).toHaveBeenCalledWith('post');
    buttons.find(button => button.textContent === 'Check again')!.click();
    expect(refresh).toHaveBeenCalledOnce();
  } finally { await act(() => root.unmount()); }
});

it('offers to extend a declined approval or name its existing next step', async () => {
  const { buildCheckReport } = await import('../check-findings');
  const flow = {
    schema: 'archway.flows.definition.v1', title: 'Order', slug: 'order', trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'ask', type: 'approval' }, { id: 'tag', type: 'connect_tool' }],
    edges: [{ from: 'start', port: 'out', to: 'ask' }],
  };
  const validation = { ok: true, errorCount: 0, warningCount: 0, findings: [], findingsByNode: new Map(), globalFindings: [] };
  const host = document.createElement('div');
  const root = createRoot(host);
  const add = vi.fn();
  const show = vi.fn();
  const render = async () => act(() => root.render(<CheckPanel report={buildCheckReport({ flow, validation })}
    stepName={() => 'Review'} onShowStep={show} onAddStep={add} onClose={vi.fn()} />));
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name);
  try {
    await render();
    button('Add step')!.click();
    expect(add).toHaveBeenCalledWith('ask', 'rejected');
    flow.edges.push({ from: 'ask', port: 'rejected', to: 'tag' });
    await render();
    expect(button('Add step')).toBeUndefined();
    button('Name it')!.click();
    expect(show).toHaveBeenCalledWith('tag');
  } finally { await act(() => root.unmount()); }
});
