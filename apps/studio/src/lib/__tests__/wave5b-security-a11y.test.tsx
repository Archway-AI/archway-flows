import { readFileSync } from 'node:fs';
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
import { clientAddress, createSlidingWindowLimiter, projectMetadata, trustedClientIp, trustedProxyConfig } from '../public-proxy';
import { createWave5bClient } from '../wave5b-api';
import { saveBindingFlow, submitFormFlow } from '../wave5b-controllers';
import {
  CHAT_SIGNATURE_REQUIRED_MESSAGE,
  FORM_SIGNATURE_REQUIRED_MESSAGE,
  normalizeChatMeta,
  normalizeFormMeta,
  validateFormValues,
  type PublicChatMeta,
  type PublicFormMeta,
} from '../wave5b-forms';

const headersOf = (entries: Record<string, string>): Headers => new Headers(entries);

describe('trusted client IP resolution', () => {
  it('reads X-Forwarded-For from the right and ignores caller X-Real-IP by default', () => {
    const config = trustedProxyConfig({});
    expect(config).toEqual({ hops: 1 });
    const spoofed = headersOf({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8, 203.0.113.9', 'x-real-ip': '9.9.9.9' });
    expect(trustedClientIp(spoofed, config)).toBe('203.0.113.9');
    expect(clientAddress(spoofed, config)).toBe('203.0.113.9');
    expect(trustedClientIp(spoofed, trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '2' }))).toBe('5.6.7.8');
    expect(trustedClientIp(spoofed, trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '9' }))).toBe('1.2.3.4');
  });

  it('falls back to the direct bucket when no trusted address is present', () => {
    const config = trustedProxyConfig({});
    expect(trustedClientIp(headersOf({ 'x-real-ip': '9.9.9.9' }), config)).toBeNull();
    expect(clientAddress(headersOf({ 'x-real-ip': '9.9.9.9' }), config)).toBe('direct');
    expect(clientAddress(headersOf({ 'x-forwarded-for': '1.2.3.4, not-an-ip' }), config)).toBe('direct');
  });

  it('reads only the configured allowlisted header', () => {
    const config = trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'CF-Connecting-IP' });
    expect(config.header).toBe('cf-connecting-ip');
    const headers = headersOf({ 'cf-connecting-ip': '2001:DB8::1', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '9.9.9.9' });
    expect(trustedClientIp(headers, config)).toBe('2001:db8::1');
    expect(clientAddress(headersOf({ 'x-forwarded-for': '203.0.113.9' }), config)).toBe('direct');
    expect(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: 'x-forwarded-host' })).toEqual({ hops: 1 });
  });

  it('ignores invalid hop counts and normalizes ports and brackets', () => {
    expect(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '0' }).hops).toBe(1);
    expect(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: '-3' }).hops).toBe(1);
    expect(trustedProxyConfig({ ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: 'two' }).hops).toBe(1);
    const config = trustedProxyConfig({});
    expect(trustedClientIp(headersOf({ 'x-forwarded-for': '203.0.113.9:4431' }), config)).toBe('203.0.113.9');
    expect(trustedClientIp(headersOf({ 'x-forwarded-for': '[2001:db8::2]:443' }), config)).toBe('2001:db8::2');
  });
});

describe('public proxy rate limits under spoofing', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });
  const csrf = 'c'.repeat(32);

  it('keeps the 40 per minute write cap when callers rotate X-Real-IP and prepend X-Forwarded-For entries', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'https://flows.example.test';
    delete process.env.ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER;
    delete process.env.ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS;
    const forwarded: Array<{ xff: string | null; real: string | null }> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      forwarded.push({ xff: headers.get('x-forwarded-for'), real: headers.get('x-real-ip') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const edgeIp = '203.0.113.9';
    const statuses: number[] = [];
    for (let i = 0; i < 45; i += 1) {
      const token = `tok_spoof${String(i).padStart(4, '0')}`;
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
    expect(forwarded.every(entry => entry.xff === edgeIp && entry.real === edgeIp)).toBe(true);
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
    expect(html.match(/<span class="studio-sr-only">You: <\/span>/g)).toHaveLength(1);
    expect(html.match(/<span class="studio-sr-only">Acme: <\/span>/g)).toHaveLength(2);
    const unbranded = renderToStaticMarkup(<HostedChatRunner token="tok_abcdefgh" initialLoad={{ status: 'ready', meta: normalizeChatMeta({ title: 'Help' }) as PublicChatMeta }} />);
    expect(unbranded).toContain('<span class="studio-sr-only">Assistant: </span>');
    const css = readFileSync(fileURLToPath(new URL('../../studio.css', import.meta.url)), 'utf8');
    expect(css).toMatch(/\.studio-sr-only\s*\{/);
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
