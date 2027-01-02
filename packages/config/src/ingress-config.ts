export const SYSTEM_CALLBACK_REGISTRY_ORG_ID = '_sys_agent_callbacks';
export const TENANT_ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const INGRESS_SLUG_RE = /^[a-z0-9_-]{1,64}$/;
export const INGRESS_TARGETS_ENV = 'ARCHWAY_FLOWS_INGRESS_TARGETS_JSON';

const RESERVED_SLUGS = new Set(['__proto__', 'constructor', 'prototype']);
const TARGET_FIELDS = new Set(['orgId', 'webhookSecret', 'ledgerWebhookSecret']);
const UTF8_ENCODER = new TextEncoder();

export interface IngressTarget {
  readonly orgId: string;
  readonly webhookSecret: string;
  readonly ledgerWebhookSecret?: string;
}

export interface ResolvedIngressTarget {
  readonly orgId: string;
  readonly webhookSecret: string;
}

export interface ParsedIngressConfig {
  ingressResolver(slug: string): ResolvedIngressTarget | null;
  ledgerWebhookResolver(slug: string): ResolvedIngressTarget | null;
}

export function isValidTenantOrgId(orgId: unknown): orgId is string {
  return typeof orgId === 'string' && TENANT_ORG_ID_RE.test(orgId) && orgId !== SYSTEM_CALLBACK_REGISTRY_ORG_ID;
}

export const isTenantOrgId = (orgId: string): boolean => isValidTenantOrgId(orgId);

export function assertValidTenantOrgId(orgId: unknown, label = 'tenant orgId'): string {
  if (!isValidTenantOrgId(orgId)) {
    throw new Error(`Invalid ${label}`);
  }
  return orgId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSigningSecret(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && UTF8_ENCODER.encode(value).byteLength >= 32;
}

function parseTargets(raw: string): Map<string, IngressTarget> {
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`${INGRESS_TARGETS_ENV} must contain valid JSON`);
  }
  if (!isRecord(config) || Object.keys(config).length === 0) {
    throw new Error(`${INGRESS_TARGETS_ENV} must contain a non-empty object`);
  }

  const targets = new Map<string, IngressTarget>();
  let memberCount = 0;
  for (const [slug, entry] of Object.entries(config)) {
    if (!INGRESS_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
      throw new Error(`${INGRESS_TARGETS_ENV} contains an invalid slug`);
    }
    if (!isRecord(entry) || Object.keys(entry).some(field => !TARGET_FIELDS.has(field))) {
      throw new Error(
        `${INGRESS_TARGETS_ENV} entries must contain only orgId, webhookSecret and optional ledgerWebhookSecret`,
      );
    }
    const { orgId, webhookSecret, ledgerWebhookSecret } = entry;
    if (typeof orgId !== 'string' || !isValidTenantOrgId(orgId)) {
      throw new Error(`${INGRESS_TARGETS_ENV} entries require a valid tenant orgId`);
    }
    if (!isSigningSecret(webhookSecret) || (ledgerWebhookSecret !== undefined && !isSigningSecret(ledgerWebhookSecret))) {
      throw new Error(`${INGRESS_TARGETS_ENV} secrets must be non-blank strings of at least 32 bytes`);
    }
    targets.set(slug, {
      orgId,
      webhookSecret,
      ...(ledgerWebhookSecret !== undefined ? { ledgerWebhookSecret } : {}),
    });
    memberCount += 1 + Object.keys(entry).length;
  }

  // In valid JSON every colon outside a string marks one object member. JSON.parse
  // discards earlier members with the same decoded name, reducing the parsed count.
  const structuralText = raw.replace(/"(?:[^"\\]|\\.)*"/g, '');
  if ((structuralText.match(/:/g)?.length ?? 0) !== memberCount) {
    throw new Error(`${INGRESS_TARGETS_ENV} contains duplicate keys`);
  }
  return targets;
}

export function parseIngressConfig(env: Readonly<Record<string, string | undefined>>): ParsedIngressConfig {
  const raw = env.ARCHWAY_FLOWS_INGRESS_TARGETS_JSON;
  const targets = raw === undefined ? new Map<string, IngressTarget>() : parseTargets(raw);
  const orgId = env.ARCHWAY_FLOWS_ORG_ID?.trim();
  const webhookSecret = env.ARCHWAY_FLOWS_WEBHOOK_SECRET;
  const explicitLegacySlug = env.ARCHWAY_FLOWS_INGRESS_ORG_SLUG;
  if (!webhookSecret && raw === undefined) {
    throw new Error(`ARCHWAY_FLOWS_WEBHOOK_SECRET or ${INGRESS_TARGETS_ENV} is required`);
  }
  if (webhookSecret && explicitLegacySlug && targets.has(explicitLegacySlug)) {
    throw new Error(`${INGRESS_TARGETS_ENV} conflicts with the legacy ingress slug`);
  }
  if (orgId && webhookSecret) {
    const slug = explicitLegacySlug ?? orgId;
    if (targets.has(slug)) throw new Error(`${INGRESS_TARGETS_ENV} conflicts with the legacy ingress slug`);
    targets.set(slug, {
      orgId,
      webhookSecret,
      ...(env.ARCHWAY_FLOWS_LEDGER_WEBHOOK_SECRET !== undefined
        ? { ledgerWebhookSecret: env.ARCHWAY_FLOWS_LEDGER_WEBHOOK_SECRET }
        : {}),
    });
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
