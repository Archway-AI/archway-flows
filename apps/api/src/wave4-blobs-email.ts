import { createHash } from 'node:crypto';
import { lookupSubscriptionByTokenHash, withOrgTx } from '@archwayai/flows-db';
import { EMAIL_MAX_ATTACHMENT_BYTES, isBlobRef, scanRawSecrets, sha256Hex, type BlobRef } from '@archwayai/flows-config';
import { LocalDiskBlobStore, blobStorageDigest, decodeStrictBase64Blob, isValidBlobDigest } from './blobs.js';
import { canAuthor } from './governance.js';
import { verifyWebhookSignatureDetailed } from './webhook-signature.js';
import { isObject, type JsonObject, type Wave4Context, type Wave4RouteContext } from './wave4-context.js';

export const WAVE4_BLOB_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const EMAIL_INGRESS_MAX_BODY_BYTES = 36 * 1024 * 1024;
const MAX_EMAIL_ATTACHMENTS = 20;
const MAX_EMAIL_RECIPIENTS = 50;
const MAX_EMAIL_TEXT_CHARS = 500_000;
const EMAIL_ADDRESS_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,189}$/;
const MAX_ADDRESS_PATTERN_CHARS = 254;
const MAX_ADDRESS_PATTERN_WILDCARDS = 16;
const REDACTED_SECRET = '[redacted]';
const MAX_PUBLIC_FIELDS = 100;
const MAX_PUBLIC_FIELD_OPTIONS = 100;
const MAX_PUBLIC_TEXT_CHARS = 200;
const MAX_BRAND_NAME_CHARS = 120;
const MAX_BRAND_LOGO_URL_CHARS = 512;
const NO_REFERRER = { 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' } as const;

const orgBlobStore = (root: string): LocalDiskBlobStore => new LocalDiskBlobStore(root, WAVE4_BLOB_UPLOAD_MAX_BYTES);

export async function putOrgBlob(root: string, orgId: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number }> {
  await orgBlobStore(root).put(orgId, bytes);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength };
}

export async function readOrgBlob(root: string, orgId: string, digest: string): Promise<Buffer | null> {
  const stored = blobStorageDigest(orgId, digest);
  return stored === null ? null : orgBlobStore(root).get(orgId, stored);
}

export async function removeOrgBlob(root: string, orgId: string, digest: string): Promise<boolean> {
  const stored = blobStorageDigest(orgId, digest);
  return stored === null ? false : orgBlobStore(root).remove(orgId, stored);
}

export async function readStreamBounded(req: Request, maxBytes: number): Promise<Buffer | null> {
  if (req.body === null) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

function hasControlChars(value: string, allowSpace: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 ? true : code === 0x20 ? !allowSpace : code >= 0x7f && code <= 0x9f) return true;
  }
  return false;
}

function publicBrandName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return name.length > 0 && name.length <= MAX_BRAND_NAME_CHARS && !hasControlChars(name, true) ? name : undefined;
}

function publicBrandLogoUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_BRAND_LOGO_URL_CHARS || hasControlChars(value, false)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname === '') return undefined;
  return url.href.length <= MAX_BRAND_LOGO_URL_CHARS ? url.href : undefined;
}

function buildBlobRef(stored: { sha256: string; bytes: number }, contentType: string, filename: string | undefined): BlobRef | null {
  const ref = { $blob: { sha256: stored.sha256, contentType, bytes: stored.bytes, ...(filename === undefined ? {} : { filename }) } };
  return isBlobRef(ref) ? ref : null;
}

function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]!.trim().toLowerCase();
}

function isLegacyBase64Envelope(contentType: string, bytes: Uint8Array): boolean {
  if (contentType !== 'application/json') return false;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return isObject(parsed) && Object.keys(parsed).length === 1 && typeof parsed.contentBase64 === 'string';
  } catch {
    return false;
  }
}

function decodeFilenameHeader(raw: string | undefined): string | undefined | null {
  if (raw === undefined) return undefined;
  try { return decodeURIComponent(raw); } catch { return null; }
}

