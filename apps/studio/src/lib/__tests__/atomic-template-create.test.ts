import { describe, expect, it } from 'vitest';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { listAllStudioTemplates } from '../standalone-catalog';
import type { StudioFlow } from '../types';

interface Call { method: string; path: string; body?: Record<string, unknown> }
type Handler = (call: Call) => { status: number; payload: unknown } | undefined;

function dataSourceWith(handler: Handler) {
  const calls: Call[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? 'GET',
      path: new URL(String(input)).pathname,
      ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
    };
    calls.push(call);
    const { status, payload } = handler(call) ?? { status: 404, payload: { error: 'not_found' } };
    return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, ds: createApiDataSource(new FlowsApiClient({ baseUrl: 'http://127.0.0.1:4101', fetch: fetcher })) };
}
const posts = (calls: Call[]) => calls.filter(call => call.method === 'POST').map(call => call.path);
const atomicServer: Handler = call =>
  call.method === 'POST' && call.path === '/v1/flows'
    ? { status: 201, payload: { slug: call.body?.slug, version: { id: `ver_${String(call.body?.slug)}`, version_num: 1 } } }
    : undefined;

describe('atomic flow creation', () => {
  it('creates every built-in template with one request carrying its definition', async () => {
    const templates = listAllStudioTemplates();
    expect(templates.length).toBeGreaterThanOrEqual(15);
    for (const template of templates) {
      const { calls, ds } = dataSourceWith(atomicServer);
      const slug = `${template.slug}-copy`;
      const created = await ds.createFlowFromTemplate!(template.slug, slug, 'My copy');
      expect(posts(calls)).toEqual(['/v1/flows']);
      expect(calls[0]!.body).toMatchObject({ slug, title: 'My copy', definition: { slug, title: 'My copy' } });
      const original = template.definition as unknown as StudioFlow;
      const { positions: _positions, ...ui } = original.ui ?? {};
      expect(created).toEqual({ ...original, slug, title: 'My copy', ui: { ...ui, direction: 'down' } });
      expect(calls[0]!.body?.definition).toEqual(created);
      expect(ds.getLoadedVersionId!(slug)).toBe(`ver_${slug}`);
      expect(await ds.getFlow(slug)).toEqual(created);
    }
  });

  it('creates a new flow atomically and surfaces a rejected definition without a second request', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'blank-flow',
      title: 'Blank flow',
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    };
    const ok = dataSourceWith(atomicServer);
    await ok.ds.createNewFlow!(flow);
    expect(posts(ok.calls)).toEqual(['/v1/flows']);
    expect(ok.calls[0]!.body).toMatchObject({ slug: 'blank-flow', definition: flow });
    expect(ok.ds.getLoadedVersionId!('blank-flow')).toBe('ver_blank-flow');

    const rejected = dataSourceWith(() => ({ status: 422, payload: { ok: false, findings: [] } }));
    await expect(rejected.ds.createNewFlow!(flow)).rejects.toMatchObject({ status: 422 });
    expect(posts(rejected.calls)).toEqual(['/v1/flows']);
    expect(rejected.ds.getLoadedVersionId!('blank-flow')).toBeUndefined();
  });

  it('saves a draft on a new slug with one atomic request and on an existing slug with a version request', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'first-save',
      title: 'First save',
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    };
    const existing: string[] = [];
    const { calls, ds } = dataSourceWith(call => {
      if (call.method === 'GET' && call.path === '/v1/flows') return { status: 200, payload: { flows: existing.map(slug => ({ slug })) } };
      if (call.method === 'POST' && call.path === '/v1/flows/first-save/versions') return { status: 201, payload: { id: 'ver_second' } };
      const created = atomicServer(call);
      if (created) existing.push(String(call.body?.slug));
      return created;
    });

    expect(await ds.saveDraft(flow)).toEqual(flow);
    expect(posts(calls)).toEqual(['/v1/flows']);
    expect(calls.find(call => call.method === 'POST')!.body).toMatchObject({ slug: 'first-save', title: 'First save', definition: flow });
    expect(ds.getLoadedVersionId!('first-save')).toBe('ver_first-save');

    await ds.saveDraft({ ...flow, title: 'Second save' });
    expect(posts(calls)).toEqual(['/v1/flows', '/v1/flows/first-save/versions']);
    expect(ds.getLoadedVersionId!('first-save')).toBe('ver_second');

    const rejected = dataSourceWith(call =>
      call.method === 'GET' && call.path === '/v1/flows' ? { status: 200, payload: { flows: [] } } : { status: 422, payload: { ok: false, findings: [] } });
    await expect(rejected.ds.saveDraft(flow)).rejects.toMatchObject({ status: 422 });
    expect(posts(rejected.calls)).toEqual(['/v1/flows']);
  });

  it('saves the first version separately when the server response has no version', async () => {
    const template = listAllStudioTemplates()[0]!;
    const { calls, ds } = dataSourceWith(call => {
      if (call.method !== 'POST') return undefined;
      return call.path === '/v1/flows'
        ? { status: 201, payload: { slug: call.body?.slug } }
        : { status: 201, payload: { id: 'ver_legacy' } };
    });
    await ds.createFlowFromTemplate!(template.slug, 'older-server', 'Copy');
    expect(posts(calls)).toEqual(['/v1/flows', '/v1/flows/older-server/versions']);
    expect(ds.getLoadedVersionId!('older-server')).toBe('ver_legacy');
  });
});

describe('flows that have no saved version', () => {
  const saved: StudioFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'saved',
    title: 'Saved',
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const server: Handler = call => {
    if (call.method !== 'GET') return undefined;
    if (call.path === '/v1/config/export') return { status: 200, payload: { resources: { flows: [] } } };
    if (call.path === '/v1/flows') {
      return { status: 200, payload: { flows: [{ slug: 'orphan', title: 'Orphaned copy', status: 'draft' }, { slug: 'saved', title: 'Saved', status: 'draft' }] } };
    }
    if (call.path === '/v1/flows/orphan') return { status: 200, payload: { slug: 'orphan', title: 'Orphaned copy', description: null, pin_data: {} } };
    if (call.path === '/v1/flows/saved') return { status: 200, payload: { slug: 'saved', loaded_version_id: 'ver_saved', definition: saved, pin_data: {} } };
    return undefined;
  };

  it('lists the directory with an editable draft in place of the missing definition', async () => {
    const flows = await dataSourceWith(server).ds.listFlows();
    expect(flows.map(flow => flow.slug).sort()).toEqual(['orphan', 'saved']);
    expect(flows.find(flow => flow.slug === 'orphan')).toMatchObject({ title: 'Orphaned copy', trigger: { type: 'manual' } });
  });

  it('opens the flow as an editable draft with no loaded version', async () => {
    const { ds } = dataSourceWith(server);
    const flow = await ds.getFlow('orphan');
    expect(flow).toMatchObject({ slug: 'orphan', title: 'Orphaned copy', schema: 'archway.flows.definition.v1' });
    expect(flow.nodes.length).toBeGreaterThan(0);
    expect(ds.getLoadedVersionId!('orphan')).toBeUndefined();
  });
});
