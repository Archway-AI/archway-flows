import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CodeNodeEditor, CodePreviewOutput } from '../../components/CodeNodeEditor';
import { CredentialMappingChecklist, ImportGraphPreviewSvg, LiquidTranslationTable } from '../../components/ImportFlowModal';
import { JsonTreeDiff } from '../../components/JsonTreeDiff';
import { ProvenanceDrawerView } from '../../components/ProvenanceDrawer';
import { ShadowGateView, resolveShadowGateOutcome } from '../../components/PublishShadowGateModal';
import { RecentEventsPanel } from '../../components/TriggerTesterModal';
import {
  buildInputSuggestions,
  buildPreviewInput,
  executeCodePreview,
  filterInputSuggestions,
  insertAtSelection,
  runCodePreview,
  stripTypeScript,
  tokenizeCode,
  DEFAULT_CODE_PREVIEW_LIMITS,
  type CodePreviewRunner,
} from '../code-editor-utils';
import {
  applyCredentialMappingDrafts,
  buildImportGraphPreview,
  createCredentialMappingDrafts,
  previewStudioImport,
  resolveCredentialMappingRows,
} from '../import-flow';
import { diffJsonTree, filterDiffTree } from '../json-tree-diff';
import { applyRecentEventToDrafts, describeRecentEvent, formatRecentEventTimestamp } from '../trigger-tester';
import type { StudioFlow, StudioNode } from '../types';
import {
  buildVerifyBundleCommand,
  createWave5cClient,
  normalizeProvenanceBundle,
  normalizeRecentEvents,
  normalizeShadowReplayResponse,
  provenanceBundleFileName,
  Wave5cApiError,
} from '../wave5c-api';

