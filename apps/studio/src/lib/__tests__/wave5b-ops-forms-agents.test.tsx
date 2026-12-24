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
import { HostedChatRunner, SafeMarkdown } from '../../components/HostedChatRunner';
import { HostedFormRunner } from '../../components/HostedFormRunner';
import { bindDialog } from '../../components/useDialogFocus';
import { buildInvokeSnippets, maskToken } from '../agent-invoke';
import {
  BULK_RUN_LIMIT,
  CANCELABLE_STATUSES,
  RETRYABLE_STATUSES,
  chunkRunIds,
  describeBulkOutcome,
  escapeCsvCell,
  parseBackfillItems,
  runsToCsv,
  selectByStatus,
  validateBackfillDraft,
  type BulkRunRow,
} from '../bulk-runs';
import {
  sanitizeBindingMessage,
  validateBindingDraft,
  type BindingDraft,
  type ConnectBinding,
} from '../connect-bindings';
import {
  DST_NOTE,
  applyCronPatch,
  buildCron,
  describeCron,
  isValidTimezone,
  nextRuns,
  observesDaylightSaving,
  parseCron,
  stateFromCron,
} from '../cron-builder';
import { isPublicHostedPath } from '../public-paths';
import { createSlidingWindowLimiter, declaredLengthExceeds, readBoundedBytes } from '../public-proxy';
import {
  createWave5bClient,
  parseBulkOutcome,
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
  createAttemptTracker,
  ensureCsrfToken,
  extractChatReply,
  buildSubmission,
  normalizeFormMeta,
  parseInline,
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

  it('requires both day-of-month and day-of-week when both are restricted', () => {
    expect(iso(nextRuns('0 0 1,15 * 1', 'UTC', 4, FROM))).toEqual([
      '2027-02-01T00:00:00.000Z',
      '2027-02-15T00:00:00.000Z',
      '2027-03-01T00:00:00.000Z',
      '2027-03-15T00:00:00.000Z',
    ]);
  });

  it('emits both instants of a repeated fall-back hour and documents it', () => {
    const runs = nextRuns('30 1 * * *', 'America/New_York', 3, new Date('2026-10-31T12:00:00Z'));
    expect(iso(runs)).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z', '2026-11-02T06:30:00.000Z']);
    expect(DST_NOTE).toContain('skipped');
    expect(DST_NOTE).toContain('twice');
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

  it('keeps the Custom preset while typing partial expressions', () => {
    const custom = stateFromCron('0 9 * * 1 extra');
    expect(custom.preset).toBe('custom');
    const typed = applyCronPatch(custom, { preset: 'custom', custom: '0 9 * * 1' });
    expect(typed.state.preset).toBe('custom');
    expect(typed.value).toBe('0 9 * * 1');
    expect(stateFromCron(typed.value).preset).toBe('weekly');
    const spaced = applyCronPatch(typed.state, { custom: '0 9 * * 1 ' });
    expect(spaced.state.custom).toBe('0 9 * * 1 ');
    expect(spaced.state.preset).toBe('custom');
    expect(applyCronPatch(typed.state, { preset: 'daily' }).value).toBe('0 9 * * *');
  });

  it('treats fields that start with an asterisk as unrestricted', () => {
    const stepped = parseCron('0 0 */2 * 1');
    expect(stepped.ok && stepped.cron.domRestricted).toBe(false);
    expect(stepped.ok && stepped.cron.dowRestricted).toBe(true);
    expect(iso(nextRuns('0 0 */2 * 1', 'UTC', 3, new Date('2027-01-01T00:00:00Z')))).toEqual([
      '2027-01-11T00:00:00.000Z',
      '2027-01-25T00:00:00.000Z',
      '2027-02-01T00:00:00.000Z',
    ]);
    const listed = parseCron('0 0 1,15 * 1');
    expect(listed.ok && listed.cron.domRestricted && listed.cron.dowRestricted).toBe(true);
  });

  it('rejects empty and impossible schedules with an explicit error', () => {
    expect(parseCron('0 0 31 2 *')).toEqual({ ok: false, error: 'This schedule never runs: no selected month has the requested day' });
    expect(parseCron('0 0 30 2 *').ok).toBe(false);
    expect(parseCron('0 0 31 4,6,9,11 *').ok).toBe(false);
    expect(parseCron('0 0 29 2 *').ok).toBe(true);
    expect(parseCron('0 0 31 2 1')).toEqual({ ok: false, error: 'This schedule never runs: no selected month has the requested day' });
    expect(nextRuns('0 0 31 2 1', 'UTC', 3, FROM)).toEqual([]);
    expect(parseCron('0 0 * * 7/2')).toEqual({ ok: false, error: 'day-of-week field matches no values' });
    expect(nextRuns('0 0 31 2 *', 'UTC', 3, FROM)).toEqual([]);
  });

  it('notes daylight saving only for timezones that observe it', () => {
    expect(observesDaylightSaving('America/New_York', FROM)).toBe(true);
    expect(observesDaylightSaving('Europe/Paris', FROM)).toBe(true);
    expect(observesDaylightSaving('UTC', FROM)).toBe(false);
    expect(observesDaylightSaving('Asia/Kolkata', FROM)).toBe(false);
    expect(observesDaylightSaving('Mars/Olympus', FROM)).toBe(false);
    const noop = (): void => undefined;
    const dst = renderToStaticMarkup(<CronBuilder value="30 2 * * *" timezone="America/New_York" onChange={noop} now={FROM} />);
    expect(dst).toContain('data-testid="cron-dst-note"');
    expect(dst).toContain(DST_NOTE);
    const flat = renderToStaticMarkup(<CronBuilder value="30 2 * * *" timezone="UTC" onChange={noop} now={FROM} />);
    expect(flat).not.toContain('cron-dst-note');
  });
});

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
    expect(Object.keys(errors).sort()).toEqual(['age', 'email', 'name', 'plan', 'score']);
    expect(validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', age: '9007199254740993', agree: true }).age).toBe('Enter a whole number');
    expect(validateFormValues(meta.fields, { name: 'Ada', email: 'a@b', agree: true }).email).toBeDefined();
    expect(validateFormValues(meta.fields, { name: 'x'.repeat(16385), email: 'ada@example.com', agree: true }).name).toContain('16384');
    const clean = validateFormValues(meta.fields, { name: 'Ada', email: 'ada@example.com', age: '36', score: '-2.5e3', bio: '', plan: 'free', agree: false });
    expect(clean).toEqual({});
  });

  it('renders every supported field type and escapes hostile metadata', () => {
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta }} />);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Pro &lt;b&gt;');
    for (const type of ['type="email"', 'type="number"', 'type="checkbox"', 'type="text"']) expect(html).toContain(type);
    expect(html).toContain('step="1"');
    expect(html).not.toContain('type="date"');
    expect(html).not.toContain('type="url"');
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
      agree: false,
    }, 'sub-fixed-1');
    expect(valid).toEqual({ ok: true, duplicate: false });
    const call = api.calls[0]!;
    expect(call).toMatchObject({ url: '/api/public/forms/tok_abcdefgh', method: 'POST', headers: { 'X-CSRF-Token': 'a'.repeat(32) } });
    const body = call.body as { fields: Record<string, unknown>; submissionId: string };
    expect(Object.keys(body).sort()).toEqual(['fields', 'submissionId']);
    expect(body.submissionId).toBe('sub-fixed-1');
    expect(body.fields).toEqual({ name: 'Ada', email: 'ada@example.com', age: 36, score: 2.5, plan: 'free', agree: false });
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
      expect(outcome.message).toBe('Something went wrong. Please try again.');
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
    publicGet(new NextRequest(`http://127.0.0.1:4102/api/public/${kind}/${token}`, { headers: { host: '127.0.0.1:4102', 'x-real-ip': ip } }), ctx(kind, token));
  const post = (token: string, kind: string, payload: unknown = { fields: { a: 1 } }, headers: Record<string, string> = {}) =>
    publicPost(
      new NextRequest(`http://127.0.0.1:4102/api/public/${kind}/${token}`, {
        method: 'POST',
        headers: { host: '127.0.0.1:4102', 'content-type': 'application/json', 'x-real-ip': nextIp(), ...headers },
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
    expect((await post('tok_abcdefgh', 'forms', 'not json', okHeaders)).status).toBe(422);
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
    expect((await readBoundedBytes(streamOf([32768, 32768]).stream, 65536))?.byteLength).toBe(65536);
    expect(await readBoundedBytes(streamOf([32768, 32769]).stream, 65536)).toBeNull();
    expect((await readBoundedBytes(null, 10))?.byteLength).toBe(0);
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
    const forwarded: Array<{ xff: string | null; real: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      forwarded.push({ xff: headers.get('x-forwarded-for'), real: headers.get('x-real-ip') });
      return new Response(JSON.stringify({ ...API_FORM_META }), { status: 200 });
    }) as typeof fetch;
    const rotating = '203.0.113.77';
    const statuses: number[] = [];
    for (let i = 0; i < 125; i += 1) statuses.push((await get('forms', `tok_rotate${String(i).padStart(4, '0')}`, rotating)).status);
    expect(statuses.slice(0, 120).every(status => status === 200)).toBe(true);
    expect(statuses.slice(120).every(status => status === 429)).toBe(true);
    expect(forwarded).toHaveLength(120);
    expect(forwarded[0]).toEqual({ xff: rotating, real: rotating });
    expect((await get('forms', 'tok_rotate9999', nextIp())).status).toBe(200);
    expect(forwarded.at(-1)).toEqual({ xff: expect.stringMatching(/^198\.51\.100\./), real: expect.stringMatching(/^198\.51\.100\./) });
  });

  it('does not forward an unparseable client address', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    let seen: Headers | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return new Response(JSON.stringify({ ...API_FORM_META }), { status: 200 });
    }) as typeof fetch;
    expect((await get('forms', 'tok_badaddr01', 'not-an-ip')).status).toBe(200);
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

  it('allows the Wave 4B routes and nothing adjacent', async () => {
    expect(await status('GET', ['v1', 'connect', 'bindings'])).toBe(200);
    expect(await status('PUT', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(200);
    expect(await status('DELETE', ['v1', 'connect', 'bindings', 'store-primary'])).toBe(200);
    expect(await status('POST', ['v1', 'connect', 'bindings', 'store-primary', 'test'])).toBe(200);
    expect(await status('GET', ['v1', 'agent-ops', 'summary'])).toBe(200);
    expect(await status('POST', ['v1', 'agent-ops', 'approvals', 'run_1', 'decide'])).toBe(200);
    expect(await status('POST', ['v1', 'runs', 'bulk-retry'])).toBe(200);
    expect(await status('POST', ['v1', 'runs', 'bulk-cancel'])).toBe(200);
    expect(await status('POST', ['v1', 'flows', 'my-flow', 'backfill'])).toBe(200);
    expect(await status('GET', ['v1', 'agent-ops', 'approvals'])).toBe(403);
    expect(await status('PUT', ['v1', 'connect', 'bindings', 'store-primary', 'test'])).toBe(403);
    expect(await status('GET', ['v1', 'agent-ops', 'approvals', 'run_1', 'decide'])).toBe(403);
    expect(await status('POST', ['v1', 'agent-ops', 'summary'])).toBe(403);
    expect(await status('GET', ['v1', 'runs', 'bulk-retry'])).toBe(403);
    expect(await status('DELETE', ['v1', 'runs', 'bulk-retry'])).toBe(403);
    expect(await status('POST', ['v1', 'flows', 'my-flow', 'invoke'])).toBe(403);
  });
});

