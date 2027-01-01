import { EditorSelect } from '../../components/EditorSelect';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isValidElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettingsPanel } from '../../app/_components/SettingsPanel';
import { GET as publicGet, POST as publicPost } from '../../app/api/public/[kind]/[token]/route';
import { POST as proxyPost, GET as proxyGet, PUT as proxyPut, DELETE as proxyDelete } from '../../app/api/flows/[...path]/route';
import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { HostedChatRunner, SafeMarkdown } from '../../components/HostedChatRunner';
import { HostedFormRunner } from '../../components/HostedFormRunner';
import { NodeInspector } from '../../components/NodeInspector';
import { FlowsApiClient } from '../api-client';
import type { ServerFrameContext } from '../server-frame';
import type { StudioDataSource, StudioFlow } from '../types';
import { bindDialog } from '../../components/useDialogFocus';
import {
  sanitizeBindingMessage,
  validateBindingDraft,
  type BindingDraft,
  type ConnectBinding,
} from '../connect-bindings';
import { createSlidingWindowLimiter, declaredLengthExceeds, readBoundedBytes } from '../public-proxy';
import { createWave5bClient } from '../wave5b-api';
import { saveBindingFlow, submitFormFlow, testBindingFlow } from '../wave5b-controllers';
import {
  brandInitial,
  createAttemptTracker,
  ensureCsrfToken,
  extractChatReply,
  buildSubmission,
  normalizeBrand,
  normalizeChatMeta,
  normalizeFormMeta,
  parseInline,
  parseSafeMarkdown,
  readOrCreateSessionId,
  safeLogoUrl,
  shouldSubmitOnKey,
  NUMBER_TOO_LONG_MESSAGE,
  validateFormValues,
  type PublicFormMeta,
} from '../wave5b-forms';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function fakeFetch(respond: (call: Call) => { status?: number; json?: unknown }): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
    };
    calls.push(call);
    const out = respond(call);
    return new Response(out.json === undefined ? null : JSON.stringify(out.json), { status: out.status ?? 200 });
  };
  return { fetch: impl as typeof fetch, calls };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const FORM_RAW = {
  title: 'Contact <script>alert(1)</script>',
  description: '<img src=x onerror=alert(1)>',
  submitLabel: 'Send it',
  fields: [
    { name: 'name', label: 'Name', type: 'string', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
    { name: 'age', label: 'Age', type: 'integer', required: false },
    { name: 'score', label: 'Score', type: 'number', required: false },
    { name: 'bio', label: 'Bio', type: 'textarea', required: false },
    { name: 'plan', label: 'Plan', type: 'select', required: false, options: ['free', 'Pro <b>'] },
    { name: 'agree', label: 'Agree', type: 'boolean', required: true },
    { name: 'when', label: 'When', type: 'date', required: false },
    { name: 'site', label: 'Site', type: 'url', required: false },
    { name: 'bad name', label: 'Skipped', type: 'string', required: false },
    { name: 'name', label: 'Duplicate', type: 'string', required: false },
    { name: 'untyped', label: 'Untyped', required: false },
  ],
};

describe('Wave 5B hosted form runner', () => {
  const meta = normalizeFormMeta(FORM_RAW) as PublicFormMeta;

  it('normalizes metadata to the Wave 4B field types only', () => {
    expect(meta.fields.map(f => f.name)).toEqual(['name', 'email', 'age', 'score', 'bio', 'plan', 'agree']);
    expect(meta.fields.map(f => f.type)).toEqual(['string', 'email', 'integer', 'number', 'textarea', 'select', 'boolean']);
    expect(meta.submitLabel).toBe('Send it');
    expect(normalizeFormMeta({ title: 'x' })).toBeNull();
    expect(normalizeFormMeta('nope')).toBeNull();
  });

  it('validates required and typed values client-side with the API rules', () => {
    const errors = validateFormValues(meta.fields, { name: ' ', email: 'nope', age: '1.5', score: 'abc', bio: '', plan: 'enterprise', agree: false });
    expect(Object.keys(errors).sort()).toEqual(['age', 'agree', 'email', 'name', 'plan', 'score']);
    expect(errors.agree).toBe('Agree is required.');
    expect(validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', age: '9007199254740993', agree: true }).age).toBe('Enter a whole number');
    expect(validateFormValues(meta.fields, { name: 'Ada', email: 'a@b', agree: true }).email).toBeDefined();
    expect(validateFormValues(meta.fields, { name: 'x'.repeat(16385), email: 'ada@example.com', agree: true }).name).toContain('16384');
    const clean = validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', age: '36', score: '-2.5e3', bio: '', plan: 'free', agree: true });
    expect(clean).toEqual({});
  });

  it('refuses to submit an optional number or integer field containing an invalid value', async () => {
    const intErrors = validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', age: '2-3', agree: true });
    expect(intErrors.age).toBe('Enter a whole number');
    const numErrors = validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', score: '2-3', agree: true });
    expect(numErrors.score).toBe('Enter a valid number');
    const api = { submitPublicForm: vi.fn() };
    const intOutcome = await submitFormFlow(api, 'tok_abcdefgh', meta.fields, { name: 'Ada', email: 'ada@example.com', age: '2-3', agree: true }, 'sub-int');
    expect(intOutcome.ok).toBe(false);
    if (!intOutcome.ok) expect(intOutcome.fieldErrors.age).toBe('Enter a whole number');
    const numOutcome = await submitFormFlow(api, 'tok_abcdefgh', meta.fields, { name: 'Ada', email: 'ada@example.com', score: '2-3', agree: true }, 'sub-num');
    expect(numOutcome.ok).toBe(false);
    if (!numOutcome.ok) expect(numOutcome.fieldErrors.score).toBe('Enter a valid number');
    expect(api.submitPublicForm).not.toHaveBeenCalled();
  });

  it('refuses numbers whose kept double differs from the typed decimal value', () => {
    for (const bad of ['12345678901234567890', '9007199254740993', '1.0000000000000001', '4e-324', '1e-400', '1e400']) {
      expect(validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', score: bad, agree: true }).score, bad).toBe(NUMBER_TOO_LONG_MESSAGE);
    }
    for (const ok of ['0.30000000000000004', '1234567890123456', '9007199254740992', '123456789012345', '1.500000000000000000', '1.10', '123.0000000000000000', '10000000000000000', '1e21', '5e-324', '0.0000000000000000', '0', '-0', '0.00', '1e3', '0.0000015']) {
      expect(validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', score: ok, agree: true }), ok).toEqual({});
    }
    const longZeroStart = performance.now();
    const longZeroErrors = validateFormValues(meta.fields, {
      name: 'Ada',
      email: 'ada@example.com',
      score: `0.1${'0'.repeat(200_000)}1`,
      agree: true,
    });
    expect(longZeroErrors.score).toBe(NUMBER_TOO_LONG_MESSAGE);
    expect(performance.now() - longZeroStart).toBeLessThan(1_000);
  });

  it('shows a tip in form trigger settings to use a text field for codes and postcodes', () => {
    const flow = {
      schema: 'archway.flows.definition.v1' as const,
      slug: 'form-tip-flow',
      title: 'Form tip',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'start',
        type: 'form',
        title: 'Contact form',
        authMode: 'public_signed',
        submitLabel: 'Send',
        fields: [{ name: 'postcode', label: 'Postcode', type: 'number', required: false }],
      },
      nodes: [{ id: 'done', type: 'noop', title: 'Done' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    };
    const html = renderToStaticMarkup(
      <NodeInspector
        flow={flow as StudioFlow}
        node={flow.trigger}
        dataSource={{} as StudioDataSource}
        manifests={[]}
        runSteps={[]}
        commitFlow={() => {}}
        isTrigger
        palette={[]}
        pickers={[]}
        findings={[]}
        disabled={false}
        onChange={() => {}}
        onDelete={() => {}}
      />,
    );
    expect(html).toContain('Use a text field for codes and postcodes.');
  });

  it('renders every supported field type and escapes hostile metadata', () => {
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta }} />);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    const options = meta.fields.find(field => field.name === 'plan')!.options;
    expect(renderToStaticMarkup(<EditorSelect options={options} value="Pro <b>" />)).toContain('Pro &lt;b&gt;');
    for (const type of ['type="email"', 'type="checkbox"', 'type="text"']) expect(html).toContain(type);
    expect(html).not.toContain('type="number"');
    expect(html).toContain('inputMode="decimal"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain('type="url"');
    expect(html).toContain('<textarea');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('Send it');
    expect(html).toContain('aria-hidden="true"');
  });

  it('shows the generic unavailable screen without internals and the confirmation screen', () => {
    const missing = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'unavailable' }} />);
    expect(missing).toContain('This form is not available');
    expect(missing).not.toMatch(/tenant|slug|flow/i);
    const done = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta }} initialSubmitted />);
    expect(done).toContain('Response received');
    expect(done).toContain('Thank you. Your response has been received.');
  });

  it('maps 404 and failures to unavailable and reads the projected metadata', async () => {
    const notFound = fakeFetch(() => ({ status: 404, json: { error: 'tenant acme flow secret-flow missing' } }));
    expect(await createWave5bClient({ fetch: notFound.fetch }).loadPublicForm('tok_abcdefgh')).toEqual({ status: 'unavailable' });
    expect(notFound.calls[0]?.url).toBe('/api/public/forms/tok_abcdefgh');
    const ok = fakeFetch(() => ({ json: { title: 'T', submitLabel: 'Go', fields: [{ name: 'a', label: 'A', type: 'string', required: true }], hostable: true } }));
    const loaded = await createWave5bClient({ fetch: ok.fetch }).loadPublicForm('tok_abcdefgh');
    expect(loaded).toEqual({ status: 'ready', meta: { title: 'T', submitLabel: 'Go', fields: [{ name: 'a', label: 'A', type: 'string', required: true, options: [] }] } });
  });

  it('blocks invalid submissions and posts { fields, submissionId } with typed values and a CSRF header', async () => {
    const api = fakeFetch(() => ({ json: { ok: true, accepted: true } }));
    const client = createWave5bClient({ fetch: api.fetch, csrfToken: () => 'a'.repeat(32) });
    const invalid = await submitFormFlow(client, 'tok_abcdefgh', meta.fields, { name: '', email: 'x', agree: false }, 'sub-1');
    expect(invalid.ok).toBe(false);
    expect(api.calls).toHaveLength(0);
    const valid = await submitFormFlow(client, 'tok_abcdefgh', meta.fields, {
      name: ' Ada ',
      email: 'ada@example.com',
      age: '36',
      score: '2.5',
      bio: '',
      plan: 'free',
      agree: true,
    }, 'sub-fixed-1');
    expect(valid).toEqual({ ok: true, duplicate: false });
    const call = api.calls[0]!;
    expect(call).toMatchObject({ url: '/api/public/forms/tok_abcdefgh', method: 'POST', headers: { 'X-CSRF-Token': 'a'.repeat(32) } });
    const body = call.body as { fields: Record<string, unknown>; submissionId: string };
    expect(Object.keys(body).sort()).toEqual(['fields', 'submissionId']);
    expect(body.submissionId).toBe('sub-fixed-1');
    expect(body.fields).toEqual({ name: 'Ada', email: 'ada@example.com', age: 36, score: 2.5, plan: 'free', agree: true });
    expect(typeof body.fields.age).toBe('number');
    expect(typeof body.fields.agree).toBe('boolean');
  });

  it('reuses one submissionId across transient retries and rotates it on edit or success', async () => {
    let n = 0;
    const tracker = createAttemptTracker(() => `sub-${(n += 1)}`);
    const statuses = [503, 504, 200];
    const api = fakeFetch(() => ({ status: statuses.shift() ?? 200, json: { ok: true } }));
    const client = createWave5bClient({ fetch: api.fetch });
    const values = { name: 'Ada', email: 'ada@example.com', agree: true };
    const send = (v: typeof values) => submitFormFlow(client, 'tok_abcdefgh', meta.fields, v, tracker.idFor(JSON.stringify(buildSubmission(meta.fields, v))));
    expect((await send(values)).ok).toBe(false);
    expect((await send(values)).ok).toBe(false);
    expect((await send(values)).ok).toBe(true);
    const ids = api.calls.map(call => (call.body as { submissionId: string }).submissionId);
    expect(ids).toEqual(['sub-1', 'sub-1', 'sub-1']);
    tracker.settle();
    expect(tracker.idFor('next')).toBe('sub-2');
    expect(tracker.idFor('edited')).toBe('sub-3');
    expect(tracker.idFor('edited')).toBe('sub-3');
  });

  it('treats a duplicate submission as success', async () => {
    const api = fakeFetch(() => ({ json: { ok: true, duplicate: true } }));
    const outcome = await submitFormFlow(createWave5bClient({ fetch: api.fetch }), 'tok_abcdefgh', meta.fields, { name: 'Ada', email: 'ada@example.com', agree: true }, 'sub-2');
    expect(outcome).toEqual({ ok: true, duplicate: true });
  });

  it('surfaces a sanitized message when the server fails', async () => {
    const api = fakeFetch(() => ({ status: 500, json: { error: 'stack trace for tenant acme' } }));
    const outcome = await submitFormFlow(createWave5bClient({ fetch: api.fetch }), 'tok_abcdefgh', meta.fields, {
      name: 'Ada',
      email: 'ada@example.com',
      agree: true,
    }, 'sub-3');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toBe('We could not send your response. Try again.');
      expect(JSON.stringify(outcome)).not.toContain('acme');
    }
  });

  it('creates and reuses a double-submit CSRF cookie token with Secure on https', () => {
    const jar = { raw: '' };
    const makeDoc = (protocol: string) => ({
      get cookie() {
        return jar.raw.split(';')[0] ?? '';
      },
      set cookie(value: string) {
        jar.raw = value;
      },
      location: { protocol },
    });
    const first = ensureCsrfToken(makeDoc('http:'));
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    expect(jar.raw).toBe(`archway_public_csrf=${first}; Path=/; SameSite=Strict`);
    expect(ensureCsrfToken(makeDoc('http:'))).toBe(first);
    jar.raw = 'archway_public_csrf=short';
    const second = ensureCsrfToken(makeDoc('https:'));
    expect(second).toMatch(/^[a-f0-9]{32}$/);
    expect(jar.raw).toBe(`archway_public_csrf=${second}; Path=/; SameSite=Strict; Secure`);
  });
});

