import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isWebhookProviderId, type WebhookProviderId } from '@archwayai/flows-config';
import { verifyWebhookSignatureDetailed } from './webhook-signature.js';

const DEFAULT_REPLAY_TOLERANCE_SEC = 300;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_40_RE = /^[0-9a-f]{40}$/i;
const FORBIDDEN_FORM_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isJsonValueStartDelimiter(prevNonWs: number): boolean {
  return prevNonWs === -1 || prevNonWs === 58 /* : */ || prevNonWs === 91 /* [ */ || prevNonWs === 44 /* , */;
}

function isJsonValueEndDelimiter(nextNonWs: number): boolean {
  return nextNonWs === -1 || nextNonWs === 44 /* , */ || nextNonWs === 93 /* ] */ || nextNonWs === 125 /* } */;
}

/**
 * Lexically scans JSON and quotes integer tokens whose exact magnitude exceeds
 * Number.MAX_SAFE_INTEGER (2^53 - 1) before JSON.parse so 64-bit IDs (such as
 * Shopify order/customer/line-item IDs) are preserved losslessly as exact
 * strings while safe integers remain ordinary numbers and string literals
 * (including escaped quotes/backslashes) are never modified.
 */
export function parseJsonPreservingUnsafeIds(rawText: string): unknown {
  const len = rawText.length;
  let i = 0;
  let prevNonWs = -1;
  let lastCopied = 0;
  let chunks: string[] | null = null;

  while (i < len) {
    const ch = rawText.charCodeAt(i);
    if (isJsonWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (ch === 34 /* " */) {
      i += 1;
      while (i < len) {
        const sCh = rawText.charCodeAt(i);
        if (sCh === 92 /* \ */) {
          i += 2;
          continue;
        }
        i += 1;
        if (sCh === 34 /* " */) break;
      }
      prevNonWs = 34;
      continue;
    }

    if ((ch === 45 /* - */ || isAsciiDigit(ch)) && isJsonValueStartDelimiter(prevNonWs)) {
      const tokenStart = i;
      if (ch === 45) i += 1;
      const digitsStart = i;
      while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
      const digitsEnd = i;
      const digitCount = digitsEnd - digitsStart;

      let isInteger = digitCount > 0;
      if (i < len && rawText.charCodeAt(i) === 46 /* . */) {
        isInteger = false;
        i += 1;
        while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
      }
      if (i < len && (rawText.charCodeAt(i) === 101 /* e */ || rawText.charCodeAt(i) === 69 /* E */)) {
        isInteger = false;
        i += 1;
        if (i < len && (rawText.charCodeAt(i) === 43 /* + */ || rawText.charCodeAt(i) === 45 /* - */)) i += 1;
        while (i < len && isAsciiDigit(rawText.charCodeAt(i))) i += 1;
      }
      const tokenEnd = i;

      if (isInteger && digitCount >= 16 && rawText.charCodeAt(digitsStart) !== 48 /* '0' */) {
        let look = tokenEnd;
        while (look < len && isJsonWhitespace(rawText.charCodeAt(look))) look += 1;
        const nextNonWs = look < len ? rawText.charCodeAt(look) : -1;
        if (isJsonValueEndDelimiter(nextNonWs)) {
          const isUnsafe =
            digitCount > 16 || BigInt(rawText.slice(digitsStart, digitsEnd)) > MAX_SAFE_INTEGER_BIGINT;
          if (isUnsafe) {
            if (chunks === null) chunks = [];
            if (tokenStart > lastCopied) chunks.push(rawText.slice(lastCopied, tokenStart));
            chunks.push('"', rawText.slice(tokenStart, tokenEnd), '"');
            lastCopied = tokenEnd;
          }
        }
      }

      prevNonWs = rawText.charCodeAt(tokenEnd - 1);
      continue;
    }

    prevNonWs = ch;
    i += 1;
  }

  if (chunks === null) return JSON.parse(rawText);
  if (lastCopied < len) chunks.push(rawText.slice(lastCopied));
  return JSON.parse(chunks.join(''));
}

export interface ProviderWebhookInput {
  readonly provider: WebhookProviderId;
  readonly rawBody: Buffer;
  readonly headers: Headers;
  readonly secret: string | null;
  readonly canonicalUrl: string;
  readonly nowSec: number;
  readonly toleranceSec?: number;
}

export type ProviderWebhookVerification =
  | { readonly ok: false; readonly status: 400 | 401; readonly error: string }
  | {
      readonly ok: true;
      readonly kind: 'challenge';
      readonly status: 200;
      readonly responseBody: Record<string, unknown>;
      readonly timestamp: number;
      readonly dedupeDigest: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'event';
      readonly provider: WebhookProviderId;
      readonly eventType: string;
      readonly eventTypes?: readonly string[];
      readonly deliveryId: string | null;
      readonly shopDomain?: string;
      readonly apiVersion?: string;
      readonly triggeredAt?: string;
      readonly timestamp: number;
      readonly dedupeDigest: string;
      readonly payload: Record<string, unknown>;
      readonly verified: boolean;
    };

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function timingSafeBytesEqual(a: Buffer, b: Buffer): boolean {
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function decodeBase64Strict(raw: string, expectedBytes: number): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return null;
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== expectedBytes || decoded.toString('base64') !== trimmed) return null;
  return decoded;
}

