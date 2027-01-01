import { readFileSync } from 'node:fs';
import { isObject, OPENAPI_PACK_SCHEMA, type OpenApiConnectorPack } from '@archwayai/flows-extensions';
import { loadSidecarCredentials } from './credentials-store.js';
import type {
  CommerceMcpConfig,
  CommerceMcpMode,
  CredentialBrokerEntry,
  OpenApiPackAuthConfig,
  ProviderConfigs,
} from './types.js';

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 4105;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_SHOPIFY_API_VERSION = '2026-10';
const DEFAULT_KLAVIYO_REVISION = '2026-07-15';
const DEFAULT_RECHARGE_API_VERSION = '2021-11';
// Loop Returns publishes date-based YYYY-MM path versions (https://api.loopreturns.com/api/{version}/...);
// default baseUrl remains /api/v1 unless LOOP_RETURNS_API_VERSION or LOOP_RETURNS_API_BASE_URL is set.
const DEFAULT_LOOP_RETURNS_API_VERSION = '2026-07';

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function parseBoolFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function parsePort(value: string | undefined, fallback: number): number {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error('PORT must be a non-negative integer');
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error('PORT must be between 0 and 65535');
  }
  return parsed;
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string, max: number): number {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be between 1 and ${max}`);
  }
  return parsed;
}

function parseNonNegativeInt(value: string | undefined, fallback: number, name: string, max: number): number {
  const raw = nonEmpty(value);
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a non-negative integer`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
    throw new Error(`${name} must be between 0 and ${max}`);
  }
  return parsed;
}

function parseExplicitMode(value: string | undefined): CommerceMcpMode | undefined {
  const raw = nonEmpty(value)?.toLowerCase();
  if (!raw) return undefined;
  if (raw === 'demo' || raw === 'live') return raw;
  throw new Error('COMMERCE_MCP_MODE must be "demo" or "live"');
}

function normalizeHostList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('allowedHosts must be a non-empty array');
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw new Error('allowedHosts entries must be non-empty strings');
    out.push(item.trim().toLowerCase().replace(/\.$/, ''));
  }
  return out;
}

export function loadOpenApiPackFile(filePath: string): OpenApiConnectorPack {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  if (!isObject(parsed) || parsed.schema !== OPENAPI_PACK_SCHEMA || typeof parsed.slug !== 'string' || !Array.isArray(parsed.tools)) {
    throw new Error(`Invalid OpenAPI connector pack file: ${filePath}`);
  }
  return parsed as unknown as OpenApiConnectorPack;
}