const API_FORM_META = {
  ok: true,
  kind: 'form',
  title: 'Contact',
  description: 'Reach us',
  submitLabel: 'Send',
  fields: [
    { name: 'name', label: 'Name', type: 'string', required: true },
    { name: 'plan', label: 'Plan', type: 'select', required: false, options: ['free', 'pro'] },
  ],
  authMode: 'public_signed',
  active: true,
};

describe('Wave 5B public ingress proxy route', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });
  const csrf = 'b'.repeat(32);
  let counter = 0;
  const nextIp = (): string => `198.51.100.${(counter += 1)}`;
  const ctx = (kind: string, token: string) => ({ params: Promise.resolve({ kind, token }) });
  const get = (kind: string, token = 'tok_abcdefgh', ip = nextIp()) =>
    publicGet(new NextRequest(`http://127.0.0.1:4102/api/public/${kind}/${token}`, { headers: { host: '127.0.0.1:4102', 'x-forwarded-for': ip } }), ctx(kind, token));
  const post = (token: string, kind: string, payload: unknown = { fields: { a: 1 } }, headers: Record<string, string> = {}) =>
    publicPost(
      new NextRequest(`http://127.0.0.1:4102/api/public/${kind}/${token}`, {
        method: 'POST',
        headers: { host: '127.0.0.1:4102', 'content-type': 'application/json', 'x-forwarded-for': nextIp(), ...headers },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      }),
      ctx(kind, token),
    );
  const okHeaders = { 'x-csrf-token': csrf, cookie: `archway_public_csrf=${csrf}`, origin: 'http://127.0.0.1:4102' };
  const upstreamJson = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('projects form metadata to the allowlisted fields only', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test/base';
    const seen: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ ...API_FORM_META, internal: 'secret', org_id: 'org_1', flow_slug: 'private-flow' }), { status: 200 });
    }) as typeof fetch;
    const ok = await get('forms');
    expect(ok.status).toBe(200);
    expect(seen[0]).toEqual({ url: 'https://flows.example.test/base/v1/ingress/forms/tok_abcdefgh', auth: null });
    const body = await ok.json();
    expect(body).toEqual({
      title: 'Contact',
      description: 'Reach us',
      submitLabel: 'Send',
      fields: [
        { name: 'name', label: 'Name', type: 'string', required: true },
        { name: 'plan', label: 'Plan', type: 'select', required: false, options: ['free', 'pro'] },
      ],
      hostable: true,
    });
    expect(JSON.stringify(body)).not.toMatch(/authMode|org_1|private-flow|secret|active|kind/);
    expect(ok.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('sends hardened headers on metadata, errors, and rate-limited responses', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = upstreamJson(API_FORM_META) as unknown as typeof fetch;
    const expectHardened = (response: Response): void => {
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
    };
    expectHardened(await get('forms'));
    expectHardened(await get('forms', 'bad'));
    expectHardened(await post('tok_abcdefgh', 'forms', undefined, { origin: 'http://127.0.0.1:4102' }));
    const ip = '203.0.113.250';
    let last: Response | undefined;
    for (let i = 0; i < 61; i += 1) last = await get('forms', 'tok_ratelimit', ip);
    expect(last?.status).toBe(429);
    expect(last?.headers.get('retry-after')).toMatch(/^\d+$/);
    expectHardened(last as Response);
  });

  it('projects shop identity with https-only logos', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = upstreamJson({ ...API_FORM_META, shopName: 'Juniper Goods', brandLogoUrl: 'https://cdn.example.test/logo.png' }) as unknown as typeof fetch;
    const body = await (await get('forms')).json();
    expect(body.brandName).toBe('Juniper Goods');
    expect(body.brandLogoUrl).toBe('https://cdn.example.test/logo.png');
    for (const bad of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'http://cdn.example.test/logo.png', 'https://user:pw@cdn.example.test/logo.png', '//cdn.example.test/logo.png']) {
      globalThis.fetch = upstreamJson({ ...API_FORM_META, brandName: 'Juniper', brandLogoUrl: bad }) as unknown as typeof fetch;
      const projected = await (await get('forms')).json();
      expect(projected.brandName, bad).toBe('Juniper');
      expect(projected.brandLogoUrl, bad).toBeUndefined();
    }
  });

  it('projects chat metadata and refuses authenticated or mismatched triggers', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = upstreamJson({ ok: true, kind: 'chat', title: 'Support', welcomeMessage: 'Hi', authMode: 'public_signed', active: true }) as unknown as typeof fetch;
    const chat = await get('chats');
    expect(await chat.json()).toEqual({ title: 'Support', welcomeMessage: 'Hi', hostable: true });
    globalThis.fetch = upstreamJson({ ok: true, kind: 'chat', title: 'Support', authMode: 'authenticated', active: true }) as unknown as typeof fetch;
    expect((await get('chats')).status).toBe(404);
    globalThis.fetch = upstreamJson({ ...API_FORM_META, authMode: 'authenticated' }) as unknown as typeof fetch;
    expect((await get('forms')).status).toBe(404);
    globalThis.fetch = upstreamJson(API_FORM_META) as unknown as typeof fetch;
    expect((await get('chats')).status).toBe(404);
    globalThis.fetch = upstreamJson({ ...API_FORM_META, fields: [{ name: 'when', label: 'When', type: 'date', required: true }] }) as unknown as typeof fetch;
    expect((await get('forms')).status).toBe(404);
  });

  it('preserves 429 and 503 from the API on metadata GET with Retry-After', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = (async () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } })) as typeof fetch;
    const limited = await get('forms');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ ok: false, error: 'rate_limited' });
    expect(limited.headers.get('retry-after')).toBe('30');

    globalThis.fetch = (async () => new Response('{}', { status: 503, headers: { 'Retry-After': '5' } })) as typeof fetch;
    const down = await get('forms');
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ ok: false, error: 'unavailable' });
    expect(down.headers.get('retry-after')).toBe('5');

    globalThis.fetch = (async () => new Response('{}', { status: 429 })) as typeof fetch;
    const noRetry = await get('forms');
    expect(noRetry.status).toBe(429);
    expect(noRetry.headers.get('retry-after')).toBeNull();

    for (const status of [429, 503]) {
      const respond = createWave5bClient({ fetch: (async () => new Response('{}', { status })) as typeof fetch });
      expect(await respond.loadPublicForm('tok_abcdefgh'), String(status)).toEqual({ status: 'retry' });
      expect(await respond.loadPublicChat('tok_abcdefgh'), String(status)).toEqual({ status: 'retry' });
    }
  });

  it('hides upstream failures', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'tenant acme flow x' }), { status: 404 })) as typeof fetch;
    const gone = await get('chats');
    expect(gone.status).toBe(404);
    expect(await gone.text()).not.toContain('acme');
  });

  it('rejects bad tokens, unknown kinds, and wrong methods without calling upstream', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof fetch;
    expect((await post('x', 'forms')).status).toBe(404);
    expect((await post('tok_abcdefgh', 'admin')).status).toBe(404);
    expect((await post('tok_abcdefgh', 'chats')).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });

  it('enforces double-submit CSRF with a strict token format and same-origin on POST', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    const spy = upstreamJson({ ok: true }, 202);
    globalThis.fetch = spy as unknown as typeof fetch;
    const origin = { origin: 'http://127.0.0.1:4102' };
    expect((await post('tok_abcdefgh', 'forms', undefined, origin)).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', undefined, { ...origin, 'x-csrf-token': csrf })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', undefined, { ...origin, 'x-csrf-token': csrf, cookie: `archway_public_csrf=${'c'.repeat(32)}` })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', undefined, { ...origin, 'x-csrf-token': 'zz-not-hex-zz-not-hex-zz-not-hex!', cookie: 'archway_public_csrf=zz-not-hex-zz-not-hex-zz-not-hex!' })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', undefined, { ...origin, 'x-csrf-token': 'b'.repeat(40), cookie: `archway_public_csrf=${'b'.repeat(40)}` })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', undefined, { 'x-csrf-token': csrf, cookie: `archway_public_csrf=${csrf}` })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', undefined, { ...okHeaders, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    const accepted = await post('tok_abcdefgh', 'forms', { fields: { a: 1 } }, okHeaders);
    expect(accepted.status).toBe(200);
    expect(new Headers((spy.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get('cookie')).toBeNull();
  });

  it('forwards only the allowlisted request keys', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    const spy = upstreamJson({ ok: true }, 202);
    globalThis.fetch = spy as unknown as typeof fetch;
    await post('tok_abcdefgh', 'forms', { fields: { name: 'Ada' }, submissionId: 'sub-1', metadata: { admin: true }, extra: 1 }, okHeaders);
    const form = spy.mock.calls[0] as unknown as [string, RequestInit];
    expect(form[0]).toBe('https://flows.example.test/v1/ingress/forms/tok_abcdefgh');
    expect(JSON.parse(form[1].body as string)).toEqual({ fields: { name: 'Ada' }, submissionId: 'sub-1' });
    await post('tok_abcdefgh', 'chat', { message: 'hi', messageId: 'm-1', sessionId: 's-1', metadata: { admin: true } }, okHeaders);
    const chat = spy.mock.calls[1] as unknown as [string, RequestInit];
    expect(chat[0]).toBe('https://flows.example.test/v1/ingress/chat/tok_abcdefgh');
    expect(JSON.parse(chat[1].body as string)).toEqual({ message: 'hi', messageId: 'm-1', sessionId: 's-1' });
    expect((await post('tok_abcdefgh', 'forms', { fields: 'nope' }, okHeaders)).status).toBe(422);
    expect((await post('tok_abcdefgh', 'chat', { message: ' ' }, okHeaders)).status).toBe(422);
    expect((await post('tok_abcdefgh', 'forms', 'not json', okHeaders)).status).toBe(400);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('never leaks upstream identifiers on submit and maps duplicate and in-progress responses', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = upstreamJson({ ok: true, workflow_id: 'org_1:private-flow:form:e1', run_id: 'run_9', org_id: 'org_1', submission_id: 's' }, 202) as unknown as typeof fetch;
    const accepted = await post('tok_abcdefgh', 'forms', undefined, okHeaders);
    expect(accepted.status).toBe(200);
    const text = await accepted.text();
    expect(JSON.parse(text)).toEqual({ ok: true, accepted: true });
    expect(text).not.toMatch(/workflow|run_9|org_1|private-flow/);

    globalThis.fetch = upstreamJson({ ok: false, error: 'duplicate_submission' }, 409) as unknown as typeof fetch;
    const duplicate = await post('tok_abcdefgh', 'forms', undefined, okHeaders);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ok: true, duplicate: true });

    globalThis.fetch = upstreamJson({ ok: false, error: 'duplicate_webhook_signature' }, 409) as unknown as typeof fetch;
    expect((await post('tok_abcdefgh', 'forms', undefined, okHeaders)).status).toBe(404);

    globalThis.fetch = upstreamJson({ ok: false, error: 'delivery_in_progress' }, 503) as unknown as typeof fetch;
    const busy = await post('tok_abcdefgh', 'forms', undefined, okHeaders);
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ ok: false, retryable: true });
    expect(busy.headers.get('retry-after')).toBe('1');

    globalThis.fetch = upstreamJson({ ok: false, error: 'Unexpected form field: x', org: 'org_1' }, 400) as unknown as typeof fetch;
    const invalid = await post('tok_abcdefgh', 'forms', undefined, okHeaders);
    expect(invalid.status).toBe(422);
    expect(await invalid.text()).not.toMatch(/Unexpected|org_1/);

    globalThis.fetch = upstreamJson({ ok: false, error: 'rate_limited' }, 429) as unknown as typeof fetch;
    expect((await post('tok_abcdefgh', 'forms', undefined, okHeaders)).status).toBe(429);
    globalThis.fetch = upstreamJson({ ok: false, error: 'boom' }, 500) as unknown as typeof fetch;
    expect((await post('tok_abcdefgh', 'forms', undefined, okHeaders)).status).toBe(502);
  });

  it('returns a chat reply only for synchronous responses', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = upstreamJson({ reply: 'Pong **bold**' }, 200) as unknown as typeof fetch;
    const sync = await post('tok_abcdefgh', 'chat', { message: 'Ping' }, okHeaders);
    expect(await sync.json()).toEqual({ ok: true, reply: 'Pong **bold**' });
    globalThis.fetch = upstreamJson({ ok: true, workflow_id: 'wf', run_id: 'r', message_id: 'm', session_id: 's' }, 202) as unknown as typeof fetch;
    const accepted = await post('tok_abcdefgh', 'chat', { message: 'Ping' }, okHeaders);
    expect(await accepted.json()).toEqual({ ok: true, accepted: true });
  });

  it('rejects oversized bodies by declared length and while streaming', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    const spy = upstreamJson({ ok: true }, 202);
    globalThis.fetch = spy as unknown as typeof fetch;
    const declared = await post('tok_abcdefgh', 'forms', { fields: {} }, { ...okHeaders, 'content-length': '65537' });
    expect(declared.status).toBe(413);
    const streamed = await post('tok_abcdefgh', 'forms', { fields: { big: 'x'.repeat(70000) } }, okHeaders);
    expect(streamed.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
    expect(declaredLengthExceeds('65536', 65536)).toBe(false);
    expect(declaredLengthExceeds('65537', 65536)).toBe(true);
    expect(declaredLengthExceeds(null, 65536)).toBe(false);
    const chunk = (size: number) => new Uint8Array(size);
    const streamOf = (sizes: number[]) => {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const size of sizes) controller.enqueue(chunk(size));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return { stream, wasCancelled: () => cancelled };
    };
    const exact = await readBoundedBytes(streamOf([32768, 32768]).stream, 65536);
    expect(exact.ok && exact.bytes.byteLength).toBe(65536);
    expect(await readBoundedBytes(streamOf([32768, 32769]).stream, 65536)).toEqual({ ok: false, reason: 'too_large' });
    const empty = await readBoundedBytes(null, 10);
    expect(empty.ok && empty.bytes.byteLength).toBe(0);
  });

  it('rate limits per client address and token without affecting other visitors', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    globalThis.fetch = upstreamJson({ ...API_FORM_META }) as unknown as typeof fetch;
    const noisy = nextIp();
    for (let i = 0; i < 60; i += 1) expect((await get('forms', 'tok_ratelimit', noisy)).status).toBe(200);
    const blocked = await get('forms', 'tok_ratelimit', noisy);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await get('forms', 'tok_ratelimit', nextIp())).status).toBe(200);
    expect((await get('forms', 'tok_otherone', noisy)).status).toBe(200);
  });

  it('caps one client address across rotating tokens and forwards the validated address upstream', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    process.env.ARCHWAY_FLOWS_FORWARDED_IP_SECRET = 'a'.repeat(32);
    const forwarded: Array<{ client: string | null; signature: string | null; xff: string | null; real: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      forwarded.push({ client: headers.get('x-archway-forwarded-for'), signature: headers.get('x-archway-forwarded-signature'), xff: headers.get('x-forwarded-for'), real: headers.get('x-real-ip') });
      return new Response(JSON.stringify({ ...API_FORM_META }), { status: 200 });
    }) as typeof fetch;
    const rotating = '203.0.113.77';
    const statuses: number[] = [];
    for (let i = 0; i < 125; i += 1) statuses.push((await get('forms', `tok_rotate${String(i).padStart(4, '0')}`, rotating)).status);
    expect(statuses.slice(0, 120).every(status => status === 200)).toBe(true);
    expect(statuses.slice(120).every(status => status === 429)).toBe(true);
    expect(forwarded).toHaveLength(120);
    expect(forwarded[0]?.client).toBe(rotating);
    expect(forwarded[0]?.signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(forwarded[0]?.xff).toBeNull();
    expect(forwarded[0]?.real).toBeNull();
    expect((await get('forms', 'tok_rotate9999', nextIp())).status).toBe(200);
    expect(forwarded.at(-1)?.client).toMatch(/^198\.51\.100\./);
    expect(forwarded.at(-1)?.signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(forwarded.at(-1)?.xff).toBeNull();
    expect(forwarded.at(-1)?.real).toBeNull();
  });

  it('does not forward an unparseable client address', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    process.env.ARCHWAY_FLOWS_FORWARDED_IP_SECRET = 'a'.repeat(32);
    let seen: Headers | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return new Response(JSON.stringify({ ...API_FORM_META }), { status: 200 });
    }) as typeof fetch;
    expect((await get('forms', 'tok_badaddr01', 'not-an-ip')).status).toBe(200);
    expect(seen?.get('x-archway-forwarded-for')).toBeNull();
    expect(seen?.get('x-archway-forwarded-signature')).toBeNull();
    expect(seen?.get('x-forwarded-for')).toBeNull();
    expect(seen?.get('x-real-ip')).toBeNull();
  });

  it('implements a sliding window limiter', () => {
    const limiter = createSlidingWindowLimiter({ limit: 2, windowMs: 1000, maxKeys: 2 });
    expect(limiter.check('a', 0).allowed).toBe(true);
    expect(limiter.check('a', 100).allowed).toBe(true);
    expect(limiter.check('a', 200)).toEqual({ allowed: false, retryAfterSec: 1 });
    expect(limiter.check('b', 200).allowed).toBe(true);
    expect(limiter.check('c', 300).allowed).toBe(true);
    expect(limiter.check('a', 1001).allowed).toBe(true);
  });
});