function verifyHexHmacSha256(rawBody: Buffer, secret: string, candidate: string | null): Buffer | null {
  if (!candidate) return null;
  const normalized = candidate.trim().replace(/^sha256=/i, '');
  if (!HEX_64_RE.test(normalized)) return null;
  const actual = Buffer.from(normalized, 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return timingSafeBytesEqual(actual, expected) ? expected : null;
}

function verifyBase64HmacSha256(data: Buffer | string, secret: string | Buffer, candidate: string | null): Buffer | null {
  if (!candidate) return null;
  const actual = decodeBase64Strict(candidate, 32);
  if (!actual) return null;
  const expected = createHmac('sha256', secret).update(data).digest();
  return timingSafeBytesEqual(actual, expected) ? expected : null;
}

function withinWindow(tsSec: number, nowSec: number, toleranceSec: number): boolean {
  return Number.isSafeInteger(tsSec) && Math.abs(nowSec - tsSec) <= toleranceSec;
}

function parseJsonBody(rawBody: Buffer): { ok: true; value: unknown } | { ok: false } {
  if (rawBody.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: parseJsonPreservingUnsafeIds(rawBody.toString('utf8')) };
  } catch {
    return { ok: false };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, maxLen = 128): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
}

function cleanId(value: unknown): string | null {
  if (typeof value === 'string') return cleanString(value, 128);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

function parseFormEncoded(rawBody: Buffer): { ok: true; params: Record<string, string>; entries: Array<[string, string]> } | { ok: false } {
  const params: Record<string, string> = {};
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  const search = new URLSearchParams(rawBody.toString('utf8'));
  for (const [key, value] of search.entries()) {
    if (FORBIDDEN_FORM_KEYS.has(key) || seen.has(key)) return { ok: false };
    seen.add(key);
    params[key] = value;
    entries.push([key, value]);
  }
  return { ok: true, params, entries };
}

function decodeStandardWebhookSecret(secret: string): Buffer | null {
  if (secret.startsWith('whsec_')) {
    const body = secret.slice('whsec_'.length);
    if (!body || !/^[A-Za-z0-9+/]+=*$/.test(body)) return null;
    const decoded = Buffer.from(body, 'base64');
    return decoded.length > 0 ? decoded : null;
  }
  return secret.length > 0 ? Buffer.from(secret, 'utf8') : null;
}

function verifyStandardWebhooks(
  rawBody: Buffer,
  headers: Headers,
  secret: string,
  nowSec: number,
  toleranceSec: number,
  prefix: 'svix' | 'webhook',
): { ok: true; timestamp: number; deliveryId: string; signatureHex: string } | { ok: false } {
  const msgId = cleanString(headers.get(`${prefix}-id`), 128);
  const tsRaw = headers.get(`${prefix}-timestamp`)?.trim();
  const sigHeader = headers.get(`${prefix}-signature`)?.trim();
  if (!msgId || !tsRaw || !/^\d+$/.test(tsRaw) || !sigHeader) return { ok: false };
  const timestamp = Number(tsRaw);
  if (!withinWindow(timestamp, nowSec, toleranceSec)) return { ok: false };
  const key = decodeStandardWebhookSecret(secret);
  if (!key) return { ok: false };
  const signedPayload = Buffer.concat([Buffer.from(`${msgId}.${timestamp}.`), rawBody]);
  const expected = createHmac('sha256', key).update(signedPayload).digest();
  for (const token of sigHeader.split(/\s+/)) {
    const comma = token.indexOf(',');
    if (comma <= 0) continue;
    const version = token.slice(0, comma);
    const sigB64 = token.slice(comma + 1);
    if (version !== 'v1') continue;
    const actual = decodeBase64Strict(sigB64, 32);
    if (actual && timingSafeBytesEqual(actual, expected)) {
      return { ok: true, timestamp, deliveryId: msgId, signatureHex: expected.toString('hex') };
    }
  }
  return { ok: false };
}

function verifyRechargeV2Signature(
  rawBody: Buffer,
  sigHeader: string,
  tsHeader: string | null,
  secret: string,
  nowSec: number,
  toleranceSec: number,
): { ok: true; timestamp: number; signatureHex: string } | { ok: false } {
  const trimmed = sigHeader.trim();
  if (!trimmed) return { ok: false };

  let tsSec: number | null = null;
  const v1Sigs: string[] = [];
  for (const part of trimmed.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) return { ok: false };
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key || !val) return { ok: false };
    if (key === 't') {
      if (tsSec !== null || !/^[1-9]\d*$/.test(val)) return { ok: false };
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
      tsSec = parsed;
    } else if (key === 'v1') {
      if (!HEX_64_RE.test(val)) return { ok: false };
      v1Sigs.push(val.toLowerCase());
    } else {
      return { ok: false };
    }
  }

  if (tsSec === null || v1Sigs.length === 0) return { ok: false };

  if (tsHeader !== null) {
    const tsHeaderTrimmed = tsHeader.trim();
    if (!/^[1-9]\d*$/.test(tsHeaderTrimmed) || Number(tsHeaderTrimmed) !== tsSec) {
      return { ok: false };
    }
  }

  if (!withinWindow(tsSec, nowSec, toleranceSec)) return { ok: false };

  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${tsSec}.`, 'utf8'), rawBody]))
    .digest();

  for (const hex of v1Sigs) {
    if (timingSafeBytesEqual(Buffer.from(hex, 'hex'), expected)) {
      return { ok: true, timestamp: tsSec, signatureHex: expected.toString('hex') };
    }
  }
  return { ok: false };
}

function normalizeHubspotUri(uri: string): string {
  return uri.replace(/%(?:3a|2f|3f|40|21|24|27|28|29|2a|2c|3b)/gi, match =>
    decodeURIComponent(match),
  );
}

export function resolveTriggerWebhookProvider(definition: Record<string, unknown>): {
  readonly explicit: boolean;
  readonly provider: WebhookProviderId;
  readonly eventTypes: readonly string[] | null;
} {
  const trigger = isPlainObject(definition.trigger) ? definition.trigger : null;
  const rawProvider = trigger?.provider;
  const explicit = rawProvider !== undefined;
  const provider: WebhookProviderId = isWebhookProviderId(rawProvider) ? rawProvider : 'archway';
  const eventTypes =
    Array.isArray(trigger?.eventTypes) && trigger.eventTypes.every(v => typeof v === 'string')
      ? (trigger.eventTypes as string[])
      : null;
  return { explicit, provider, eventTypes };
}

export function verifyProviderWebhook(input: ProviderWebhookInput): ProviderWebhookVerification {
  const { provider, rawBody, headers, secret, canonicalUrl, nowSec } = input;
  const toleranceSec = input.toleranceSec ?? DEFAULT_REPLAY_TOLERANCE_SEC;

  if (provider === 'archway') {
    let timestamp = nowSec;
    let dedupeDigest = '';
    let verified = false;
    if (secret !== null) {
      const checked = verifyWebhookSignatureDetailed(rawBody, headers.get('x-archway-signature'), secret, {
        nowSec,
        toleranceSec,
      });
      if (!checked.ok) return { ok: false, status: 401, error: 'unauthorized' };
      timestamp = checked.timestamp;
      dedupeDigest = `${checked.timestamp}:${checked.matchedSignatureHex}`;
      verified = true;
    }
    const parsed = parseJsonBody(rawBody);
    if (!parsed.ok || !isPlainObject(parsed.value)) return { ok: false, status: 400, error: 'Invalid JSON' };
    const eventType = cleanString(parsed.value.type ?? parsed.value.event_name) ?? 'webhook';
    const deliveryId = cleanId(parsed.value.event_id ?? parsed.value.id);
    return {
      ok: true,
      kind: 'event',
      provider,
      eventType,
      deliveryId,
      timestamp,
      dedupeDigest,
      payload: parsed.value,
      verified,
    };
  }

  if (!secret) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }

  if (provider === 'twilio') {
    const sigHeader = headers.get('x-twilio-signature');
    const actual = sigHeader ? decodeBase64Strict(sigHeader, 20) : null;
    if (!actual || !canonicalUrl) return { ok: false, status: 401, error: 'unauthorized' };
    const contentType = (headers.get('content-type') ?? '').toLowerCase();
    if (contentType.startsWith('application/x-www-form-urlencoded')) {
      const form = parseFormEncoded(rawBody);
      if (!form.ok) return { ok: false, status: 400, error: 'Invalid webhook payload' };
      const sorted = [...form.entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      let data = canonicalUrl;
      for (const [key, value] of sorted) data += key + value;
      const expected = createHmac('sha1', secret).update(data, 'utf8').digest();
      if (!timingSafeBytesEqual(actual, expected)) return { ok: false, status: 401, error: 'unauthorized' };
      const eventType =
        cleanString(form.params.MessageStatus ?? form.params.CallStatus ?? form.params.SmsStatus) ?? 'webhook';
      const deliveryId = cleanId(headers.get('i-twilio-idempotency-token'));
      const sigHex = expected.toString('hex');
      return {
        ok: true,
        kind: 'event',
        provider,
        eventType,
        deliveryId,
        timestamp: nowSec,
        dedupeDigest: deliveryId ? `delivery:${deliveryId}` : `sig:${sigHex}:${sha256Hex(rawBody)}`,
        payload: form.params,
        verified: true,
      };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(canonicalUrl);
    } catch {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    const expectedBodyHash = parsedUrl.searchParams.get('bodySHA256')?.trim().toLowerCase() ?? '';
    if (!HEX_64_RE.test(expectedBodyHash)) return { ok: false, status: 401, error: 'unauthorized' };
    const actualBodyHash = sha256Hex(rawBody);
    if (!timingSafeBytesEqual(Buffer.from(expectedBodyHash, 'hex'), Buffer.from(actualBodyHash, 'hex'))) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    const expected = createHmac('sha1', secret).update(canonicalUrl, 'utf8').digest();
    if (!timingSafeBytesEqual(actual, expected)) return { ok: false, status: 401, error: 'unauthorized' };
    const parsed = parseJsonBody(rawBody);
    if (!parsed.ok || !isPlainObject(parsed.value)) return { ok: false, status: 400, error: 'Invalid JSON' };
    const eventType = cleanString(parsed.value.eventType ?? parsed.value.type) ?? 'webhook';
    const deliveryId = cleanId(headers.get('i-twilio-idempotency-token'));
    return {
      ok: true,
      kind: 'event',
      provider,
      eventType,
      deliveryId,
      timestamp: nowSec,
      dedupeDigest: deliveryId ? `delivery:${deliveryId}` : `sig:${expected.toString('hex')}:${actualBodyHash}`,
      payload: parsed.value,
      verified: true,
    };
  }

  let verifiedTimestamp = nowSec;
  let hasProviderTimestamp = false;
  let verifiedSigHex = '';
  let headerDeliveryId: string | null = null;
  let headerEventType: string | null = null;
  let shopDomain: string | null = null;
  let apiVersion: string | null = null;
  let triggeredAt: string | null = null;

  switch (provider) {
    case 'shopify': {
      const digest = verifyBase64HmacSha256(rawBody, secret, headers.get('x-shopify-hmac-sha256'));
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedSigHex = digest.toString('hex');
      headerDeliveryId = cleanString(headers.get('x-shopify-webhook-id'));
      headerEventType = cleanString(headers.get('x-shopify-topic'));
      shopDomain = cleanString(headers.get('x-shopify-shop-domain'), 255);
      apiVersion = cleanString(headers.get('x-shopify-api-version'), 64);
      triggeredAt = cleanString(headers.get('x-shopify-triggered-at'), 64);
      break;
    }
    case 'stripe': {
      const checked = verifyWebhookSignatureDetailed(rawBody, headers.get('stripe-signature'), secret, {
        nowSec,
        toleranceSec,
      });
      if (!checked.ok) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedTimestamp = checked.timestamp;
      hasProviderTimestamp = true;
      verifiedSigHex = checked.matchedSignatureHex;
      break;
    }
    case 'slack': {
      const tsRaw = headers.get('x-slack-request-timestamp')?.trim();
      const sigRaw = headers.get('x-slack-signature')?.trim();
      if (!tsRaw || !/^\d+$/.test(tsRaw) || !sigRaw || !sigRaw.startsWith('v0=')) {
        return { ok: false, status: 401, error: 'unauthorized' };
      }
      const ts = Number(tsRaw);
      if (!withinWindow(ts, nowSec, toleranceSec)) return { ok: false, status: 401, error: 'unauthorized' };
      const hex = sigRaw.slice(3);
      if (!HEX_64_RE.test(hex)) return { ok: false, status: 401, error: 'unauthorized' };
      const expected = createHmac('sha256', secret)
        .update(Buffer.concat([Buffer.from(`v0:${ts}:`), rawBody]))
        .digest();
      if (!timingSafeBytesEqual(Buffer.from(hex, 'hex'), expected)) {
        return { ok: false, status: 401, error: 'unauthorized' };
      }
      verifiedTimestamp = ts;
      hasProviderTimestamp = true;
      verifiedSigHex = expected.toString('hex');
      break;
    }
    case 'github': {
      const sigHeader = headers.get('x-hub-signature-256')?.trim();
      if (!sigHeader || !sigHeader.toLowerCase().startsWith('sha256=')) {
        return { ok: false, status: 401, error: 'unauthorized' };
      }
      const digest = verifyHexHmacSha256(rawBody, secret, sigHeader);
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedSigHex = digest.toString('hex');
      headerDeliveryId = cleanString(headers.get('x-github-delivery'));
      headerEventType = cleanString(headers.get('x-github-event'));
      break;
    }
    case 'linear': {
      const sigHeader = headers.get('linear-signature')?.trim();
      if (!sigHeader || !HEX_64_RE.test(sigHeader)) return { ok: false, status: 401, error: 'unauthorized' };
      const digest = verifyHexHmacSha256(rawBody, secret, sigHeader);
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedSigHex = digest.toString('hex');
      headerDeliveryId = cleanString(headers.get('linear-delivery'));
      break;
    }
    case 'gorgias': {
      const digest = verifyHexHmacSha256(rawBody, secret, headers.get('x-gorgias-signature'));
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedSigHex = digest.toString('hex');
      headerDeliveryId = cleanString(headers.get('x-gorgias-event-id'));
      break;
    }
    case 'zendesk': {
      const tsHeader = headers.get('x-zendesk-webhook-signature-timestamp')?.trim();
      const sigHeader = headers.get('x-zendesk-webhook-signature');
      if (!tsHeader || !sigHeader) return { ok: false, status: 401, error: 'unauthorized' };
      let tsSec: number;
      if (/^\d+$/.test(tsHeader)) {
        tsSec = Number(tsHeader);
      } else {
        const ms = Date.parse(tsHeader);
        if (!Number.isFinite(ms)) return { ok: false, status: 401, error: 'unauthorized' };
        tsSec = Math.floor(ms / 1000);
      }
      if (!withinWindow(tsSec, nowSec, toleranceSec)) return { ok: false, status: 401, error: 'unauthorized' };
      const signed = Buffer.concat([Buffer.from(tsHeader, 'utf8'), rawBody]);
      const digest = verifyBase64HmacSha256(signed, secret, sigHeader);
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedTimestamp = tsSec;
      hasProviderTimestamp = true;
      verifiedSigHex = digest.toString('hex');
      headerDeliveryId = cleanString(headers.get('x-zendesk-webhook-invocation-id'));
      break;
    }
    case 'intercom': {
      const sha256Header = headers.get('x-hub-signature-256')?.trim();
      const sha1Header = headers.get('x-hub-signature')?.trim();
      if (sha256Header) {
        if (!sha256Header.toLowerCase().startsWith('sha256=')) {
          return { ok: false, status: 401, error: 'unauthorized' };
        }
        const digest = verifyHexHmacSha256(rawBody, secret, sha256Header);
        if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
        verifiedSigHex = digest.toString('hex');
      } else if (sha1Header) {
        if (!sha1Header.toLowerCase().startsWith('sha1=')) {
          return { ok: false, status: 401, error: 'unauthorized' };
        }
        const hex = sha1Header.slice(5);
        if (!HEX_40_RE.test(hex)) return { ok: false, status: 401, error: 'unauthorized' };
        const expected = createHmac('sha1', secret).update(rawBody).digest();
        if (!timingSafeBytesEqual(Buffer.from(hex, 'hex'), expected)) {
          return { ok: false, status: 401, error: 'unauthorized' };
        }
        verifiedSigHex = expected.toString('hex');
      } else {
        return { ok: false, status: 401, error: 'unauthorized' };
      }
      break;
    }
    case 'hubspot': {
      const sigHeader = headers.get('x-hubspot-signature-v3');
      const tsRaw = headers.get('x-hubspot-request-timestamp')?.trim();
      if (!sigHeader || !tsRaw || !/^\d+$/.test(tsRaw) || !canonicalUrl) {
        return { ok: false, status: 401, error: 'unauthorized' };
      }
      const tsMs = Number(tsRaw);
      const tsSec = Math.floor(tsMs / 1000);
      if (!withinWindow(tsSec, nowSec, toleranceSec)) return { ok: false, status: 401, error: 'unauthorized' };
      const signed = Buffer.concat([
        Buffer.from(`POST${normalizeHubspotUri(canonicalUrl)}`, 'utf8'),
        rawBody,
        Buffer.from(tsRaw, 'utf8'),
      ]);
      const digest = verifyBase64HmacSha256(signed, secret, sigHeader);
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedTimestamp = tsSec;
      hasProviderTimestamp = true;
      verifiedSigHex = digest.toString('hex');
      break;
    }
    case 'klaviyo': {
      const sigHeader = (headers.get('klaviyo-signature') ?? headers.get('x-klaviyo-signature'))?.trim();
      if (!sigHeader) return { ok: false, status: 401, error: 'unauthorized' };
      if (sigHeader.includes('t=') && sigHeader.includes('v1=')) {
        const checked = verifyWebhookSignatureDetailed(rawBody, sigHeader, secret, { nowSec, toleranceSec });
        if (!checked.ok) return { ok: false, status: 401, error: 'unauthorized' };
        verifiedTimestamp = checked.timestamp;
        hasProviderTimestamp = true;
        verifiedSigHex = checked.matchedSignatureHex;
      } else {
        const digest = verifyHexHmacSha256(rawBody, secret, sigHeader);
        if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
        verifiedSigHex = digest.toString('hex');
      }
      break;
    }
    case 'resend': {
      const checked = verifyStandardWebhooks(rawBody, headers, secret, nowSec, toleranceSec, 'svix');
      if (!checked.ok) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedTimestamp = checked.timestamp;
      hasProviderTimestamp = true;
      verifiedSigHex = checked.signatureHex;
      headerDeliveryId = checked.deliveryId;
      break;
    }
    case 'standard_webhooks': {
      const checked = verifyStandardWebhooks(rawBody, headers, secret, nowSec, toleranceSec, 'webhook');
      if (!checked.ok) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedTimestamp = checked.timestamp;
      hasProviderTimestamp = true;
      verifiedSigHex = checked.signatureHex;
      headerDeliveryId = checked.deliveryId;
      break;
    }
    case 'postmark': {
      const sigHeader = headers.get('x-postmark-signature');
      const digest =
        verifyHexHmacSha256(rawBody, secret, sigHeader) ?? verifyBase64HmacSha256(rawBody, secret, sigHeader);
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedSigHex = digest.toString('hex');
      break;
    }
    case 'loop_returns': {
      const digest = verifyBase64HmacSha256(rawBody, secret, headers.get('x-loop-signature'));
      if (!digest) return { ok: false, status: 401, error: 'unauthorized' };
      verifiedSigHex = digest.toString('hex');
      headerDeliveryId = cleanString(headers.get('x-loop-delivery-id'));
      headerEventType =
        cleanString(headers.get('x-loop-trigger')) ??
        cleanString(headers.get('x-loop-topic')) ??
        cleanString(headers.get('x-loop-event'));
      break;
    }
    case 'recharge': {
      const v2SigHeader = headers.get('x-recharge-webhook-signature');
      if (v2SigHeader !== null) {
        const checked = verifyRechargeV2Signature(
          rawBody,
          v2SigHeader,
          headers.get('x-recharge-webhook-timestamp'),
          secret,
          nowSec,
          toleranceSec,
        );
        if (!checked.ok) return { ok: false, status: 401, error: 'unauthorized' };
        verifiedTimestamp = checked.timestamp;
        hasProviderTimestamp = true;
        verifiedSigHex = checked.signatureHex;
      } else {
        const legacyHeader = headers.get('x-recharge-hmac-sha256')?.trim();
        if (!legacyHeader || !HEX_64_RE.test(legacyHeader)) {
          return { ok: false, status: 401, error: 'unauthorized' };
        }
        const expected = createHash('sha256')
          .update(Buffer.from(secret, 'utf8'))
          .update(rawBody)
          .digest();
        if (!timingSafeBytesEqual(Buffer.from(legacyHeader, 'hex'), expected)) {
          return { ok: false, status: 401, error: 'unauthorized' };
        }
        verifiedSigHex = expected.toString('hex');
      }
      headerDeliveryId = cleanString(headers.get('x-recharge-delivery-id'));
      headerEventType = cleanString(headers.get('x-recharge-topic'));
      break;
    }
    default: {
      const _exhaustive: never = provider;
      void _exhaustive;
      return { ok: false, status: 401, error: 'unauthorized' };
    }
  }

  const parsed = parseJsonBody(rawBody);
  if (!parsed.ok) return { ok: false, status: 400, error: 'Invalid JSON' };

  let payload: Record<string, unknown>;
  if (provider === 'hubspot' && Array.isArray(parsed.value)) {
    payload = { items: parsed.value };
  } else if (isPlainObject(parsed.value)) {
    payload = parsed.value;
  } else {
    return { ok: false, status: 400, error: 'Invalid webhook payload' };
  }

  if (provider === 'linear' && payload.webhookTimestamp !== undefined) {
    if (typeof payload.webhookTimestamp !== 'number' || !Number.isSafeInteger(payload.webhookTimestamp)) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    const tsSec =
      payload.webhookTimestamp > 10_000_000_000
        ? Math.floor(payload.webhookTimestamp / 1000)
        : payload.webhookTimestamp;
    if (!withinWindow(tsSec, nowSec, toleranceSec)) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    verifiedTimestamp = tsSec;
    hasProviderTimestamp = true;
  }

  if (provider === 'slack' && payload.type === 'url_verification') {
    const challenge = cleanString(payload.challenge, 512);
    if (!challenge) return { ok: false, status: 400, error: 'Invalid Slack challenge' };
    return {
      ok: true,
      kind: 'challenge',
      status: 200,
      responseBody: { challenge },
      timestamp: verifiedTimestamp,
      dedupeDigest: `${verifiedTimestamp}:${verifiedSigHex}`,
    };
  }

  if (provider === 'github' && headerEventType === 'ping') {
    const zen = cleanString(payload.zen, 256);
    return {
      ok: true,
      kind: 'challenge',
      status: 200,
      responseBody: { ok: true, pong: true, ...(zen ? { zen } : {}) },
      timestamp: verifiedTimestamp,
      dedupeDigest: headerDeliveryId ? `delivery:${headerDeliveryId}` : `sig:${verifiedSigHex}`,
    };
  }

  let eventType = headerEventType ?? 'webhook';
  let eventTypes: string[] | undefined;
  let deliveryId = headerDeliveryId;

  switch (provider) {
    case 'shopify': {
      eventType = headerEventType ?? cleanString(payload.topic) ?? 'webhook';
      deliveryId = headerDeliveryId ?? cleanId(payload.id);
      break;
    }
    case 'stripe': {
      eventType = cleanString(payload.type) ?? 'webhook';
      deliveryId = cleanId(payload.id);
      break;
    }
    case 'slack': {
      const inner = isPlainObject(payload.event) ? payload.event : null;
      eventType = cleanString(inner?.type) ?? cleanString(payload.type) ?? 'webhook';
      deliveryId = cleanId(payload.event_id);
      break;
    }
    case 'github': {
      const action = cleanString(payload.action);
      eventType = headerEventType ? (action ? `${headerEventType}.${action}` : headerEventType) : 'webhook';
      break;
    }
    case 'linear': {
      const lType = cleanString(payload.type);
      const lAction = cleanString(payload.action);
      eventType = lType && lAction ? `${lType}.${lAction}` : (lType ?? 'webhook');
      deliveryId = headerDeliveryId ?? cleanId(payload.webhookId);
      break;
    }
    case 'gorgias': {
      eventType = cleanString(payload.event ?? payload.type) ?? 'webhook';
      deliveryId = headerDeliveryId ?? cleanId(payload.event_id ?? payload.id);
      break;
    }
    case 'zendesk': {
      eventType = cleanString(payload.type ?? payload.event_type) ?? 'webhook';
      deliveryId = headerDeliveryId ?? cleanId(payload.id);
      break;
    }
    case 'intercom': {
      eventType = cleanString(payload.topic) ?? 'webhook';
      deliveryId = cleanId(payload.id);
      break;
    }
    case 'hubspot': {
      const items = Array.isArray(payload.items) ? payload.items : [payload];
      const types: string[] = [];
      const seenTypes = new Set<string>();
      for (const entry of items) {
        if (!isPlainObject(entry)) continue;
        const itemType = cleanString(entry.subscriptionType ?? entry.eventType);
        if (itemType && !seenTypes.has(itemType)) {
          seenTypes.add(itemType);
          types.push(itemType);
        }
      }
      eventTypes = types.length > 0 ? types : ['webhook'];
      eventType = eventTypes[0]!;
      deliveryId = null;
      break;
    }
    case 'klaviyo': {
      const data = isPlainObject(payload.data) ? payload.data : null;
      eventType = cleanString(data?.type ?? payload.topic ?? payload.type) ?? 'webhook';
      deliveryId = cleanId(data?.id ?? payload.id);
      break;
    }
    case 'resend':
    case 'standard_webhooks': {
      eventType = cleanString(payload.type ?? payload.event) ?? 'webhook';
      deliveryId = headerDeliveryId ?? cleanId(payload.id);
      break;
    }
    case 'postmark': {
      eventType = cleanString(payload.RecordType) ?? 'webhook';
      deliveryId = null;
      break;
    }
    case 'loop_returns': {
      eventType = cleanString(payload.trigger) ?? cleanString(payload.topic) ?? headerEventType ?? 'webhook';
      deliveryId = headerDeliveryId;
      break;
    }
    case 'recharge': {
      eventType = headerEventType ?? cleanString(payload.topic) ?? 'webhook';
      deliveryId = headerDeliveryId;
      break;
    }
  }

  const dedupeDigest = deliveryId
    ? `delivery:${deliveryId}`
    : provider === 'loop_returns' || provider === 'recharge'
      ? `body:${provider}:${eventType}:${sha256Hex(rawBody)}`
      : hasProviderTimestamp
        ? `sig:${verifiedTimestamp}:${verifiedSigHex}:${eventType}:${sha256Hex(rawBody)}`
        : `sig:${verifiedSigHex}:${eventType}:${sha256Hex(rawBody)}`;

  return {
    ok: true,
    kind: 'event',
    provider,
    eventType,
    ...(eventTypes ? { eventTypes } : {}),
    deliveryId,
    ...(shopDomain ? { shopDomain } : {}),
    ...(apiVersion ? { apiVersion } : {}),
    ...(triggeredAt ? { triggeredAt } : {}),
    timestamp: verifiedTimestamp,
    dedupeDigest,
    payload,
    verified: true,
  };
}