export function matchesAddressPattern(pattern: string, address: string): boolean {
  if (pattern.length > MAX_ADDRESS_PATTERN_CHARS) return false;
  const glob = pattern.toLowerCase().replace(/\*+/g, '*');
  if (glob.split('*').length - 1 > MAX_ADDRESS_PATTERN_WILDCARDS) return false;
  const text = address.toLowerCase();
  let globIndex = 0;
  let textIndex = 0;
  let starIndex = -1;
  let starTextIndex = 0;
  while (textIndex < text.length) {
    if (glob[globIndex] === '*') {
      starIndex = globIndex;
      starTextIndex = textIndex;
      globIndex += 1;
    } else if (globIndex < glob.length && glob[globIndex] === text[textIndex]) {
      globIndex += 1;
      textIndex += 1;
    } else if (starIndex >= 0) {
      globIndex = starIndex + 1;
      starTextIndex += 1;
      textIndex = starTextIndex;
    } else {
      return false;
    }
  }
  while (glob[globIndex] === '*') globIndex += 1;
  return globIndex === glob.length;
}

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const hasRawSecret = (value: string): boolean => scanRawSecrets(value).length > 0;

export function redactRawSecrets(value: string): { readonly text: string; readonly redacted: boolean } {
  if (!hasRawSecret(value)) return { text: value, redacted: false };
  const lines = value.replace(PRIVATE_KEY_BLOCK, REDACTED_SECRET).split(/(\r?\n)/).map((line) => {
    if (!hasRawSecret(line)) return line;
    const scrubbed = line.split(/(\s+)/).map(token => (hasRawSecret(token) ? REDACTED_SECRET : token)).join('');
    return hasRawSecret(scrubbed) ? REDACTED_SECRET : scrubbed;
  });
  const text = lines.join('');
  return { text: hasRawSecret(text) ? REDACTED_SECRET : text, redacted: true };
}

export function senderAllowed(allowlist: readonly string[], from: string): boolean {
  const sender = from.toLowerCase();
  return allowlist.some((entry) => {
    const rule = entry.toLowerCase();
    return rule.startsWith('@') ? sender.endsWith(rule) : sender === rule;
  });
}

function parseAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const bracketed = /<([^<>]+)>\s*$/.exec(value);
  const address = (bracketed ? bracketed[1]! : value).trim();
  return EMAIL_ADDRESS_RE.test(address) ? address : null;
}

interface InboundAttachment {
  readonly filename: string | undefined;
  readonly contentType: string;
  readonly bytes: Buffer;
}

type ParsedEmail =
  | { readonly ok: false; readonly error: string }
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly from: string;
      readonly to: readonly string[];
      readonly subject: string;
      readonly text: string | undefined;
      readonly html: string | undefined;
      readonly attachments: readonly InboundAttachment[];
    };

function parseInboundEmail(body: JsonObject): ParsedEmail {
  const bad = (error: string) => ({ ok: false as const, error });
  if (typeof body.messageId !== 'string' || body.messageId.trim().length < 1 || body.messageId.length > 512) return bad('invalid_message_id');
  const from = parseAddress(body.from);
  const toRaw = Array.isArray(body.to) ? body.to : [body.to];
  const to = toRaw.map(parseAddress);
  if (from === null || to.length < 1 || to.length > MAX_EMAIL_RECIPIENTS || to.some(address => address === null)) return bad('invalid_address');
  const text = (value: unknown, max: number): string | undefined | null =>
    value === undefined || value === null ? undefined : typeof value === 'string' && value.length <= max ? value : null;
  const subject = text(body.subject, 998);
  const plain = text(body.text, MAX_EMAIL_TEXT_CHARS);
  const html = text(body.html, MAX_EMAIL_TEXT_CHARS);
  if (subject === null || plain === null || html === null) return bad('invalid_email_body');
  const rawAttachments = body.attachments === undefined ? [] : body.attachments;
  if (!Array.isArray(rawAttachments) || rawAttachments.length > MAX_EMAIL_ATTACHMENTS) return bad('invalid_attachments');
  const attachments: InboundAttachment[] = [];
  for (const raw of rawAttachments) {
    if (!isObject(raw) || typeof raw.contentBase64 !== 'string' || (raw.filename !== undefined && typeof raw.filename !== 'string')) return bad('invalid_attachments');
    const bytes = decodeStrictBase64Blob(raw.contentBase64, WAVE4_BLOB_UPLOAD_MAX_BYTES);
    if (!bytes) return bad('invalid_attachments');
    attachments.push({
      filename: typeof raw.filename === 'string' ? raw.filename : undefined,
      contentType: mediaType(typeof raw.contentType === 'string' ? raw.contentType : 'application/octet-stream'),
      bytes,
    });
  }
  return {
    ok: true,
    messageId: body.messageId.trim(),
    from,
    to: to.filter((address): address is string => address !== null),
    subject: subject ?? '',
    text: plain,
    html,
    attachments,
  };
}