describe('Wave 5B authenticated proxy allowlist', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  async function status(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string[]): Promise<number> {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'server-token';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';
    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
    const hasBody = method === 'POST' || method === 'PUT';
    const request = new NextRequest(`http://127.0.0.1:4102/api/flows/${path.join('/')}`, {
      method,
      headers: { host: '127.0.0.1:4102', origin: 'http://127.0.0.1:4102', ...(hasBody ? { 'content-type': 'application/json' } : {}) },
      ...(hasBody ? { body: '{}' } : {}),
    });
    const handler = { GET: proxyGet, POST: proxyPost, PUT: proxyPut, DELETE: proxyDelete }[method];
    return (await handler(request, { params: Promise.resolve({ path }) })).status;
  }

  it('allows the Connect binding routes used by Settings and nothing adjacent', async () => {
    expect(await status('GET', ['v1', 'connect', 'bindings'])).toBe(200);
    expect(await status('PUT', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(200);
    expect(await status('DELETE', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(200);
    expect(await status('POST', ['v1', 'connect', 'bindings', 'store-primary', 'test'])).toBe(200);
    expect(await status('POST', ['v1', 'connect', 'bindings'])).toBe(403);
    expect(await status('GET', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(403);
    expect(await status('PUT', ['v1', 'connect', 'bindings', 'store-primary', 'test'])).toBe(403);
    expect(await status('POST', ['v1', 'connect', 'bindings', 'store-primary', 'other'])).toBe(403);
    expect(await status('POST', ['v1', 'flows', 'my-flow', 'invoke'])).toBe(403);
  });

  it('constructs a single cancellation from the path even with extra IDs in the body', async () => {
    const path = ['v1', 'runs', 'one', 'cancel'];
    expect(await status('GET', path)).toBe(403);
    const upstream = vi.fn(async () => new Response('{}'));
    globalThis.fetch = upstream;
    const request = new NextRequest('http://127.0.0.1:4102/api/flows/' + path.join('/'), {
      method: 'POST', body: JSON.stringify({ runIds: ['other'] }),
      headers: { host: '127.0.0.1:4102', origin: 'http://127.0.0.1:4102', 'content-type': 'application/json' },
    });
    await proxyPost(request, { params: Promise.resolve({ path }) });
    expect(upstream).toHaveBeenCalledWith(new URL('http://127.0.0.1:4101/v1/runs/bulk-cancel'),
      expect.objectContaining({ body: JSON.stringify({ runIds: ['one'] }) }));
  });

  it('no longer proxies Agent Ops or backfill routes while allowing bulk run routes', async () => {
    expect(await status('GET', ['v1', 'agent-ops', 'summary'])).toBe(403);
    expect(await status('POST', ['v1', 'agent-ops', 'approvals', 'run_1', 'decide'])).toBe(403);
    expect(await status('GET', ['v1', 'agent-ops', 'approvals'])).toBe(403);
    expect(await status('POST', ['v1', 'runs', 'bulk-retry'])).toBe(200);
    expect(await status('POST', ['v1', 'runs', 'bulk-cancel'])).toBe(200);
    expect(await status('POST', ['v1', 'flows', 'my-flow', 'backfill'])).toBe(403);
  });
});

describe('Wave 5B public layout isolation', () => {
  const app = fileURLToPath(new URL('../../app/', import.meta.url));

  it('keeps every Studio and public route in its route group', () => {
    for (const page of ['page.tsx', 'flows/[slug]/page.tsx', 'runs/page.tsx', 'templates/page.tsx', 'app-steps/page.tsx', 'extensions/page.tsx', 'settings/page.tsx', 'sign-in/page.tsx']) {
      expect(existsSync(`${app}(studio)/${page}`), page).toBe(true);
    }
    for (const page of ['forms/[token]/page.tsx', 'chat/[token]/page.tsx']) expect(existsSync(`${app}(public)/${page}`), page).toBe(true);
    for (const legacy of ['page.tsx', 'forms', 'chat', 'runs', '_components/StudioShellSwitch.tsx']) expect(existsSync(`${app}${legacy}`), legacy).toBe(false);
  });

  it('keeps the Studio session in its layout without drawing an account around the page', async () => {
    const mockFrame: ServerFrameContext = {
      appName: 'Automations',
      consoleConfigured: false,
      consoleState: 'none',
      signedIn: false,
    };
    const readServerFrameContext = vi.fn(async () => mockFrame);
    const cookies = vi.fn(async () => {
      throw new Error('unexpected direct cookies() access');
    });
    const headers = vi.fn(async () => {
      throw new Error('unexpected direct headers() access');
    });

    vi.resetModules();
    vi.doMock('next/font/google', () => ({
      Instrument_Sans: () => ({ variable: '--font-instrument-sans' }),
      Geist_Mono: () => ({ variable: '--font-geist-mono' }),
    }));
    vi.doMock('next/headers', () => ({ cookies, headers }));
    vi.doMock('../server-frame', () => ({ readServerFrameContext }));
    try {
      const [{ default: RootLayout }, { default: StudioLayout }, { StudioSessionBoundary }] = await Promise.all([
        import('../../app/layout'),
        import('../../app/(studio)/layout'),
        import('../../components/FlowsAppFrame'),
      ]);

      const studioEl = await StudioLayout({ children: 'studio-child' });
      expect(readServerFrameContext).toHaveBeenCalledTimes(1);
      expect(isValidElement(studioEl)).toBe(true);
      expect(studioEl.type).toBe(StudioSessionBoundary);
      expect((studioEl.props as { initialContext?: unknown }).initialContext).toEqual(mockFrame);

      const rootMarkup = renderToStaticMarkup(<RootLayout>{studioEl}</RootLayout>);
      expect(rootMarkup).toContain('data-ds-surface="app"');
      expect(rootMarkup).toContain('studio-child');
      expect(rootMarkup).not.toContain('aui-frame__person');
    } finally {
      vi.doUnmock('next/font/google');
      vi.doUnmock('next/headers');
      vi.doUnmock('../server-frame');
      vi.resetModules();
    }
  });

  it('never calls the session frame or next/headers when rendering RootLayout around public layouts and pages', async () => {
    const readServerFrameContext = vi.fn(async () => {
      throw new Error('Public routes must not call readServerFrameContext');
    });
    const cookies = vi.fn(async () => {
      throw new Error('Public routes must not read cookies()');
    });
    const headers = vi.fn(async () => {
      throw new Error('Public routes must not read headers()');
    });

    vi.resetModules();
    vi.doMock('next/font/google', () => ({
      Instrument_Sans: () => ({ variable: '--font-instrument-sans' }),
      Geist_Mono: () => ({ variable: '--font-geist-mono' }),
    }));
    vi.doMock('next/headers', () => ({ cookies, headers }));
    vi.doMock('../server-frame', () => ({ readServerFrameContext }));
    try {
      const [
        { default: RootLayout },
        { default: PublicLayout },
        { default: PublicFormPage },
        { default: PublicChatPage },
        { HostedFormRunner: FreshFormRunner },
        { HostedChatRunner: FreshChatRunner },
      ] = await Promise.all([
        import('../../app/layout'),
        import('../../app/(public)/layout'),
        import('../../app/(public)/forms/[token]/page'),
        import('../../app/(public)/chat/[token]/page'),
        import('../../components/HostedFormRunner'),
        import('../../components/HostedChatRunner'),
      ]);

      const formEl = await PublicFormPage({ params: Promise.resolve({ token: 'tok_abcdefgh' }) });
      expect(isValidElement(formEl)).toBe(true);
      expect(formEl.type).toBe(FreshFormRunner);
      const formTreeHtml = renderToStaticMarkup(
        <RootLayout>
          <PublicLayout>{formEl}</PublicLayout>
        </RootLayout>,
      );
      expect(formTreeHtml).toContain('data-ds-surface="app"');
      expect(formTreeHtml).toContain('data-ds-theme="archway"');
      expect(formTreeHtml).toContain('w5b-public');

      const badFormEl = await PublicFormPage({ params: Promise.resolve({ token: '../bad' }) });
      const badFormHtml = renderToStaticMarkup(
        <RootLayout>
          <PublicLayout>{badFormEl}</PublicLayout>
        </RootLayout>,
      );
      expect(badFormHtml).toContain('not available');

      const chatEl = await PublicChatPage({ params: Promise.resolve({ token: 'tok_abcdefgh' }) });
      expect(isValidElement(chatEl)).toBe(true);
      expect(chatEl.type).toBe(FreshChatRunner);
      const chatTreeHtml = renderToStaticMarkup(
        <RootLayout>
          <PublicLayout>{chatEl}</PublicLayout>
        </RootLayout>,
      );
      expect(chatTreeHtml).toContain('data-ds-surface="app"');
      expect(chatTreeHtml).toContain('w5b-public');

      const badChatEl = await PublicChatPage({ params: Promise.resolve({ token: '../bad' }) });
      const badChatHtml = renderToStaticMarkup(
        <RootLayout>
          <PublicLayout>{badChatEl}</PublicLayout>
        </RootLayout>,
      );
      expect(badChatHtml).toContain('not available');

      expect(readServerFrameContext).not.toHaveBeenCalled();
      expect(cookies).not.toHaveBeenCalled();
      expect(headers).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('next/font/google');
      vi.doUnmock('next/headers');
      vi.doUnmock('../server-frame');
      vi.resetModules();
    }
  });
});

describe('Wave 5B hosted chat runner', () => {
  const meta = { title: 'Support', welcomeMessage: 'Welcome <b>friend</b>' };

  it('renders the welcome message, bubbles, and a typing indicator', () => {
    const html = renderToStaticMarkup(
      <HostedChatRunner
        token="tok_abcdefgh"
        initialLoad={{ status: 'ready', meta }}
        initialTyping
        initialMessages={[
          { id: 0, role: 'user', text: '<script>alert(1)</script>' },
          { id: 1, role: 'assistant', text: 'Hello **there**\n\n- one\n- two with `code`' },
          { id: 2, role: 'assistant', text: 'Message received.' },
        ]}
      />,
    );
    expect(html).toContain('Welcome &lt;b&gt;friend&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<strong>there</strong>');
    expect(html).toContain('<li>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('Message received.');
    expect(html).toContain('Assistant is typing');
    expect(html).toContain('placeholder="Type your message"');
    expect(html).toContain('w5b-bubble-user');
    expect(html).toContain('w5b-bubble-assistant');
  });

  it('never renders raw HTML or unsafe link schemes from replies', () => {
    const html = renderToStaticMarkup(
      <HostedChatRunner
        token="tok_abcdefgh"
        initialLoad={{ status: 'ready', meta }}
        initialMessages={[
          {
            id: 0,
            role: 'assistant',
            text: '<img src=x onerror=alert(1)> [bad](javascript:alert(1)) [data](data:text/html,x) [ok](https://example.com/a?b=1)',
          },
        ]}
      />,
    );
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href="javascript');
    expect(html).not.toContain('href="data');
    expect(html).toContain('href="https://example.com/a?b=1"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('memoizes the markdown renderer and bounds link parsing', () => {
    expect((SafeMarkdown as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const label = 'a'.repeat(201);
    expect(parseInline(`[${label}](https://example.com)`).some(part => part.kind === 'link')).toBe(false);
    expect(parseInline(`[ok](https://example.com/${'p'.repeat(501)})`).some(part => part.kind === 'link')).toBe(false);
    expect(parseInline(`[ok](https://example.com/${'p'.repeat(400)})`).some(part => part.kind === 'link')).toBe(true);
    expect(parseInline('[a[b](https://example.com)').find(part => part.kind === 'link')).toMatchObject({ value: 'b' });
    const hostile = `${'['.repeat(20000)}(`;
    const started = Date.now();
    parseInline(hostile);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('shows the unavailable state without internals', () => {
    const html = renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'unavailable' }} />);
    expect(html).toContain('This chat is not available. The link may have expired.');
  });

  it('submits on Enter and keeps Shift+Enter and IME composition for editing', () => {
    expect(shouldSubmitOnKey({ key: 'Enter', shiftKey: false })).toBe(true);
    expect(shouldSubmitOnKey({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(shouldSubmitOnKey({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
    expect(shouldSubmitOnKey({ key: 'a', shiftKey: false })).toBe(false);
  });

  it('persists a session id in storage per token', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    const first = readOrCreateSessionId(storage, 'tok_abcdefgh');
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    expect(readOrCreateSessionId(storage, 'tok_abcdefgh')).toBe(first);
    expect(readOrCreateSessionId(storage, 'tok_other123')).not.toBe(first);
    expect(store.has('archway-flows-chat:tok_abcdefgh')).toBe(true);
    const broken = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => undefined,
    };
    expect(readOrCreateSessionId(broken, 'tok_abcdefgh')).toMatch(/^[a-f0-9]{32}$/);
  });

  it('loads metadata and treats an accepted 202 as a received message, not an error', async () => {
    const api = fakeFetch(call => {
      if (call.method === 'GET') return { json: { title: 'Support', welcomeMessage: 'Hi', hostable: true } };
      return (call.body as { message: string }).message === 'Ping' ? { json: { ok: true, reply: 'Pong' } } : { json: { ok: true, accepted: true } };
    });
    const client = createWave5bClient({ fetch: api.fetch, csrfToken: () => 'd'.repeat(32) });
    expect(await client.loadPublicChat('tok_abcdefgh')).toEqual({ status: 'ready', meta: { title: 'Support', welcomeMessage: 'Hi' } });
    expect(api.calls[0]?.url).toBe('/api/public/chats/tok_abcdefgh');
    expect(await client.sendChatMessage('tok_abcdefgh', 'e'.repeat(32), 'Ping', 'msg-1')).toEqual({ reply: 'Pong' });
    const call = api.calls[1]!;
    expect(call).toMatchObject({ url: '/api/public/chat/tok_abcdefgh', method: 'POST', headers: { 'X-CSRF-Token': 'd'.repeat(32) } });
    expect(call.body).toMatchObject({ sessionId: 'e'.repeat(32), message: 'Ping' });
    expect((call.body as { messageId: string }).messageId).toBe('msg-1');
    expect(await client.sendChatMessage('tok_abcdefgh', 'e'.repeat(32), 'Later', 'msg-2')).toEqual({});
    const missing = fakeFetch(() => ({ status: 404, json: {} }));
    expect(await createWave5bClient({ fetch: missing.fetch }).loadPublicChat('tok_abcdefgh')).toEqual({ status: 'unavailable' });
    const failing = fakeFetch(() => ({ status: 502, json: {} }));
    await expect(createWave5bClient({ fetch: failing.fetch }).sendChatMessage('tok_abcdefgh', 's', 'x', 'msg-3')).rejects.toThrow();
  });

  it('reuses one messageId across transient retries and rotates it on edit or success', async () => {
    let n = 0;
    const tracker = createAttemptTracker(() => `msg-${(n += 1)}`);
    const statuses = [503, 504, 200];
    const api = fakeFetch(() => ({ status: statuses.shift() ?? 200, json: { ok: true, reply: 'Pong' } }));
    const client = createWave5bClient({ fetch: api.fetch });
    const send = (text: string) => client.sendChatMessage('tok_abcdefgh', 'e'.repeat(32), text, tracker.idFor(text));
    await expect(send('Ping')).rejects.toThrow();
    await expect(send('Ping')).rejects.toThrow();
    expect(await send('Ping')).toEqual({ reply: 'Pong' });
    tracker.settle();
    await send('Ping');
    await send('Ping again');
    expect(api.calls.map(call => (call.body as { messageId: string }).messageId)).toEqual(['msg-1', 'msg-1', 'msg-1', 'msg-2', 'msg-3']);
  });

  it('extracts replies from several shapes and parses markdown into safe blocks', () => {
    expect(extractChatReply({ reply: 'a' })).toBe('a');
    expect(extractChatReply({ reply: { markdown: 'b' } })).toBe('b');
    expect(extractChatReply({ message: 'c' })).toBe('c');
    expect(extractChatReply({ reply: '  ' })).toBeNull();
    expect(extractChatReply(null)).toBeNull();
    const blocks = parseSafeMarkdown('Hi\n\n- a\n- b\n\nbye');
    expect(blocks.map(b => b.kind)).toEqual(['paragraph', 'list', 'paragraph']);
  });
});

const BINDING: ConnectBinding = {
  profileSlug: 'store-primary',
  displayName: 'Primary store',
  url: 'https://mcp.example.com/mcp',
  authKind: 'connect_managed',
  credentialRef: 'connect:store-primary/api',
  enabled: true,
  status: 'connected',
  lastTestedAt: '2026-12-24T11:59:00.000Z',
  toolCount: 12,
  latencyMs: 87,
};

const DRAFT: BindingDraft = {
  profileSlug: 'store-primary',
  displayName: 'Primary store',
  url: 'https://mcp.example.com/mcp',
  authKind: 'header_ref',
  credentialRef: 'connect:store-primary/api',
};

const API_BINDINGS = [
  { profileSlug: 'crm-main', displayName: 'CRM', url: 'https://mcp.example.com/crm', authKind: 'console_oauth', enabled: true, status: 'unknown' },
  { profileSlug: 'store-primary', displayName: 'Primary store', url: 'https://mcp.example.com/mcp', authKind: 'header_ref', credentialRef: 'connect:store-primary/api', enabled: false, status: 'degraded', lastTestedAt: '2026-12-24T11:59:00.000Z', lastError: 'http_503', toolCount: 3, latencyMs: 125 },
];

describe('Wave 5B Connect binding cards', () => {
  it('accepts a valid draft and rejects unsafe ones', () => {
    expect(validateBindingDraft(DRAFT)).toEqual({});
    expect(validateBindingDraft({ ...DRAFT, url: 'http://mcp.example.com' }).url).toBe('URL must use HTTPS');
    expect(validateBindingDraft({ ...DRAFT, url: 'https://user:pw@mcp.example.com' }).url).toContain('credentials');
    expect(validateBindingDraft({ ...DRAFT, url: 'not a url' }).url).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, displayName: '  ' }).displayName).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, displayName: 'bad\nname' }).displayName).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, credentialRef: 'connect:other/api' }).credentialRef).toContain('must match');
    expect(validateBindingDraft({ ...DRAFT, credentialRef: 'Bearer abc123' }).credentialRef).toContain('connect:<profile>/<key>');
    expect(validateBindingDraft({ ...DRAFT, credentialRef: `ghp_${'a1B2c3D4'.repeat(5)}` }).credentialRef).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, credentialRef: '' }).credentialRef).toContain('required');
    expect(validateBindingDraft({ ...DRAFT, authKind: 'console_oauth', credentialRef: '' })).toEqual({});
    expect(validateBindingDraft({ ...DRAFT, authKind: 'nope' as BindingDraft['authKind'] }).authKind).toBeDefined();
  });

  it('uses the exact Wave 4B profile slug and credential key patterns', () => {
    const slugError = (slug: string) => validateBindingDraft({ ...DRAFT, profileSlug: slug, credentialRef: '', authKind: 'console_oauth' }).profileSlug;
    for (const slug of ['Bad Slug', 'a', '1abc', '-abc', 'a'.repeat(64), 'abc.def']) expect(slugError(slug), slug).toBeDefined();
    for (const slug of ['ab', 'crm_main', 'store-primary', `a${'b'.repeat(62)}`]) expect(slugError(slug), slug).toBeUndefined();
    const ref = (key: string) => validateBindingDraft({ ...DRAFT, credentialRef: `connect:store-primary/${key}` }).credentialRef;
    expect(ref('api')).toBeUndefined();
    expect(ref('team/api.key_v2-1')).toBeUndefined();
    expect(ref('Api')).toBeUndefined();
    expect(ref('1api')).toBeDefined();
    expect(ref('')).toBeDefined();
    expect(ref('a b')).toBeDefined();
    expect(ref(`a${'b'.repeat(128)}`)).toBeDefined();
    expect(ref(`a${'b'.repeat(127)}`)).toBeUndefined();
  });

  it('renders bindings from flat descriptors with status pills, tool counts, latency, and tested time', () => {
    const degraded: ConnectBinding = { ...BINDING, profileSlug: 'warehouse', displayName: 'Warehouse <i>x</i>', enabled: false, status: 'degraded', lastError: 'http_503' };
    const unauthorized: ConnectBinding = { ...BINDING, profileSlug: 'crm', displayName: 'CRM', status: 'unauthorized' };
    const unreachable: ConnectBinding = { ...BINDING, profileSlug: 'erp', displayName: 'ERP', status: 'unreachable' };
    const untested: ConnectBinding = { profileSlug: 'new', displayName: 'New', url: 'https://mcp.example.com/new', authKind: 'console_oauth', enabled: true, status: 'unknown' };
    const html = renderToStaticMarkup(<ConnectBindingCards initialBindings={[BINDING, degraded, unauthorized, unreachable, untested]} />);
    expect(html).toContain('role="table"');
    expect(html).toContain('Last test');
    for (const label of ['Connected', 'Limited access', 'Unauthorized', 'Server unreachable', 'Not tested']) expect(html).toContain(label);
    expect(html.match(/Not tested/g)).toHaveLength(1);
    expect(html).toContain('12 tools');
    expect(html).toContain('87 ms');
    expect(html).toContain(new Date(BINDING.lastTestedAt!).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }));
    expect(html).toContain('The connection test failed.');
    expect(html).not.toContain('http_503');
    expect(html).toContain('Warehouse &lt;i&gt;x&lt;/i&gt;');
    expect(html).toContain('Test connection');
    expect(html).toContain('>Disable<');
    expect(html).toContain('>Enable<');
    expect(html).toContain('Delete');
    expect(html).toContain('Add outside tool');
  });

  it('saves via PUT without the profile slug in the body and only after validation passes', async () => {
    const api = fakeFetch(call => ({ json: { ok: true, binding: { ...API_BINDINGS[1], ...(call.body as object), profileSlug: 'store-primary', status: 'unknown' }, workerNotified: true } }));
    const client = createWave5bClient({ fetch: api.fetch });
    const bad = await saveBindingFlow(client, { ...DRAFT, url: 'http://insecure.test' }, true);
    expect(bad.ok).toBe(false);
    expect(api.calls).toHaveLength(0);
    const good = await saveBindingFlow(client, DRAFT, true);
    expect(good.ok).toBe(true);
    expect(api.calls[0]).toMatchObject({ url: '/api/flows/v1/connect/bindings/store-primary', method: 'PUT' });
    expect(api.calls[0]?.body).toEqual({
      url: 'https://mcp.example.com/mcp',
      authKind: 'header_ref',
      credentialRef: 'connect:store-primary/api',
      displayName: 'Primary store',
      enabled: true,
    });
    const withoutRef = await saveBindingFlow(client, { ...DRAFT, authKind: 'console_oauth', credentialRef: '' }, false);
    expect(withoutRef.ok).toBe(true);
    expect(api.calls[1]?.body).toEqual({ url: 'https://mcp.example.com/mcp', authKind: 'console_oauth', displayName: 'Primary store', enabled: false });
  });

  it('lists flat descriptors, tests, and deletes through the API with sanitized errors', async () => {
    const api = fakeFetch(call => {
      if (call.method === 'GET') return { json: { ok: true, bindings: [...API_BINDINGS, { nope: true }] } };
      if (call.url.endsWith('/test')) return { json: { ok: false, profileSlug: 'store-primary', status: 'degraded', latencyMs: 950, toolCount: 3, error: 'Upstream said Bearer abcdefghijklmnopqrstuvwxyz0123456789 failed at https://user:hunter2@mcp.example.com' } };
      return { json: { ok: true, profileSlug: 'store-primary', deleted: true, workerNotified: true } };
    });
    const client = createWave5bClient({ fetch: api.fetch });
    const bindings = await client.listBindings();
    expect(bindings).toHaveLength(2);
    expect(bindings[1]?.latencyMs).toBe(125);
    expect(bindings[0]).toEqual({ profileSlug: 'crm-main', displayName: 'CRM', url: 'https://mcp.example.com/crm', authKind: 'console_oauth', enabled: true, status: 'unknown' });
    expect(bindings[1]).toMatchObject({ status: 'degraded', lastTestedAt: '2026-12-24T11:59:00.000Z', lastError: 'http_503', toolCount: 3, enabled: false, credentialRef: 'connect:store-primary/api' });
    const result = await testBindingFlow(client, 'store-primary');
    expect(result).toMatchObject({ status: 'degraded', toolCount: 3, latencyMs: 950 });
    expect(result.message).not.toContain('hunter2');
    expect(result.message).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(api.calls[1]).toMatchObject({ url: '/api/flows/v1/connect/bindings/store-primary/test', method: 'POST' });
    await client.deleteBinding('store-primary');
    expect(api.calls[2]).toMatchObject({ url: '/api/flows/v1/connect/bindings/store-primary', method: 'DELETE' });
    const denied = fakeFetch(() => ({ status: 403, json: {} }));
    expect((await testBindingFlow(createWave5bClient({ fetch: denied.fetch }), 'x')).status).toBe('unauthorized');
    const down = fakeFetch(() => ({ status: 502, json: {} }));
    expect((await testBindingFlow(createWave5bClient({ fetch: down.fetch }), 'x')).status).toBe('unreachable');
    expect(sanitizeBindingMessage('x'.repeat(500))?.length).toBeLessThanOrEqual(200);
    expect(sanitizeBindingMessage('')).toBeUndefined();
  });
});

