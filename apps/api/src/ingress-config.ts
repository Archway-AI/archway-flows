import { isTenantOrgId } from './tenant-org-id.js';

interface IngressTarget {
  orgId: string;
  webhookSecret: string;
  ledgerWebhookSecret?: string;
}

const targetsEnv = 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON';
const reservedSlugs = new Set(['__proto__', 'constructor', 'prototype']);
const targetFields = new Set(['orgId', 'webhookSecret', 'ledgerWebhookSecret']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSigningSecret(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') >= 32;
}

function parseTargets(raw: string): Map<string, IngressTarget> {
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`${targetsEnv} must contain valid JSON`);
  }
  if (!isRecord(config) || Object.keys(config).length === 0) {
    throw new Error(`${targetsEnv} must contain a non-empty object`);
  }

  const targets = new Map<string, IngressTarget>();
  let memberCount = 0;
  for (const [slug, entry] of Object.entries(config)) {
    if (!/^[a-z0-9_-]{1,64}$/.test(slug) || reservedSlugs.has(slug)) {
      throw new Error(`${targetsEnv} contains an invalid slug`);
    }
    if (!isRecord(entry) || Object.keys(entry).some(field => !targetFields.has(field))) {
      throw new Error(`${targetsEnv} entries must contain only orgId, webhookSecret and optional ledgerWebhookSecret`);
    }
    const { orgId, webhookSecret, ledgerWebhookSecret } = entry;
    if (typeof orgId !== 'string' || !isTenantOrgId(orgId)) {
      throw new Error(`${targetsEnv} entries require a valid tenant orgId`);
    }
    if (!isSigningSecret(webhookSecret) || (ledgerWebhookSecret !== undefined && !isSigningSecret(ledgerWebhookSecret))) {
      throw new Error(`${targetsEnv} secrets must be non-blank strings of at least 32 bytes`);
    }
    targets.set(slug, { orgId, webhookSecret, ledgerWebhookSecret });
    memberCount += 1 + Object.keys(entry).length;
  }

  // In valid JSON every colon outside a string marks one object member. JSON.parse
  // discards earlier members with the same decoded name, reducing the parsed count.
  const structuralText = raw.replace(/"(?:[^"\\]|\\.)*"/g, '');
  if ((structuralText.match(/:/g)?.length ?? 0) !== memberCount) {
    throw new Error(`${targetsEnv} contains duplicate keys`);
  }
  return targets;
}

export function parseIngressConfig(env: Readonly<Record<string, string | undefined>>) {
  const raw = env.ARCHWAY_FLOWS_INGRESS_TARGETS_JSON;
  const targets = raw === undefined ? new Map<string, IngressTarget>() : parseTargets(raw);
  const orgId = env.ARCHWAY_FLOWS_ORG_ID?.trim();
  const webhookSecret = env.ARCHWAY_FLOWS_WEBHOOK_SECRET;
  if (!webhookSecret && raw === undefined) {
    throw new Error(`ARCHWAY_FLOWS_WEBHOOK_SECRET or ${targetsEnv} is required`);
  }
  if (orgId && webhookSecret) {
    const slug = env.ARCHWAY_FLOWS_INGRESS_ORG_SLUG ?? orgId;
    if (targets.has(slug)) throw new Error(`${targetsEnv} conflicts with the legacy ingress slug`);
    targets.set(slug, { orgId, webhookSecret, ledgerWebhookSecret: env.ARCHWAY_FLOWS_LEDGER_WEBHOOK_SECRET });
  }
  return {
    ingressResolver(slug: string) {
      const target = targets.get(slug);
      return target ? { orgId: target.orgId, webhookSecret: target.webhookSecret } : null;
    },
    ledgerWebhookResolver(slug: string) {
      const target = targets.get(slug);
      return target?.ledgerWebhookSecret ? { orgId: target.orgId, webhookSecret: target.ledgerWebhookSecret } : null;
    },
  };
}
