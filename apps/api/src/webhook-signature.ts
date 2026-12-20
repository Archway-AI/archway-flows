import { createHmac, timingSafeEqual } from 'node:crypto';

type Body = string | Uint8Array;

export function signWebhookBody(rawBody: Body, secret: string, timestampSec: number): string {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0 || !secret) throw new Error('Invalid signature parameters');
  const digest = createHmac('sha256', secret).update(`${timestampSec}.`).update(rawBody).digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

export function verifyWebhookSignature(
  rawBody: Body,
  signatureHeader: string | null | undefined,
  secret: string,
  options: { nowSec?: number; toleranceSec?: number } = {},
): boolean {
  if (!secret || !signatureHeader) return false;
  let timestamp: number | undefined;
  const sigs: string[] = [];
  let timestampFields = 0;
  for (const part of signatureHeader.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      if (++timestampFields > 1 || !/^\d+$/.test(val)) return false;
      timestamp = Number(val);
    } else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(val)) {
      sigs.push(val.toLowerCase());
    }
  }
  if (timestamp === undefined || !Number.isSafeInteger(timestamp) || sigs.length === 0) return false;
  const now = options.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSec ?? 300;
  if (!Number.isFinite(now) || !Number.isFinite(tolerance) || tolerance < 0 || Math.abs(now - timestamp) > tolerance) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  for (const hex of sigs) {
    const actual = Buffer.from(hex, 'hex');
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return true;
  }
  return false;
}

export function signInternalRequest(method: string, path: string, rawBody: Body, secret: string, timestampSec: number): string {
  return signWebhookBody(Buffer.concat([Buffer.from(`${method.toUpperCase()} ${path}\n`), Buffer.from(rawBody)]), secret, timestampSec);
}

export function verifyInternalSignature(method: string, path: string, rawBody: Body, signatureHeader: string | null | undefined, secret: string, options: { nowSec?: number; toleranceSec?: number } = {}): boolean {
  return verifyWebhookSignature(Buffer.concat([Buffer.from(`${method.toUpperCase()} ${path}\n`), Buffer.from(rawBody)]), signatureHeader, secret, options);
}
