import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { POST as publicPost } from '../../app/api/public/[kind]/[token]/route';
import { ConnectBindingCards } from '../../components/ConnectBindingCards';
import { HostedChatRunner } from '../../components/HostedChatRunner';
import { HostedFormRunner } from '../../components/HostedFormRunner';
import { bindDialog } from '../../components/useDialogFocus';
import { DUPLICATE_SLUG_MESSAGE, hasDuplicateSlug, type BindingDraft, type ConnectBinding } from '../connect-bindings';
import {
  BODY_READ_TIMEOUT_MS,
  MAX_JSON_DEPTH,
  addressBucket,
  exceedsJsonDepth,
  clientAddress,
  createSlidingWindowLimiter,
  forwardedIpSecretConfig,
  normalizeIp,
  projectMetadata,
  projectSubmitRequest,
  signForwardedClient,
  trustedClientIp,
  trustedProxyConfig,
  trustedProxyReady,
} from '../public-proxy';
import { createPublicHandler } from '../public-route-handler';
import { Wave5bApiError, createWave5bClient } from '../wave5b-api';
import { saveBindingFlow, submitFormFlow } from '../wave5b-controllers';
import {
  CHAT_SIGNATURE_REQUIRED_MESSAGE,
  FORM_EXPIRED_MESSAGE,
  FORM_SIGNATURE_REQUIRED_MESSAGE,
  RETRY_MESSAGE,
  normalizeChatMeta,
  normalizeFormMeta,
  validateFormValues,
  type PublicChatMeta,
  type PublicFormMeta,
} from '../wave5b-forms';

const headersOf = (entries: Record<string, string>): Headers => new Headers(entries);