const noop = () => undefined;
const inlineRunner: CodePreviewRunner = async request => executeCodePreview(request);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('Wave 5C CodeNodeEditor utilities', () => {
  it('tokenizes losslessly into colored kinds', () => {
    const source = "const total = input.trigger.qty * 2; // note\nreturn 'ok' + `t${total}`;";
    const tokens = tokenizeCode(source);
    expect(tokens.map(token => token.text).join('')).toBe(source);
    const kinds = new Set(tokens.map(token => token.kind));
    for (const kind of ['keyword', 'builtin', 'number', 'string', 'comment', 'identifier', 'punctuation']) expect(kinds.has(kind as never)).toBe(true);
    expect(tokenizeCode("'open").find(token => token.kind === 'string')?.unterminated).toBe(true);
  });

  it('strips TypeScript annotations and keeps runtime behavior', () => {
    const source = [
      'interface Row { id: string; qty: number }',
      "type Mode = 'a' | 'b';",
      'function total(rows: Row[], mode: Mode = "a", scale?: number): number {',
      '  return rows.reduce((sum: number, row: Row) => sum + row.qty * (scale ?? 1), 0);',
      '}',
      'const rows = input.trigger.rows as Row[];',
      'const label: string = rows.length > 0 ? "some" : "none";',
      'const first = rows[0]!.id;',
      'return { total: total(rows), label, first };',
    ].join('\n');
    const stripped = stripTypeScript(source);
    expect(stripped.ok).toBe(true);
    if (!stripped.ok) return;
    expect(stripped.code).not.toMatch(/interface|: number|: string|as Row|\[0\]!/);
    expect(stripped.code).toContain('"some" : "none"');
    const run = executeCodePreview({ code: stripped.code, input: { trigger: { rows: [{ id: 'r1', qty: 2 }, { id: 'r2', qty: 3 }] } }, limits: DEFAULT_CODE_PREVIEW_LIMITS });
    expect(run.ok, run.error).toBe(true);
    expect(JSON.parse(run.returnJson!)).toEqual({ total: 5, label: 'some', first: 'r1' });
  });

  it('keeps object literal colons, ternaries, and import-style renames intact', () => {
    const stripped = stripTypeScript('const a = { k: 1 };\nconst b = a.k ? { x: 1 } : { y: 2 };\nreturn b;');
    expect(stripped).toEqual({ ok: true, code: 'const a = { k: 1 };\nconst b = a.k ? { x: 1 } : { y: 2 };\nreturn b;' });
  });

  it('reports malformed TypeScript with position', () => {
    const unclosed = stripTypeScript('function f(a: number {\n  return a;\n}');
    expect(unclosed.ok).toBe(false);
    const unterminated = stripTypeScript("const a: string = 'oops;\nreturn a;");
    expect(unterminated.ok).toBe(false);
    if (!unterminated.ok) expect(unterminated.line).toBe(1);
    const enumeration = stripTypeScript('enum Color { Red }\nreturn 1;');
    expect(enumeration.ok).toBe(false);
    if (!enumeration.ok) expect(enumeration.error).toMatch(/enum/);
    const missingType = stripTypeScript('const a: = 1;');
    expect(missingType.ok).toBe(false);
  });

  it('runs previews with console capture, JSON return, timing, and caps', async () => {
    const input = { trigger: { name: 'Ada' }, steps: {}, vars: {} };
    const ok = await runCodePreview('console.log("hi", input.trigger.name);\nconsole.warn({ a: 1 });\nreturn { greeting: "hello " + input.trigger.name };', 'javascript', input, { runner: inlineRunner });
    expect(ok.stage).toBe('run');
    if (ok.stage !== 'run') return;
    expect(ok.ok).toBe(true);
    expect(ok.logs).toEqual([
      { level: 'log', text: 'hi Ada' },
      { level: 'warn', text: '{"a":1}' },
    ]);
    expect(JSON.parse(ok.returnJson!)).toEqual({ greeting: 'hello Ada' });
    expect(ok.durationMs).toBeGreaterThanOrEqual(0);

    const capped = await runCodePreview('for (let i = 0; i < 500; i += 1) console.log(i);\nreturn "x".repeat(100);', 'javascript', {}, {
      runner: inlineRunner,
      limits: { maxLogEntries: 5, maxOutputChars: 20 },
    });
    expect(capped.stage === 'run' && capped.logs.length).toBe(5);
    expect(capped.stage === 'run' && capped.truncated).toBe(true);
    expect(capped.stage === 'run' && capped.returnJson?.length).toBe(20);

    const typed = await runCodePreview('const n: number = input.trigger.n;\nreturn n + 1;', 'typescript', { trigger: { n: 1 } }, { runner: inlineRunner });
    expect(typed.stage === 'run' && typed.returnJson).toBe('2');

    const bad = await runCodePreview('const a: = 1;', 'typescript', {}, { runner: inlineRunner });
    expect(bad.stage).toBe('strip');
    const syntax = await runCodePreview('return (;', 'javascript', {}, { runner: inlineRunner });
    expect(syntax.stage === 'run' && syntax.error).toMatch(/SyntaxError/);
    const thrown = await runCodePreview('throw new Error("boom");', 'javascript', {}, { runner: inlineRunner });
    expect(thrown.stage === 'run' && thrown.error).toContain('boom');
    const unavailable = await runCodePreview('return 1;', 'javascript', {}, { runner: null });
    expect(unavailable.stage).toBe('unavailable');
  });

  it('shadows DOM and network globals and mutation cannot reach the caller input', () => {
    const input = { trigger: { a: 1 } };
    const probe = executeCodePreview({
      code: 'return [typeof window, typeof document, typeof globalThis, typeof fetch, typeof process, typeof require];',
      input,
      limits: DEFAULT_CODE_PREVIEW_LIMITS,
    });
    expect(JSON.parse(probe.returnJson!)).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
    executeCodePreview({ code: 'input.trigger.a = 99; return 1;', input, limits: DEFAULT_CODE_PREVIEW_LIMITS });
    expect(input.trigger.a).toBe(1);
    const asyncResult = executeCodePreview({ code: 'return Promise.resolve(1);', input, limits: DEFAULT_CODE_PREVIEW_LIMITS });
    expect(asyncResult.ok).toBe(false);
    const circular = executeCodePreview({ code: 'const a = {}; a.a = a; return a;', input, limits: DEFAULT_CODE_PREVIEW_LIMITS });
    expect(circular.error).toMatch(/serializable/);
  });

  it('builds upstream input suggestions from pinData and inserts them at the cursor', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'code-demo',
      title: 'Code demo',
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'lookup', type: 'noop' }, { id: 'calc', type: 'code' }],
      edges: [{ from: 'start', port: 'out', to: 'lookup' }, { from: 'lookup', port: 'out', to: 'calc' }],
      pinData: { start: { orderId: 'o1' }, lookup: { customer: { tier: 'gold' } } },
    };
    const previewInput = buildPreviewInput(flow, 'calc');
    expect(previewInput.trigger).toEqual({ orderId: 'o1' });
    expect(previewInput.steps).toEqual({ lookup: { output: { customer: { tier: 'gold' } } } });
    const suggestions = buildInputSuggestions([
      { path: 'trigger.orderId', group: 'recorded', type: 'string', sampleValue: 'o1' },
      { path: 'steps.lookup.output.customer.tier', group: 'recorded', type: 'string', sourceId: 'lookup' },
      { path: 'now()', group: 'functions' },
    ]);
    expect(suggestions.map(item => item.insertText)).toEqual(['input.trigger.orderId', 'input.steps.lookup.output.customer.tier']);
    expect(filterInputSuggestions(suggestions, 'tier')).toHaveLength(1);
    expect(insertAtSelection('return ;', 7, 7, 'input.trigger.orderId')).toEqual({ value: 'return input.trigger.orderId;', cursor: 28 });
  });

  it('renders the editor with a language toggle, token spans, and the upstream picker', () => {
    const html = renderToStaticMarkup(
      <CodeNodeEditor
        value={'const a = 1;\nreturn "x";'}
        language="typescript"
        onChange={noop}
        onLanguageChange={noop}
        upstreamPaths={[{ path: 'trigger.orderId', group: 'recorded', type: 'string' }]}
        runner={inlineRunner}
      />,
    );
    expect(html).toContain('JavaScript');
    expect(html).toContain('TypeScript');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('w5c-tok-keyword');
    expect(html).toContain('w5c-tok-string');
    expect(html).toContain('Run preview');
    expect(html).toContain('input.trigger.orderId');
    const stripFailure = renderToStaticMarkup(<CodePreviewOutput result={{ stage: 'strip', ok: false, error: "Unclosed '('", line: 2, column: 3 }} />);
    expect(stripFailure).toContain('line 2, column 3');
  });
});

