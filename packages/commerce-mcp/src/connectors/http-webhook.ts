import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type HttpWebhookProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

const MAX_HTTP_WEBHOOK_FEED_ITEMS = 100;

const BLOCKED_EXACT_HOSTNAMES = new Set([
  '',
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.local',
  '.lan',
  '.corp',
  '.intranet',
  '.internal',
  '.localdomain',
  '.localhost',
  '.home.arpa',
];

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

export function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  return false;
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  if (!ip || ip.includes('%')) return null; // Reject zone IDs

  // Handle embedded IPv4 tail (e.g., ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const groups = side.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const full = parseSide(doubleColonParts[0]!);
    return full && full.length === 8 ? full : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

export function isBlockedIpv6(ip: string): boolean {
  const segs = parseIpv6Hextets(ip);
  if (!segs) return true;
  const [s0, s1, s2, s3, s4, s5, s6, s7] = segs as [number, number, number, number, number, number, number, number];

  // IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96)
  if (
    s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 &&
    ((s4 === 0 && s5 === 0xffff) || (s4 === 0xffff && s5 === 0))
  ) {
    const embeddedV4 = `${s6 >> 8}.${s6 & 0xff}.${s7 >> 8}.${s7 & 0xff}`;
    return isBlockedIpv4(embeddedV4);
  }

  // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96)
  if (s0 === 0 && s1 === 0 && s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) return true;

  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (s0 === 0x0064 && s1 === 0xff9b && ((s2 === 0 && s3 === 0 && s4 === 0 && s5 === 0) || s2 === 1)) {
    return true;
  }

  // Discard prefix (100::/64)
  if (s0 === 0x0100 && s1 === 0 && s2 === 0 && s3 === 0) return true;

  // Teredo (2001::/32) & Documentation (2001:db8::/32)
  if (s0 === 0x2001 && (s1 === 0 || s1 === 0x0db8)) return true;

  // 6to4 (2002::/16) — always block (can encapsulate private IPv4)
  if (s0 === 0x2002) return true;

  // Unique Local Addresses fc00::/7 (includes fd00:ec2::254 AWS IMDSv2 IPv6!)
  if ((s0 & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
  if (s0 >= 0xfe80) return true;

  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const bare = ip.trim().replace(/^\[|\]$/g, '');
  const kind = isIP(bare);
  if (kind === 4) return isBlockedIpv4(bare);
  if (kind === 6) return isBlockedIpv6(bare);
  return true;
}

function isLoopbackHost(bareHostname: string): boolean {
  const lower = bareHostname.toLowerCase().replace(/\.$/, '');
  return lower === '127.0.0.1' || lower === '::1' || lower === 'localhost';
}

function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().replace(/\.$/, '').toLowerCase();
  const norm = pattern.trim().replace(/\.$/, '').toLowerCase();
  if (!host || !norm) return false;
  if (norm.startsWith('*.')) {
    const suffix = norm.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === norm;
}

export async function assertSafeOutboundWebhookUrl(
  rawUrl: string,
  options: {
    readonly allowedHosts?: readonly string[];
    readonly allowLoopbackForTest?: boolean;
    readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
    readonly checkDns?: boolean;
  } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'http_webhook target URL is invalid', {
      provider: 'http_webhook',
    });
  }

  if (url.username || url.password) {
    throw new CommerceMcpError('SSRF_BLOCKED', 'http_webhook target URL must not contain embedded credentials', {
      provider: 'http_webhook',
      status: 403,
    });
  }

  const bareHost = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const loopbackOverride = options.allowLoopbackForTest === true && isLoopbackHost(bareHost);

  if (url.protocol !== 'https:' && !(loopbackOverride && url.protocol === 'http:')) {
    throw new CommerceMcpError(
      'SSRF_BLOCKED',
      `http_webhook requires https:// target URLs (rejected protocol "${url.protocol}")`,
      { provider: 'http_webhook', status: 403 },
    );
  }

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const permitted = options.allowedHosts.some(pattern => hostMatchesPattern(bareHost, pattern));
    if (!permitted) {
      throw new CommerceMcpError(
        'SSRF_BLOCKED',
        `http_webhook target host "${bareHost}" is not in HTTP_WEBHOOK_ALLOWED_HOSTS`,
        { provider: 'http_webhook', status: 403 },
      );
    }
  }

  if (loopbackOverride) {
    return url;
  }

  if (
    BLOCKED_EXACT_HOSTNAMES.has(bareHost) ||
    BLOCKED_HOST_SUFFIXES.some(suffix => bareHost.endsWith(suffix))
  ) {
    throw new CommerceMcpError(
      'SSRF_BLOCKED',
      `http_webhook target host "${bareHost}" is blocked by SSRF policy`,
      { provider: 'http_webhook', status: 403 },
    );
  }

  const ipKind = isIP(bareHost);
  if (ipKind !== 0) {
    if (isBlockedIpAddress(bareHost)) {
      throw new CommerceMcpError(
        'SSRF_BLOCKED',
        `http_webhook target IP "${bareHost}" is blocked by SSRF policy`,
        { provider: 'http_webhook', status: 403 },
      );
    }
    return url;
  }

  if (options.resolveHostIps || options.checkDns !== false) {
    let resolvedIps: readonly string[];
    try {
      if (options.resolveHostIps) {
        resolvedIps = await options.resolveHostIps(bareHost);
      } else {
        const records = await lookup(bareHost, { all: true, verbatim: true });
        resolvedIps = records.map(r => r.address);
      }
    } catch {
      throw new CommerceMcpError(
        'SSRF_BLOCKED',
        `http_webhook failed to resolve target host "${bareHost}"`,
        { provider: 'http_webhook', status: 403 },
      );
    }

    if (resolvedIps.length === 0 || resolvedIps.some(ip => isBlockedIpAddress(ip))) {
      throw new CommerceMcpError(
        'SSRF_BLOCKED',
        `http_webhook target host "${bareHost}" resolved to a blocked private/loopback/metadata IP address`,
        { provider: 'http_webhook', status: 403 },
      );
    }
  }

  return url;
}

