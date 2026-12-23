import { describe, expect, it } from 'vitest';
import { BUILTIN_ESTATE_MANIFESTS } from '@archwayai/flows-extensions';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { flowState, loadAutomations, runResult, startsWhen, whenText } from '../automations';
import { listAllStudioTemplates } from '../standalone-catalog';

const definition = (slug: string, trigger: Record<string, unknown>) => ({
  schema: 'archway.flows.definition.v1',
  slug,
  title: slug,
  trigger: { id: 'start', ...trigger },
  nodes: [],
  edges: [],
});

function server(flows: Record<string, unknown>[], exported: unknown[] | 'refused') {
  const asked: string[] = [];
  const source = createApiDataSource(
    new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async input => {
        const path = String(input).replace('/api/flows', '');
        asked.push(path);
        if (path === '/v1/flows') return Response.json({ flows });
        if (path === '/v1/config/export' && exported !== 'refused') {
          return Response.json({ resources: { flows: exported } });
        }
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      },
    }),
  );
  return { source, asked };
}

describe('the automations list', () => {
  it('asks only for the list when the server says what starts each one', async () => {
    const { source, asked } = server(
      [
        { slug: 'held', title: 'Hold', status: 'active', trigger: { type: 'connections_event', event_name: 'order_created' }, last_run: null },
        { slug: 'blank', title: 'Blank', status: 'draft', trigger: null, last_run: null },
      ],
      [],
    );
    const rows = await loadAutomations(source);
    expect(asked).toEqual(['/v1/flows']);
    expect(rows.map(row => row.trigger?.eventName)).toEqual(['order_created', undefined]);
    expect(rows.map(row => row.lastRun)).toEqual([null, null]);
  });

  it('reads what starts it from the definition when the server does not say', async () => {
    const { source } = server(
      [{ slug: 'held', title: 'Hold', status: 'active' }],
      [definition('held', { type: 'connections_event', eventName: 'order_paid' })],
    );
    const [row] = await loadAutomations(source);
    expect(row?.trigger).toEqual({ type: 'connections_event', eventName: 'order_paid' });
    expect(row?.lastRun).toBeUndefined();
  });

  it('still lists the automations when the definitions are refused', async () => {
    const { source } = server([{ slug: 'held', title: 'Hold', status: 'active' }], 'refused');
    expect(await loadAutomations(source)).toEqual([{ slug: 'held', title: 'Hold', status: 'active' }]);
  });
});

describe('words on the list', () => {
  const events = BUILTIN_ESTATE_MANIFESTS.flatMap(manifest =>
    manifest.triggers.map(trigger => ({ app: manifest.appSlug, name: trigger.eventName })),
  );

  it('says what every app event means, beside the app that sends it', () => {
    for (const { app, name } of events) {
      const said = startsWhen({ type: 'connections_event', eventName: name });
      expect(said.app, name).toBe(app);
      expect(said.words, name).not.toBe('When an app reports something');
    }
  });

  it('never shows a raw name for something it does not know', () => {
    expect(startsWhen({ type: 'connections_event', eventName: 'x_y_z' })).toEqual({ words: 'When an app reports something' });
    expect(startsWhen({ type: 'quantum' })).toEqual({ words: 'Starts another way' });
    expect(flowState('mystery').label).toBe('Unknown');
    expect(runResult('mystery').label).toBe('Result not known');
  });

  it('has words for every way a template starts', () => {
    for (const { definition: flow } of listAllStudioTemplates()) {
      expect(startsWhen(flow.trigger).words, flow.slug).not.toMatch(/another way|reports something/);
    }
  });

  it('names the service that sends a web request', () => {
    expect(startsWhen({ type: 'webhook', provider: 'stripe' })).toEqual({ app: 'stripe', words: 'When Stripe sends an update' });
    expect(startsWhen({ type: 'webhook', provider: 'slack' }).words).toBe('When Slack sends an update');
    expect(startsWhen({ type: 'webhook' })).toEqual({ words: 'When another system sends data' });
  });

  it('names the states and results the server writes', () => {
    expect(['active', 'inactive', 'draft'].map(status => flowState(status).label)).toEqual(['On', 'Paused', 'Draft']);
    expect(runResult('waiting_approval')).toEqual({ label: 'Waiting for approval', tone: 'waiting' });
    expect(runResult('start_failed')).toEqual({ label: 'Did not start', tone: 'failed' });
  });

  it('writes a time the way a person would say it', () => {
    const now = new Date(2026, 11, 23, 12, 0);
    const said = (...parts: [number, number, number, number, number]) => whenText(new Date(...parts).toISOString(), now);
    expect(said(2026, 11, 23, 11, 59)).toBe('1 min ago');
    expect(said(2026, 11, 23, 12, 5)).toBe('Just now');
    expect(said(2026, 11, 23, 9, 42)).toBe('Today, 09:42');
    expect(said(2026, 11, 22, 16, 40)).toBe('Yesterday, 16:40');
    expect(said(2026, 11, 19, 8, 0)).toBe('19 Dec');
    expect(said(2025, 11, 19, 8, 0)).toBe('19 Dec 2025');
  });
});
