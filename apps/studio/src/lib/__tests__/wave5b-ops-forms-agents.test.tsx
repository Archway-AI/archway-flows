import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { GET as publicGet, POST as publicPost } from '../../app/api/public/[kind]/[token]/route';
import { POST as proxyPost, GET as proxyGet, PUT as proxyPut, DELETE as proxyDelete } from '../../app/api/flows/[...path]/route';
import { AgentInvokeDrawer } from '../../components/AgentInvokeDrawer';
import { AgentOpsConsole } from '../../components/AgentOpsConsole';
import { BackfillModal } from '../../components/BackfillModal';
import { BulkRunsActions } from '../../components/BulkRunsActions';
import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { CronBuilder } from '../../components/CronBuilder';
import { HostedChatRunner } from '../../components/HostedChatRunner';
import { HostedFormRunner } from '../../components/HostedFormRunner';
import { buildInvokeSnippets } from '../agent-invoke';
import { escapeCsvCell, runsToCsv, validateBackfillDraft, type BulkRunRow } from '../bulk-runs';
import {
  sanitizeBindingMessage,
  validateBindingDraft,
  type BindingDraft,
  type ConnectBinding,
} from '../connect-bindings';
import {
  buildCron,
  describeCron,
  isValidTimezone,
  nextRuns,
  parseCron,
  stateFromCron,
} from '../cron-builder';
import {
  createWave5bClient,
  parseApprovals,
  parseSummary,
  type AgentApproval,
  type AgentOpsSummary,
} from '../wave5b-api';
import {
  backfillFlow,
  decideApprovalFlow,
  saveBindingFlow,
  submitFormFlow,
  testBindingFlow,
} from '../wave5b-controllers';
import {
  ensureCsrfToken,
  extractChatReply,
  normalizeFormMeta,
  parseSafeMarkdown,
  readOrCreateSessionId,
  shouldSubmitOnKey,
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

const FROM = new Date('2026-12-24T12:00:00Z');
const iso = (dates: Date[]): string[] => dates.map(d => d.toISOString());

describe('Wave 5B cron builder', () => {
  it('parses valid 5-field expressions and rejects invalid ones', () => {
    expect(parseCron('*/15 * * * *').ok).toBe(true);
    expect(parseCron('0 9 * * 1-5').ok).toBe(true);
    expect(parseCron('0,30 8-18/2 1,15 * *').ok).toBe(true);
    for (const bad of ['', '* * * *', '* * * * * *', '61 * * * *', '* 24 * * *', '*/0 * * * *', 'a b c d e', '5-1 * * * *', '0 0 32 * *', '0 0 * 13 *', '1,,2 * * * *']) {
      expect(parseCron(bad).ok, bad).toBe(false);
    }
  });

  it('treats weekday 7 as Sunday', () => {
    const sevens = nextRuns('0 0 * * 7', 'UTC', 2, FROM);
    expect(iso(sevens)).toEqual(['2026-12-27T00:00:00.000Z', '2027-01-03T00:00:00.000Z']);
  });

  it('computes the next 5 runs deterministically for presets', () => {
    expect(iso(nextRuns('*/15 * * * *', 'UTC', 5, FROM))).toEqual([
      '2026-12-24T12:15:00.000Z',
      '2026-12-24T12:30:00.000Z',
      '2026-12-24T12:45:00.000Z',
      '2026-12-24T13:00:00.000Z',
      '2026-12-24T13:15:00.000Z',
    ]);
    expect(iso(nextRuns('30 * * * *', 'UTC', 3, FROM))).toEqual(['2026-12-24T12:30:00.000Z', '2026-12-24T13:30:00.000Z', '2026-12-24T14:30:00.000Z']);
    expect(iso(nextRuns('0 9 * * 1', 'America/Chicago', 5, FROM))).toEqual([
      '2026-12-28T15:00:00.000Z',
      '2027-01-04T15:00:00.000Z',
      '2027-01-11T15:00:00.000Z',
      '2027-01-18T15:00:00.000Z',
      '2027-01-25T15:00:00.000Z',
    ]);
    expect(iso(nextRuns('0 0 1 * *', 'UTC', 5, FROM))).toEqual([
      '2027-01-01T00:00:00.000Z',
      '2027-02-01T00:00:00.000Z',
      '2027-03-01T00:00:00.000Z',
      '2027-04-01T00:00:00.000Z',
      '2027-05-01T00:00:00.000Z',
    ]);
    expect(iso(nextRuns('0 9 * * *', 'Asia/Kolkata', 2, FROM))).toEqual(['2026-12-25T03:30:00.000Z', '2026-12-26T03:30:00.000Z']);
  });

  it('uses day-of-month OR day-of-week when both are restricted', () => {
    expect(iso(nextRuns('0 0 1 * 1', 'UTC', 4, FROM))).toEqual([
      '2026-12-28T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
      '2027-01-04T00:00:00.000Z',
      '2027-01-11T00:00:00.000Z',
    ]);
  });

  it('skips nonexistent DST wall times and honors offset changes', () => {
    const runs = nextRuns('30 2 * * *', 'America/New_York', 3, new Date('2027-03-12T12:00:00Z'));
    expect(iso(runs)).toEqual(['2027-03-13T07:30:00.000Z', '2027-03-15T06:30:00.000Z', '2027-03-16T06:30:00.000Z']);
  });

  it('returns no runs for invalid cron or timezone', () => {
    expect(nextRuns('nope', 'UTC', 5, FROM)).toEqual([]);
    expect(nextRuns('* * * * *', 'Mars/Olympus', 5, FROM)).toEqual([]);
    expect(isValidTimezone('Europe/London')).toBe(true);
    expect(isValidTimezone('Not/AZone')).toBe(false);
  });

  it('describes schedules in plain English and round-trips builder state', () => {
    expect(describeCron('0 9 * * 1', 'America/Chicago')).toBe('Runs every Monday at 09:00 America/Chicago');
    expect(describeCron('*/15 * * * *', 'UTC')).toBe('Runs every 15 minutes');
    expect(describeCron('5 * * * *', 'UTC')).toBe('Runs every hour at minute 05');
    expect(describeCron('30 14 * * *', 'Europe/Paris')).toBe('Runs every day at 14:30 Europe/Paris');
    expect(describeCron('0 6 2 * *', 'UTC')).toBe('Runs on the 2nd of every month at 06:00 UTC');
    expect(describeCron('0 0 1 * 1', 'UTC')).toContain('custom schedule');
    expect(describeCron('bad', 'UTC')).toBe('Cron needs exactly 5 fields (found 1)');
    for (const expr of ['*/15 * * * *', '5 * * * *', '30 14 * * *', '0 9 * * 1', '0 6 2 * *']) {
      expect(buildCron(stateFromCron(expr))).toBe(expr);
    }
    expect(stateFromCron('0 0 1 * 1').preset).toBe('custom');
  });

  it('renders summary, five runs, and inline validation', () => {
    const noop = (): void => undefined;
    const ok = renderToStaticMarkup(<CronBuilder value="0 9 * * 1" timezone="America/Chicago" onChange={noop} now={FROM} />);
    expect(ok).toContain('Runs every Monday at 09:00 America/Chicago');
    expect(ok.match(/<time /g)).toHaveLength(5);
    expect(ok).toContain('Every 15 minutes');
    expect(ok).toContain('Custom 5-field cron');
    const bad = renderToStaticMarkup(<CronBuilder value="61 * * * *" timezone="UTC" onChange={noop} now={FROM} />);
    expect(bad).toContain('role="alert"');
    expect(bad).toContain('minute must be between 0 and 59');
    expect(bad).not.toContain('<time ');
    const badZone = renderToStaticMarkup(<CronBuilder value="0 9 * * *" timezone="Mars/Olympus" onChange={noop} now={FROM} />);
    expect(badZone).toContain('Unknown timezone');
  });
});

const FORM_RAW = {
  title: 'Contact <script>alert(1)</script>',
  description: '<img src=x onerror=alert(1)>',
  submit_label: 'Send it',
  fields: [
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
    { name: 'age', label: 'Age', type: 'number' },
    { name: 'bio', label: 'Bio', type: 'textarea' },
    { name: 'plan', label: 'Plan', type: 'select', options: ['free', { value: 'pro', label: 'Pro <b>' }] },
    { name: 'agree', label: 'Agree', type: 'checkbox', required: true },
    { name: 'when', label: 'When', type: 'date' },
    { name: 'site', label: 'Site', type: 'url' },
    { name: 'bad name', label: 'Skipped', type: 'text' },
    { name: 'name', label: 'Duplicate', type: 'text' },
    { name: 'mystery', label: 'Mystery', type: 'hologram' },
  ],
};

describe('Wave 5B hosted form runner', () => {
  const meta = normalizeFormMeta(FORM_RAW) as PublicFormMeta;

  it('normalizes metadata defensively', () => {
    expect(meta.fields.map(f => f.name)).toEqual(['name', 'email', 'age', 'bio', 'plan', 'agree', 'when', 'site', 'mystery']);
    expect(meta.fields.find(f => f.name === 'mystery')?.type).toBe('text');
    expect(meta.submitLabel).toBe('Send it');
    expect(normalizeFormMeta({ title: 'x' })).toBeNull();
    expect(normalizeFormMeta('nope')).toBeNull();
  });

  it('validates required and typed values client-side', () => {
    const errors = validateFormValues(meta.fields, {
      name: ' ',
      email: 'nope',
      age: 'abc',
      bio: '',
      plan: 'enterprise',
      agree: false,
      when: '2026-02-31',
      site: 'ftp://example.com',
      mystery: '',
    });
    expect(Object.keys(errors).sort()).toEqual(['age', 'agree', 'email', 'name', 'plan', 'site', 'when']);
    const clean = validateFormValues(meta.fields, {
      name: 'Ada',
      email: 'ada@example.com',
      age: '36',
      bio: '',
      plan: 'pro',
      agree: true,
      when: '2026-02-28',
      site: 'https://example.com',
      mystery: '',
    });
    expect(clean).toEqual({});
  });

  it('renders all field types and escapes hostile metadata', () => {
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta }} />);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Pro &lt;b&gt;');
    for (const type of ['type="email"', 'type="number"', 'type="checkbox"', 'type="date"', 'type="url"']) expect(html).toContain(type);
    expect(html).toContain('<textarea');
    expect(html).toContain('<select');
    expect(html).toContain('Send it');
    expect(html).toContain('aria-hidden="true"');
  });

  it('shows the generic unavailable screen without internals and the confirmation screen', () => {
    const missing = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'unavailable' }} />);
    expect(missing).toContain('This form is unavailable or has expired.');
    expect(missing).not.toMatch(/tenant|slug|flow/i);
    const done = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta }} initialSubmitted />);
    expect(done).toContain('Response received');
    expect(done).toContain('Thank you. Your response has been received.');
  });

  it('maps 404 and failures to unavailable', async () => {
    const notFound = fakeFetch(() => ({ status: 404, json: { error: 'tenant acme flow secret-flow missing' } }));
    expect(await createWave5bClient({ fetch: notFound.fetch }).loadPublicForm('tok_abcdefgh')).toEqual({ status: 'unavailable' });
    expect(notFound.calls[0]?.url).toBe('/api/public/forms/tok_abcdefgh');
    const ok = fakeFetch(() => ({ json: FORM_RAW }));
    const loaded = await createWave5bClient({ fetch: ok.fetch }).loadPublicForm('tok_abcdefgh');
    expect(loaded.status).toBe('ready');
  });

  it('blocks invalid submissions and posts valid ones with a CSRF header', async () => {
    const api = fakeFetch(() => ({ json: { ok: true } }));
    const client = createWave5bClient({ fetch: api.fetch, csrfToken: () => 'a'.repeat(32) });
    const invalid = await submitFormFlow(client, 'tok_abcdefgh', meta.fields, { name: '', email: 'x', agree: false });
    expect(invalid.ok).toBe(false);
    expect(api.calls).toHaveLength(0);
    const valid = await submitFormFlow(client, 'tok_abcdefgh', meta.fields, {
      name: 'Ada',
      email: 'ada@example.com',
      age: '36',
      bio: '',
      plan: 'pro',
      agree: true,
      when: '',
      site: '',
      mystery: '',
    });
    expect(valid).toEqual({ ok: true });
    expect(api.calls[0]).toMatchObject({
      url: '/api/public/forms/tok_abcdefgh',
      method: 'POST',
      headers: { 'X-CSRF-Token': 'a'.repeat(32) },
      body: { values: { name: 'Ada', email: 'ada@example.com', age: 36, plan: 'pro', agree: true } },
    });
  });

  it('surfaces a sanitized message when the server fails', async () => {
    const api = fakeFetch(() => ({ status: 500, json: { error: 'stack trace for tenant acme' } }));
    const outcome = await submitFormFlow(createWave5bClient({ fetch: api.fetch }), 'tok_abcdefgh', meta.fields, {
      name: 'Ada',
      email: 'ada@example.com',
      agree: true,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toBe('Something went wrong. Please try again.');
      expect(JSON.stringify(outcome)).not.toContain('acme');
    }
  });

  it('creates and reuses a double-submit CSRF cookie token', () => {
    const doc = { cookie: '' };
    const first = ensureCsrfToken({
      get cookie() {
        return doc.cookie;
      },
      set cookie(value: string) {
        doc.cookie = value.split(';')[0] ?? '';
      },
    });
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    expect(doc.cookie).toBe(`archway_public_csrf=${first}`);
    expect(ensureCsrfToken(doc)).toBe(first);
  });
});

