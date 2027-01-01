import { createElement } from 'react';
import { Clock, Grid2X2, Plus, Settings, Workflow } from 'lucide-react';
import type { FrameSearchResult } from '@archwayai/ui/frame';
import { listAppSteps } from '../lib/app-steps';
import { runState, whenText } from '../lib/run-words';
import { listAllStudioTemplates } from '../lib/standalone-catalog';
import type { StudioDataSource } from '../lib/types';

function cached<T>(load: () => Promise<T>) {
  let entry: { until: number; value: Promise<T> } | undefined;
  return () => {
    if (!entry || Date.now() >= entry.until) {
      const value = load().catch(error => {
        if (entry?.value === value) entry = undefined;
        throw error;
      });
      entry = { until: Date.now() + 30_000, value };
    }
    return entry.value;
  };
}

export function searchLists(source: StudioDataSource) {
  return {
    flows: cached(() => source.listFlowSummaries()),
    runs: cached(() => source.listRuns()),
    extensions: cached(() => source.listExtensions()),
  };
}

export function studioSearch(source: StudioDataSource, create: boolean, visit: (url: string) => void, lists = searchLists(source), recent: readonly { label: string; href: string }[] = []) {
  function result(group: string, label: string, url: string, detail?: string, hint?: string): FrameSearchResult {
    const Icon = url.startsWith('/runs') ? Clock : url.startsWith('/settings') ? Settings
      : url.startsWith('/?new') ? Plus : url.startsWith('/templates') || url.startsWith('/app-steps') ? Grid2X2 : Workflow;
    return { id: group + url, group, label, detail, hint, icon: createElement(Icon, { size: 16 }), onSelect: () => visit(url) };
  }
  const pages = [
    ...['Automations', 'Runs', 'Templates', 'App steps', 'General', 'Services'].map((label, i) =>
      result('Do', label, ['/', '/runs', '/templates', '/app-steps', '/settings', '/settings/services'][i]!, undefined, '›')),
    ...(create ? [result('Do', 'New automation', '/?new=1', undefined, '›')] : []),
  ];
  return async (query: string) => {
    const term = query.trim().toLowerCase();
    if (!term) return [...recent.map(item => result('Recent', item.label, item.href)), ...pages];
    const [automations, history, catalog] = await Promise.allSettled([
      lists.flows(), lists.runs(), lists.extensions(),
    ]);
    const flows = automations.status === 'fulfilled' ? automations.value.filter(flow => flow.slug) : [];
    const runs = history.status === 'fulfilled' ? history.value.slice(0, 50) : [];
    const names = new Map(flows.map(flow => [flow.slug, flow.title]));
    const matches = (value?: string) => value?.toLowerCase().includes(term);
    const rows = [
      ...pages.map(row => ({ ...row, group: 'Pages', hint: 'Page' })),
      ...flows.map(flow => result('Automations', flow.title, '/flows/' + encodeURIComponent(flow.slug),
        flows.some(other => other.slug !== flow.slug && other.title === flow.title) ? flow.slug : undefined)),
      ...runs.map(run => result('Recent runs', run.flowTitle ?? names.get(run.flowSlug) ?? run.flowSlug,
        '/runs?run=' + encodeURIComponent(run.id),
        [run.dryRun && 'Test', run.startedAt && whenText(run.startedAt)].filter(Boolean).join(' · '), runState(run).word)),
      ...listAllStudioTemplates().filter(t => matches(t.title) || matches(t.description)).map(t =>
        result('Templates', t.title, '/templates?q=' + encodeURIComponent(t.title))),
      ...listAppSteps(catalog.status === 'fulfilled' ? catalog.value : []).flatMap(app => app.steps.map(step =>
        result('App steps', step.name, '/app-steps?q=' + encodeURIComponent(step.name) + '&app=' + encodeURIComponent(app.slug), app.name))),
    ].filter(row => row.group === 'Templates' || matches(row.label) || matches(row.detail)
      || (row.group !== 'Pages' && matches(row.hint)) || (row.group === 'Recent runs' && matches(decodeURIComponent(row.id.split('run=')[1] ?? ''))));
    if (rows.some(row => row.group === 'Automations') && !rows.some(row => row.label === pages[0]!.label)) {
      rows.unshift({ ...pages[0]!, group: 'Pages', hint: 'Page' });
    }
    const failure = [automations, history, catalog].find(reply => reply.status === 'rejected');
    if (failure && !rows.length) throw failure.reason;
    if (rows.length) {
      const label = history.status === 'rejected' ? 'Recent runs could not load.' : 'Run search covers the 50 newest runs.';
      const otherFailure = automations.status === 'rejected' || catalog.status === 'rejected';
      rows.push(result('Runs', label, '/runs', otherFailure ? 'Some results could not load.' : undefined, 'Open runs'));
    }
    return rows;
  };
}