describe('Wave 5C JsonTreeDiff', () => {
  it('classifies added, removed, changed, and unchanged nodes', () => {
    const result = diffJsonTree({ a: 1, b: { c: 2, d: 3 }, gone: true, list: [1, 2] }, { a: 1, b: { c: 9, d: 3 }, fresh: 'x', list: [1, 2, 3] });
    expect(result.stats.added).toBeGreaterThanOrEqual(2);
    expect(result.stats.removed).toBe(1);
    expect(result.stats.changed).toBeGreaterThanOrEqual(1);
    expect(result.stats.unchanged).toBeGreaterThanOrEqual(2);
    const kinds = new Map(result.root.children!.map(child => [child.key, child.kind]));
    expect(kinds.get('a')).toBe('unchanged');
    expect(kinds.get('gone')).toBe('removed');
    expect(kinds.get('fresh')).toBe('added');
    expect(kinds.get('b')).toBe('changed');
    const onlyDifferences = filterDiffTree(result.root, true)!;
    expect(onlyDifferences.children!.some(child => child.key === 'a')).toBe(false);
  });

  it('applies depth and node caps safely', () => {
    const nest = (leaf: string) => {
      let value: unknown = leaf;
      for (let level = 0; level < 40; level += 1) value = { next: value };
      return value;
    };
    const depth = diffJsonTree(nest('a'), nest('b'), { maxDepth: 5 });
    expect(depth.truncated).toBe(true);
    const wide = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`k${index}`, index]));
    const nodes = diffJsonTree(wide, {}, { maxNodes: 50 });
    expect(nodes.truncated).toBe(true);
    expect(nodes.nodeCount).toBeLessThanOrEqual(60);
    expect(diffJsonTree({ ['__proto__']: 1 }, {}).root).toBeDefined();
  });

  it('renders collapsible nodes, the differences filter, and path copy', () => {
    const html = renderToStaticMarkup(<JsonTreeDiff before={{ a: 1, b: { c: 2 } }} after={{ a: 1, b: { c: 3 } }} />);
    expect(html).toMatch(/Show only differences/i);
    expect(html).toMatch(/aria-expanded/);
    expect(html).toMatch(/Copy path/i);
    expect(html).toContain('<del');
    expect(html).toContain('<ins');
  });
});

