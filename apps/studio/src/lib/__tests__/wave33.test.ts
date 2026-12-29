import { describe, expect, it } from 'vitest';
import { exportFlowsConfig, validateFlowsConfig } from '@archwayai/flows-config';
import { BUILTIN_ESTATE_MANIFESTS, listFlowTemplates, type ExtensionManifest } from '@archwayai/flows-extensions';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { flowToReactFlow, reactFlowToFlow } from '../graph';
import { planStudioConfig } from '../gitops';
import { buildNodePalette } from '../palette';
import { createStandaloneDataSource } from '../standalone-catalog';
import type { StudioFlow } from '../types';
import { computeUpstreamPaths, upstreamIds, validateExpressionPreview } from '../upstream-schema';

const templates = listFlowTemplates();
const manifests = BUILTIN_ESTATE_MANIFESTS as unknown as ExtensionManifest[];
describe('Wave 3.3', () => {
  it.each(templates)('preserves $slug through graph editing and config export', template => {
    const flow = structuredClone(template.definition) as unknown as StudioFlow;
    const graph = flowToReactFlow(flow);
    expect(reactFlowToFlow(graph.nodes, graph.edges, flow)).toEqual(flow);
    const edited = reactFlowToFlow(graph.nodes.map((node, i) => i === 0 ? { ...node, data: { ...node.data, node: { ...node.data.node, title: 'Edited trigger' } } } : node), graph.edges, flow);
    const exported = exportFlowsConfig({ flows: [edited] });
    expect(validateFlowsConfig(exported).ok).toBe(true);
    const imported = JSON.parse(JSON.stringify(exported));
    const restored = imported.resources.flows[0] as StudioFlow;
    const next = flowToReactFlow(restored);
    expect(exportFlowsConfig({ flows: [reactFlowToFlow(next.nodes, next.edges, restored)] }).content_sha256).toBe(exported.content_sha256);
  });
  it('isolates strict ancestors through cycles and suppresses prototype paths', () => {
    const flow: StudioFlow = { schema: 'archway.flows.definition.v1', slug: 'sample-flow', title: 'Sample', trigger: { id: 'trigger', type: 'webhook' }, nodes: [{ id: 'a', type: 'transform' }, { id: 'b', type: 'noop' }, { id: 'sibling', type: 'noop' }, { id: 'downstream', type: 'noop' }], edges: [{ from: 'trigger', port: 'out', to: 'a' }, { from: 'a', port: 'out', to: 'b' }, { from: 'b', port: 'out', to: 'a' }, { from: 'trigger', port: 'out', to: 'sibling' }, { from: 'b', port: 'out', to: 'downstream' }], pinData: { a: JSON.parse('{"safe":{"value":1},"__proto__":{"bad":2},"constructor":{"x":1}}') } };
    const paths = computeUpstreamPaths(flow, 'b', manifests).map(item => item.path);
    expect(paths).toContain('steps.a.output.safe.value');
    expect(paths.some(path => /__proto__|constructor|prototype|steps\.b\.|steps\.sibling\.|steps\.downstream\./.test(path))).toBe(false);
    const ancestors = [...upstreamIds(flow, 'b')];
    expect(ancestors).toEqual(expect.arrayContaining(['a', 'trigger']));
    expect(ancestors).not.toContain('sibling'); expect(ancestors).not.toContain('downstream');
    expect(computeUpstreamPaths({ ...flow, pinData: {} }, 'b', manifests, [{ nodeId: 'a', status: 'succeeded', output: { nested: { id: 'x' } } }]).map(x => x.path)).toContain('steps.a.output.nested.id');
  });
  it('expands trigger and tool schemas across the estate manifests', () => {
    let checked = 0;
    for (const manifest of manifests) {
      const trigger = manifest.triggers[0]; const tool = manifest.queries[0] ?? manifest.actions[0];
      if (!trigger || !tool) continue;
      checked++;
      const flow: StudioFlow = { schema: 'archway.flows.definition.v1', slug: 'sample-flow', title: 'Sample', trigger: { id: 't', type: 'connections_event', eventName: trigger.eventName }, nodes: [{ id: 'tool', type: 'connect_tool', tool: tool.connectToolName ?? tool.toolOrOperation }, { id: 'end', type: 'noop' }], edges: [{ from: 't', port: 'out', to: 'tool' }, { from: 'tool', port: 'out', to: 'end' }] };
      const paths = computeUpstreamPaths(flow, 'end', manifests).map(x => x.path);
      expect(paths).toContain('trigger.event_id');
      for (const key of Object.keys(trigger.propertiesSchema.properties ?? {})) expect(paths).toContain(`trigger.properties.${key}`);
      for (const key of Object.keys(tool.outputSchema.properties ?? {})) expect(paths).toContain(`steps.tool.output.${key}`);
    }
    expect(checked).toBeGreaterThan(0);
  });
  it('validates expression syntax and upstream references', () => {
    expect(validateExpressionPreview('concat(trigger.event_id, steps.a.output.id)', ['a']).ok).toBe(true);
    for (const source of ['steps.b.output.id', 'trigger.__proto__.x', 'concat(trigger.id', 'unknown.path', 'trigger.id +']) expect(validateExpressionPreview(source, ['a']).ok).toBe(false);
  });
  it('rejects secrets in pins and simulates safe pinned data without writes', async () => {
    const ds = createStandaloneDataSource();
    const flow: StudioFlow = { schema: 'archway.flows.definition.v1', slug: 'fixture-flow', title: 'Fixture', tenant: { connectProfileSlug: 'store-primary' }, trigger: { id: 'start', type: 'manual' }, nodes: [{ id: 'done', type: 'noop' }], edges: [{ from: 'start', port: 'out', to: 'done' }] };
    await ds.saveDraft(flow);
    const syntheticStripeKey = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
    const syntheticGithubToken = ['ghp', '123456789012345678901234567890123456'].join('_');
    for (const token of [syntheticStripeKey, syntheticGithubToken, ['Bearer', 'abcdefghijklmnopqrstuvwxyz123456'].join(' ')]) await expect(ds.setPinData!(flow.slug, 'done', { token })).rejects.toThrow();
    for (const id of ['__proto__', 'constructor', 'prototype']) await expect(ds.setPinData!(flow.slug, id, {})).rejects.toThrow();
    await ds.setPinData!(flow.slug, 'done', { value: 42 });
    await ds.publishFlow(flow.slug);
    expect((await ds.getFlow(flow.slug)).pinData?.done).toEqual({ value: 42 });
    expect((await ds.listVersions!(flow.slug)).at(-1)?.published).toBe(true);
    const run = await ds.simulateFlow(flow.slug);
    expect(run.executedExternalWrites).toBe(0); expect(run.steps?.find(step => step.nodeId === 'done')).toMatchObject({ usedPinData: true, output: { value: 42 } });
  });
  it('plans updates against all workspace flows without deleting unmanaged flows', () => {
    const first = structuredClone(templates[0]!.definition) as unknown as StudioFlow;
    const second = structuredClone(templates[1]!.definition) as unknown as StudioFlow;
    const desired = exportFlowsConfig({ flows: [{ ...first, title: 'Updated' }] });
    const plan = planStudioConfig([first, second], desired);
    expect(plan.ok).toBe(true);
    if (plan.ok) { expect(plan.operations).toEqual([{ resource: 'flow', action: 'update', slug: first.slug }]); expect(plan.unmanaged).toEqual([{ resource: 'flow', slug: second.slug }]); }
  });
  it('publishes the exact standalone snapshot even if a newer draft was saved', async () => {
    const ds = createStandaloneDataSource();
    const flow = await ds.getFlow('commerce-vip-tier-tag');
    const first = ds.saveDraftWithVersion!(flow);
    await ds.saveDraft({ ...flow, title: 'Later draft' });
    const saved = await first;
    saved.flow.title = 'Local edit';
    await ds.publishFlow(flow.slug, saved.versionId);
    expect(await ds.getFlow(flow.slug)).toEqual(flow);
    expect(await ds.listVersions!(flow.slug)).toMatchObject([
      { id: saved.versionId, published: true, definition: flow },
      { published: false, definition: { title: 'Later draft' } },
    ]);
  });
  it('saves, publishes, and rolls back immutable versions', async () => {
    const ds = createStandaloneDataSource(); const flow = await ds.getFlow(templates[0]!.slug);
    await ds.saveDraft(flow); await ds.saveDraft({ ...flow, title: 'Changed' });
    const versions = await ds.listVersions!(flow.slug); await ds.publishFlow(flow.slug, versions[1]!.id);
    expect((await ds.getFlow(flow.slug)).title).toBe('Changed');
    await ds.publishFlow(flow.slug, versions[0]!.id);
    expect((await ds.getFlow(flow.slug)).title).toBe(flow.title);
    expect((await ds.listVersions!(flow.slug)).map(v => v.published)).toEqual([true, false]);
  });
  it('accepts same-origin API bases and sends version and fixture payloads', async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    const client = new FlowsApiClient({ baseUrl: '/api/flows', fetch: async (input, init) => { calls.push({ url: String(input), method: init?.method, body: String(init?.body) }); return new Response('{}'); } });
    await client.setPinData('sample-flow', 'node_1', { value: 3 }); await client.publishFlow('sample-flow', 'version-2');
    expect(calls[0]).toMatchObject({ url: '/api/flows/v1/flows/sample-flow/pin-data/node_1', method: 'PUT', body: '{"value":3}' });
    expect(calls[1]?.body).toBe('{"flow_version_id":"version-2"}');
    for (const base of ['https://flows.example.com/api', 'http://127.0.0.1:4100']) expect(() => new FlowsApiClient(base)).not.toThrow();
    for (const base of ['javascript:alert(1)', '//evil.com', '/api\\evil', '/api?x=1', '/api#x', '/api/%2e%2e/evil']) expect(() => new FlowsApiClient(base)).toThrow();
  });
  it('validates connected pins before network calls, clears pins, lists versions, and simulates the updated draft', async () => {
    const calls: { url: string; method?: string; body: unknown }[] = [];
    const flow = { schema: 'archway.flows.definition.v1', slug: 'sample-flow', title: 'Sample', trigger: { id: 'start', type: 'manual' }, nodes: [{ id: 'done', type: 'noop' }], edges: [] } as StudioFlow;
    const client = new FlowsApiClient({ baseUrl: '/api', fetch: async (input, init) => {
      const url = String(input); const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: init?.method, body });
      if (url.endsWith('/v1/flows')) return Response.json({ flows: [{ slug: 'sample-flow' }] });
      if (url.endsWith('/v1/flows/sample-flow')) return Response.json({ slug: 'sample-flow', definition: flow, pin_data: { done: { value: 99 } } });
      if (url.endsWith('/versions') && init?.method === 'POST') return Response.json({ id: 'v1' });
      if (url.endsWith('/versions')) return Response.json({ versions: [{ id: 'v1', version_num: 1, published_at: '2026-12-20T00:00:00Z', content_sha256: 'abc', definition_json: flow, published: true }] });
      if (url.endsWith('/simulate')) return Response.json({ finalStatus: 'succeeded', executedExternalWrites: 0, steps: [] });
      return Response.json({});
    } });
    const ds = createApiDataSource(client);
    expect((await ds.getFlow(flow.slug)).pinData?.done).toEqual({ value: 99 });
    const versions = await ds.listVersions!(flow.slug);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ id: 'v1', version: 1, published: true });
    await ds.saveDraft(flow);
    const before = calls.length;
    const syntheticStripeKey = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
    await expect(ds.setPinData!(flow.slug, 'done', { token: syntheticStripeKey })).rejects.toThrow();
    for (const id of ['__proto__', 'constructor', 'prototype']) await expect(ds.setPinData!(flow.slug, id, {})).rejects.toThrow();
    expect(calls).toHaveLength(before);
    await ds.setPinData!(flow.slug, 'done', { value: 42 });
    await ds.simulateFlow(flow.slug);
    expect(calls.at(-1)?.body).toMatchObject({ flow_version_id: 'v1', pinData: { done: { value: 42 } } });
    expect((await ds.getFlow(flow.slug)).pinData?.done).toEqual({ value: 42 });
    await ds.setPinData!(flow.slug, 'done', null);
    expect(calls.at(-1)).toMatchObject({ url: '/api/v1/flows/sample-flow/pin-data/done', method: 'DELETE' });
    expect((await ds.getFlow(flow.slug)).pinData?.done).toBeUndefined();
    await ds.publishFlow(flow.slug);
    expect(calls.at(-1)).toMatchObject({ url: '/api/v1/flows/sample-flow/publish', method: 'POST', body: { flow_version_id: 'v1' } });
  });
  it('suppresses negative step and run durations from out-of-order timestamps', async () => {
    const client = new FlowsApiClient({
      baseUrl: '/api',
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith('/steps')) {
          return Response.json({ steps: [{ node_id: 'step_a', status: 'succeeded', started_at: '2026-12-20T00:00:02.000Z', finished_at: '2026-12-20T00:00:01.000Z' }] });
        }
        return Response.json({ id: 'run-1', flow_slug: 'sample-flow', status: 'succeeded', started_at: '2026-12-20T00:00:02.000Z', finished_at: '2026-12-20T00:00:01.000Z' });
      },
    });
    const ds = createApiDataSource(client);
    const run = await ds.getRun('run-1');
    expect(run.flowSlug).toBe('sample-flow');
    expect(run.durationMs).toBeUndefined();
    const steps = await ds.getRunSteps('run-1');
    expect(steps[0]?.durationMs).toBeUndefined();
  });
  it('skips malformed manifests and keeps valid palette items', () => {
    const warnings: string[] = [];
    const palette = buildNodePalette([{} as ExtensionManifest, manifests[0]!], [], warning => warnings.push(warning));
    expect(warnings.length).toBeGreaterThan(0);
    expect(palette.some(item => item.appSlug === manifests[0]!.appSlug)).toBe(true);
  });
});
