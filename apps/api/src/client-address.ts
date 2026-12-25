import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { signWebhookBody, verifyWebhookSignature } from './webhook-signature.js';

export const TRUSTED_PROXY_HEADERS = ['cf-connecting-ip', 'do-connecting-ip', 'true-client-ip', 'x-real-ip'] as const;
export type TrustedProxyHeader = (typeof TRUSTED_PROXY_HEADERS)[number];
export const FORWARDED_CLIENT_HEADER = 'x-archway-forwarded-for';
export const FORWARDED_CLIENT_SIGNATURE_HEADER = 'x-archway-forwarded-signature';
export const DIRECT_CLIENT_KEY = 'direct';
const MAX_TRUSTED_PROXY_HOPS = 16;

export function parseTrustedProxyHeader(raw: string | undefined): TrustedProxyHeader | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  if ((TRUSTED_PROXY_HEADERS as readonly string[]).includes(value)) return value as TrustedProxyHeader;
  throw new Error(`Invalid ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER: expected one of ${TRUSTED_PROXY_HEADERS.join(', ')}`);
}

export function parseTrustedProxyHops(raw: string | undefined): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TRUSTED_PROXY_HOPS) {
    throw new Error(`Invalid ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS: expected an integer from 1 to ${MAX_TRUSTED_PROXY_HOPS}`);
  }
  return parsed;
}

function ipv6Groups(address: string): number[] | null {
  let text = address;
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const octets = dotted[2]!.split('.').map(Number);
    if (octets.some(octet => octet > 255)) return null;
    text = `${dotted[1]}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => '0'), ...tail].map(part => Number.parseInt(part, 16));
  if (groups.length !== 8 || groups.some(group => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  return groups;
}

export function normalizeClientAddress(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (text.length === 0 || text.length > 100) return null;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text);
  if (bracketed) text = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(text)) text = text.slice(0, text.lastIndexOf(':'));
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const family = isIP(text);
  if (family === 4) return text.split('.').map(part => String(Number(part))).join('.');
  if (family !== 6) return null;
  const groups = ipv6Groups(text);
  if (!groups) return null;
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  }
  return `${groups.slice(0, 4).map(group => group.toString(16)).join(':')}::/64`;
}

function forwardedClientKey(secret: string): string {
  return createHmac('sha256', secret).update('archway.flows.forwarded_client.v1').digest('hex');
}

export function signForwardedClient(address: string, secret: string, timestampSec: number): string {
  return signWebhookBody(`forwarded-client:${address}`, forwardedClientKey(secret), timestampSec);
}

export function parseForwardedClientSecrets(
  env: Record<string, string | undefined>,
  internalSecrets: readonly (string | undefined)[] = [],
): string[] {
  const primary = env.ARCHWAY_FLOWS_FORWARDED_IP_SECRET?.trim();
  const previous = env.ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS
    ?.split(',')
    .map(v => v.trim())
    .filter(Boolean) ?? [];
  const entries = [
    ...(primary ? [{ envName: 'ARCHWAY_FLOWS_FORWARDED_IP_SECRET', secret: primary }] : []),
    ...previous.map(secret => ({ envName: 'ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS', secret })),
  ];
  for (const entry of entries) {
    if (Buffer.byteLength(entry.secret, 'utf8') < 32) {
      throw new Error('ARCHWAY_FLOWS_FORWARDED_IP_SECRET and ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS values must each be at least 32 bytes');
    }
  }
  const internalBufs = internalSecrets
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map(s => Buffer.from(s.trim(), 'utf8'));
  for (const entry of entries) {
    const secretBuf = Buffer.from(entry.secret, 'utf8');
    for (const intBuf of internalBufs) {
      if (secretBuf.byteLength === intBuf.byteLength && timingSafeEqual(secretBuf, intBuf)) {
        throw new Error(`${entry.envName} must not equal ARCHWAY_FLOWS_INTERNAL_SECRET`);
      }
    }
  }
  return entries.map(entry => entry.secret);
}

export interface ClientAddressInput {
  readonly header: (name: string) => string | undefined;
  readonly peer?: string | undefined;
  readonly trustedHeader?: TrustedProxyHeader | undefined;
  readonly trustedHops?: number | undefined;
  readonly forwardedSecrets?: readonly string[];
  readonly onForwardedAddressIgnored?: (reason: 'unconfigured' | 'invalid_signature') => void;
  readonly nowSec?: number;
}

export function resolveClientKey(input: ClientAddressInput): string {
  const forwarded = input.header(FORWARDED_CLIENT_HEADER)?.trim();
  const signature = input.header(FORWARDED_CLIENT_SIGNATURE_HEADER)?.trim();
  if (signature) {
    if (!input.forwardedSecrets?.length) {
      input.onForwardedAddressIgnored?.('unconfigured');
    } else if (forwarded) {
      const verified = input.forwardedSecrets.some(secret =>
        secret.length > 0 &&
        verifyWebhookSignature(`forwarded-client:${forwarded}`, signature, forwardedClientKey(secret), input.nowSec === undefined ? {} : { nowSec: input.nowSec }),
      );
      const normalized = verified ? normalizeClientAddress(forwarded) : null;
      if (normalized) return normalized;
      input.onForwardedAddressIgnored?.('invalid_signature');
    } else {
      input.onForwardedAddressIgnored?.('invalid_signature');
    }
  }
  if (input.trustedHeader) {
    const normalized = normalizeClientAddress(input.header(input.trustedHeader));
    if (normalized) return normalized;
  }
  if (input.trustedHops !== undefined) {
    const entries = (input.header('x-forwarded-for') ?? '').split(',').map(entry => entry.trim());
    const candidate = entries.length >= input.trustedHops ? entries[entries.length - input.trustedHops] : undefined;
    const normalized = normalizeClientAddress(candidate);
    if (normalized) return normalized;
    return DIRECT_CLIENT_KEY;
  }
  return normalizeClientAddress(input.peer) ?? DIRECT_CLIENT_KEY;
}