describe('Wave 5C shadow replay gate', () => {
  const rawResponse = {
    ok: true,
    flowSlug: 'order-router',
    candidateSource: 'draft',
    results: [
      { runId: 'run_1', historicalVersionId: 'v1', branchRouteDiff: { routesMatch: true, historicalNodes: ['a'], candidateNodes: ['a'] }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' }, blockedExternalWrites: 2 },
      { runId: 'run_2', branchRouteDiff: { routesMatch: false, divergedAtNodeId: 'b', historicalNodes: ['a', 'b'], candidateNodes: ['a', 'c'] }, statusDiff: { historicalStatus: 'succeeded', candidateStatus: 'succeeded' } },
      { runId: 'run_3', inconclusive: true, inconclusiveReasons: ['NO_PINNED_OUTPUT'], branchRouteDiff: {}, statusDiff: {} },
      { runId: 'run_4', branchRouteDiff: { routesMatch: true }, statusDiff: { newError: true, candidateErrors: ['boom'] } },
    ],
  };

  it('normalizes the API response into matched, diverged, skipped writes, inconclusive, and errors', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    expect(report.summary).toEqual({ total: 4, matched: 1, diverged: 1, skippedWrites: 2, inconclusive: 1, errors: 1 });
    expect(resolveShadowGateOutcome(report.summary)).toBe('diverged');
    expect(() => normalizeShadowReplayResponse({ ok: false })).toThrow(Wave5cApiError);
  });

  it('posts to shadow-replay with a 20 run cap', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createWave5cClient({
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return jsonResponse(rawResponse);
      },
    });
    const report = await client.runShadowReplay('order-router', { definition: { slug: 'order-router' }, limit: 500 });
    expect(report.runs).toHaveLength(4);
    expect(calls[0]!.url).toBe('/api/flows/v1/flows/order-router/shadow-replay');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body)).limit).toBe(20);
    await expect(client.runShadowReplay('../etc', {})).rejects.toBeInstanceOf(Wave5cApiError);
    const failing = createWave5cClient({ fetch: async () => jsonResponse({ error: 'nope' }, 403) });
    await expect(failing.runShadowReplay('order-router')).rejects.toMatchObject({ status: 403 });
  });

  it('shows counts, expandable run diffs, and Publish anyway versus Cancel and fix on divergence', () => {
    const report = normalizeShadowReplayResponse(rawResponse);
    const html = renderToStaticMarkup(
      <ShadowGateView
        state={{ phase: 'done', report }}
        flowTitle="Order router"
        limit={20}
        publishing={false}
        publishError=""
        acknowledged
        expandedRunIds={new Set(['run_2'])}
        onRun={noop}
        onPublish={noop}
        onClose={noop}
      />,
    );
    expect(html).toContain('last 20 production runs');
    for (const label of ['matched', 'diverged', 'inconclusive', 'errors']) expect(html).toContain(`<dt>${label}</dt>`);
    expect(html).toMatch(/Skipped writes/i);
    expect(html).toContain('Publish anyway');
    expect(html).toContain('Cancel and fix');
    expect(html).toContain('w5c-diff');
    const clean = renderToStaticMarkup(
      <ShadowGateView
        state={{ phase: 'done', report: normalizeShadowReplayResponse({ ok: true, results: [rawResponse.results[0]] }) }}
        flowTitle="Order router"
        limit={20}
        publishing={false}
        publishError=""
        onRun={noop}
        onPublish={noop}
        onClose={noop}
      />,
    );
    expect(clean).not.toContain('Publish anyway');
  });
});