export function registerWave4BlobAndEmailRoutes(ctx: Wave4Context): void {
  const { app } = ctx;

  const throttleBlobs = async (c: Wave4RouteContext, next: () => Promise<void>): Promise<Response | void> => {
    const identity = c.get('identity');
    if (c.req.method === 'POST' && !canAuthor(identity)) return c.json({ ok: false, error: 'forbidden' }, 403);
    const throttled = ctx.rateLimit('blobs', identity.orgId);
    if (throttled) return throttled;
    await next();
  };
  app.use('/v1/blobs', throttleBlobs);
  app.use('/v1/blobs/:sha256', throttleBlobs);

  app.post('/v1/blobs', async (c, next) => {
    const original = c.req.raw;
    const bytes = await readStreamBounded(original, WAVE4_BLOB_UPLOAD_MAX_BYTES);
    if (bytes === null) return c.json({ ok: false, error: 'payload_too_large' }, 413);
    const contentType = mediaType(c.req.header('content-type'));
    if (isLegacyBase64Envelope(contentType, bytes)) {
      c.req.raw = new Request(original.url, { method: original.method, headers: original.headers, body: bytes as BodyInit });
      await next();
      return;
    }
    const identity = c.get('identity');
    if (!ctx.blobDir) return c.json({ ok: false, error: 'blob_storage_not_configured' }, 503);
    if (bytes.byteLength < 1) return c.json({ ok: false, error: 'empty_blob' }, 400);
    const filename = decodeFilenameHeader(c.req.header('x-filename'));
    const preview = filename === null ? null : buildBlobRef({ sha256: '0'.repeat(64), bytes: bytes.byteLength }, contentType, filename);
    if (!preview) return c.json({ ok: false, error: contentType === '' ? 'content_type_required' : 'invalid_blob_metadata' }, 400);
    try {
      const stored = await putOrgBlob(ctx.blobDir, identity.orgId, bytes);
      return c.json({ ok: true, blob: { $blob: { ...preview.$blob, sha256: stored.sha256 } } }, 201);
    } catch {
      return c.json({ ok: false, error: 'blob_storage_unavailable' }, 503);
    }
  });

  app.get('/v1/blobs/:sha256', async (c, next) => {
    const digest = c.req.param('sha256');
    const bytes = ctx.blobDir && isValidBlobDigest(digest) ? await readOrgBlob(ctx.blobDir, c.get('identity').orgId, digest) : null;
    if (!bytes) {
      await next();
      return;
    }
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
        'Content-Disposition': `attachment; filename="${digest}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    });
  });

  const publicMetadata = (kind: 'form' | 'chat') => async (c: Wave4RouteContext) => {
    const limited = ctx.rateLimit('preauth', `${kind}_meta:${ctx.preAuthClientKey(c)}`);
    if (limited) return limited;
    const notFound = () => c.json({ ok: false, error: 'not_found' }, 404, NO_REFERRER);
    const token = c.req.param('token');
    if (!token || token.length > 256) return notFound();
    const tokenHash = sha256Hex(token);
    const lookup = await lookupSubscriptionByTokenHash(ctx.pool, tokenHash);
    if (!lookup) return notFound();
    const row = await withOrgTx(ctx.pool, lookup.org_id, async client => (await client.query<{ trigger: unknown; active: boolean; requires_signature: boolean }>(
      `SELECT v.definition_json->'trigger' AS trigger,
              (f.status='active' AND f.active_version_id=s.flow_version_id) AS active,
              (s.webhook_secret_ref IS NOT NULL) AS requires_signature
       FROM fl_trigger_subscriptions s
       JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id
       JOIN fl_flow_versions v ON v.org_id=s.org_id AND v.flow_id=s.flow_id AND v.id=s.flow_version_id
       WHERE s.id=$1 AND s.subscription_token_hash=$2 AND s.enabled AND s.trigger_kind=$3 AND s.schedule_id IS NULL`,
      [lookup.subscription_id, tokenHash, kind],
    )).rows[0], { readOnly: true });
    if (!row || row.active !== true || !isObject(row.trigger)) return notFound();
    const trigger = row.trigger;
    const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
    const short = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 && value.length <= MAX_PUBLIC_TEXT_CHARS ? value : undefined);
    const fields = kind === 'form' && Array.isArray(trigger.fields)
      ? trigger.fields.filter(isObject).slice(0, MAX_PUBLIC_FIELDS).flatMap((field) => {
          const name = short(field.name);
          if (name === undefined) return [];
          const label = short(field.label);
          const type = short(field.type);
          const placeholder = short(field.placeholder);
          const options = Array.isArray(field.options)
            ? field.options.filter((option): option is string => typeof option === 'string' && option.length <= MAX_PUBLIC_TEXT_CHARS).slice(0, MAX_PUBLIC_FIELD_OPTIONS)
            : undefined;
          return [{
            name,
            ...(label === undefined ? {} : { label }),
            ...(type === undefined ? {} : { type }),
            required: field.required === true,
            ...(placeholder === undefined ? {} : { placeholder }),
            ...(options === undefined ? {} : { options }),
          }];
        })
      : undefined;
    const description = text(trigger.description);
    const submitLabel = kind === 'form' ? text(trigger.submitLabel) : undefined;
    const welcomeMessage = kind === 'chat' ? text(trigger.welcomeMessage) : undefined;
    const brandName = publicBrandName(trigger.brandName ?? trigger.shopName);
    const brandLogoUrl = publicBrandLogoUrl(trigger.brandLogoUrl ?? trigger.shopLogoUrl);
    return c.json({
      ok: true,
      kind,
      title: text(trigger.title) ?? (kind === 'form' ? 'Form' : 'Chat'),
      ...(description === undefined ? {} : { description }),
      ...(submitLabel === undefined ? {} : { submitLabel }),
      ...(welcomeMessage === undefined ? {} : { welcomeMessage }),
      ...(brandName === undefined ? {} : { brandName }),
      ...(brandLogoUrl === undefined ? {} : { brandLogoUrl }),
      ...(fields === undefined ? {} : { fields }),
      authMode: trigger.authMode === 'authenticated' ? 'authenticated' : 'public_signed',
      requiresSignature: row.requires_signature === true,
      active: true,
    }, 200, NO_REFERRER);
  };
  app.get('/v1/ingress/form/:token', publicMetadata('form'));
  app.get('/v1/ingress/forms/:token', publicMetadata('form'));
  app.get('/v1/ingress/chat/:token', publicMetadata('chat'));
  app.get('/v1/ingress/chats/:token', publicMetadata('chat'));

  app.post('/v1/ingress/email/:token', async (c) => {
    const preLimited = ctx.rateLimit('preauth', `email:${ctx.preAuthClientKey(c)}`);
    if (preLimited) return preLimited;
    const unauthorized = () => c.json({ ok: false, error: 'unauthorized' }, 401, NO_REFERRER);
    const token = c.req.param('token');
    if (!token || token.length > 256) return unauthorized();
    const tokenHash = sha256Hex(token);
    const lookup = await lookupSubscriptionByTokenHash(ctx.pool, tokenHash);
    if (!lookup) return unauthorized();
    const flow = await withOrgTx(ctx.pool, lookup.org_id, async client => (await client.query<{ slug: string; trigger: unknown; webhook_secret_ref: string | null }>(
      `SELECT f.slug, v.definition_json->'trigger' AS trigger, s.webhook_secret_ref
       FROM fl_trigger_subscriptions s
       JOIN fl_flows f ON f.org_id=s.org_id AND f.id=s.flow_id
       JOIN fl_flow_versions v ON v.org_id=f.org_id AND v.flow_id=f.id AND v.id=f.active_version_id
       WHERE s.id=$1 AND s.subscription_token_hash=$2 AND s.enabled AND s.trigger_kind='email'
         AND s.flow_version_id=f.active_version_id AND f.status='active'`,
      [lookup.subscription_id, tokenHash],
    )).rows[0], { readOnly: true });
    if (!flow || !isObject(flow.trigger) || !flow.webhook_secret_ref) return unauthorized();
    let secret: string | null;
    try { secret = await ctx.resolveWebhookSecret(flow.webhook_secret_ref, lookup.org_id); } catch { return unauthorized(); }
    if (!secret) return unauthorized();
    const raw = await readStreamBounded(c.req.raw, EMAIL_INGRESS_MAX_BODY_BYTES);
    if (raw === null) return c.json({ ok: false, error: 'payload_too_large' }, 413, NO_REFERRER);
    if (!verifyWebhookSignatureDetailed(raw, c.req.header('x-archway-signature'), secret, { nowSec: ctx.nowSec() }).ok) return unauthorized();
    const limited = ctx.rateLimit('webhook', lookup.org_id);
    if (limited) return limited;
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return c.json({ ok: false, error: 'invalid_json' }, 400); }
    if (!isObject(body)) return c.json({ ok: false, error: 'invalid_email' }, 400);
    const email = parseInboundEmail(body);
    if (!email.ok) return c.json({ ok: false, error: email.error }, 400);
    const subject = redactRawSecrets(email.subject);
    const plain = email.text === undefined ? undefined : redactRawSecrets(email.text);
    const html = email.html === undefined ? undefined : redactRawSecrets(email.html);
    const redactedSecrets = subject.redacted || plain?.redacted === true || html?.redacted === true;
    const trigger = flow.trigger;
    const ignored = (reason: string) => c.json({ ok: true, status: 'ignored', reason });
    if (Array.isArray(trigger.fromAllowlist) && !senderAllowed(trigger.fromAllowlist.filter((entry): entry is string => typeof entry === 'string'), email.from)) {
      return ignored('sender_not_allowed');
    }
    if (typeof trigger.toAddressPattern === 'string' && !email.to.some(address => matchesAddressPattern(trigger.toAddressPattern as string, address))) {
      return ignored('recipient_mismatch');
    }
    const kept = trigger.includeAttachments === false ? [] : email.attachments;
    const maxAttachmentBytes = typeof trigger.maxAttachmentBytes === 'number' ? trigger.maxAttachmentBytes : EMAIL_MAX_ATTACHMENT_BYTES;
    if (kept.reduce((total, attachment) => total + attachment.bytes.byteLength, 0) > maxAttachmentBytes) {
      return c.json({ ok: false, error: 'attachments_too_large', maxAttachmentBytes }, 413);
    }
    const attachments: BlobRef[] = [];
    if (kept.length > 0) {
      if (!ctx.blobDir) return c.json({ ok: false, error: 'blob_storage_not_configured' }, 503);
      for (const attachment of kept) {
        if (!buildBlobRef({ sha256: '0'.repeat(64), bytes: attachment.bytes.byteLength }, attachment.contentType, attachment.filename)) {
          return c.json({ ok: false, error: 'invalid_attachments' }, 400);
        }
      }
      try {
        for (const attachment of kept) {
          const ref = buildBlobRef(await putOrgBlob(ctx.blobDir, lookup.org_id, attachment.bytes), attachment.contentType, attachment.filename);
          if (ref) attachments.push(ref);
        }
      } catch {
        return c.json({ ok: false, error: 'blob_storage_unavailable' }, 503);
      }
    }
    const messageKey = sha256Hex(email.messageId).slice(0, 32);
    const triggerEventId = `email:${messageKey}`;
    const outcome = await ctx.startFlowRun({
      orgId: lookup.org_id,
      flowSlug: flow.slug,
      workflowId: `${lookup.org_id}:${flow.slug}:${triggerEventId}`,
      triggerEventId,
      expectedTriggerKind: 'email',
      event: {
        event_id: triggerEventId,
        trigger: 'email',
        messageId: email.messageId,
        from: email.from,
        to: email.to,
        subject: subject.text,
        ...(plain === undefined ? {} : { text: plain.text }),
        ...(html === undefined ? {} : { html: html.text }),
        receivedAt: new Date(ctx.nowSec() * 1000).toISOString(),
        attachments,
        ...(redactedSecrets ? { metadata: { redactedSecrets: true } } : {}),
      },
    });
    switch (outcome.kind) {
      case 'started':
        return c.json({ ok: true, status: 'accepted', workflowId: outcome.workflowId, runId: outcome.runId, attachments: attachments.length }, 202);
      case 'duplicate':
        return c.json({ ok: true, status: 'duplicate', workflowId: outcome.workflowId });
      case 'reentry_blocked':
        return ignored('reentry_blocked');
      case 'filtered':
        return ignored('filtered');
      case 'quota_exceeded':
        return c.json({ ok: false, error: 'quota_exceeded', quotaMetric: outcome.error.metric }, 429);
      case 'start_failed':
        return c.json({ ok: false, error: 'workflow_start_failed' }, 503);
      case 'start_uncertain':
        return c.json({ ok: false, error: 'workflow_start_uncertain', workflowId: outcome.workflowId }, 504);
      default:
        return unauthorized();
    }
  });
}