describe('Wave 5B dialog keyboard handling', () => {
  it('focuses the first control, closes on Escape, and restores focus', () => {
    const listeners = new Map<string, (event: KeyboardEvent) => void>();
    const previous = { focus: vi.fn() };
    const doc = {
      activeElement: previous,
      addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => void listeners.set(type, listener),
      removeEventListener: (type: string) => void listeners.delete(type),
    } as unknown as Document;
    const first = { focus: vi.fn() };
    const container = { querySelector: vi.fn(() => first) } as unknown as HTMLElement;
    const onClose = vi.fn();
    const release = bindDialog(doc, container, onClose);
    expect(first.focus).toHaveBeenCalledTimes(1);
    const press = (key: string) => listeners.get('keydown')?.({ key, stopPropagation: vi.fn() } as unknown as KeyboardEvent);
    press('Enter');
    expect(onClose).not.toHaveBeenCalled();
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    release();
    expect(listeners.has('keydown')).toBe(false);
    expect(previous.focus).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 5B source hygiene', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = [
    'wave5b.css',
    'lib/wave5b-api.ts',
    'lib/wave5b-forms.ts',
    'lib/wave5b-controllers.ts',
    'lib/connect-bindings.ts',
    'lib/public-proxy.ts',
    'lib/public-route-handler.ts',
    'components/PublicRetry.tsx',
    'components/HostedFormRunner.tsx',
    'components/HostedChatRunner.tsx',
    'components/PublicBrandHeader.tsx',
    'app/_components/SettingsPanel.tsx',
    'app/api/flows/[...path]/route.ts',
    'components/ConnectBindingCards.tsx',
    'components/useDialogFocus.ts',
    'app/layout.tsx',
    'app/(studio)/layout.tsx',
    'app/(public)/layout.tsx',
    'app/(public)/forms/[token]/page.tsx',
    'app/(public)/chat/[token]/page.tsx',
    'app/api/public/[kind]/[token]/route.ts',
  ];

  it('has no comments, suppressions, hex colors, raw HTML injection, or private paths', () => {
    for (const file of files) {
      const source = readFileSync(`${root}${file}`, 'utf8');
      const lines = source.split('\n');
      for (const [index, line] of lines.entries()) {
        const where = `${file}:${index + 1}`;
        expect(line.trim().startsWith('//'), where).toBe(false);
        expect(/\{\s*\/\*/.test(line), where).toBe(false);
        expect(line.trim().startsWith('/*') || line.trim().startsWith('*'), where).toBe(false);
        expect(/\s\/\/\s/.test(line.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '')), where).toBe(false);
      }
      expect(/@ts-|eslint-disable|TODO|FIXME/.test(source), file).toBe(false);
      expect(/dangerouslySetInnerHTML/.test(source), file).toBe(false);
      expect(/\/Users\/|\/home\//.test(source), file).toBe(false);
      expect(/#[0-9a-fA-F]{3,8}\b/.test(source), file).toBe(false);
    }
  });

  it('keeps Wave 5B styles on design tokens only', () => {
    const css = readFileSync(`${root}wave5b.css`, 'utf8');
    const allowed = new Set(['card', 'subtle', 'line', 'line-strong', 'foreground', 'muted', 'dim', 'brand', 'on-brand', 'accent', 'danger', 'danger-soft', 'warning', 'warning-soft', 'radius-md', 'radius-sm', 'shadow-float']);
    for (const match of css.matchAll(/var\(--ds-([a-z-]+)\)/g)) expect(allowed.has(match[1]!), match[1]).toBe(true);
    expect(/rgba?\(|hsla?\(/.test(css)).toBe(false);
  });
});

describe('Wave 5B customer-facing polish', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const css = readFileSync(`${root}wave5b.css`, 'utf8');
  const studioCss = readFileSync(`${root}studio.css`, 'utf8');
  const rule = (selector: string): string => {
    const start = css.indexOf(`${selector} {`);
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start));
  };
  const formMeta = normalizeFormMeta({
    title: 'Back in stock',
    shopName: 'Juniper Goods',
    brandLogoUrl: 'https://cdn.example.test/logo.png',
    fields: [
      { name: 'email', label: 'Email', type: 'email', required: true },
      { name: 'news', label: 'Send me news', type: 'boolean', required: false },
    ],
  }) as PublicFormMeta;

  it('validates logo URLs with new URL and accepts only https', () => {
    expect(safeLogoUrl('https://cdn.example.test/a.png')).toBe('https://cdn.example.test/a.png');
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:image/svg+xml,<svg/>', 'http://cdn.example.test/a.png', 'ftp://cdn.example.test/a.png', 'not a url', '', 42, null, `https://cdn.example.test/${'a'.repeat(2100)}`]) {
      expect(safeLogoUrl(bad), String(bad)).toBeUndefined();
    }
    expect(normalizeBrand({ brandName: 'A', shopName: 'B' })).toEqual({ name: 'A' });
    expect(normalizeBrand({ shopName: 'B', brandLogoUrl: 'javascript:alert(1)' })).toEqual({ name: 'B' });
    expect(normalizeBrand({ brandLogoUrl: 'data:x' })).toBeUndefined();
    expect(brandInitial('  juniper')).toBe('J');
  });

  it('shows the shop name and https logo above the form title', () => {
    expect(formMeta.brand).toEqual({ name: 'Juniper Goods', logoUrl: 'https://cdn.example.test/logo.png' });
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: formMeta }} />);
    const brandAt = html.indexOf('class="w5b-brand"');
    expect(brandAt).toBeGreaterThan(-1);
    expect(brandAt).toBeLessThan(html.indexOf('<h1'));
    expect(html).toContain('src="https://cdn.example.test/logo.png"');
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain('<span class="w5b-brand-name">Juniper Goods</span>');
    const done = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: formMeta }} initialSubmitted />);
    expect(done).toContain('Juniper Goods');
  });

  it('never renders a javascript, data, or http logo and keeps the store name alone', () => {
    for (const logoUrl of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'http://cdn.example.test/logo.png']) {
      const html = renderToStaticMarkup(
        <HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: { ...formMeta, brand: { name: 'Juniper Goods', logoUrl } } }} />,
      );
      expect(html, logoUrl).not.toContain('<img');
      expect(html, logoUrl).not.toContain(logoUrl);
      expect(html, logoUrl).toContain('<span class="w5b-brand-name">Juniper Goods</span>');
      expect(html).not.toContain('w5b-brand-mark');
    }
    const plain = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: { ...formMeta, brand: undefined } }} />);
    expect(plain).not.toContain('w5b-brand');
  });

  it('uses a neutral dark primary button instead of the Archway brand color', () => {
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: formMeta }} />);
    expect(html).toMatch(/<button type="submit" class="w5b-button w5b-button-customer"/);
    expect(html).not.toContain('w5b-button-primary');
    const button = rule('.w5b-button-customer');
    expect(button).toContain('background: var(--studio-customer-action)');
    expect(button).toContain('color: var(--studio-on-customer-action)');
    expect(rule('.w5b-button-customer:disabled')).toContain('opacity: 0.35');
    expect(rule('.w5b-bubble-user')).toContain('var(--studio-customer-action)');
    expect(rule('.w5b-checkbox')).toContain('accent-color: var(--studio-customer-action)');
    expect(studioCss).toMatch(/:root,\n\[data-ds-mode='dark'\] \[data-ds-mode='light'\] \{\n  --studio-customer-action: #1c1917;\n  --studio-customer-action-hover: #[0-9a-f]{6};\n  --studio-on-customer-action: #ffffff;/);
    expect(studioCss).toMatch(/\[data-ds-mode='dark'\],\n\[data-ds-mode='light'\] \[data-ds-mode='dark'\] \{\n  --studio-customer-action: #fafaf9;\n  --studio-customer-action-hover: #[0-9a-f]{6};\n  --studio-on-customer-action: #09090b;/);
    const chatHtml = renderToStaticMarkup(
      <HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: { title: 'Support', welcomeMessage: 'Hello', brand: { name: 'Juniper Goods' } } }} />,
    );
    expect(chatHtml).not.toContain('w5b-button-primary');
  });

  it('puts each checkbox before its words inside one full-line clickable label', () => {
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: formMeta }} />);
    expect(html).toMatch(
      /<label for="w5b-form-news" class="w5b-check"><input id="w5b-form-news"[^>]*type="checkbox"[^>]*class="w5b-checkbox"[^>]*\/><span class="w5b-check-text">Send me news<\/span><\/label>/,
    );
    expect(html).not.toContain('w5b-field-inline');
    const check = rule('.w5b-field .w5b-check');
    for (const declaration of ['display: flex', 'flex-direction: row', 'align-items: center', 'gap: 10px', 'cursor: pointer', 'width: 100%']) {
      expect(check, declaration).toContain(declaration);
    }
  });

  it('lines the chat Send button up inside a compact composer with a clear disabled state', () => {
    const meta = normalizeChatMeta({ title: 'Ask us', brandName: 'Juniper Goods', brandLogoUrl: 'javascript:alert(1)' })!;
    expect(meta.brand).toEqual({ name: 'Juniper Goods' });
    const html = renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta }} />);
    expect(html).toContain('<span class="w5b-brand-name">Juniper Goods</span>');
    expect(html.indexOf('w5b-brand')).toBeLessThan(html.indexOf('<h1'));
    expect(html).not.toContain('javascript:');
    expect(html).toMatch(
      /<form class="w5b-chat-form w5b-composer">.*<textarea id="w5b-chat-input" class="w5b-composer-input" rows="1"[^>]*><\/textarea><button type="submit" class="w5b-button w5b-button-customer w5b-composer-send" disabled="">Send<\/button><\/form>/s,
    );
    const composer = rule('.w5b-composer');
    expect(composer).toContain('flex-direction: row');
    expect(composer).toContain('align-items: flex-end');
    expect(rule('.w5b-composer-send')).toContain('height: 2rem');
    expect(composer).toContain('border-top: 1px solid var(--ds-line)');
    expect(rule('.w5b-composer-input')).toContain('min-height: 2.25rem');
    expect(css).not.toContain('.w5b-chat-form {');
  });
});