describe('Wave 5B public ingress proxy route', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });
  const csrf = 'b'.repeat(32);
  const post = (token: string, kind: string, headers: Record<string, string> = {}) =>
    publicPost(
      new NextRequest(`http://127.0.0.1:4102/api/public/${kind}/${token}`, {
        method: 'POST',
        headers: { host: '127.0.0.1:4102', 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ values: { a: 1 } }),
      }),
      { params: Promise.resolve({ kind, token }) },
    );

  it('proxies metadata without credentials and hides upstream failures', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test/base';
    const seen: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ title: 'T', fields: [] }), { status: 200 });
    }) as typeof fetch;
    const ok = await publicGet(new NextRequest('http://127.0.0.1:4102/api/public/forms/tok_abcdefgh', { headers: { host: '127.0.0.1:4102' } }), {
      params: Promise.resolve({ kind: 'forms', token: 'tok_abcdefgh' }),
    });
    expect(ok.status).toBe(200);
    expect(seen[0]).toEqual({ url: 'https://flows.example.test/base/v1/ingress/forms/tok_abcdefgh', auth: null });

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'tenant acme flow x' }), { status: 404 })) as typeof fetch;
    const gone = await publicGet(new NextRequest('http://127.0.0.1:4102/api/public/chats/tok_abcdefgh', { headers: { host: '127.0.0.1:4102' } }), {
      params: Promise.resolve({ kind: 'chats', token: 'tok_abcdefgh' }),
    });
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

  it('enforces double-submit CSRF and same-origin on POST', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    const spy = vi.fn(async () => new Response(JSON.stringify({ reply: 'hi' }), { status: 200 }));
    globalThis.fetch = spy as unknown as typeof fetch;
    expect((await post('tok_abcdefgh', 'forms')).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', { 'x-csrf-token': csrf })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', { 'x-csrf-token': csrf, cookie: `archway_public_csrf=${'c'.repeat(32)}` })).status).toBe(403);
    expect((await post('tok_abcdefgh', 'forms', { 'x-csrf-token': csrf, cookie: `archway_public_csrf=${csrf}`, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    const accepted = await post('tok_abcdefgh', 'chat', { 'x-csrf-token': csrf, cookie: `archway_public_csrf=${csrf}`, origin: 'http://127.0.0.1:4102' });
    expect(accepted.status).toBe(200);
    const upstreamCall = spy.mock.calls[0] as unknown as [string, RequestInit];
    expect(upstreamCall[0]).toBe('https://flows.example.test/v1/ingress/chat/tok_abcdefgh');
    expect(new Headers(upstreamCall[1].headers).get('cookie')).toBeNull();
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

  it('allows the Wave 5B routes and nothing adjacent', async () => {
    expect(await status('GET', ['v1', 'connect', 'bindings'])).toBe(200);
    expect(await status('PUT', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(200);
    expect(await status('DELETE', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(200);
    expect(await status('POST', ['v1', 'connect', 'bindings', 'store-primary', 'test'])).toBe(200);
    expect(await status('GET', ['v1', 'agent-ops', 'summary'])).toBe(200);
    expect(await status('GET', ['v1', 'agent-ops', 'approvals'])).toBe(200);
    expect(await status('POST', ['v1', 'agent-ops', 'approvals', 'ap_1', 'decide'])).toBe(200);
    expect(await status('POST', ['v1', 'runs', 'bulk-retry'])).toBe(200);
    expect(await status('POST', ['v1', 'runs', 'bulk-cancel'])).toBe(200);
    expect(await status('POST', ['v1', 'flows', 'my-flow', 'backfill'])).toBe(200);
    expect(await status('PUT', ['v1', 'connect', 'bindings', 'store-primary', 'test'])).toBe(403);
    expect(await status('GET', ['v1', 'agent-ops', 'approvals', 'ap_1', 'decide'])).toBe(403);
    expect(await status('POST', ['v1', 'agent-ops', 'summary'])).toBe(403);
    expect(await status('GET', ['v1', 'runs', 'bulk-retry'])).toBe(403);
    expect(await status('DELETE', ['v1', 'runs', 'bulk-retry'])).toBe(403);
  });
});

describe('Wave 5B hosted chat runner', () => {
  const meta = { title: 'Support', welcomeMessage: 'Welcome <b>friend</b>', placeholder: 'Ask us' };

  it('renders the welcome message, bubbles, and a typing indicator', () => {
    const html = renderToStaticMarkup(
      <HostedChatRunner
        token="tok_abcdefgh"
        initialLoad={{ status: 'ready', meta }}
        initialTyping
        initialMessages={[
          { id: 0, role: 'user', text: '<script>alert(1)</script>' },
          { id: 1, role: 'assistant', text: 'Hello **there**\n\n- one\n- two with `code`' },
        ]}
      />,
    );
    expect(html).toContain('Welcome &lt;b&gt;friend&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<strong>there</strong>');
    expect(html).toContain('<li>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('Assistant is typing');
    expect(html).toContain('placeholder="Ask us"');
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

  it('shows the unavailable state without internals', () => {
    const html = renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'unavailable' }} />);
    expect(html).toContain('This chat is unavailable or has expired.');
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

  it('loads metadata and sends messages with session id and CSRF header', async () => {
    const api = fakeFetch(call => (call.method === 'GET' ? { json: { chat: { title: 'Support', welcome_message: 'Hi' } } } : { json: { reply: { text: 'Pong' } } }));
    const client = createWave5bClient({ fetch: api.fetch, csrfToken: () => 'd'.repeat(32) });
    const loaded = await client.loadPublicChat('tok_abcdefgh');
    expect(loaded).toEqual({ status: 'ready', meta: { title: 'Support', welcomeMessage: 'Hi', placeholder: 'Type your message' } });
    expect(api.calls[0]?.url).toBe('/api/public/chats/tok_abcdefgh');
    expect(await client.sendChatMessage('tok_abcdefgh', 'e'.repeat(32), 'Ping')).toBe('Pong');
    expect(api.calls[1]).toMatchObject({
      url: '/api/public/chat/tok_abcdefgh',
      method: 'POST',
      headers: { 'X-CSRF-Token': 'd'.repeat(32) },
      body: { sessionId: 'e'.repeat(32), message: 'Ping' },
    });
    const missing = fakeFetch(() => ({ status: 404, json: {} }));
    expect(await createWave5bClient({ fetch: missing.fetch }).loadPublicChat('tok_abcdefgh')).toEqual({ status: 'unavailable' });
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
  lastTest: { status: 'connected', toolCount: 12, latencyMs: 87, testedAt: '2026-12-24T11:59:00.000Z' },
};

const DRAFT: BindingDraft = {
  profileSlug: 'store-primary',
  displayName: 'Primary store',
  url: 'https://mcp.example.com/mcp',
  authKind: 'header_ref',
  credentialRef: 'connect:store-primary/api',
};

describe('Wave 5B Connect binding cards', () => {
  it('accepts a valid draft and rejects unsafe ones', () => {
    expect(validateBindingDraft(DRAFT)).toEqual({});
    expect(validateBindingDraft({ ...DRAFT, url: 'http://mcp.example.com' }).url).toBe('URL must use HTTPS');
    expect(validateBindingDraft({ ...DRAFT, url: 'https://user:pw@mcp.example.com' }).url).toContain('credentials');
    expect(validateBindingDraft({ ...DRAFT, url: 'not a url' }).url).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, profileSlug: 'Bad Slug' }).profileSlug).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, displayName: '  ' }).displayName).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, credentialRef: 'connect:other/api' }).credentialRef).toContain('must match');
    expect(validateBindingDraft({ ...DRAFT, credentialRef: 'Bearer abc123' }).credentialRef).toContain('connect:<profile>/<key>');
    expect(validateBindingDraft({ ...DRAFT, credentialRef: `ghp_${'a1B2c3D4'.repeat(5)}` }).credentialRef).toBeDefined();
    expect(validateBindingDraft({ ...DRAFT, credentialRef: '' }).credentialRef).toContain('required');
    expect(validateBindingDraft({ ...DRAFT, authKind: 'console_oauth', credentialRef: '' })).toEqual({});
    expect(validateBindingDraft({ ...DRAFT, authKind: 'nope' as BindingDraft['authKind'] }).authKind).toBeDefined();
  });

  it('renders bindings with status pills, tool counts, latency, and tested time', () => {
    const degraded: ConnectBinding = {
      ...BINDING,
      profileSlug: 'warehouse',
      displayName: 'Warehouse <i>x</i>',
      enabled: false,
      lastTest: { status: 'degraded', message: 'Slow responses' },
    };
    const unauthorized: ConnectBinding = { ...BINDING, profileSlug: 'crm', displayName: 'CRM', lastTest: { status: 'unauthorized' } };
    const unreachable: ConnectBinding = { ...BINDING, profileSlug: 'erp', displayName: 'ERP', lastTest: { status: 'unreachable', message: 'Timed out' } };
    const untested: ConnectBinding = { ...BINDING, profileSlug: 'new', displayName: 'New' };
    delete untested.lastTest;
    const html = renderToStaticMarkup(<ConnectBindingCards initialBindings={[BINDING, degraded, unauthorized, unreachable, untested]} />);
    for (const label of ['Connected', 'Degraded', 'Unauthorized', 'Unreachable', 'Not tested']) expect(html).toContain(label);
    expect(html).toContain('12 tools');
    expect(html).toContain('87 ms');
    expect(html).toContain('tested 2026-12-24 11:59 UTC');
    expect(html).toContain('Warehouse &lt;i&gt;x&lt;/i&gt;');
    expect(html).toContain('Test connection');
    expect(html).toContain('>Disable<');
    expect(html).toContain('>Enable<');
    expect(html).toContain('Delete');
    expect(html).toContain('Add binding');
  });

  it('renders the editor with inline validation errors', () => {
    const html = renderToStaticMarkup(
      <ConnectBindingCards
        initialBindings={[]}
        initialEditor={{ mode: 'add', draft: { ...DRAFT, url: 'http://x.test' }, errors: validateBindingDraft({ ...DRAFT, url: 'http://x.test' }) }}
      />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('URL must use HTTPS');
    expect(html).toContain('placeholder="connect:profile/key"');
    expect(html).toContain('Console OAuth');
    expect(html).toContain('Header reference');
  });

  it('saves via PUT only after validation passes', async () => {
    const api = fakeFetch(call => ({ json: { binding: { ...call.body as object, enabled: true } } }));
    const client = createWave5bClient({ fetch: api.fetch });
    const bad = await saveBindingFlow(client, { ...DRAFT, url: 'http://insecure.test' }, true);
    expect(bad.ok).toBe(false);
    expect(api.calls).toHaveLength(0);
    const good = await saveBindingFlow(client, DRAFT, true);
    expect(good.ok).toBe(true);
    expect(api.calls[0]).toMatchObject({
      url: '/api/flows/v1/connect/bindings/store-primary',
      method: 'PUT',
      body: { profileSlug: 'store-primary', displayName: 'Primary store', url: 'https://mcp.example.com/mcp', authKind: 'header_ref', credentialRef: 'connect:store-primary/api', enabled: true },
    });
  });

  it('lists, tests, and deletes through the API with sanitized errors', async () => {
    const api = fakeFetch(call => {
      if (call.method === 'GET') return { json: { bindings: [{ profile_slug: 'store-primary', display_name: 'Primary store', url: 'https://mcp.example.com/mcp', auth_kind: 'connect_managed', enabled: true }, { nope: true }] } };
      if (call.url.endsWith('/test')) return { json: { status: 'degraded', tool_count: 3, latency_ms: 950, message: 'Upstream said Bearer abcdefghijklmnopqrstuvwxyz0123456789 failed at https://user:hunter2@mcp.example.com' } };
      return { status: 204 };
    });
    const client = createWave5bClient({ fetch: api.fetch });
    const bindings = await client.listBindings();
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ profileSlug: 'store-primary', displayName: 'Primary store', authKind: 'connect_managed' });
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

const SUMMARY: AgentOpsSummary = {
  activeRuns: 4,
  pendingApprovals: 2,
  toolCallTotal: 1280,
  estimatedCostUsd: 12.3456,
  topFlows: [{ slug: 'order-triage', runs: 40 }],
  recentRuns: [{ id: 'run_1', flowSlug: 'order-triage', status: 'running', toolCalls: 7, handoffFrom: 'intake' }],
};

const APPROVALS: AgentApproval[] = [
  { id: 'ap_1', flowSlug: 'order-triage', action: 'Refund order <b>9</b>', status: 'pending', riskLevel: 'high' },
  { id: 'ap_2', flowSlug: 'order-triage', action: 'Send email', status: 'pending' },
];

describe('Wave 5B Agent Ops console and invoke drawer', () => {
  it('renders summary cards, approvals, and linked recent runs', () => {
    const html = renderToStaticMarkup(<AgentOpsConsole initialSummary={SUMMARY} initialApprovals={APPROVALS} />);
    expect(html).toMatch(/data-testid="stat-active">4</);
    expect(html).toMatch(/data-testid="stat-pending">2</);
    expect(html).toMatch(/data-testid="stat-tools">1280</);
    expect(html).toMatch(/data-testid="stat-cost">\$12\.35</);
    expect(html).toContain('order-triage');
    expect(html).toContain('Refund order &lt;b&gt;9&lt;/b&gt;');
    expect(html.match(/>Approve</g)).toHaveLength(2);
    expect(html.match(/>Reject</g)).toHaveLength(2);
    expect(html).toContain('href="/runs?run=run_1"');
  });

  it('parses snake_case summary and approval payloads', () => {
    const summary = parseSummary({ active_runs: 1, pending_approvals: 3, tool_call_total: 9, estimated_cost_usd: 0.5, top_flows: [{ flow_slug: 'a', count: 2 }], handoffs: [{ run_id: 'r', flow_slug: 'a', status: 'done', tool_calls: 1, handoff_from: 'b' }] });
    expect(summary).toMatchObject({ activeRuns: 1, pendingApprovals: 3, toolCallTotal: 9, estimatedCostUsd: 0.5, topFlows: [{ slug: 'a', runs: 2 }] });
    expect(summary.recentRuns[0]).toMatchObject({ id: 'r', handoffFrom: 'b' });
    expect(parseSummary(null).activeRuns).toBe(0);
    expect(parseApprovals({ approvals: [{ id: 'x', flow_slug: 'f', requested_by: 'u' }, { bad: 1 }] })).toHaveLength(1);
  });

  it('approves optimistically and settles on 200 with the optional reason', async () => {
    const api = fakeFetch(() => ({ json: { ok: true } }));
    const client = createWave5bClient({ fetch: api.fetch });
    const seen: string[] = [];
    const outcome = await decideApprovalFlow(client, APPROVALS, 'ap_1', 'approve', ' looks fine ', next => seen.push(next[0]!.status));
    expect(seen).toEqual(['approving']);
    expect(outcome.ok).toBe(true);
    expect(outcome.approvals.map(a => a.status)).toEqual(['approved', 'pending']);
    expect(api.calls[0]).toMatchObject({
      url: '/api/flows/v1/agent-ops/approvals/ap_1/decide',
      method: 'POST',
      body: { decision: 'approve', confirmed: true, reason: 'looks fine' },
    });
    const reject = await decideApprovalFlow(client, APPROVALS, 'ap_2', 'reject', undefined);
    expect(reject.approvals.map(a => a.status)).toEqual(['pending', 'rejected']);
    expect(api.calls[1]?.body).toEqual({ decision: 'reject', confirmed: true });
  });

  it('reverts the row and reports a safe error when the decision fails', async () => {
    const api = fakeFetch(() => ({ status: 500, json: { error: 'database exploded' } }));
    const outcome = await decideApprovalFlow(createWave5bClient({ fetch: api.fetch }), APPROVALS, 'ap_1', 'approve', undefined);
    expect(outcome.ok).toBe(false);
    expect(outcome.approvals.map(a => a.status)).toEqual(['pending', 'pending']);
    if (!outcome.ok) expect(outcome.message).not.toContain('database');
  });

  it('builds copyable snippets with placeholders only', () => {
    const snippets = buildInvokeSnippets({ flowSlug: 'order-triage', origin: 'https://studio.example.com/', webhookToken: 'whk_123', formToken: 'form_123', chatToken: 'chat_123', emailAddress: 'order-triage@in.example.com' });
    expect(JSON.parse(snippets.mcpToolCall)).toMatchObject({ method: 'tools/call', params: { arguments: { flow: 'order-triage' } } });
    expect(snippets.cliCommand).toContain('$ARCHWAY_FLOWS_TOKEN');
    expect(snippets.signedCurl).toContain('$ARCHWAY_FLOWS_TOKEN');
    expect(snippets.signedCurl).toContain('<signing-secret>');
    expect(snippets.signedCurl).toContain("'https://studio.example.com/api/flows/v1/flows/order-triage/invoke'");
    expect(snippets.endpoints.map(e => e.label)).toEqual(['Webhook URL', 'Email address', 'Form URL', 'Chat URL']);
    expect(snippets.endpoints[2]?.value).toBe('https://studio.example.com/forms/form_123');
    const hostile = buildInvokeSnippets({ flowSlug: "x'; rm -rf /", origin: 'https://studio.example.com' });
    expect(hostile.cliCommand).toContain(`'x'\\''; rm -rf /'`);
  });

  it('renders the drawer with a Copy button per snippet and nothing when closed', () => {
    const props = { flowSlug: 'order-triage', origin: 'https://studio.example.com', formToken: 'form_123', onClose: () => undefined };
    const html = renderToStaticMarkup(<AgentInvokeDrawer {...props} open />);
    expect(html).toContain('aria-label="Copy MCP tool call"');
    expect(html).toContain('aria-label="Copy Archway CLI"');
    expect(html).toContain('aria-label="Copy Signed curl"');
    expect(html).toContain('aria-label="Copy Form URL"');
    expect(html).toContain('$ARCHWAY_FLOWS_TOKEN');
    expect(html).toContain('&lt;signing-secret&gt;');
    expect(renderToStaticMarkup(<AgentInvokeDrawer {...props} open={false} />)).toBe('');
  });
});

const ROWS: BulkRunRow[] = [
  { id: 'r1', flowSlug: 'a', status: 'failed', startedAt: '2026-12-24T10:00:00Z', errorSummary: '=HYPERLINK("http://evil.test","x")' },
  { id: 'r2', flowSlug: 'b', status: 'running' },
  { id: 'r3', flowSlug: 'c', status: 'succeeded', errorSummary: 'ok, "quoted"\nline' },
  { id: 'r4', flowSlug: '@SUM(A1)', status: 'failed', errorSummary: '-2+3' },
];

describe('Wave 5B bulk runs and backfill', () => {
  it('neutralizes formula injection and follows RFC 4180 escaping', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('+1')).toBe("'+1");
    expect(escapeCsvCell('-1')).toBe("'-1");
    expect(escapeCsvCell('@cmd')).toBe("'@cmd");
    expect(escapeCsvCell('\t=1')).toBe("'\t=1");
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(escapeCsvCell(undefined)).toBe('');
    expect(escapeCsvCell(42)).toBe('42');
    const csv = runsToCsv(ROWS);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('run_id,flow,status,started_at,finished_at,duration_ms,error');
    expect(lines[1]).toBe(`r1,a,failed,2026-12-24T10:00:00Z,,,"'=HYPERLINK(""http://evil.test"",""x"")"`);
    expect(csv).toContain("'@SUM(A1)");
    expect(csv).toContain("'-2+3");
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('counts retryable and cancelable selections and exports only chosen rows', () => {
    const selected = new Set(['r1', 'r2', 'r3']);
    const html = renderToStaticMarkup(<BulkRunsActions rows={ROWS} selectedIds={selected} />);
    expect(html).toContain('3 selected');
    expect(html).toContain('Retry failed (1)');
    expect(html).toContain('Cancel running (1)');
    expect(html).toContain('Export CSV');
    const none = renderToStaticMarkup(<BulkRunsActions rows={ROWS} selectedIds={new Set()} />);
    expect(none).toContain('Retry failed (0)');
    expect(none).toMatch(/<button[^>]*disabled[^>]*>Retry failed \(0\)/);
  });

  it('wires retry and cancel to the bulk endpoints', async () => {
    const api = fakeFetch(call => (call.url.endsWith('bulk-retry') ? { json: { accepted: 2, skipped: 1 } } : { json: { canceled: 1 } }));
    const client = createWave5bClient({ fetch: api.fetch });
    expect(await client.bulkRetry(['r1', 'r4', 'rX'])).toEqual({ accepted: 2, skipped: 1 });
    expect(await client.bulkCancel(['r2'])).toEqual({ accepted: 1, skipped: 0 });
    expect(api.calls[0]).toMatchObject({ url: '/api/flows/v1/runs/bulk-retry', method: 'POST', body: { runIds: ['r1', 'r4', 'rX'] } });
    expect(api.calls[1]).toMatchObject({ url: '/api/flows/v1/runs/bulk-cancel', method: 'POST', body: { runIds: ['r2'] } });
  });

  it('validates backfill drafts including the 500-run safety cap', () => {
    const base = { flowSlug: 'order-triage', fromIso: '2026-12-01T00:00:00.000Z', toIso: '2026-12-02T00:00:00.000Z', dryRun: true, maxRuns: 500 };
    expect(validateBackfillDraft(base)).toEqual({});
    expect(validateBackfillDraft({ ...base, maxRuns: 501 }).maxRuns).toContain('500');
    expect(validateBackfillDraft({ ...base, maxRuns: 0 }).maxRuns).toBeDefined();
    expect(validateBackfillDraft({ ...base, maxRuns: 1.5 }).maxRuns).toBeDefined();
    expect(validateBackfillDraft({ ...base, toIso: base.fromIso }).toIso).toBe('End must be after start');
    expect(validateBackfillDraft({ ...base, fromIso: '' }).fromIso).toBeDefined();
    expect(validateBackfillDraft({ ...base, flowSlug: '../x' }).flowSlug).toBeDefined();
  });

  it('runs dry-run previews and real submits and shows counts', async () => {
    const api = fakeFetch(call => ({ json: { started: (call.body as { dryRun: boolean }).dryRun ? 0 : 7, skipped: 2, filtered: 5, dry_run: (call.body as { dryRun: boolean }).dryRun } }));
    const client = createWave5bClient({ fetch: api.fetch });
    const base = { flowSlug: 'order-triage', fromIso: '2026-12-01T00:00:00.000Z', toIso: '2026-12-02T00:00:00.000Z', dryRun: true, maxRuns: 100 };
    const rejected = await backfillFlow(client, { ...base, maxRuns: 900 });
    expect(rejected.ok).toBe(false);
    expect(api.calls).toHaveLength(0);
    const preview = await backfillFlow(client, base);
    expect(preview).toEqual({ ok: true, result: { started: 0, skipped: 2, filtered: 5, dryRun: true } });
    const real = await backfillFlow(client, { ...base, dryRun: false });
    expect(real).toEqual({ ok: true, result: { started: 7, skipped: 2, filtered: 5, dryRun: false } });
    expect(api.calls[0]).toMatchObject({ url: '/api/flows/v1/flows/order-triage/backfill', method: 'POST', body: { fromIso: base.fromIso, toIso: base.toIso, dryRun: true, maxRuns: 100 } });
    const failing = fakeFetch(() => ({ status: 500, json: { error: 'internal detail' } }));
    const failed = await backfillFlow(createWave5bClient({ fetch: failing.fetch }), base);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.message).not.toContain('internal');
  });

  it('renders the modal with dry-run default, cap, and result counts', () => {
    const html = renderToStaticMarkup(
      <BackfillModal open flows={[{ slug: 'order-triage', title: 'Order triage' }]} onClose={() => undefined} initialResult={{ started: 7, skipped: 2, filtered: 5, dryRun: false }} />,
    );
    expect(html).toContain('Order triage');
    expect(html).toContain('max="500"');
    expect(html).toMatch(/id="w5b-backfill-dry"[^>]*checked/);
    expect(html).toContain('Preview backfill');
    expect(html).toMatch(/<dt>Started<\/dt><dd>7<\/dd>/);
    expect(html).toMatch(/<dt>Skipped<\/dt><dd>2<\/dd>/);
    expect(html).toMatch(/<dt>Filtered<\/dt><dd>5<\/dd>/);
    expect(renderToStaticMarkup(<BackfillModal open={false} flows={[]} onClose={() => undefined} />)).toBe('');
  });
});

describe('Wave 5B source hygiene', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = [
    'wave5b.css',
    'lib/cron-builder.ts',
    'lib/wave5b-api.ts',
    'lib/wave5b-forms.ts',
    'lib/wave5b-controllers.ts',
    'lib/connect-bindings.ts',
    'lib/agent-invoke.ts',
    'lib/bulk-runs.ts',
    'components/CronBuilder.tsx',
    'components/HostedFormRunner.tsx',
    'components/HostedChatRunner.tsx',
    'components/ConnectBindingCards.tsx',
    'components/AgentOpsConsole.tsx',
    'components/AgentInvokeDrawer.tsx',
    'components/BulkRunsActions.tsx',
    'components/BackfillModal.tsx',
    'app/forms/[token]/page.tsx',
    'app/chat/[token]/page.tsx',
    'app/agents/page.tsx',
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
    const allowed = new Set(['card', 'subtle', 'line', 'line-strong', 'foreground', 'muted', 'brand', 'on-brand', 'accent', 'danger', 'danger-soft', 'warning', 'warning-soft', 'radius-md', 'radius-sm', 'shadow-float']);
    for (const match of css.matchAll(/var\(--ds-([a-z-]+)\)/g)) expect(allowed.has(match[1]!), match[1]).toBe(true);
    expect(/rgba?\(|hsla?\(/.test(css)).toBe(false);
  });
});