describe('trusted client IP resolution', () => {
  it('reads X-Forwarded-For from the right and ignores caller X-Real-IP by default outside production', () => {
    const config = trustedProxyConfig({});
    expect(config).toEqual({ kind: 'unset' });
    expect(trustedProxyReady(config, { NODE_ENV: 'test' })).toBe(true);
    const unverified = headersOf({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8, 203.0.113.9', 'x-real-ip': '9.9.9.9' });
    expect(trustedClientIp(unverified, config)).toBe('203.0.113.9');
    expect(clientAddress(unverified, config)).toBe('203.0.113.9');
    expect(trustedClientIp(unverified, trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '2' }))).toBe('5.6.7.8');
    expect(trustedClientIp(unverified, trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '3' }))).toBe('1.2.3.4');
  });

  it('yields no client address when X-Forwarded-For has fewer entries than hops', () => {
    const config = trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '3' });
    expect(config).toEqual({ kind: 'hops', hops: 3 });
    expect(trustedClientIp(headersOf({ 'x-forwarded-for': '5.6.7.8, 203.0.113.9' }), config)).toBeNull();
    expect(clientAddress(headersOf({ 'x-forwarded-for': '203.0.113.9' }), config)).toBe('direct');
  });

  it('falls back to the direct bucket when no trusted address is present', () => {
    const config = trustedProxyConfig({});
    expect(trustedClientIp(headersOf({ 'x-real-ip': '9.9.9.9' }), config)).toBeNull();
    expect(clientAddress(headersOf({ 'x-real-ip': '9.9.9.9' }), config)).toBe('direct');
    expect(clientAddress(headersOf({ 'x-forwarded-for': '1.2.3.4, not-an-ip' }), config)).toBe('direct');
  });

  it('reads only the configured allowlisted header', () => {
    const config = trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'CF-Connecting-IP' });
    expect(config).toEqual({ kind: 'header', header: 'cf-connecting-ip' });
    const headers = headersOf({ 'cf-connecting-ip': '2001:DB8::1', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '9.9.9.9' });
    expect(trustedClientIp(headers, config)).toBe('2001:db8::1');
    expect(clientAddress(headersOf({ 'x-forwarded-for': '203.0.113.9' }), config)).toBe('direct');
  });

  it('treats unknown header names and out-of-range hops as invalid instead of ignoring them', () => {
    for (const env of [
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'x-forwarded-host' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'cf-conecting-ip' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'cf-conecting-ip', ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '1' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '0' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '-3' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: 'two' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '17' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '1.5' },
    ]) {
      const config = trustedProxyConfig(env);
      expect(config, JSON.stringify(env)).toEqual({ kind: 'invalid' });
      expect(trustedProxyReady(config, { NODE_ENV: 'development' })).toBe(false);
      expect(clientAddress(headersOf({ 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '203.0.113.9' }), config)).toBe('direct');
    }
    expect(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '16' })).toEqual({ kind: 'hops', hops: 16 });
  });

  it('requires a valid setting in production', () => {
    expect(trustedProxyReady(trustedProxyConfig({}), { NODE_ENV: 'production' })).toBe(false);
    expect(trustedProxyReady(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '1' }), { NODE_ENV: 'production' })).toBe(true);
    expect(trustedProxyReady(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'x-real-ip' }), { NODE_ENV: 'production' })).toBe(true);
  });

  it('normalizes ports, brackets, IPv4-mapped IPv6 and IPv6 /64 buckets', () => {
    const config = trustedProxyConfig({});
    expect(trustedClientIp(headersOf({ 'x-forwarded-for': '203.0.113.9:4431' }), config)).toBe('203.0.113.9');
    expect(trustedClientIp(headersOf({ 'x-forwarded-for': '[2001:db8::2]:443' }), config)).toBe('2001:db8::2');
    expect(normalizeIp('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(normalizeIp('::FFFF:cb00:7105')).toBe('203.0.113.5');
    expect(normalizeIp('[::ffff:203.0.113.5]:443')).toBe('203.0.113.5');
    expect(addressBucket('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:0db8:0001:0002::/64');
    expect(addressBucket('2001:db8:1:2::9')).toBe('2001:0db8:0001:0002::/64');
    expect(addressBucket('::1')).toBe('0000:0000:0000:0000::/64');
    expect(addressBucket('203.0.113.5')).toBe('203.0.113.5');
    expect(clientAddress(headersOf({ 'x-forwarded-for': '::ffff:203.0.113.5' }), config)).toBe(clientAddress(headersOf({ 'x-forwarded-for': '203.0.113.5' }), config));
  });
});

const CSRF = 'c'.repeat(32);

function publicRequest(token: string, init: { headers?: Record<string, string>; body?: BodyInit; method?: string } = {}): NextRequest {
  const method = init.method ?? 'POST';
  return new NextRequest(`http://127.0.0.1:4102/api/public/forms/${token}`, {
    method,
    headers: {
      host: '127.0.0.1:4102',
      origin: 'http://127.0.0.1:4102',
      'content-type': 'application/json',
      'x-csrf-token': CSRF,
      cookie: `archway_public_csrf=${CSRF}`,
      ...(init.headers ?? {}),
    },
    ...(method === 'POST' ? { body: init.body ?? JSON.stringify({ fields: { a: 1 } }), duplex: 'half' } : {}),
  } as ConstructorParameters<typeof NextRequest>[1]);
}

const paramsOf = (token: string, kind = 'forms') => ({ params: Promise.resolve({ kind, token }) });

describe('public proxy fail-closed production settings', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });
  const base = { NODE_ENV: 'production', ARCHWAY_FLOWS_API_URL: 'https://flows.example.test' };

  it('answers 503 in production without a valid trusted-proxy setting and never calls the API', async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = upstream as unknown as typeof fetch;
    for (const extra of [
      {},
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'cf-conecting-ip' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '0' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '17' },
      { ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: 'abc' },
    ]) {
      const handler = createPublicHandler({ env: { ...base, ...extra } });
      const post = await handler(publicRequest('tok_prod0001', { headers: { 'x-forwarded-for': '203.0.113.9' } }), paramsOf('tok_prod0001'));
      expect(post.status, JSON.stringify(extra)).toBe(503);
      expect(post.headers.get('x-frame-options')).toBe('DENY');
      const get = await handler(publicRequest('tok_prod0001', { method: 'GET' }), paramsOf('tok_prod0001'));
      expect(get.status, JSON.stringify(extra)).toBe(503);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('serves requests in production once a valid setting is present and drops short X-Forwarded-For lists', async () => {
    const secret = 'a'.repeat(32);
    const fixedTs = 1700000000;
    const forwarded: Array<{ client: string | null; signature: string | null; xff: string | null; real: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      forwarded.push({ client: h.get('x-archway-forwarded-for'), signature: h.get('x-archway-forwarded-signature'), xff: h.get('x-forwarded-for'), real: h.get('x-real-ip') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const handler = createPublicHandler({ nowSec: () => fixedTs, env: { ...base, ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '2', ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret } });
    const full = await handler(publicRequest('tok_prod0002', { headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.2' } }), paramsOf('tok_prod0002'));
    expect(full.status).toBe(200);
    const short = await handler(publicRequest('tok_prod0003', { headers: { 'x-forwarded-for': '10.0.0.2' } }), paramsOf('tok_prod0003'));
    expect(short.status).toBe(200);
    expect(forwarded[0]).toEqual({ client: '198.51.100.7', signature: signForwardedClient('198.51.100.7', secret, fixedTs), xff: null, real: null });
    expect(forwarded[1]).toEqual({ client: null, signature: null, xff: null, real: null });
  });
});

describe('public proxy IPv6 and mapped IPv4 buckets', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('counts rotating addresses inside one IPv6 /64 against the 40 per minute write cap', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    const handler = createPublicHandler({ env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'cf-connecting-ip' } });
    const statuses: number[] = [];
    for (let i = 0; i < 45; i += 1) {
      const token = `tok_v6rot${String(i).padStart(4, '0')}`;
      const host = (i + 1).toString(16);
      const response = await handler(publicRequest(token, { headers: { 'cf-connecting-ip': `2001:db8:1:2:${host}:${host}:${host}:${host}` } }), paramsOf(token));
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 40).every(status => status === 200)).toBe(true);
    expect(statuses.slice(40).every(status => status === 429)).toBe(true);
    const neighbour = await handler(publicRequest('tok_v6other1', { headers: { 'cf-connecting-ip': '2001:db8:1:3::1' } }), paramsOf('tok_v6other1'));
    expect(neighbour.status).toBe(200);
  });

  it('shares one bucket between an IPv4 address and its ::ffff: form', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    const handler = createPublicHandler({ env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'cf-connecting-ip' } });
    const statuses: number[] = [];
    for (let i = 0; i < 45; i += 1) {
      const token = `tok_mapped${String(i).padStart(4, '0')}`;
      const ip = i % 3 === 0 ? '203.0.113.5' : i % 3 === 1 ? '::ffff:203.0.113.5' : '::ffff:cb00:7105';
      statuses.push((await handler(publicRequest(token, { headers: { 'cf-connecting-ip': ip } }), paramsOf(token))).status);
    }
    expect(statuses.filter(status => status === 200)).toHaveLength(40);
    expect(statuses.slice(40).every(status => status === 429)).toBe(true);
  });
});