describe('Wave 5B removed surfaces', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));

  it('has no /agents page and no unmounted ops components', () => {
    for (const file of [
      'app/agents/page.tsx',
      'components/AgentOpsConsole.tsx',
      'components/AgentInvokeDrawer.tsx',
      'components/BackfillModal.tsx',
      'components/BulkRunsActions.tsx',
      'components/CronBuilder.tsx',
      'lib/agent-invoke.ts',
      'lib/bulk-runs.ts',
      'lib/cron-builder.ts',
    ]) {
      expect(existsSync(`${root}${file}`), file).toBe(false);
    }
  });

  it('keeps Agent Ops approvals, bulk runs, and backfill out of the client and proxy', () => {
    const client = createWave5bClient({ fetch: fakeFetch(() => ({ json: {} })).fetch });
    expect(Object.keys(client).sort()).toEqual(
      ['deleteBinding', 'listBindings', 'loadPublicChat', 'loadPublicForm', 'putBinding', 'sendChatMessage', 'submitPublicForm', 'testBinding'],
    );
    const apiMethods = Object.getOwnPropertyNames(FlowsApiClient.prototype);
    expect(apiMethods.filter(name => /agentOps|decideApproval|bulkRetry|bulkCancel|backfill/i.test(name))).toEqual([]);
  });

  it('mounts the Connect binding cards in Settings only when apiEnabled is true', () => {
    const enabledHtml = renderToStaticMarkup(<SettingsPanel services apiEnabled={true} />);
    const disabledHtml = renderToStaticMarkup(<SettingsPanel services apiEnabled={false} />);
    expect(enabledHtml).toContain('aria-label="Tool connections"');
    expect(disabledHtml).not.toContain('aria-label="Tool connections"');
  });
});


vi.mock('next/navigation', () => ({ useRouter: () => ({}), usePathname: () => '/' }));
