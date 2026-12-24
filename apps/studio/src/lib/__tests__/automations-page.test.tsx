import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AutomationTable } from '../../app/_components/AutomationsPage';
import { ImportSummary } from '../../app/_components/NewAutomationDialog';
import { TemplateRows } from '../../app/_components/TemplatesPage';
import { readImport } from '../new-automation';
import { listAllStudioTemplates } from '../standalone-catalog';
import type { StudioFlowSummary } from '../types';

vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }));

/** The words of each cell in the one row, as a person reads them. */
function cells(row: Partial<StudioFlowSummary>): string[] {
  const html = renderToStaticMarkup(<AutomationTable rows={[{ slug: 'held', title: 'Hold', status: 'active', ...row }]} />);
  return [...html.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(match => match[1]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

describe('one automation in the list', () => {
  it('says "Never run" when it never ran and nothing when the server does not say', () => {
    expect(cells({ lastRun: null })[3]).toBe('Never run');
    expect(cells({})[3]).toBe('');
  });

  it('keeps the meaning of a table for a screen reader', () => {
    const html = renderToStaticMarkup(<AutomationTable rows={[{ slug: 'held', title: 'Hold', status: 'active' }]} />);
    for (const [role, count] of [['table', 1], ['rowgroup', 2], ['row', 2], ['columnheader', 4], ['cell', 4]] as const) {
      expect(html.split(`role="${role}"`).length - 1, role).toBe(count);
    }
  });

  it('says that a last run was only a test', () => {
    const text = cells({ lastRun: { id: 'dry-run-1', status: 'succeeded', startedAt: '2020-03-02T10:00:00.000Z', dryRun: true } })[3];
    expect(text).toMatch(/^Test run · 2 Mar 2020.* (Succeeded|Done)$/);
  });

  it('shows what starts it, its state and how the last run ended', () => {
    const [, starts, state, last] = cells({
      status: 'inactive',
      trigger: { type: 'connections_event', eventName: 'order_created' },
      lastRun: { id: 'r1', status: 'running', awaitingApproval: true },
    });
    expect([starts, state, last]).toEqual(['When an order is placed', 'Paused', 'Waiting for approval']);
  });

  it('puts a way to the failed run in place of the description, without the raw error', () => {
    const html = renderToStaticMarkup(
      <AutomationTable
        rows={[{ slug: 'held', title: 'Hold', status: 'active', description: 'Holds orders', lastRun: { id: 'run 7', status: 'failed', errorSummary: 'ECONNREFUSED 10.0.0.1' } }]}
      />,
    );
    expect(html).toContain('href="/runs?run=run%207"');
    expect(html).toContain('See what failed on the last run<span class="studio-sr-only"> of Hold</span>');
    expect(html).toContain('Failed');
    expect(html).not.toMatch(/ECONNREFUSED|Holds orders/);
  });
});

describe('a template', () => {
  const [hold] = listAllStudioTemplates();
  const shown = (canCreate: boolean) =>
    renderToStaticMarkup(<TemplateRows templates={[hold!]} apiEnabled={false} canCreate={canCreate} heading="h2" />);

  it('says it asks for approval and names its apps', () => {
    expect(shown(true)).toMatch(/Asks for approval.*Commerce.*Slack/);
  });

  it('can be used only by a person who may create', () => {
    expect(shown(true)).toContain('Use template');
    expect(shown(false)).not.toContain('Use template');
  });
});

describe('an imported file', () => {
  const said = (text: string) => {
    const preview = readImport(text, '')!;
    const html = renderToStaticMarkup(<ImportSummary preview={preview} />);
    return html.replace(/<details.*?<\/details>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  };

  it('says in words why it cannot be read', () => {
    expect(said('{"nodes": [')).toBe('This is not an export from n8n or Shopify Flow, or an Archway automation file.');
    expect(said('{"schema":"archway.flows.definition.v1","slug":"a"}')).toBe('Parts of this file are missing.');
  });

  it('counts what an n8n export brings over', () => {
    const text = JSON.stringify({
      name: 'Paid orders',
      nodes: [{ id: '1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} }],
      connections: {},
    });
    expect(said(text)).toMatch(/^Paid orders from n8n \d+ steps? brought over/);
  });
});
