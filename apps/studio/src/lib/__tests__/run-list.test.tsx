import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RunRow } from '../../app/_components/RunsPage';
import { loadRuns, readRuns, RUN_PAGE } from '../run-list';
import { statusesFor } from '../run-words';
import type { StudioRun } from '../types';

vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/runs', useSearchParams: () => new URLSearchParams() }));

const run = (id: string, status: string, more: Partial<StudioRun> = {}): StudioRun => ({ id, flowSlug: 'hold', status, ...more });
const many = (status: string, count = RUN_PAGE) => Array.from({ length: count }, (_, index) => run(`${status}-${index}`, status));

/** A server that answers with what it was given for each question, and remembers the questions. */
function server(newest: StudioRun[], matching: StudioRun[] = []) {
  const asked: { flow?: string; status?: string }[] = [];
  return {
    asked,
    listRuns: async (filters: { flow?: string; status?: string } = {}) => {
      asked.push(filters);
      return filters.status ? matching : newest;
    },
  };
}

describe('the list of runs', () => {
  it('counts and filters in the browser while every run is here', async () => {
    const source = server([run('a', 'succeeded'), run('b', 'failed'), run('c', 'running', { awaitingApproval: true })]);
    const list = await loadRuns(source, 'hold', 'failed');
    expect(source.asked).toEqual([{ flow: 'hold' }]);
    const shown = readRuns(list, 'hold', 'failed');
    expect([shown.said, shown.rows?.map(item => item.id)]).toEqual(['1 of 3 runs', ['b']]);
    expect(['', 'failed', 'waiting_approval', 'running', 'cancelled'].map(shown.count)).toEqual([3, 1, 1, 0, 0]);
  });

  it('asks the server when the newest runs may not hold every match, and shows no number it cannot stand behind', async () => {
    const source = server(many('succeeded'), [run('old', 'timed_out')]);
    const list = await loadRuns(source, '', 'failed');
    expect(source.asked).toEqual([{}, { status: statusesFor('failed') }]);
    const shown = readRuns(list, '', 'failed');
    expect([shown.said, shown.rows?.map(item => item.id)]).toEqual(['1 run', ['old']]);
    expect(shown.count('failed')).toBeUndefined();
    expect(shown.count('')).toBeUndefined();
  });

  it('says that a full answer is only the newest', async () => {
    expect(readRuns(await loadRuns(server(many('succeeded')), '', ''), '', '').said).toBe('Newest 50 runs');
    const matching = await loadRuns(server(many('succeeded'), many('failed')), '', 'failed');
    expect(readRuns(matching, '', 'failed').said).toBe('Newest 50 runs that match');
  });

  it('keeps a run that waits out of the running ones', async () => {
    const source = server(many('succeeded'), [run('busy', 'running'), run('asks', 'running', { awaitingApproval: true })]);
    const shown = readRuns(await loadRuns(source, '', 'running'), '', 'running');
    expect(shown.rows?.map(item => item.id)).toEqual(['busy']);
  });

  it('adds the run from a link when the list does not reach it', async () => {
    const list = await loadRuns(server(many('succeeded')), '', '');
    const shown = readRuns(list, '', '', run('older', 'failed'));
    expect([shown.rows?.length, shown.rows?.at(-1)?.id, shown.said]).toEqual([RUN_PAGE + 1, 'older', 'Newest 50 runs, and the one you opened']);
  });

  it('shows no rows of another choice while the answer to this one is on its way', async () => {
    const list = await loadRuns(server(many('succeeded'), [run('old', 'failed')]), '', 'failed');
    expect(readRuns(list, '', 'cancelled').rows).toBeUndefined();
    expect(readRuns(list, 'other', 'failed')).toMatchObject({ rows: undefined, said: 'Loading…', none: false });
  });
});

describe('one run in the list', () => {
  const html = renderToStaticMarkup(
    <RunRow run={run('r1', 'running', { awaitingApproval: true, pendingActionId: 'action-1', trigger: { type: 'manual' } })} title="Hold large orders" now={new Date()} open={false} linked={false} onToggle={() => {}} actionLedgerUrl="https://ledger.example.test">
      {null}
    </RunRow>,
  );
  const names = [...html.matchAll(/<(a|button)\b[^>]*>(.*?)<\/\1>/g)].map(match => match[2]!.replace(/<svg.*?<\/svg>/g, '').replace(/<[^>]+>/g, ''));

  it('keeps the trigger in details without presenting it as the run subject', () => {
    const expanded = renderToStaticMarkup(
      <RunRow run={run('r1', 'running', { trigger: { type: 'manual' } })} title="Hold large orders"
        now={new Date()} open linked={false} onToggle={() => {}}>{null}</RunRow>,
    );
    expect(html).not.toContain('When someone starts it');
    expect(expanded).toContain('When someone starts it');
    expect(html).toContain('Needs approval');
  });

  it('names the run on each control, and says which link opens a new tab', () => {
    expect(html).not.toContain('lucide-external-link');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(names).toEqual(['Open approval: Hold large orders, Not started (opens in a new tab)', 'Details of Hold large orders, Not started']);
  });
});

it('shows duration on a second line in the time column', () => {
  const row = renderToStaticMarkup(
    <RunRow run={run('r1', 'succeeded', { durationMs: 60000 })} title="Check stock" now={new Date()} open={false} linked={false} onToggle={() => {}}>
      {null}
    </RunRow>,
  );
  expect(row).toContain('<span>1 min</span>');
});