describe('public proxy body deadline and malformed bodies', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('cancels a stalled body read and answers 408 with hardened headers', async () => {
    const upstream = vi.fn();
    globalThis.fetch = upstream as unknown as typeof fetch;
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"fields":'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const handler = createPublicHandler({ bodyTimeoutMs: 25, env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test' } });
    const started = Date.now();
    const response = await handler(publicRequest('tok_stall001', { body: stalled }), paramsOf('tok_stall001'));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ ok: false, error: 'request_timeout' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(cancelled).toBe(true);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 408 on a real stalled TCP connection without waiting for the client to close', async () => {
    const upstream = vi.fn();
    globalThis.fetch = upstream as unknown as typeof fetch;
    const handler = createPublicHandler({ bodyTimeoutMs: 150, env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test' } });
    const server = createServer((req, res) => {
      void (async () => {
        const hdrs: Record<string, string> = {};
        for (const [key, val] of Object.entries(req.headers)) {
          if (typeof val === 'string') hdrs[key] = val;
        }
        const nextReq = new NextRequest(new URL(req.url!, `http://${req.headers.host}`), {
          method: req.method,
          headers: hdrs,
          body: Readable.toWeb(req) as ReadableStream<Uint8Array>,
          duplex: 'half',
        } as ConstructorParameters<typeof NextRequest>[1]);
        const result = await handler(nextReq, { params: Promise.resolve({ kind: 'forms', token: 'tok_stall_tcp' }) });
        res.writeHead(result.status, Object.fromEntries(result.headers));
        res.end(await result.text());
      })();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const socket = createConnection({ host: '127.0.0.1', port });
    try {
      await new Promise<void>(resolve => socket.on('connect', resolve));
      const csrf = 'c'.repeat(32);
      socket.write(
        `POST /api/public/forms/tok_stall_tcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\nX-CSRF-Token: ${csrf}\r\nCookie: archway_public_csrf=${csrf}\r\n\r\n{`,
      );
      const started = Date.now();
      const data = await new Promise<string>(resolve => {
        let raw = '';
        socket.on('data', (chunk: Buffer) => {
          raw += chunk.toString();
        });
        const done = () => resolve(raw);
        socket.on('end', done);
        socket.on('error', done);
        setTimeout(done, 3000);
      });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(data).toContain('408');
      expect(data).toContain('request_timeout');
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('uses a 10 second default body deadline', () => {
    expect(BODY_READ_TIMEOUT_MS).toBe(10_000);
  });

  it('answers 400 for 20,000-level nested JSON instead of throwing', async () => {
    const upstream = vi.fn();
    globalThis.fetch = upstream as unknown as typeof fetch;
    const nested = `{"fields":{"a":${'['.repeat(20_000)}${']'.repeat(20_000)}}}`;
    expect(projectSubmitRequest('form', new TextEncoder().encode(nested))).toEqual({ ok: false, reason: 'malformed' });
    expect(exceedsJsonDepth({ fields: { a: [[1]] } }, MAX_JSON_DEPTH)).toBe(false);
    expect(projectSubmitRequest('form', new TextEncoder().encode('{"fields":{"a":[[1]]}}')).ok).toBe(true);
    const handler = createPublicHandler({ env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test' } });
    const response = await handler(publicRequest('tok_nested01', { body: nested }), paramsOf('tok_nested01'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: 'invalid_json' });
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('public proxy rate limits with unverified caller addresses', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });
  const csrf = 'c'.repeat(32);

  it('keeps the 40 per minute write cap when callers rotate X-Real-IP and prepend X-Forwarded-For entries', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    process.env.ARCHWAY_FLOWS_FORWARDED_IP_SECRET = 'a'.repeat(32);
    delete process.env.ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER;
    delete process.env.ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS;
    const forwarded: Array<{ client: string | null; signature: string | null; xff: string | null; real: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      forwarded.push({ client: headers.get('x-archway-forwarded-for'), signature: headers.get('x-archway-forwarded-signature'), xff: headers.get('x-forwarded-for'), real: headers.get('x-real-ip') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const edgeIp = '203.0.113.9';
    const statuses: number[] = [];
    for (let i = 0; i < 45; i += 1) {
      const token = `tok_unver${String(i).padStart(4, '0')}`;
      const response = await publicPost(
        new NextRequest(`http://127.0.0.1:4102/api/public/forms/${token}`, {
          method: 'POST',
          headers: {
            host: '127.0.0.1:4102',
            origin: 'http://127.0.0.1:4102',
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            cookie: `archway_public_csrf=${csrf}`,
            'x-real-ip': `10.0.${Math.floor(i / 250)}.${i % 250}`,
            'x-forwarded-for': `1.2.3.${i}, 5.6.7.${i}, ${edgeIp}`,
          },
          body: JSON.stringify({ fields: { a: 1 } }),
        }),
        { params: Promise.resolve({ kind: 'forms', token }) },
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 40).every(status => status === 200)).toBe(true);
    expect(statuses.slice(40).every(status => status === 429)).toBe(true);
    expect(forwarded).toHaveLength(40);
    expect(forwarded.every(entry => entry.client === edgeIp && /^t=\d+,v1=[0-9a-f]{64}$/.test(entry.signature ?? '') && entry.xff === null && entry.real === null)).toBe(true);
  });
});

describe('sliding window limiter eviction', () => {
  it('never evicts or unblocks a limited key when 10,000 distinct keys flood the map', () => {
    const limiter = createSlidingWindowLimiter({ limit: 40, windowMs: 60_000 });
    for (let i = 0; i < 40; i += 1) expect(limiter.check('203.0.113.9', i).allowed).toBe(true);
    expect(limiter.check('203.0.113.9', 50).allowed).toBe(false);
    for (let i = 0; i < 10_000; i += 1) limiter.check(`fake-${i}`, 100 + i);
    expect(limiter.check('203.0.113.9', 20_000).allowed).toBe(false);
    for (let i = 10_000; i < 20_000; i += 1) limiter.check(`fake-${i}`, 20_000 + (i - 10_000));
    expect(limiter.check('203.0.113.9', 40_000).allowed).toBe(false);
    expect(limiter.check('203.0.113.9', 60_100).allowed).toBe(true);
  });

  it('evicts the oldest unblocked key first and fails closed when every slot is blocked', () => {
    const partial = createSlidingWindowLimiter({ limit: 2, windowMs: 1000, maxKeys: 2 });
    expect(partial.check('quiet', 0).allowed).toBe(true);
    partial.check('noisy', 1);
    partial.check('noisy', 2);
    expect(partial.check('noisy', 3).allowed).toBe(false);
    expect(partial.check('newcomer', 4).allowed).toBe(true);
    expect(partial.check('noisy', 5).allowed).toBe(false);

    const full = createSlidingWindowLimiter({ limit: 1, windowMs: 1000, maxKeys: 3 });
    for (const key of ['a', 'b', 'c']) expect(full.check(key, 0).allowed).toBe(true);
    expect(full.check('d', 10)).toEqual({ allowed: false, retryAfterSec: 1 });
    expect(full.check('a', 20).allowed).toBe(false);
    expect(full.check('d', 1001).allowed).toBe(true);
  });
});

describe('signed visitor address forwarding', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('signForwardedClient matches an independently computed HMAC-SHA256 reference vector', () => {
    const secret = 'test-secret-must-be-at-least-32-bytes';
    const timestampSec = 1700000000;
    const ip = '203.0.113.9';
    const subkey = createHmac('sha256', secret).update('archway.flows.forwarded_client.v1').digest('hex');
    const digest = createHmac('sha256', subkey).update(`${timestampSec}.forwarded-client:${ip}`).digest('hex');
    expect(signForwardedClient(ip, secret, timestampSec)).toBe(`t=${timestampSec},v1=${digest}`);
  });

  it('answers 503 in production when ARCHWAY_FLOWS_FORWARDED_IP_SECRET is missing or shorter than 32 bytes', async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = upstream as unknown as typeof fetch;
    const prodBase = { NODE_ENV: 'production', ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '1' };
    for (const extra of [{}, { ARCHWAY_FLOWS_FORWARDED_IP_SECRET: '' }, { ARCHWAY_FLOWS_FORWARDED_IP_SECRET: 'short' }, { ARCHWAY_FLOWS_FORWARDED_IP_SECRET: 'a'.repeat(31) }]) {
      const handler = createPublicHandler({ env: { ...prodBase, ...extra } });
      const post = await handler(publicRequest('tok_fwdsec01', { headers: { 'x-forwarded-for': '203.0.113.9' } }), paramsOf('tok_fwdsec01'));
      expect(post.status, JSON.stringify(extra)).toBe(503);
      const get = await handler(publicRequest('tok_fwdsec01', { method: 'GET' }), paramsOf('tok_fwdsec01'));
      expect(get.status, JSON.stringify(extra)).toBe(503);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it('answers 503 outside production when ARCHWAY_FLOWS_FORWARDED_IP_SECRET is shorter than 32 bytes', async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = upstream as unknown as typeof fetch;
    const handler = createPublicHandler({ env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_FORWARDED_IP_SECRET: 'short' } });
    const post = await handler(publicRequest('tok_fwdsec02', { headers: { 'x-forwarded-for': '203.0.113.9' } }), paramsOf('tok_fwdsec02'));
    expect(post.status).toBe(503);
    const get = await handler(publicRequest('tok_fwdsec02', { method: 'GET' }), paramsOf('tok_fwdsec02'));
    expect(get.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('treats ARCHWAY_FLOWS_FORWARDED_IP_SECRET equal to ARCHWAY_FLOWS_INTERNAL_SECRET as invalid', () => {
    const secret = 'a'.repeat(32);
    expect(forwardedIpSecretConfig({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret, ARCHWAY_FLOWS_INTERNAL_SECRET: secret })).toEqual({ kind: 'invalid' });
    expect(forwardedIpSecretConfig({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: ` ${secret} `, ARCHWAY_FLOWS_INTERNAL_SECRET: ` ${secret} ` })).toEqual({ kind: 'invalid' });
    expect(forwardedIpSecretConfig({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret, ARCHWAY_FLOWS_INTERNAL_SECRET: 'b'.repeat(32) })).toEqual({ kind: 'set', secret });
    expect(forwardedIpSecretConfig({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret, ARCHWAY_FLOWS_INTERNAL_SECRET: '' })).toEqual({ kind: 'set', secret });
    expect(forwardedIpSecretConfig({ ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret })).toEqual({ kind: 'set', secret });
  });

  it('answers 503 when ARCHWAY_FLOWS_FORWARDED_IP_SECRET equals ARCHWAY_FLOWS_INTERNAL_SECRET without calling the API', async () => {
    const upstream = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = upstream as unknown as typeof fetch;
    const secret = 'a'.repeat(32);
    const handler = createPublicHandler({ env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret, ARCHWAY_FLOWS_INTERNAL_SECRET: secret } });
    const post = await handler(publicRequest('tok_samekey01'), paramsOf('tok_samekey01'));
    expect(post.status).toBe(503);
    const getResp = await handler(publicRequest('tok_samekey01', { method: 'GET' }), paramsOf('tok_samekey01'));
    expect(getResp.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('sends signed headers on GET and POST with valid config and omits unsigned ones', async () => {
    const secret = 'a'.repeat(32);
    const fixedTs = 1700000000;
    const forwarded: Array<{ client: string | null; signature: string | null; xff: string | null; real: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      forwarded.push({ client: h.get('x-archway-forwarded-for'), signature: h.get('x-archway-forwarded-signature'), xff: h.get('x-forwarded-for'), real: h.get('x-real-ip') });
      return new Response(JSON.stringify({ ok: true, kind: 'form', authMode: 'public_signed', active: true, title: 'T', fields: [{ name: 'a', label: 'A', type: 'string', required: true }] }), { status: 200 });
    }) as typeof fetch;
    const handler = createPublicHandler({ nowSec: () => fixedTs, env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '2', ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret } });
    const postRes = await handler(publicRequest('tok_fwdsig01', { headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.2' } }), paramsOf('tok_fwdsig01'));
    expect(postRes.status).toBe(200);
    expect(forwarded[0]).toEqual({ client: '198.51.100.7', signature: signForwardedClient('198.51.100.7', secret, fixedTs), xff: null, real: null });
    const getRes = await handler(publicRequest('tok_fwdsig02', { method: 'GET', headers: { 'x-forwarded-for': '198.51.100.8, 10.0.0.3' } }), paramsOf('tok_fwdsig02'));
    expect(getRes.status).toBe(200);
    expect(forwarded[1]).toEqual({ client: '198.51.100.8', signature: signForwardedClient('198.51.100.8', secret, fixedTs), xff: null, real: null });
  });

  it('omits both signed headers when X-Forwarded-For has fewer entries than hops or address is unparseable', async () => {
    const secret = 'a'.repeat(32);
    const forwarded: Array<{ client: string | null; signature: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      forwarded.push({ client: h.get('x-archway-forwarded-for'), signature: h.get('x-archway-forwarded-signature') });
      return new Response(JSON.stringify({ ok: true, kind: 'form', authMode: 'public_signed', active: true, title: 'T', fields: [{ name: 'a', label: 'A', type: 'string', required: true }] }), { status: 200 });
    }) as typeof fetch;
    const handler = createPublicHandler({ env: { ARCHWAY_FLOWS_API_URL: 'https://flows.example.test', ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '3', ARCHWAY_FLOWS_FORWARDED_IP_SECRET: secret } });
    await handler(publicRequest('tok_fwdshort1', { method: 'GET', headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.2' } }), paramsOf('tok_fwdshort1'));
    expect(forwarded[0]).toEqual({ client: null, signature: null });
    await handler(publicRequest('tok_fwdparse1', { method: 'GET', headers: { 'x-forwarded-for': 'not-an-ip, 10.0.0.1, 10.0.0.2' } }), paramsOf('tok_fwdparse1'));
    expect(forwarded[1]).toEqual({ client: null, signature: null });
  });
});

const REQUIRED_CHECKBOX_META = normalizeFormMeta({
  title: 'Terms',
  fields: [
    { name: 'agree', label: 'I agree', type: 'boolean', required: true },
    { name: 'news', label: 'Newsletter', type: 'boolean', required: false },
  ],
}) as PublicFormMeta;

describe('required checkboxes', () => {
  it('blocks an unticked required checkbox before any request', async () => {
    expect(validateFormValues(REQUIRED_CHECKBOX_META.fields, { agree: false, news: false })).toEqual({ agree: 'I agree is required.' });
    expect(validateFormValues(REQUIRED_CHECKBOX_META.fields, { news: true })).toEqual({ agree: 'I agree is required.' });
    expect(validateFormValues(REQUIRED_CHECKBOX_META.fields, { agree: true, news: false })).toEqual({});
    const api = { submitPublicForm: vi.fn() };
    const outcome = await submitFormFlow(api, 'tok_abcdefgh', REQUIRED_CHECKBOX_META.fields, { agree: false, news: false }, 'sub-1');
    expect(outcome).toEqual({ ok: false, fieldErrors: { agree: 'I agree is required.' } });
    expect(api.submitPublicForm).not.toHaveBeenCalled();
  });

  it('marks the required checkbox as required for assistive technology', () => {
    const html = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: REQUIRED_CHECKBOX_META }} />);
    const agree = /<input[^>]*id="w5b-form-agree"[^>]*>/.exec(html)?.[0] ?? '';
    expect(agree).toContain('type="checkbox"');
    expect(agree).toContain('required=""');
    expect(agree).toContain('aria-required="true"');
    const news = /<input[^>]*id="w5b-form-news"[^>]*>/.exec(html)?.[0] ?? '';
    expect(news).not.toContain('required');
  });
});

describe('signed-only hosted triggers', () => {
  const raw = { ok: true, kind: 'form', authMode: 'public_signed', active: true, title: 'Signed', fields: [{ name: 'a', label: 'A', type: 'string', required: true }], requiresSignature: true };

  it('carries requiresSignature through the proxy projection and client normalizers', () => {
    expect(projectMetadata('form', raw)?.requiresSignature).toBe(true);
    expect(projectMetadata('form', { ...raw, requiresSignature: 'yes' })).not.toHaveProperty('requiresSignature');
    expect(projectMetadata('chat', { ...raw, kind: 'chat' })?.requiresSignature).toBe(true);
    expect(normalizeFormMeta(raw)?.requiresSignature).toBe(true);
    expect(normalizeFormMeta({ ...raw, requiresSignature: false })).not.toHaveProperty('requiresSignature');
    expect(normalizeChatMeta({ title: 'Chat', requiresSignature: true })?.requiresSignature).toBe(true);
  });

  it('explains that a browser cannot submit instead of rendering a form or composer', () => {
    const formHtml = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: normalizeFormMeta(raw) as PublicFormMeta }} />);
    expect(formHtml).toContain(FORM_SIGNATURE_REQUIRED_MESSAGE);
    expect(formHtml).not.toContain('<form');
    const chatMeta = normalizeChatMeta({ title: 'Chat', requiresSignature: true }) as PublicChatMeta;
    const chatHtml = renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: chatMeta }} />);
    expect(chatHtml).toContain(CHAT_SIGNATURE_REQUIRED_MESSAGE);
    expect(chatHtml).not.toContain('<textarea');
  });
});

const BINDING: ConnectBinding = {
  profileSlug: 'store-primary',
  displayName: 'Primary store',
  url: 'https://mcp.example.com/mcp',
  authKind: 'header_ref',
  credentialRef: 'connect:store-primary/api',
  enabled: true,
  status: 'connected',
};

const DRAFT: BindingDraft = {
  profileSlug: 'store-primary',
  displayName: 'Another store',
  url: 'https://mcp.example.com/other',
  authKind: 'header_ref',
  credentialRef: 'connect:store-primary/api',
};

describe('Connect binding duplicate slugs', () => {
  it('refuses to add a binding whose slug already exists and still allows edits', async () => {
    expect(hasDuplicateSlug([BINDING], ' Store-Primary ')).toBe(true);
    expect(hasDuplicateSlug([BINDING], 'store-other')).toBe(false);
    expect(hasDuplicateSlug([BINDING], '')).toBe(false);
    const putBinding = vi.fn(async () => BINDING);
    const added = await saveBindingFlow({ putBinding }, DRAFT, true, [BINDING]);
    expect(added).toEqual({ ok: false, errors: { profileSlug: DUPLICATE_SLUG_MESSAGE } });
    expect(putBinding).not.toHaveBeenCalled();
    const edited = await saveBindingFlow({ putBinding }, DRAFT, true);
    expect(edited.ok).toBe(true);
    expect(putBinding).toHaveBeenCalledTimes(1);
  });

  it('shows the duplicate slug error inline next to the slug field', () => {
    const html = renderToStaticMarkup(
      <ConnectBindingCards
        client={createWave5bClient({ fetch: vi.fn() as unknown as typeof fetch })}
        initialBindings={[BINDING]}
        initialEditor={{ mode: 'add', draft: DRAFT, errors: { profileSlug: DUPLICATE_SLUG_MESSAGE } }}
      />,
    );
    expect(html).toContain('aria-describedby="w5b-binding-slug-error"');
    expect(html).toContain(`id="w5b-binding-slug-error" class="w5b-error" role="alert">${DUPLICATE_SLUG_MESSAGE}`);
  });
});

describe('hosted form and chat announcements', () => {
  it('keeps a polite live region mounted and gives the confirmation heading a focus target', () => {
    const before = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: REQUIRED_CHECKBOX_META }} />);
    expect(before).toContain('<div role="status" aria-live="polite"></div>');
    const after = renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: REQUIRED_CHECKBOX_META }} initialSubmitted />);
    expect(after).toMatch(/<div role="status" aria-live="polite"><section[^>]*>.*<h1 class="w5b-title" tabindex="-1">Response received<\/h1>/);
    expect(after).not.toContain('<form');
  });

  it('prefixes every chat message with a visually hidden speaker name', () => {
    const meta = normalizeChatMeta({ title: 'Help', brandName: 'Acme' }) as PublicChatMeta;
    const html = renderToStaticMarkup(
      <HostedChatRunner
        token="tok_abcdefgh"
        initialLoad={{ status: 'ready', meta }}
        initialMessages={[
          { id: 0, role: 'user', text: 'Hello' },
          { id: 1, role: 'assistant', text: 'Hi there' },
        ]}
      />,
    );
    expect(html.match(/<span class="w5b-visually-hidden">You: <\/span>/g)).toHaveLength(1);
    expect(html.match(/<span class="w5b-visually-hidden">Acme: <\/span>/g)).toHaveLength(2);
    const unbranded = renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: normalizeChatMeta({ title: 'Help' }) as PublicChatMeta }} />);
    expect(unbranded).toContain('<span class="w5b-visually-hidden">Assistant: </span>');
    const css = readFileSync(fileURLToPath(new URL('../../studio.css', import.meta.url)), 'utf8');
    expect(css).toMatch(/\.w5b-visually-hidden\s*\{/);
  });
});

