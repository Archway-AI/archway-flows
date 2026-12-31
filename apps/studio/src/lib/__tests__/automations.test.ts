import { describe, expect, it } from 'vitest';
import { BUILTIN_ESTATE_MANIFESTS } from '@archwayai/flows-extensions';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { flowState, loadAutomations, startsWhen } from '../automations';
import { listAllStudioTemplates } from '../standalone-catalog';

const definition = (slug: string, trigger: Record<string, unknown>) => ({
  schema: 'archway.flows.definition.v1',
  slug,
  title: slug,
  trigger: { id: 'start', ...trigger },
  nodes: [],
  edges: [],
});

function server(flows: Record<string, unknown>[], exported: unknown[] | 'refused', draft?: ReturnType<typeof definition>) {
  const asked: string[] = [];
  const source = createApiDataSource(
    new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async input => {
        const path = String(input).replace('/api/flows', '');
        asked.push(path);
        if (path === '/v1/flows') return Response.json({ flows });
        if (draft && path === '/v1/flows/' + draft.slug) return Response.json({ definition: draft });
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

  it('uses the existing list for older servers and requests details only for missing triggers', async () => {
    const { source, asked } = server(
      [
        { slug: 'old', title: 'Old', status: 'active' },
        { slug: 'new', title: 'New', status: 'active', trigger: { type: 'manual' } },
      ],
      [definition('old', { type: 'connections_event', eventName: 'order_paid' })],
    );
    const rows = await loadAutomations(source);
    expect(rows.map(row => row.trigger?.type)).toEqual(['connections_event', 'manual']);
    expect(asked).toEqual(['/v1/flows', '/v1/config/export']);
  });

  it('reads a draft missing from the export and refreshes the list for the next visit', async () => {
    const { source, asked } = server(
      [{ slug: 'old', title: 'Old', status: 'draft' }],
      [],
      definition('old', { type: 'manual' }),
    );
    for (let visit = 0; visit < 2; visit++) {
      const [row] = await loadAutomations(source);
      expect(row?.trigger).toEqual({ type: 'manual' });
      expect(asked.splice(0)).toEqual(['/v1/flows', '/v1/config/export', '/v1/flows/old']);
    }
    expect((await source.listFlows()).map(flow => flow.slug)).toEqual(['old']);
    expect(asked.sort()).toEqual(['/v1/config/export', '/v1/flows', '/v1/flows/old']);
  });

  it('does not turn a malformed address into a draft lookup', async () => {
    const { source, asked } = server([{ slug: 42, title: 'Unaddressed', status: 'draft' }], []);
    const [row] = await loadAutomations(source);
    expect(row?.trigger).toBeUndefined();
    expect(asked).toEqual(['/v1/flows', '/v1/config/export']);
  });

  it('keeps the list usable but refuses an incomplete import comparison', async () => {
    const { source } = server([
      { slug: 'good', title: 'Readable', status: 'active' },
      { slug: 'lost', title: 'Unavailable', status: 'draft' },
      { slug: 'also-lost', title: 'Another', status: 'draft' },
    ], [definition('good', { type: 'manual' })]);
    const rows = await loadAutomations(source);
    expect(rows.map(row => row.trigger?.type)).toEqual(['manual', undefined, undefined]);
    await expect(source.listFlows()).rejects.toThrow('Could not load 2 automations. Unavailable, Another.');
  });

  it('reports one missing address when comparing the whole workspace', async () => {
    const { source, asked } = server([{ slug: 42, title: 'No address', status: 'draft' }], []);
    await expect(source.listFlows()).rejects.toThrow('Could not load 1 automation. No address.');
    expect(asked.sort()).toEqual(['/v1/config/export', '/v1/flows']);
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

  it('names the states the server writes', () => {
    expect(['active', 'inactive', 'draft'].map(status => flowState(status).label)).toEqual(['On', 'Paused', 'Draft']);
  });
});