describe('Wave 5C provenance drawer', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const bundle = {
    runId: 'run_42',
    flowSlug: 'order-router',
    flowVersionId: 'ver_7',
    runStatus: 'succeeded',
    definitionSha256: 'b'.repeat(64),
    bundleDigest: digest,
    signature: { algorithm: 'hmac-sha256', keyId: 'k1', digest: 'c'.repeat(64) },
    steps: [
      { seq: 2, nodeId: 'notify', status: 'succeeded', receiptId: 'rcpt_2', actionId: 'act_2' },
      { seq: 1, nodeId: 'start', status: 'succeeded', outputSha256: 'd'.repeat(64) },
    ],
  };

  it('normalizes, sorts the timeline, and flags verification', () => {
    const view = normalizeProvenanceBundle(bundle);
    expect(view.verification).toBe('verified');
    expect(view.timeline.map(step => step.nodeId)).toEqual(['start', 'notify']);
    expect(normalizeProvenanceBundle({ ...bundle, signature: undefined }).verification).toBe('unverified');
    expect(() => normalizeProvenanceBundle({ runId: 'x' })).toThrow(Wave5cApiError);
    expect(provenanceBundleFileName('run/../42')).toBe('run-run_.._42.provenance.json');
    expect(buildVerifyBundleCommand(view)).toContain('--expected-key-id k1');
    expect(buildVerifyBundleCommand({ runId: 'run_42' })).toContain('--allow-unsigned');
  });

  it('fetches the run bundle endpoint', async () => {
    const urls: string[] = [];
    const client = createWave5cClient({ fetch: async url => { urls.push(String(url)); return jsonResponse(bundle); } });
    expect((await client.fetchRunProvenance('run_42')).bundleDigest).toBe(digest);
    expect(urls[0]).toBe('/api/flows/v1/runs/run_42/bundle');
  });

  it('renders digest, badge, version, receipts, copy command, and download', () => {
    const html = renderToStaticMarkup(
      <ProvenanceDrawerView
        state={{ phase: 'ready', view: normalizeProvenanceBundle(bundle) }}
        runId="run_42"
        copyNotice=""
        onCopyCommand={noop}
        onDownload={noop}
        onRetry={noop}
        onClose={noop}
      />,
    );
    expect(html).toContain(digest);
    expect(html).toContain('ver_7');
    expect(html).toContain('rcpt_2');
    expect(html).toContain('Copy CLI verify command');
    expect(html).toContain('Download bundle JSON');
    expect(html).toMatch(/Verified/);
  });
});

