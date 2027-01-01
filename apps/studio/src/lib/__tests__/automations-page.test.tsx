import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AutomationTable } from '../../app/_components/AutomationsPage';
import { ImportSummary } from '../../app/_components/NewAutomationDialog';
import { TemplateRows } from '../../app/_components/TemplatesPage';
import { appName } from '../app-names';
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
  it('says "Never run" when it never ran and a dash when the server does not say', () => {
    expect(cells({ lastRun: null })[3]).toBe('Never run');
    expect(cells({})[3]).toBe('—');
  });

  it('shows unaddressed automations without linking back to the list', () => {
    const html = renderToStaticMarkup(<AutomationTable rows={[
      { slug: '', title: 'Lost', status: 'draft' },
      { slug: '', title: 'Other', status: 'draft' },
      { slug: 'good', title: 'Good', status: 'active' },
    ]} />);
    expect(html).toContain('Lost');
    expect(html).toContain('Other');
    expect(html.match(/<a\s/g)).toHaveLength(1);
    expect(html).toContain('Link unavailable');
    expect(html).toContain('href="/flows/good"');
  });

  it('keeps the meaning of a table for a screen reader', () => {
    const html = renderToStaticMarkup(<AutomationTable rows={[{ slug: 'held', title: 'Hold', status: 'active' }]} />);
    for (const [tag, count] of [['table', 1], ['thead', 1], ['tbody', 1], ['tr', 2], ['th', 4], ['td', 4]] as const) {
      expect(html.match(new RegExp(`<${tag}(?: |>)`, 'g')), tag).toHaveLength(count);
    }
  });

  it('says that a last run was only a test', () => {
    const text = cells({ lastRun: { id: 'dry-run-1', status: 'succeeded', startedAt: '2020-03-02T10:00:00.000Z', dryRun: true } })[3];
    expect(text).toMatch(/^Test run, 2 Mar 2020.* (Succeeded|Done)$/);
  });

  it('shows what starts it, its state and how the last run ended', () => {
    const [, starts, state, last] = cells({
      status: 'inactive',
      trigger: { type: 'connections_event', eventName: 'order_created' },
      lastRun: { id: 'r1', status: 'running', awaitingApproval: true },
    });
    expect([starts, last]).toEqual(['When an order is placed', 'Needs approval']);
    const markup = renderToStaticMarkup(<AutomationTable rows={[{ slug: 'held', title: 'Hold', status: 'inactive' }]} />);
    expect(markup).toContain('<span class="sm:hidden">Paused</span>');
    expect(markup).toMatch(/<span class="hidden sm:inline">[^]*?Paused/);
    expect(new Set(state?.split(' '))).toEqual(new Set(['Paused']));
  });

  it('keeps the failed run link in the phone value cell and the raw error off the list', () => {
    const html = renderToStaticMarkup(
      <AutomationTable
        rows={[{ slug: 'held', title: 'Hold', status: 'active', description: 'Holds orders', lastRun: { id: 'run 7', status: 'failed', errorSummary: 'ECONNREFUSED 10.0.0.1' } }]}
      />,
    );
    expect(html).toContain('href="/runs?run=run%207"');
    expect(html).toContain('See failed run</span><span class="sm:hidden">Failed</span><span class="studio-sr-only"> of Hold</span>');
    expect(html).toContain('See failed run');
    expect(html).toContain('Holds orders');
    expect(html).not.toContain('ECONNREFUSED');
    expect(html).toMatch(/data-phone="value"[^>]*>(?:(?!<\/td>)[\s\S])*See failed run/);
  });
});

describe('a template', () => {
  const [hold] = listAllStudioTemplates();
  const shown = (canCreate: boolean) =>
    renderToStaticMarkup(<TemplateRows templates={[hold!]} apiEnabled={false} canCreate={canCreate} heading="h2" />);

  it('says it asks for approval and names its apps', () => {
    const html = shown(true);
    expect(hold!.apps).toHaveLength(2);
    let previous = html.indexOf(hold!.title);
    expect(previous).toBeGreaterThan(-1);
    for (const slug of hold!.apps) {
      const position = html.indexOf(appName(slug), previous + 1);
      expect(position).toBeGreaterThan(previous);
      previous = position;
    }
    expect(html.indexOf('Asks first')).toBeGreaterThan(previous);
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
    expect(said('{"nodes": [')).toMatch(/^Finish the JSON before importing. .*line 1.*column 12/i);
    expect(said('{"other":true}')).toMatch(/Archway definition\. .+/);
    expect(said('{"schema":"archway.flows.definition.v1","slug":"a"}')).toBe('Parts of this file are missing. It must include slug, title, trigger, nodes, and edges.');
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

describe('Shopify file summary', () => {
  const tags = { action: 'add_order_tags', properties: { tags: ['vip', 'review'] } };
  // The Studio's bundled tools hold none for the customer lookup, so the importer leaves it as a placeholder.
  const lookup = { action: 'get_customer_data' };

  function summary(trigger: string, action: object = tags) {
    const preview = readImport(JSON.stringify({
      name: 'Order tags',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger, next: 'tag' },
        { id: 'tag', type: 'ACTION', ...action },
      ],
    }), '')!;
    return renderToStaticMarkup(<ImportSummary preview={preview} />);
  }

  it('counts one original step needing setup for an action left without a tool', () => {
    const html = summary('shopify/orders/create', lookup);
    expect(html).toContain('1 step brought over');
    expect(html).toContain('1 unresolved migration placeholder blocks publishing until replaced or removed');
  });

  it('does not claim to have brought over steps in a blocked file', () => {
    const html = summary('mystery');
    expect(html).toContain('this from being saved');
    expect(html).not.toContain('brought over');
    expect(html).not.toContain('to check after import');
  });

  it('keeps the placeholder warning on a blocked file', () => {
    const html = summary('mystery', lookup);
    expect(html).toContain('this from being saved');
    expect(html).toContain('1 unresolved migration placeholder blocks publishing until replaced or removed');
    expect(html).not.toContain('brought over');
  });
});