describe('Connect binding dialog focus trap', () => {
  it('wraps Tab and Shift+Tab inside the dialog and returns focus on Escape', () => {
    const listeners = new Map<string, (event: KeyboardEvent) => void>();
    const trigger = { focus: vi.fn() };
    const doc = {
      activeElement: trigger as unknown,
      addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => void listeners.set(type, listener),
      removeEventListener: (type: string) => void listeners.delete(type),
    };
    const first = { focus: vi.fn(() => void (doc.activeElement = first)) };
    const middle = { focus: vi.fn(() => void (doc.activeElement = middle)) };
    const last = { focus: vi.fn(() => void (doc.activeElement = last)) };
    const inside = [first, middle, last];
    const container = {
      querySelector: vi.fn(() => first),
      querySelectorAll: vi.fn(() => inside),
      contains: vi.fn((node: unknown) => inside.includes(node as typeof first)),
    };
    const onClose = vi.fn();
    const release = bindDialog(doc as unknown as Document, container as unknown as HTMLElement, onClose);
    expect(doc.activeElement).toBe(first);
    const press = (key: string, shiftKey = false) => {
      const event = { key, shiftKey, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      listeners.get('keydown')?.(event as unknown as KeyboardEvent);
      return event;
    };
    expect(press('Tab', true).preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(last);
    expect(press('Tab').preventDefault).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(first);
    doc.activeElement = middle;
    expect(press('Tab').preventDefault).not.toHaveBeenCalled();
    doc.activeElement = trigger;
    press('Tab');
    expect(doc.activeElement).toBe(first);
    press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    release();
    expect(listeners.has('keydown')).toBe(false);
    expect(trigger.focus).toHaveBeenCalledTimes(1);
  });
});

describe('customer retry, focus and expiry handling', () => {
  const meta = normalizeFormMeta({ title: 'Back in stock', fields: [{ name: 'email', label: 'Email', type: 'email', required: true }] }) as PublicFormMeta;

  it('maps 429, 503, 502 and network failures to a retry state and 404 to unavailable', async () => {
    const respond = (status: number) => createWave5bClient({ fetch: (async () => new Response('{}', { status })) as typeof fetch });
    for (const status of [429, 503, 502]) {
      expect(await respond(status).loadPublicForm('tok_abcdefgh'), String(status)).toEqual({ status: 'retry' });
      expect(await respond(status).loadPublicChat('tok_abcdefgh'), String(status)).toEqual({ status: 'retry' });
    }
    const offline = createWave5bClient({ fetch: (async () => Promise.reject(new TypeError('offline'))) as typeof fetch });
    expect(await offline.loadPublicForm('tok_abcdefgh')).toEqual({ status: 'retry' });
    expect(await respond(404).loadPublicForm('tok_abcdefgh')).toEqual({ status: 'unavailable' });
  });

  it('shows Please try again with a Try again button instead of the expired message', () => {
    for (const html of [
      renderToStaticMarkup(<HostedFormRunner token="tok_abcdefgh" initialLoad={{ status: 'retry' }} />),
      renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'retry' }} />),
    ]) {
      expect(html).toContain(RETRY_MESSAGE);
      expect(html).toMatch(/<button type="button"[^>]*>Try again<\/button>/);
      expect(html).not.toContain('unavailable or has expired');
    }
  });

  it('says the form is no longer available when the link expires mid-fill', async () => {
    const api = { submitPublicForm: vi.fn(async () => Promise.reject(new Wave5bApiError('That item could not be found.', 404))) };
    const outcome = await submitFormFlow(api, 'tok_abcdefgh', meta.fields, { email: 'ada@example.com' }, 'sub-1');
    expect(outcome).toEqual({ ok: false, fieldErrors: {}, message: FORM_EXPIRED_MESSAGE });
  });

  it('moves focus to the first invalid field or to the error message', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const source = readFileSync(`${root}components/HostedFormRunner.tsx`, 'utf8');
    expect(source).toContain('meta.fields.find(field => outcome.fieldErrors[field.name])');
    expect(source).toContain('document.getElementById(`w5b-form-${focusTarget.field}`)?.focus()');
    expect(source).toContain('failureRef.current?.focus()');
    expect(source).toMatch(/className="w5b-error" role="alert" tabIndex=\{-1\} ref=\{failureRef\}/);
  });

  it('visually hides speaker names with a class defined outside the Studio frame', () => {
    const chatMeta = normalizeChatMeta({ title: 'Support', welcomeMessage: 'Hi', brandName: 'Acme' }) as PublicChatMeta;
    const html = renderToStaticMarkup(
      <HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: chatMeta }} initialMessages={[{ id: 1, role: 'user', text: 'Hello' }]} />,
    );
    expect(html).not.toContain('studio-sr-only');
    expect(html).toMatch(/<span class="w5b-visually-hidden">You: <\/span>/);
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const studioCss = readFileSync(`${root}studio.css`, 'utf8');
    expect(studioCss).toMatch(/^\.w5b-visually-hidden \{\n  position: absolute;/m);
  });
});