describe('Wave 5C import upgrades', () => {
  const n8nDoc = {
    name: 'Order Sync',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {}, position: [0, 0] },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'GET', url: 'https://api.example.com/orders' },
        credentials: { httpHeaderAuth: { id: '1', name: 'Orders API' } },
        position: [200, 0],
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  };

  it('previews n8n credential mappings, applies Connect references, and rejects raw secrets', () => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify(n8nDoc), slug: 'order-sync' });
    if (preview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(preview.ok).toBe(true);
    expect(preview.credentialMappings.length).toBeGreaterThan(0);
    const drafts = createCredentialMappingDrafts(preview.credentialMappings);
    const resolved = resolveCredentialMappingRows(preview.credentialMappings, drafts);
    expect(resolved.rows).toHaveLength(preview.credentialMappings.length);
    const html = renderToStaticMarkup(<CredentialMappingChecklist rows={resolved.rows} profileConflict={resolved.profileConflict} onChange={noop} />);
    expect(html).toContain('Connect credentials');
    expect(html).toContain('connect:');
    const first = preview.credentialMappings[0]!;
    const applied = applyCredentialMappingDrafts(preview.definition!, preview.credentialMappings, drafts);
    expect(applied.ok).toBe(true);
    const rawSecret = ['sk', 'live', 'ABCDEFGHIJKLMNOP1234567890'].join('_');
    const rejected = applyCredentialMappingDrafts(preview.definition!, preview.credentialMappings, {
      ...drafts,
      [first.id]: { ...drafts[first.id]!, credentialRef: rawSecret },
    });
    expect(rejected.ok).toBe(false);
    const rejectedRows = resolveCredentialMappingRows(preview.credentialMappings, { ...drafts, [first.id]: { ...drafts[first.id]!, credentialRef: rawSecret } });
    expect(rejectedRows.rows[0]!.ready).toBe(false);
    expect(renderToStaticMarkup(<CredentialMappingChecklist rows={rejectedRows.rows} profileConflict="" onChange={noop} />)).toContain('w5c-import-inline-error');
  });

  it('renders a compact SVG graph before saving', () => {
    const preview = previewStudioImport({ tab: 'n8n', rawText: JSON.stringify(n8nDoc), slug: 'order-sync' });
    if (preview.kind !== 'flow' || !preview.graph) throw new Error('Expected graph');
    const html = renderToStaticMarkup(<ImportGraphPreviewSvg graph={preview.graph} />);
    expect(html).toContain('<svg');
    expect(html).toContain('role="img"');
    expect(html).toContain('w5c-import-graph-node');
    expect(buildImportGraphPreview(preview.definition!)!.nodes.length).toBeGreaterThan(1);
  });

  it('previews Shopify Flow Liquid translation with placeholder warnings', () => {
    const shopifyDoc = {
      name: 'Tag Large Orders',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'tag' },
        {
          id: 'tag',
          type: 'ACTION',
          action: 'shopify:send_http_request',
          properties: { method: 'POST', url: 'https://erp.example.com/orders', body: '{{ order.name }}' },
        },
      ],
    };
    const preview = previewStudioImport({ tab: 'shopify', rawText: JSON.stringify(shopifyDoc), slug: 'tag-large-orders' });
    if (preview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(preview.ok).toBe(true);
    expect(preview.liquidTranslations.length).toBeGreaterThan(0);
    const html = renderToStaticMarkup(<LiquidTranslationTable rows={preview.liquidTranslations} />);
    expect(html).toContain('Original Liquid');
    expect(html).toContain('{{ order.name }}');
  });
});