function parseCredentialsFromEnv(
  env: NodeJS.ProcessEnv,
  providers: ProviderConfigs,
  vaultSecrets: readonly CredentialBrokerEntry[] = [],
): CredentialBrokerEntry[] {
  const entries: CredentialBrokerEntry[] = [];
  const rawJson = nonEmpty(env.COMMERCE_MCP_CREDENTIALS_JSON);
  if (rawJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error('COMMERCE_MCP_CREDENTIALS_JSON must be valid JSON');
    }
    if (!Array.isArray(parsed)) throw new Error('COMMERCE_MCP_CREDENTIALS_JSON must be a JSON array');
    for (const item of parsed) {
      if (!isObject(item) || typeof item.credentialKey !== 'string' || !item.credentialKey.trim()) {
        throw new Error('Each COMMERCE_MCP_CREDENTIALS_JSON entry requires credentialKey');
      }
      const allowedHosts = normalizeHostList(item.allowedHosts);
      const profileSlug = typeof item.profileSlug === 'string' && item.profileSlug.trim()
        ? item.profileSlug.trim()
        : undefined;
      let secretValue: string | undefined;
      if (typeof item.valueEnv === 'string' && item.valueEnv.trim()) {
        secretValue = nonEmpty(env[item.valueEnv.trim()]);
      } else if (typeof item.value === 'string' && item.value.trim()) {
        secretValue = item.value.trim();
      }
      if (!secretValue) continue;
      entries.push({
        ...(profileSlug ? { profileSlug } : {}),
        credentialKey: item.credentialKey.trim(),
        value: secretValue,
        allowedHosts,
      });
    }
  }

  for (const secret of vaultSecrets) {
    entries.push(secret);
  }

  if (providers.shopify && providers.shopify.accessToken) {
    const shopHost = providers.shopify.baseUrl
      ? new URL(providers.shopify.baseUrl).hostname.toLowerCase()
      : providers.shopify.shopDomain.toLowerCase();
    entries.push({
      credentialKey: 'shopify.access_token',
      value: providers.shopify.accessToken,
      allowedHosts: [shopHost],
    });
  }
  if (providers.stripe) {
    entries.push({
      credentialKey: 'stripe.secret_key',
      value: providers.stripe.secretKey,
      allowedHosts: [new URL(providers.stripe.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.slack) {
    entries.push({
      credentialKey: 'slack.bot_token',
      value: providers.slack.botToken,
      allowedHosts: [new URL(providers.slack.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.klaviyo) {
    entries.push({
      credentialKey: 'klaviyo.api_key',
      value: providers.klaviyo.apiKey,
      allowedHosts: [new URL(providers.klaviyo.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.resend) {
    entries.push({
      credentialKey: 'resend.api_key',
      value: providers.resend.apiKey,
      allowedHosts: [new URL(providers.resend.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.hubspot) {
    entries.push({
      credentialKey: 'hubspot.access_token',
      value: providers.hubspot.accessToken,
      allowedHosts: [new URL(providers.hubspot.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.google_sheets) {
    entries.push({
      credentialKey: 'google_sheets.access_token',
      value: providers.google_sheets.accessToken,
      allowedHosts: [new URL(providers.google_sheets.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.recharge) {
    entries.push({
      credentialKey: 'recharge.api_token',
      value: providers.recharge.apiToken,
      allowedHosts: [new URL(providers.recharge.baseUrl).hostname.toLowerCase()],
    });
  }
  if (providers.loop_returns) {
    entries.push({
      credentialKey: 'loop_returns.api_key',
      value: providers.loop_returns.apiKey,
      allowedHosts: [new URL(providers.loop_returns.baseUrl).hostname.toLowerCase()],
    });
  }
  return entries;
}

function parseOpenApiAuthFromEnv(env: NodeJS.ProcessEnv): Record<string, OpenApiPackAuthConfig> {
  const out: Record<string, OpenApiPackAuthConfig> = {};
  const raw = nonEmpty(env.COMMERCE_MCP_OPENAPI_AUTH_JSON);
  if (!raw) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('COMMERCE_MCP_OPENAPI_AUTH_JSON must be valid JSON');
  }
  if (!isObject(parsed)) throw new Error('COMMERCE_MCP_OPENAPI_AUTH_JSON must be a JSON object');
  for (const [slug, entry] of Object.entries(parsed)) {
    if (!isObject(entry)) continue;
    const value = typeof entry.valueEnv === 'string' && entry.valueEnv.trim()
      ? nonEmpty(env[entry.valueEnv.trim()])
      : typeof entry.value === 'string'
        ? nonEmpty(entry.value)
        : undefined;
    if (!value) continue;
    const headerName = typeof entry.headerName === 'string' && entry.headerName.trim()
      ? entry.headerName.trim()
      : 'Authorization';
    const prefix = typeof entry.prefix === 'string' ? entry.prefix : (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
    out[slug] = { headerName, prefix, value };
  }
  return out;
}

export function loadCommerceMcpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): CommerceMcpConfig {
  const { env: resolvedEnv, vaultSecrets } = loadSidecarCredentials(env);

  const bearerToken = nonEmpty(resolvedEnv.COMMERCE_MCP_TOKEN);
  if (!bearerToken || /[\r\n\x00-\x1f\x7f]/.test(bearerToken)) {
    throw new Error('COMMERCE_MCP_TOKEN is required and must not contain control characters');
  }

  const host = nonEmpty(resolvedEnv.HOST) ?? DEFAULT_HOST;
  const port = parsePort(resolvedEnv.PORT, DEFAULT_PORT);
  const timeoutMs = parsePositiveInt(resolvedEnv.COMMERCE_MCP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 'COMMERCE_MCP_TIMEOUT_MS', 120_000);
  const explicitMode = parseExplicitMode(resolvedEnv.COMMERCE_MCP_MODE);
  const legacyDemoFlag = parseBoolFlag(resolvedEnv.COMMERCE_MCP_DEMO_MODE);

  const shopDomain = nonEmpty(env.SHOPIFY_SHOP_DOMAIN)
    ?? nonEmpty(env.SHOPIFY_STORE_DOMAIN)
    ?? nonEmpty(resolvedEnv.SHOPIFY_SHOP_DOMAIN)
    ?? nonEmpty(resolvedEnv.SHOPIFY_STORE_DOMAIN);
  const shopToken = nonEmpty(env.SHOPIFY_ACCESS_TOKEN)
    ?? nonEmpty(env.SHOPIFY_ADMIN_ACCESS_TOKEN)
    ?? nonEmpty(resolvedEnv.SHOPIFY_ACCESS_TOKEN)
    ?? nonEmpty(resolvedEnv.SHOPIFY_ADMIN_ACCESS_TOKEN);
  const shopClientId = nonEmpty(env.SHOPIFY_CLIENT_ID)
    ?? nonEmpty(resolvedEnv.SHOPIFY_CLIENT_ID);
  const shopClientSecret = nonEmpty(env.SHOPIFY_CLIENT_SECRET)
    ?? nonEmpty(resolvedEnv.SHOPIFY_CLIENT_SECRET);
  const hasShopClientCredentials = Boolean(shopClientId && shopClientSecret);
  const shopBaseUrl = nonEmpty(resolvedEnv.SHOPIFY_API_BASE_URL);
  const shopJobPollDelayMs = nonEmpty(resolvedEnv.SHOPIFY_JOB_POLL_DELAY_MS) !== undefined
    ? parseNonNegativeInt(resolvedEnv.SHOPIFY_JOB_POLL_DELAY_MS, 250, 'SHOPIFY_JOB_POLL_DELAY_MS', 5_000)
    : undefined;
  const shopify = (shopDomain || shopBaseUrl) && (shopToken || hasShopClientCredentials)
    ? {
        shopDomain: shopDomain ?? new URL(shopBaseUrl!).hostname,
        ...(shopToken ? { accessToken: shopToken } : {}),
        ...(hasShopClientCredentials ? { clientId: shopClientId!, clientSecret: shopClientSecret! } : {}),
        apiVersion: nonEmpty(resolvedEnv.SHOPIFY_API_VERSION) ?? DEFAULT_SHOPIFY_API_VERSION,
        ...(shopBaseUrl ? { baseUrl: shopBaseUrl.replace(/\/+$/, '') } : {}),
        ...(shopJobPollDelayMs !== undefined ? { jobPollDelayMs: shopJobPollDelayMs } : {}),
      }
    : undefined;

  const slackToken = nonEmpty(resolvedEnv.SLACK_BOT_TOKEN);
  const slack = slackToken
    ? {
        botToken: slackToken,
        baseUrl: (nonEmpty(resolvedEnv.SLACK_API_BASE_URL) ?? 'https://slack.com/api').replace(/\/+$/, ''),
      }
    : undefined;

  const stripeKey = nonEmpty(resolvedEnv.STRIPE_SECRET_KEY);
  const stripe = stripeKey
    ? {
        secretKey: stripeKey,
        baseUrl: (nonEmpty(resolvedEnv.STRIPE_API_BASE_URL) ?? 'https://api.stripe.com').replace(/\/+$/, ''),
      }
    : undefined;

  const klaviyoKey = nonEmpty(resolvedEnv.KLAVIYO_API_KEY);
  const klaviyo = klaviyoKey
    ? {
        apiKey: klaviyoKey,
        revision: nonEmpty(resolvedEnv.KLAVIYO_API_REVISION) ?? DEFAULT_KLAVIYO_REVISION,
        baseUrl: (nonEmpty(resolvedEnv.KLAVIYO_API_BASE_URL) ?? 'https://a.klaviyo.com').replace(/\/+$/, ''),
      }
    : undefined;

  const gorgiasDomain = nonEmpty(resolvedEnv.GORGIAS_DOMAIN);
  const gorgiasEmail = nonEmpty(resolvedEnv.GORGIAS_EMAIL);
  const gorgiasApiKey = nonEmpty(resolvedEnv.GORGIAS_API_KEY);
  const gorgiasBaseUrl = nonEmpty(resolvedEnv.GORGIAS_API_BASE_URL);
  const gorgias = (gorgiasDomain || gorgiasBaseUrl) && gorgiasEmail && gorgiasApiKey
    ? {
        domain: gorgiasDomain ?? new URL(gorgiasBaseUrl!).hostname,
        email: gorgiasEmail,
        apiKey: gorgiasApiKey,
        ...(gorgiasBaseUrl ? { baseUrl: gorgiasBaseUrl.replace(/\/+$/, '') } : {}),
      }
    : undefined;

  const zendeskSubdomain = nonEmpty(resolvedEnv.ZENDESK_SUBDOMAIN);
  const zendeskEmail = nonEmpty(resolvedEnv.ZENDESK_EMAIL);
  const zendeskToken = nonEmpty(resolvedEnv.ZENDESK_API_TOKEN);
  const zendeskBaseUrl = nonEmpty(resolvedEnv.ZENDESK_API_BASE_URL);
  const zendesk = (zendeskSubdomain || zendeskBaseUrl) && zendeskEmail && zendeskToken
    ? {
        subdomain: zendeskSubdomain ?? new URL(zendeskBaseUrl!).hostname,
        email: zendeskEmail,
        apiToken: zendeskToken,
        ...(zendeskBaseUrl ? { baseUrl: zendeskBaseUrl.replace(/\/+$/, '') } : {}),
      }
    : undefined;

  const resendKey = nonEmpty(resolvedEnv.RESEND_API_KEY);
  const resend = resendKey
    ? {
        apiKey: resendKey,
        baseUrl: (nonEmpty(resolvedEnv.RESEND_API_BASE_URL) ?? 'https://api.resend.com').replace(/\/+$/, ''),
      }
    : undefined;

  const hubspotToken = nonEmpty(resolvedEnv.HUBSPOT_ACCESS_TOKEN);
  const hubspot = hubspotToken
    ? {
        accessToken: hubspotToken,
        baseUrl: (nonEmpty(resolvedEnv.HUBSPOT_API_BASE_URL) ?? 'https://api.hubapi.com').replace(/\/+$/, ''),
      }
    : undefined;

  const googleSheetsToken = nonEmpty(resolvedEnv.GOOGLE_SHEETS_ACCESS_TOKEN);
  const google_sheets = googleSheetsToken
    ? {
        accessToken: googleSheetsToken,
        baseUrl: (nonEmpty(resolvedEnv.GOOGLE_SHEETS_API_BASE_URL) ?? 'https://sheets.googleapis.com').replace(/\/+$/, ''),
      }
    : undefined;

  const shipstationApiKey = nonEmpty(resolvedEnv.SHIPSTATION_API_KEY);
  const shipstationApiSecret = nonEmpty(resolvedEnv.SHIPSTATION_API_SECRET);
  const shipstation = shipstationApiKey && shipstationApiSecret
    ? {
        apiKey: shipstationApiKey,
        apiSecret: shipstationApiSecret,
        baseUrl: (nonEmpty(resolvedEnv.SHIPSTATION_API_BASE_URL) ?? 'https://ssapi.shipstation.com').replace(/\/+$/, ''),
      }
    : undefined;

  const rechargeToken = nonEmpty(resolvedEnv.RECHARGE_API_TOKEN);
  const recharge = rechargeToken
    ? {
        apiToken: rechargeToken,
        apiVersion: nonEmpty(resolvedEnv.RECHARGE_API_VERSION) ?? DEFAULT_RECHARGE_API_VERSION,
        baseUrl: (nonEmpty(resolvedEnv.RECHARGE_API_BASE_URL) ?? 'https://api.rechargeapps.com').replace(/\/+$/, ''),
      }
    : undefined;

  const loopReturnsKey = nonEmpty(resolvedEnv.LOOP_RETURNS_API_KEY);
  const explicitLoopReturnsApiVersion = nonEmpty(resolvedEnv.LOOP_RETURNS_API_VERSION);
  const defaultLoopReturnsBaseUrl = explicitLoopReturnsApiVersion
    ? `https://api.loopreturns.com/api/${encodeURIComponent(explicitLoopReturnsApiVersion)}`
    : 'https://api.loopreturns.com/api/v1';
  const loop_returns = loopReturnsKey
    ? {
        apiKey: loopReturnsKey,
        apiVersion: explicitLoopReturnsApiVersion ?? DEFAULT_LOOP_RETURNS_API_VERSION,
        baseUrl: (nonEmpty(resolvedEnv.LOOP_RETURNS_API_BASE_URL) ?? defaultLoopReturnsBaseUrl).replace(/\/+$/, ''),
      }
    : undefined;

  const providers: ProviderConfigs = {
    ...(shopify ? { shopify } : {}),
    ...(slack ? { slack } : {}),
    ...(stripe ? { stripe } : {}),
    ...(klaviyo ? { klaviyo } : {}),
    ...(gorgias ? { gorgias } : {}),
    ...(zendesk ? { zendesk } : {}),
    ...(resend ? { resend } : {}),
    ...(hubspot ? { hubspot } : {}),
    ...(google_sheets ? { google_sheets } : {}),
    ...(shipstation ? { shipstation } : {}),
    ...(recharge ? { recharge } : {}),
    ...(loop_returns ? { loop_returns } : {}),
  };

  const openApiPacksRaw = nonEmpty(resolvedEnv.COMMERCE_MCP_OPENAPI_PACKS);
  const openApiPacks = openApiPacksRaw
    ? openApiPacksRaw.split(',').map(p => p.trim()).filter(Boolean).map(loadOpenApiPackFile)
    : [];

  const hasAnyLiveProvider = Object.keys(providers).length > 0 || openApiPacks.length > 0;
  const mode: CommerceMcpMode = explicitMode ?? (legacyDemoFlag && !hasAnyLiveProvider ? 'demo' : 'live');
  const demoMode = mode === 'demo';

  return {
    host,
    port,
    bearerToken,
    mode,
    demoMode,
    timeoutMs,
    maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
    providers,
    openApiPacks,
    openApiAuth: parseOpenApiAuthFromEnv(resolvedEnv),
    credentials: parseCredentialsFromEnv(resolvedEnv, providers, vaultSecrets),
  };
}