describe('Wave 5B public layout bypass', () => {
  it('skips the Studio frame for hosted form and chat paths only', () => {
    expect(isPublicHostedPath('/forms/tok_abcdefgh')).toBe(true);
    expect(isPublicHostedPath('/chat/tok_abcdefgh')).toBe(true);
    for (const path of ['/', '/forms', '/forms/', '/chat', '/flows/a', '/runs', '/agents', '/settings', '/formsx/a', '/api/public/forms/a']) {
      expect(isPublicHostedPath(path), path).toBe(false);
    }
  });

  it('wires the layout through the pathname-aware switch', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const layout = readFileSync(`${root}app/layout.tsx`, 'utf8');
    expect(layout).toContain('StudioShellSwitch');
    expect(layout).not.toContain('FlowsAppFrame');
    const switcher = readFileSync(`${root}app/_components/StudioShellSwitch.tsx`, 'utf8');
    expect(switcher).toContain('isPublicHostedPath(pathname)');
    expect(switcher).toContain('usePathname');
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
  { profileSlug: 'store-primary', displayName: 'Primary store', url: 'https://mcp.example.com/mcp', authKind: 'header_ref', credentialRef: 'connect:store-primary/api', enabled: false, status: 'degraded', lastTestedAt: '2026-12-24T11:59:00.000Z', lastError: 'http_503', toolCount: 3 },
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
    for (const label of ['Connected', 'Degraded', 'Unauthorized', 'Unreachable', 'Not tested']) expect(html).toContain(label);
    expect(html.match(/Not tested/g)).toHaveLength(1);
    expect(html).toContain('12 tools');
    expect(html).toContain('87 ms');
    expect(html).toContain('tested 2026-12-24 11:59 UTC');
    expect(html).toContain('http_503');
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

const RAW_SUMMARY = {
  ok: true,
  windowDays: 7,
  runs: 12,
  succeeded: 9,
  failed: 2,
  pendingApprovals: 2,
  totalTokens: 48213,
  totalCostUsd: 12.3456,
  avgTurns: 3.5,
  handoffs: {
    total: 3,
    recent: [{ runId: 'run_h1', handoffId: 'h1', senderAgent: 'intake', targetFlowSlug: 'order-triage', replyChannelKind: 'flow_event', createdAt: '2026-12-24T11:00:00.000Z' }],
  },
  activeAgents: [{ agentId: 'intake', handoffs: 3, lastSeenAt: '2026-12-24T11:00:00.000Z' }],
  callbackOutbox: { registeredCallbacks: 2, pending: 1, retrying: 1, maxAttempts: 2, oldestAgeSec: 400, health: 'degraded' },
  waitingApprovals: [
    { runId: 'run_a', flowSlug: 'order-triage', workflowId: 'org:order-triage:agent:1', nodeId: 'refund_gate', decidable: true, startedAt: '2026-12-24T10:00:00.000Z' },
    { runId: 'run_b', flowSlug: 'order-triage', workflowId: 'org:order-triage:agent:2', nodeId: null, decidable: false, startedAt: '2026-12-24T10:05:00.000Z' },
  ],
};

const SUMMARY: AgentOpsSummary = {
  windowDays: 7,
  runs: 12,
  succeeded: 9,
  failed: 2,
  pendingApprovals: 2,
  totalTokens: 48213,
  totalCostUsd: 12.3456,
  avgTurns: 3.5,
  handoffs: RAW_SUMMARY.handoffs,
  activeAgents: RAW_SUMMARY.activeAgents,
  callbackOutbox: { registeredCallbacks: 2, pending: 1, retrying: 1, maxAttempts: 2, oldestAgeSec: 400, health: 'degraded' },
  waitingApprovals: [
    { runId: 'run_a', flowSlug: 'order-triage', nodeId: 'refund_gate', decidable: true, startedAt: '2026-12-24T10:00:00.000Z', status: 'pending' },
    { runId: 'run_b', flowSlug: 'order-triage', nodeId: null, decidable: false, startedAt: '2026-12-24T10:05:00.000Z', status: 'pending' },
  ],
};

const DECIDABLE: AgentApproval[] = [
  { runId: 'run_a', flowSlug: 'order-triage', nodeId: 'refund_gate', decidable: true, startedAt: '2026-12-24T10:00:00.000Z', status: 'pending' },
  { runId: 'run_c', flowSlug: 'order-triage', nodeId: 'send_gate', decidable: true, startedAt: '2026-12-24T10:10:00.000Z', status: 'pending' },
];

describe('Wave 5B Agent Ops console and invoke drawer', () => {
  it('parses the exact Wave 4B summary shape', () => {
    expect(parseSummary(RAW_SUMMARY)).toEqual(SUMMARY);
    const empty = parseSummary(null);
    expect(empty.runs).toBe(0);
    expect(empty.handoffs).toEqual({ total: 0, recent: [] });
    expect(empty.callbackOutbox.health).toBe('idle');
    expect(empty.waitingApprovals).toEqual([]);
  });

  it('renders summary cards, outbox health, handoffs, and approvals built from waitingApprovals', () => {
    const html = renderToStaticMarkup(<AgentOpsConsole initialSummary={SUMMARY} />);
    expect(html).toMatch(/data-testid="stat-runs">12</);
    expect(html).toMatch(/data-testid="stat-pending">2</);
    expect(html).toMatch(/data-testid="stat-tokens">48,213</);
    expect(html).toMatch(/data-testid="stat-cost">\$12\.35</);
    expect(html).toMatch(/data-testid="stat-turns">3\.5</);
    expect(html).toMatch(/data-testid="stat-outcomes">9 \/ 2</);
    expect(html).toMatch(/data-testid="outbox-health">degraded</);
    expect(html).toContain('intake');
    expect(html).toContain('order-triage');
    expect(html).toContain('refund_gate');
    expect(html).toContain('href="/runs?run=run_a"');
    expect(html).toContain('href="/runs?run=run_h1"');
    expect(html.match(/>Approve</g)).toHaveLength(2);
    expect(html.match(/>Reject</g)).toHaveLength(2);
    expect(html.match(/<button[^>]*disabled[^>]*>Approve</g)).toHaveLength(1);
    expect(html.match(/<button[^>]*disabled[^>]*>Reject</g)).toHaveLength(1);
  });

  it('asks for inline confirmation before submitting a decision', () => {
    const html = renderToStaticMarkup(<AgentOpsConsole initialSummary={SUMMARY} initialConfirming={{ runId: 'run_a', decision: 'rejected' }} />);
    expect(html).toContain('Confirm reject');
    expect(html).toContain('aria-label="Confirm rejection for run_a"');
    expect(html.match(/>Approve</g)).toHaveLength(1);
  });

  it('posts approved or rejected with the node id, never the legacy fields', async () => {
    const api = fakeFetch(call => ({ json: { ok: true, runId: 'run_a', nodeId: 'refund_gate', actionId: 'act', decision: (call.body as { decision: string }).decision, signalled: true } }));
    const client = createWave5bClient({ fetch: api.fetch });
    let rows: AgentApproval[] = [...DECIDABLE];
    const seen: string[] = [];
    const outcome = await decideApprovalFlow(client, DECIDABLE[0]!, 'approved', ' looks fine ', apply => {
      rows = apply(rows);
      seen.push(rows[0]!.status);
    });
    expect(outcome.ok).toBe(true);
    expect(seen).toEqual(['approving', 'approved']);
    expect(rows.map(r => r.status)).toEqual(['approved', 'pending']);
    expect(api.calls[0]).toMatchObject({ url: '/api/flows/v1/agent-ops/approvals/run_a/decide', method: 'POST' });
    expect(api.calls[0]?.body).toEqual({ decision: 'approved', nodeId: 'refund_gate', reason: 'looks fine' });
    await decideApprovalFlow(client, DECIDABLE[1]!, 'rejected', undefined, apply => {
      rows = apply(rows);
    });
    expect(api.calls[1]?.body).toEqual({ decision: 'rejected', nodeId: 'send_gate' });
    expect(rows.map(r => r.status)).toEqual(['approved', 'rejected']);
  });

  it('keeps rapid concurrent decisions from clobbering each other', async () => {
    const api = fakeFetch(() => ({ json: { ok: true } }));
    const client = createWave5bClient({ fetch: api.fetch });
    let rows: AgentApproval[] = [...DECIDABLE];
    const update = (apply: (current: readonly AgentApproval[]) => AgentApproval[]): void => {
      rows = apply(rows);
    };
    await Promise.all([
      decideApprovalFlow(client, DECIDABLE[0]!, 'approved', undefined, update),
      decideApprovalFlow(client, DECIDABLE[1]!, 'rejected', undefined, update),
    ]);
    expect(rows.map(r => [r.runId, r.status])).toEqual([
      ['run_a', 'approved'],
      ['run_c', 'rejected'],
    ]);
  });

  it('refuses undecidable rows and reverts the row with a safe error when the decision fails', async () => {
    const api = fakeFetch(() => ({ status: 409, json: { ok: false, error: 'already_decided', detail: 'database exploded' } }));
    const client = createWave5bClient({ fetch: api.fetch });
    let rows: AgentApproval[] = [...DECIDABLE];
    const failed = await decideApprovalFlow(client, DECIDABLE[0]!, 'approved', undefined, apply => {
      rows = apply(rows);
    });
    expect(failed.ok).toBe(false);
    expect(rows.map(r => r.status)).toEqual(['pending', 'pending']);
    if (!failed.ok) expect(failed.message).not.toContain('database');
    const calls = api.calls.length;
    const blocked = await decideApprovalFlow(client, SUMMARY.waitingApprovals[1]!, 'approved', undefined, () => undefined);
    expect(blocked.ok).toBe(false);
    expect(api.calls).toHaveLength(calls);
  });

  it('loads the summary from the single summary endpoint', async () => {
    const api = fakeFetch(() => ({ json: RAW_SUMMARY }));
    const summary = await createWave5bClient({ fetch: api.fetch }).agentSummary();
    expect(api.calls.map(c => c.url)).toEqual(['/api/flows/v1/agent-ops/summary']);
    expect(summary.waitingApprovals.map(a => a.runId)).toEqual(['run_a', 'run_b']);
    expect('listApprovals' in createWave5bClient()).toBe(false);
  });

  it('builds working snippets that match the real Flows endpoints and mask live tokens', () => {
    const snippets = buildInvokeSnippets({
      flowSlug: 'order-triage',
      origin: 'https://flows.example.com/',
      studioOrigin: 'https://studio.example.com/',
      webhookToken: 'whk_secret_abcd1234',
      formToken: 'form_secret_wxyz9876',
      chatToken: 'chat_secret_mnop5555',
      emailAddress: 'order-triage@in.example.com',
    });
    const all = [snippets.mcpToolCall, snippets.cliCommand, snippets.signedCurl, snippets.handoffCurl, ...snippets.endpoints.map(e => e.value)].join('\n');
    expect(all).not.toContain('secret');
    expect(all).not.toContain('/invoke');
    expect(all).not.toContain('flows_invoke');
    expect(all).not.toContain('<signing-secret>');
    expect(maskToken('whk_secret_abcd1234')).toBe('tok_...1234');
    expect(snippets.signedCurl).toContain("'https://flows.example.com/v1/ingress/webhooks/tok_...1234'");
    expect(snippets.signedCurl).toContain('openssl dgst -sha256 -hmac "$ARCHWAY_WEBHOOK_SECRET"');
    expect(snippets.signedCurl).toContain('X-Archway-Signature: t=$TS,v1=$SIG');
    expect(snippets.signedCurl).toContain(`printf '%s.%s' "$TS" "$BODY"`);
    expect(snippets.handoffCurl).toContain("'https://flows.example.com/v1/agent-handoffs'");
    expect(JSON.parse(/-d '(.*)'$/.exec(snippets.handoffCurl)![1]!)).toEqual({ targetFlowSlug: 'order-triage', senderAgent: 'my-agent', correlationId: 'handoff-1', input: {}, idempotencyKey: 'handoff-1' });
    expect(snippets.mcpToolCall).toContain("'https://flows.example.com/v1/mcp/agent'");
    expect(JSON.parse(/-d '(.*)'$/.exec(snippets.mcpToolCall)![1]!)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'archway_flows_trigger_run', arguments: { slug: 'order-triage', payload: {}, mode: 'async' } },
    });
    expect(snippets.cliCommand).toBe(`archway-flows trigger 'order-triage' --api 'https://flows.example.com' --token "$ARCHWAY_FLOWS_TOKEN" --payload payload.json --mode async`);
    expect(snippets.endpoints.map(e => e.label)).toEqual(['Webhook URL', 'Email address', 'Form URL', 'Chat URL']);
    expect(snippets.endpoints[2]?.value).toBe('https://studio.example.com/forms/tok_...9876');
    const revealed = buildInvokeSnippets({ flowSlug: 'order-triage', origin: 'https://flows.example.com', webhookToken: 'whk_secret_abcd1234', formToken: 'form_secret_wxyz9876', revealTokens: true });
    expect(revealed.signedCurl).toContain('/v1/ingress/webhooks/whk_secret_abcd1234');
    expect(revealed.endpoints[1]?.value).toBe('https://flows.example.com/forms/form_secret_wxyz9876');
    const placeholder = buildInvokeSnippets({ flowSlug: 'order-triage', origin: 'https://flows.example.com' });
    expect(placeholder.signedCurl).toContain('<webhook-token>');
    const hostile = buildInvokeSnippets({ flowSlug: "x'; rm -rf /", origin: 'https://flows.example.com' });
    expect(hostile.cliCommand).toContain(`'x'\\''; rm -rf /'`);
  });

  it('renders the drawer with masked tokens by default, a reveal toggle, and nothing when closed', () => {
    const props = { flowSlug: 'order-triage', origin: 'https://flows.example.com', webhookToken: 'whk_secret_abcd1234', formToken: 'form_secret_wxyz9876', onClose: () => undefined };
    const html = renderToStaticMarkup(<AgentInvokeDrawer {...props} open />);
    expect(html).toContain('aria-label="Copy MCP tool call"');
    expect(html).toContain('aria-label="Copy Archway Flows CLI"');
    expect(html).toContain('aria-label="Copy Signed webhook"');
    expect(html).toContain('aria-label="Copy Agent handoff"');
    expect(html).toContain('aria-label="Copy Form URL"');
    expect(html).toContain('Reveal ingress tokens');
    expect(html).toContain('tok_...1234');
    expect(html).not.toContain('whk_secret');
    expect(html).toContain('$ARCHWAY_FLOWS_TOKEN');
    expect(renderToStaticMarkup(<AgentInvokeDrawer {...props} open={false} />)).toBe('');
    expect(renderToStaticMarkup(<AgentInvokeDrawer flowSlug="a" origin="https://flows.example.com" open onClose={() => undefined} />)).not.toContain('Reveal ingress tokens');
  });
});

const ROWS: BulkRunRow[] = [
  { id: 'r1', flowSlug: 'a', status: 'failed', startedAt: '2026-12-24T10:00:00Z', errorSummary: '=HYPERLINK("http://evil.test","x")' },
  { id: 'r2', flowSlug: 'b', status: 'running' },
  { id: 'r3', flowSlug: 'c', status: 'succeeded', errorSummary: 'ok, "quoted"\nline' },
  { id: 'r4', flowSlug: '@SUM(A1)', status: 'failed', errorSummary: '-2+3' },
  { id: 'r5', flowSlug: 'd', status: 'waiting_approval' },
  { id: 'r6', flowSlug: 'e', status: 'cancelled' },
  { id: 'r7', flowSlug: 'f', status: 'timed_out' },
  { id: 'r8', flowSlug: 'g', status: 'error' },
  { id: 'r9', flowSlug: 'h', status: 'waiting' },
];

const bulkResponse = (operation: 'retry' | 'cancel', ids: string[], failing: Record<string, string> = {}) => ({
  ok: true,
  operation,
  requested: ids.length,
  succeeded: ids.filter(id => !failing[id]).length,
  failed: ids.filter(id => failing[id]).length,
  results: ids.map(runId => (failing[runId] ? { runId, ok: false, error: failing[runId] } : { runId, ok: true })),
});

describe('Wave 5B bulk runs and backfill', () => {
  it('neutralizes formula injection including leading whitespace and follows RFC 4180 escaping', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('+1')).toBe("'+1");
    expect(escapeCsvCell('-1')).toBe("'-1");
    expect(escapeCsvCell('@cmd')).toBe("'@cmd");
    expect(escapeCsvCell('\t=1')).toBe("'\t=1");
    expect(escapeCsvCell(' =1+1')).toBe("' =1+1");
    expect(escapeCsvCell('  \t+cmd')).toBe("'  \t+cmd");
    expect(escapeCsvCell(' @x')).toBe("' @x");
    expect(escapeCsvCell('\n=cmd')).toBe(`"'\n=cmd"`);
    expect(escapeCsvCell('\r-1')).toBe(`"'\r-1"`);
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('a =b')).toBe('a =b');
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

  it('matches the Wave 4B retryable and cancelable status sets exactly', () => {
    expect([...RETRYABLE_STATUSES].sort()).toEqual(['cancelled', 'failed', 'timed_out']);
    expect([...CANCELABLE_STATUSES].sort()).toEqual(['pending', 'queued', 'running', 'waiting', 'waiting_approval']);
    const all = new Set(ROWS.map(r => r.id));
    expect(selectByStatus(ROWS, all, RETRYABLE_STATUSES)).toEqual(['r1', 'r4', 'r6', 'r7']);
    expect(selectByStatus(ROWS, all, CANCELABLE_STATUSES)).toEqual(['r2', 'r5', 'r9']);
  });

  it('chunks selections at 100 runs per request', () => {
    const ids = Array.from({ length: 250 }, (_, i) => `run_${i}`);
    expect(BULK_RUN_LIMIT).toBe(100);
    expect(chunkRunIds(ids).map(chunk => chunk.length)).toEqual([100, 100, 50]);
    expect(chunkRunIds(['a', 'a', 'b'])).toEqual([['a', 'b']]);
    expect(chunkRunIds([])).toEqual([]);
  });

  it('counts retryable and cancelable selections and exports only chosen rows', () => {
    const selected = new Set(ROWS.map(r => r.id));
    const html = renderToStaticMarkup(<BulkRunsActions rows={ROWS} selectedIds={selected} />);
    expect(html).toContain('9 selected');
    expect(html).toContain('Retry failed (4)');
    expect(html).toContain('Cancel running (3)');
    expect(html).toContain('Export CSV');
    const none = renderToStaticMarkup(<BulkRunsActions rows={ROWS} selectedIds={new Set()} />);
    expect(none).toContain('Retry failed (0)');
    expect(none).toMatch(/<button[^>]*disabled[^>]*>Retry failed \(0\)/);
  });

  it('reads the exact bulk response, never falls back to requested, and keeps per-run errors', async () => {
    const api = fakeFetch(call => {
      const ids = (call.body as { runIds: string[] }).runIds;
      return call.url.endsWith('bulk-retry') ? { json: bulkResponse('retry', ids, { r1: 'run_not_retryable', r4: 'not_found' }) } : { json: bulkResponse('cancel', ids) };
    });
    const client = createWave5bClient({ fetch: api.fetch });
    const retried = await client.bulkRetry(['r1', 'r4', 'r6']);
    expect(retried).toEqual({
      operation: 'retry',
      requested: 3,
      succeeded: 1,
      failed: 2,
      results: [
        { runId: 'r1', ok: false, error: 'run_not_retryable' },
        { runId: 'r4', ok: false, error: 'not_found' },
        { runId: 'r6', ok: true },
      ],
    });
    expect(describeBulkOutcome(retried)).toBe('Retried 1 of 3 runs, 2 failed.');
    const canceled = await client.bulkCancel(['r2']);
    expect(describeBulkOutcome(canceled)).toBe('Canceled 1 of 1 run.');
    expect(api.calls[0]).toMatchObject({ url: '/api/flows/v1/runs/bulk-retry', method: 'POST', body: { runIds: ['r1', 'r4', 'r6'] } });
    expect(api.calls[1]).toMatchObject({ url: '/api/flows/v1/runs/bulk-cancel', method: 'POST', body: { runIds: ['r2'] } });
    const none = fakeFetch(call => ({ json: bulkResponse('retry', (call.body as { runIds: string[] }).runIds, { r1: 'replay_failed', r4: 'replay_failed' }) }));
    const zero = await createWave5bClient({ fetch: none.fetch }).bulkRetry(['r1', 'r4']);
    expect([zero.requested, zero.succeeded, zero.failed]).toEqual([2, 0, 2]);
  });

  it('splits large selections into 100-run requests and merges the results', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `run_${i}`);
    const api = fakeFetch(call => ({ json: bulkResponse('cancel', (call.body as { runIds: string[] }).runIds, { run_120: 'cancel_failed' }) }));
    const outcome = await createWave5bClient({ fetch: api.fetch }).bulkCancel(ids);
    expect(api.calls.map(c => (c.body as { runIds: string[] }).runIds.length)).toEqual([100, 100, 50]);
    expect([outcome.requested, outcome.succeeded, outcome.failed, outcome.results.length]).toEqual([250, 249, 1, 250]);
    expect(outcome.results.find(r => !r.ok)).toEqual({ runId: 'run_120', ok: false, error: 'cancel_failed' });
  });

  it('marks runs failed when a chunk errors or the response shape is wrong', async () => {
    const denied = fakeFetch(() => ({ status: 403, json: { ok: false, error: 'forbidden' } }));
    const forbidden = await createWave5bClient({ fetch: denied.fetch }).bulkRetry(['r1', 'r4']);
    expect(forbidden).toMatchObject({ requested: 2, succeeded: 0, failed: 2 });
    expect(forbidden.results.map(r => r.error)).toEqual(['http_403', 'http_403']);
    const wrong = fakeFetch(() => ({ json: { ok: true, accepted: 2, skipped: 0 } }));
    const invalid = await createWave5bClient({ fetch: wrong.fetch }).bulkRetry(['r1']);
    expect(invalid).toMatchObject({ succeeded: 0, failed: 1, results: [{ runId: 'r1', ok: false, error: 'invalid_response' }] });
    expect(parseBulkOutcome({ operation: 'cancel', requested: 1, succeeded: 1, failed: 0, results: [] }, 'retry')).toBeNull();
    expect(parseBulkOutcome(null, 'retry')).toBeNull();
  });

  it('parses NDJSON and JSON arrays of 1 to 100 objects', () => {
    expect(parseBackfillItems('[{"a":1},{"b":2}]')).toEqual({ ok: true, items: [{ a: 1 }, { b: 2 }] });
    expect(parseBackfillItems('{"a":1}\n\n{"b":2}\r\n')).toEqual({ ok: true, items: [{ a: 1 }, { b: 2 }] });
    expect(parseBackfillItems('')).toMatchObject({ ok: false });
    expect(parseBackfillItems('[]')).toMatchObject({ ok: false });
    expect(parseBackfillItems('[1]')).toEqual({ ok: false, error: 'Item 1 must be a JSON object' });
    expect(parseBackfillItems('[[1]]')).toMatchObject({ ok: false });
    expect(parseBackfillItems('{"a":1}\nnope')).toEqual({ ok: false, error: 'Line 2 is not valid JSON' });
    expect(parseBackfillItems('[{"a":')).toEqual({ ok: false, error: 'Input is not valid JSON' });
    const hundred = Array.from({ length: 100 }, (_, i) => ({ i }));
    expect(parseBackfillItems(JSON.stringify(hundred))).toMatchObject({ ok: true });
    expect(parseBackfillItems(JSON.stringify([...hundred, { i: 100 }]))).toMatchObject({ ok: false });
  });

  it('validates backfill drafts with the Wave 4B slug and idempotency prefix patterns', () => {
    const base = { flowSlug: 'order-triage', itemsText: '[{"a":1}]', idempotencyPrefix: '', dryRun: true };
    expect(validateBackfillDraft(base)).toEqual({});
    expect(validateBackfillDraft({ ...base, idempotencyPrefix: 'nightly_2026.12-24' })).toEqual({});
    expect(validateBackfillDraft({ ...base, idempotencyPrefix: 'bad prefix' }).idempotencyPrefix).toBeDefined();
    expect(validateBackfillDraft({ ...base, idempotencyPrefix: 'x'.repeat(65) }).idempotencyPrefix).toBeDefined();
    expect(validateBackfillDraft({ ...base, itemsText: '' }).items).toBeDefined();
    for (const slug of ['../x', 'a_b', 'A', 'a', '1ab']) expect(validateBackfillDraft({ ...base, flowSlug: slug }).flowSlug, slug).toBeDefined();
  });

  it('posts { items, idempotencyPrefix, dryRun } and reads the Wave 4B backfill response', async () => {
    const response = (dryRun: boolean) => ({
      ok: true,
      flowSlug: 'order-triage',
      dryRun,
      idempotencyPrefix: 'nightly',
      requested: 3,
      started: dryRun ? 0 : 1,
      wouldStart: dryRun ? 1 : 0,
      duplicates: 1,
      skipped: 0,
      failed: 1,
      results: [
        { index: 0, status: dryRun ? 'would_start' : 'started', workflowId: 'org:order-triage:backfill:nightly:abc', ...(dryRun ? {} : { runId: 'run_1' }) },
        { index: 1, status: 'duplicate', workflowId: 'org:order-triage:backfill:nightly:def' },
        { index: 2, status: 'invalid', error: 'item_must_be_object' },
      ],
    });
    const api = fakeFetch(call => ({ json: response((call.body as { dryRun: boolean }).dryRun) }));
    const client = createWave5bClient({ fetch: api.fetch });
    const draft = { flowSlug: 'order-triage', itemsText: '{"id":1}\n{"id":2}', idempotencyPrefix: ' nightly ', dryRun: true };
    const rejected = await backfillFlow(client, { ...draft, itemsText: 'nope' });
    expect(rejected.ok).toBe(false);
    expect(api.calls).toHaveLength(0);
    const preview = await backfillFlow(client, draft);
    expect(preview.ok && preview.result).toMatchObject({ dryRun: true, requested: 3, wouldStart: 1, started: 0, duplicates: 1, skipped: 0, failed: 1 });
    expect(api.calls[0]).toMatchObject({ url: '/api/flows/v1/flows/order-triage/backfill', method: 'POST' });
    expect(api.calls[0]?.body).toEqual({ items: [{ id: 1 }, { id: 2 }], idempotencyPrefix: 'nightly', dryRun: true });
    const real = await backfillFlow(client, { ...draft, idempotencyPrefix: '', dryRun: false });
    expect(real.ok && real.result.started).toBe(1);
    expect(real.ok && real.result.results[0]).toEqual({ index: 0, status: 'started', workflowId: 'org:order-triage:backfill:nightly:abc', runId: 'run_1' });
    expect(api.calls[1]?.body).toEqual({ items: [{ id: 1 }, { id: 2 }], dryRun: false });
    const quota = fakeFetch(() => ({ status: 429, json: { ...response(false), started: 1, failed: 2, results: [{ index: 0, status: 'started' }, { index: 1, status: 'quota_exceeded' }] } }));
    const limited = await backfillFlow(createWave5bClient({ fetch: quota.fetch }), { ...draft, dryRun: false });
    expect(limited.ok && limited.result.results[1]).toEqual({ index: 1, status: 'quota_exceeded' });
    for (const json of [{ ok: false, error: 'rate_limited' }, { ok: false }, { error: 'rate_limited', results: [{ index: 0, status: 'started' }] }]) {
      const throttled = fakeFetch(() => ({ status: 429, json }));
      const blocked = await backfillFlow(createWave5bClient({ fetch: throttled.fetch }), { ...draft, dryRun: false });
      expect(blocked).toEqual({ ok: false, errors: {}, message: 'Too many requests. Try again shortly.' });
    }
    const failing = fakeFetch(() => ({ status: 500, json: { error: 'internal detail' } }));
    const failed = await backfillFlow(createWave5bClient({ fetch: failing.fetch }), draft);
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.message).not.toContain('internal');
    const malformed = fakeFetch(() => ({ json: { ok: true } }));
    expect((await backfillFlow(createWave5bClient({ fetch: malformed.fetch }), draft)).ok).toBe(false);
  });

  it('renders the modal around pasted or uploaded items, a prefix, and a dry-run default', () => {
    const html = renderToStaticMarkup(
      <BackfillModal
        open
        flows={[{ slug: 'order-triage', title: 'Order triage' }]}
        onClose={() => undefined}
        initialResult={{
          dryRun: false,
          requested: 3,
          wouldStart: 0,
          started: 1,
          skipped: 0,
          duplicates: 1,
          failed: 1,
          results: [{ index: 2, status: 'invalid', error: 'item_must_be_object' }],
        }}
      />,
    );
    expect(html).toContain('Order triage');
    expect(html).toContain('<textarea');
    expect(html).toContain('type="file"');
    expect(html).toContain('.ndjson');
    expect(html).toContain('Idempotency prefix');
    expect(html).toContain('1 to 100');
    expect(html).not.toContain('datetime-local');
    expect(html).not.toContain('Max runs');
    expect(html).toMatch(/id="w5b-backfill-dry"[^>]*checked/);
    expect(html).toContain('Preview backfill');
    expect(html).toMatch(/<dt>Requested<\/dt><dd>3<\/dd>/);
    expect(html).toMatch(/<dt>Started<\/dt><dd>1<\/dd>/);
    expect(html).toMatch(/<dt>Duplicates<\/dt><dd>1<\/dd>/);
    expect(html).toMatch(/<dt>Failed<\/dt><dd>1<\/dd>/);
    expect(html).toContain('Item 3: item_must_be_object');
    expect(renderToStaticMarkup(<BackfillModal open={false} flows={[]} onClose={() => undefined} />)).toBe('');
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

  it('is wired into the backfill modal, binding editor, and invoke drawer', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    for (const file of ['components/BackfillModal.tsx', 'components/ConnectBindingCards.tsx', 'components/AgentInvokeDrawer.tsx']) {
      expect(readFileSync(`${root}${file}`, 'utf8'), file).toContain('useDialogFocus');
    }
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
    'lib/public-proxy.ts',
    'lib/public-paths.ts',
    'components/CronBuilder.tsx',
    'components/HostedFormRunner.tsx',
    'components/HostedChatRunner.tsx',
    'components/ConnectBindingCards.tsx',
    'components/AgentOpsConsole.tsx',
    'components/AgentInvokeDrawer.tsx',
    'components/BulkRunsActions.tsx',
    'components/BackfillModal.tsx',
    'components/useDialogFocus.ts',
    'app/layout.tsx',
    'app/_components/StudioShellSwitch.tsx',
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