export function signWebhookPayload(secret: string, rawBody: string, timestampSec: number): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function createHttpWebhookHandlers(cfg: HttpWebhookProviderConfig): Record<string, ToolHandler> {
  const resolveTargetUrl = (
    kind: 'feed' | 'destination',
    id: string,
    explicitMap?: Readonly<Record<string, string>>,
    baseUrl?: string,
  ): string => {
    const trimmedId = id.trim();
    if (explicitMap && Object.hasOwn(explicitMap, trimmedId)) {
      return explicitMap[trimmedId]!;
    }
    if (baseUrl) {
      const encoded = encodeSafePathSegment('http_webhook', kind === 'feed' ? 'feed_id' : 'destination_id', trimmedId);
      const resolved = new URL(`${baseUrl.replace(/\/+$/, '')}/${encoded}`);
      assertUrlWithinBase('http_webhook', baseUrl, resolved);
      return resolved.toString();
    }
    throw new CommerceMcpError(
      'PROVIDER_UNCONFIGURED',
      `http_webhook ${kind} "${trimmedId}" is not registered`,
      { provider: 'http_webhook', status: 503 },
    );
  };

  return {
    async http_webhook_fetch_feed(args, ctx) {
      const feedId = String(args.feed_id).trim();
      const cursor = typeof args.cursor === 'string' && args.cursor.trim().length > 0
        ? assertOpaqueCursorInputLength('http_webhook', 'cursor', args.cursor)
        : undefined;

      const rawTarget = resolveTargetUrl('feed', feedId, cfg.feeds, cfg.feedBaseUrl);
      const targetUrl = await assertSafeOutboundWebhookUrl(rawTarget, {
        allowedHosts: cfg.allowedHosts,
        allowLoopbackForTest: cfg.allowLoopbackForTest,
        resolveHostIps: cfg.resolveHostIps,
        checkDns: cfg.resolveHostIps !== undefined || ctx.fetchImpl === fetch,
      });
      if (cursor) {
        targetUrl.searchParams.set('cursor', cursor);
      }

      const response = await boundedHttpFetch(
        'http_webhook',
        targetUrl.toString(),
        {
          method: 'GET',
          headers: { accept: 'application/json' },
        },
        ctx,
      );
      assertUpstreamOk('http_webhook', response, 'http_webhook_fetch_feed');
      if (!isObject(response.json) && !Array.isArray(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'http_webhook feed returned non-JSON body', {
          provider: 'http_webhook',
          status: response.status,
        });
      }

      let rawItems: unknown[];
      if (Array.isArray(response.json)) {
        rawItems = response.json;
      } else if (Array.isArray(response.json.items)) {
        rawItems = response.json.items;
      } else if (Array.isArray(response.json.data)) {
        rawItems = response.json.data;
      } else {
        throw new CommerceMcpError(
          'UPSTREAM_ERROR',
          'http_webhook feed response must be a JSON array or an object containing an items or data array',
          { provider: 'http_webhook', status: response.status },
        );
      }

      if (rawItems.length > MAX_HTTP_WEBHOOK_FEED_ITEMS) {
        throw new CommerceMcpError(
          'RESPONSE_TOO_LARGE',
          `http_webhook feed returned ${rawItems.length} items, exceeding maximum page size of ${MAX_HTTP_WEBHOOK_FEED_ITEMS}`,
          { provider: 'http_webhook', status: response.status },
        );
      }

      const items = rawItems.map((entry, idx) => {
        if (!isObject(entry)) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `http_webhook feed item at index ${idx} must be a JSON object`,
            { provider: 'http_webhook', status: response.status },
          );
        }
        const id =
          nonEmptyStr(entry.id) ??
          (typeof entry.id === 'number' && Number.isFinite(entry.id) ? String(entry.id) : undefined);
        if (!id) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `http_webhook feed item at index ${idx} is missing a non-empty id`,
            { provider: 'http_webhook', status: response.status },
          );
        }
        if (id.length > 128) {
          throw new CommerceMcpError(
            'UPSTREAM_ERROR',
            `http_webhook feed item at index ${idx} has an id exceeding 128 characters`,
            { provider: 'http_webhook', status: response.status },
          );
        }
        const summary = nonEmptyStr(entry.summary) ?? nonEmptyStr(entry.title) ?? nonEmptyStr(entry.description);
        return {
          id,
          ...(summary ? { summary: summary.slice(0, 512) } : {}),
        };
      });

      const rawNextCursor = isObject(response.json)
        ? (typeof response.json.next_cursor === 'string' && response.json.next_cursor.trim().length > 0
            ? response.json.next_cursor
            : typeof response.json.nextCursor === 'string' && response.json.nextCursor.trim().length > 0
              ? response.json.nextCursor
              : undefined)
        : undefined;
      const nextCursor = assertOpaqueCursorLength('http_webhook', 'next_cursor', rawNextCursor, response.status);
      return {
        items,
        ...(nextCursor ? { next_cursor: nextCursor } : {}),
      };
    },

    async http_webhook_post_signed(args, ctx) {
      if (!cfg.signingSecret) {
        throw new CommerceMcpError(
          'PROVIDER_UNCONFIGURED',
          'HTTP_WEBHOOK_SIGNING_SECRET is required for http_webhook_post_signed',
          { provider: 'http_webhook', status: 503 },
        );
      }

      const destinationId = String(args.destination_id).trim();
      const eventType = String(args.event_type).trim();
      const eventId = String(args.event_id).trim();

      const rawTarget = resolveTargetUrl('destination', destinationId, cfg.destinations, cfg.destinationBaseUrl);
      const targetUrl = await assertSafeOutboundWebhookUrl(rawTarget, {
        allowedHosts: cfg.allowedHosts,
        allowLoopbackForTest: cfg.allowLoopbackForTest,
        resolveHostIps: cfg.resolveHostIps,
        checkDns: cfg.resolveHostIps !== undefined || ctx.fetchImpl === fetch,
      });

      const timestampSec = Math.floor((cfg.nowMs ? cfg.nowMs() : Date.now()) / 1000);
      const body = JSON.stringify({
        destination_id: destinationId,
        event_type: eventType,
        event_id: eventId,
        timestamp: timestampSec,
      });
      const signature = signWebhookPayload(cfg.signingSecret, body, timestampSec);

      const response = await boundedHttpFetch(
        'http_webhook',
        targetUrl.toString(),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'x-archway-timestamp': String(timestampSec),
            'x-archway-signature-256': signature,
            'x-archway-event-id': eventId,
            'x-archway-event-type': eventType,
            ...(ctx.idempotencyKey ? { 'idempotency-key': ctx.idempotencyKey } : {}),
          },
          body,
        },
        ctx,
      );
      assertUpstreamOk('http_webhook', response, 'http_webhook_post_signed');
      return {
        delivered: true,
        status_code: response.status,
      };
    },
  };
}