describe('Wave 5C trigger tester recent events', () => {
  const trigger: StudioNode = { id: 'start', type: 'webhook', provider: 'shopify' };
  const apiBody = {
    ok: true,
    flowSlug: 'order-router',
    eventName: 'shopify/orders/create',
    provider: 'shopify',
    events: [
      { eventId: 'evt_1', receivedAt: '2026-01-02T03:04:05.000Z', eventName: 'shopify/orders/create', payload: { id: 7, total: '10.00' }, matchedFilter: true, runId: 'run_1' },
      { eventId: 'evt_bad', receivedAt: '2026-01-02T03:04:06.000Z', payload: JSON.parse('{"__proto__": {"x": 1}}') },
      { receivedAt: '2026-01-02T03:04:07.000Z', payload: {} },
    ],
  };

  it('matches the recent-events response shape and drops unsafe samples', () => {
    const result = normalizeRecentEvents(apiBody);
    if (result.status !== 'ok') throw new Error('Expected ok');
    expect(result.events.map(event => event.eventId)).toEqual(['evt_1']);
    expect(result.provider).toBe('shopify');
    expect(normalizeRecentEvents({ ok: false }).status).toBe('unavailable');
  });

  it('falls back gracefully when the endpoint is missing', async () => {
    const urls: string[] = [];
    const missing = createWave5cClient({ fetch: async url => { urls.push(String(url)); return jsonResponse({ error: 'not_found' }, 404); } });
    const result = await missing.fetchRecentEvents('order-router');
    expect(result.status).toBe('unavailable');
    expect(urls[0]).toBe('/api/flows/v1/flows/order-router/recent-events');
    const offline = createWave5cClient({ fetch: async () => { throw new TypeError('offline'); } });
    expect((await offline.fetchRecentEvents('order-router')).status).toBe('unavailable');
  });

  it('turns an event into a draft patch and renders Use this event', () => {
    const applied = applyRecentEventToDrafts(trigger, { id: 7, total: '10.00' }, 'webhook');
    expect(applied.ok).toBe(true);
    if (applied.ok) expect(applied.patch.mode).toBe('webhook');
    expect(formatRecentEventTimestamp('2026-01-02T03:04:05.000Z')).toBe('2026-01-02 03:04:05 UTC');
    expect(formatRecentEventTimestamp('')).toBe('Unknown time');
    expect(describeRecentEvent({ eventId: 'evt_1' })).toBe('Event evt_1');
    const result = normalizeRecentEvents(apiBody);
    if (result.status !== 'ok') throw new Error('Expected ok');
    const html = renderToStaticMarkup(<RecentEventsPanel state={{ phase: 'ok', events: result.events }} onUse={noop} onRefresh={noop} />);
    expect(html).toContain('Use this event');
    const empty = renderToStaticMarkup(<RecentEventsPanel state={{ phase: 'ok', events: [] }} onUse={noop} onRefresh={noop} />);
    expect(empty).toContain('No recent events recorded yet');
    const unavailable = renderToStaticMarkup(<RecentEventsPanel state={{ phase: 'unavailable', reason: 'Not available yet.' }} onUse={noop} onRefresh={noop} />);
    expect(unavailable).toContain('Manual JSON and sample payload testing still work.');
  });
});

describe('Wave 5C hygiene', () => {
  const root = join(__dirname, '..', '..');
  const files = [
    'components/CodeNodeEditor.tsx',
    'components/JsonTreeDiff.tsx',
    'components/PublishShadowGateModal.tsx',
    'components/ProvenanceDrawer.tsx',
    'components/ImportFlowModal.tsx',
    'components/TriggerTesterModal.tsx',
    'lib/code-editor-utils.ts',
    'lib/json-tree-diff.ts',
    'lib/wave5c-api.ts',
    'lib/import-flow.ts',
    'lib/trigger-tester.ts',
  ];
  const cssFiles = ['wave5c.css', ...readdirSync(join(root, 'wave5c.parts')).filter(name => name.endsWith('.css')).map(name => `wave5c.parts/${name}`)];
  const read = (file: string) => readFileSync(join(root, file), 'utf8');

  it('has no comments, suppressions, hex colors, dangerous HTML, or private paths', () => {
    for (const file of files) {
      const source = read(file);
      expect(source, `${file} line comment`).not.toMatch(/^\s*\/\/|[;{}),]\s+\/\/\s/m);
      expect(source, `${file} block comment`).not.toMatch(/\/\*|\{\s*\/\*/);
      expect(source, `${file} todo`).not.toMatch(/\b(TODO|FIXME|XXX)\b/);
      expect(source, `${file} suppression`).not.toMatch(/@ts-(ignore|expect-error|nocheck)|eslint-disable|biome-ignore/);
      expect(source, `${file} html`).not.toContain('dangerouslySetInnerHTML');
      expect(source, `${file} private path`).not.toMatch(/\/Users\/|\/home\/[a-z]/);
      if (file.endsWith('.tsx')) expect(source, `${file} hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });

  it('keeps Wave 5C styles on design tokens only', () => {
    for (const file of cssFiles) {
      const source = read(file);
      expect(source, `${file} hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source, `${file} rgb`).not.toMatch(/\b(rgb|hsl)a?\(/);
    }
    expect(read('wave5c.css')).toContain('code-events-import.css');
    expect(statSync(join(root, 'wave5c.parts')).isDirectory()).toBe(true);
  });
});
