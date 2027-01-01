import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FlowDefinition } from '@archwayai/flows-config';
import { TOP25_STARTER_TEMPLATES } from './connectors/top25.js';
import { getFlowTemplate } from './templates.js';

export type ShopifyRecipeCategory = 'retention' | 'reviews' | 'orders' | 'inventory' | 'marketing';

export interface ShopifyRecipeBuildOptions {
  readonly connectProfileSlug?: string;
}

export interface ShopifyRecipe {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly category: ShopifyRecipeCategory;
  readonly triggerLabel: string;
  readonly estimatedMinutesSaved: number;
  readonly requiredModules: readonly string[];
  readonly buildDefinition: (options?: ShopifyRecipeBuildOptions) => FlowDefinition;
}

export type ShopifyRecipeSummary = Omit<ShopifyRecipe, 'buildDefinition'>;

export const SHOPIFY_RECIPE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CONNECT_PROFILE_RE = /^[a-z][a-z0-9_-]{1,62}$/;

function fromTemplate(templateSlug: string): () => FlowDefinition {
  return () => {
    const template = getFlowTemplate(templateSlug);
    if (!template) throw new Error(`Unknown flow template: ${templateSlug}`);
    return template.definition;
  };
}

function fromConnectorStarter(starterSlug: string): () => FlowDefinition {
  return () => {
    const starter = TOP25_STARTER_TEMPLATES.find(entry => entry.slug === starterSlug);
    if (!starter) throw new Error(`Unknown connector starter template: ${starterSlug}`);
    return starter.definition;
  };
}

function shopifyOrderHold(): FlowDefinition {
  const template = fromTemplate('commerce-high-value-order-hold')();
  const positions = template.ui?.positions;
  const incomingToNotify = template.edges.filter(edge => edge.to === 'notify_hold');
  const outgoingFromNotify = template.edges.filter(edge => edge.from === 'notify_hold');
  const bridgedEdges = incomingToNotify.flatMap(inc =>
    outgoingFromNotify.map(out => ({ from: inc.from, port: inc.port, to: out.to })),
  );
  const remainingEdges = template.edges.filter(edge => edge.to !== 'notify_hold' && edge.from !== 'notify_hold');
  return {
    ...template,
    description: 'Ask for approval before holding fulfillment on orders of $500 or more. Tag orders if approval is declined or expires.',
    nodes: template.nodes.filter(node => node.id !== 'notify_hold'),
    edges: [...remainingEdges, ...bridgedEdges],
    ...(positions && typeof positions === 'object' ? {
      ui: { ...template.ui, positions: Object.fromEntries(Object.entries(positions).filter(([id]) => id !== 'notify_hold')) },
    } : {}),
  };
}

interface RecipeSource extends ShopifyRecipeSummary {
  readonly source: () => FlowDefinition;
}

const RECIPE_SOURCES: readonly RecipeSource[] = [
  {
    slug: 'shopify-vip-churn-rescue',
    title: 'Rescue VIP subscribers who ask to cancel',
    summary: 'Checks subscription and CRM health, opens a support ticket, pauses promotions and routes a retention offer for approval.',
    category: 'retention',
    triggerLabel: 'Subscription cancellation requested',
    estimatedMinutesSaved: 45,
    requiredModules: ['subscriptions', 'crm', 'helpdesk', 'campaigns'],
    source: fromTemplate('estate-vip-churn-rescue'),
  },
  {
    slug: 'shopify-negative-review-escalation',
    title: 'Escalate negative product reviews',
    summary: 'Pulls the order and account health behind a low-star review, opens one support ticket and suppresses marketing for the customer.',
    category: 'reviews',
    triggerLabel: 'Review published',
    estimatedMinutesSaved: 30,
    requiredModules: ['reviews', 'crm', 'helpdesk', 'campaigns'],
    source: fromTemplate('estate-negative-review-escalation'),
  },
  {
    slug: 'shopify-high-intent-crm-handoff',
    title: 'Hand high-intent shoppers to sales',
    summary: 'Scores abandoned high-intent sessions, upserts a CRM deal and enrolls the shopper in a follow-up journey.',
    category: 'marketing',
    triggerLabel: 'High-intent checkout abandoned',
    estimatedMinutesSaved: 25,
    requiredModules: ['convert', 'crm', 'campaigns'],
    source: fromTemplate('estate-convert-high-intent-crm-handoff'),
  },
  {
    slug: 'shopify-high-value-order-hold',
    title: 'Hold high-value orders for review',
    summary: 'Asks a teammate to approve a fulfillment hold on orders of $500 or more.',
    category: 'orders',
    triggerLabel: 'Order created',
    estimatedMinutesSaved: 20,
    requiredModules: [],
    source: shopifyOrderHold,
  },
  {
    slug: 'shopify-vip-spend-tier-tagging',
    title: 'Tag paid orders by spend tier',
    summary: 'Tags paid Shopify orders as platinum ($500+), gold ($200+), or standard so fulfillment and VIP teams can prioritize automatically.',
    category: 'orders',
    triggerLabel: 'Order paid',
    estimatedMinutesSaved: 15,
    requiredModules: [],
    source: fromTemplate('commerce-vip-tier-tag'),
  },
  {
    slug: 'shopify-low-inventory-restock-alert',
    title: 'Alert on low inventory',
    summary: 'Sends the SKU, stock level and location to your restock webhook when inventory drops below its reorder point.',
    category: 'inventory',
    triggerLabel: 'Inventory level low',
    estimatedMinutesSaved: 10,
    requiredModules: [],
    source: fromTemplate('commerce-inventory-low-restock'),
  },
];

function rewriteConnectSecretRefs(value: unknown, fromProfile: string, toProfile: string): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) rewriteConnectSecretRefs(item, fromProfile, toProfile);
    return;
  }
  const record = value as Record<string, unknown>;
  const fromPrefix = `connect:${fromProfile}/`;
  if (typeof record.$secretRef === 'string' && record.$secretRef.startsWith(fromPrefix)) {
    record.$secretRef = `connect:${toProfile}/${record.$secretRef.slice(fromPrefix.length)}`;
  }
  for (const child of Object.values(record)) rewriteConnectSecretRefs(child, fromProfile, toProfile);
}

function toRecipe({ source, requiredModules, ...summary }: RecipeSource): ShopifyRecipe {
  return Object.freeze({
    ...summary,
    requiredModules: Object.freeze([...requiredModules]),
    buildDefinition(options?: ShopifyRecipeBuildOptions): FlowDefinition {
      const profile = options?.connectProfileSlug;
      if (profile !== undefined && !CONNECT_PROFILE_RE.test(profile)) {
        throw new Error('connectProfileSlug must match ^[a-z][a-z0-9_-]{1,62}$');
      }
      const definition = structuredClone(source());
      definition.slug = summary.slug;
      if (profile !== undefined) {
        const prevProfile = definition.tenant?.connectProfileSlug;
        definition.tenant = { ...definition.tenant, connectProfileSlug: profile };
        if (typeof prevProfile === 'string' && prevProfile !== profile) {
          rewriteConnectSecretRefs(definition, prevProfile, profile);
        }
      }
      return definition;
    },
  });
}

export const SHOPIFY_RECIPE_CATALOG: readonly ShopifyRecipe[] = Object.freeze(RECIPE_SOURCES.map(toRecipe));

const STANDALONE_RECIPE_SOURCES: readonly RecipeSource[] = [
  {
    slug: 'shopify-webhook-vip-order-tag',
    title: 'Tag paid Shopify orders by spend tier',
    summary: 'Accepts Shopify orders/paid webhooks, fetches the order total via shopify_get_order, and tags orders platinum ($500+), gold ($200+), or standard via shopify_add_order_tag.',
    category: 'orders',
    triggerLabel: 'Shopify orders/paid webhook',
    estimatedMinutesSaved: 15,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-vip-order-tag'),
  },
  {
    slug: 'shopify-webhook-high-value-hold-slack',
    title: 'Hold high-value Shopify orders and notify Slack',
    summary: 'Checks orders/create webhooks of $500+, paginates holdable fulfillment orders (waiting 60s and rechecking on async routing delay or tagging high-value-routing-manual-review in Shopify if unrouted or truncated), routes truncation-tag and Slack notification errors so outages never block protection, and gates each hold behind approval.',
    category: 'orders',
    triggerLabel: 'Shopify orders/create webhook',
    estimatedMinutesSaved: 25,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-high-value-hold-slack'),
  },
  {
    slug: 'shopify-webhook-customer-vip-klaviyo',
    title: 'Tag repeat VIP customers and sync to Klaviyo',
    summary: 'Inspects customer order count on orders/paid webhooks, applies Shopify VIP customer tags, tracks a Klaviyo event only when a syntactically valid email is available (or tags vip-klaviyo-email-missing-review in Shopify when missing or malformed), and notifies Slack.',
    category: 'marketing',
    triggerLabel: 'Shopify orders/paid webhook',
    estimatedMinutesSaved: 20,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-customer-vip-klaviyo'),
  },
  {
    slug: 'shopify-webhook-order-cancel-triage',
    title: 'Open a Gorgias ticket and alert Slack when an order cancels',
    summary: 'Normalizes Shopify orders/cancelled webhooks, creates a Gorgias support ticket, and escalates to Slack.',
    category: 'orders',
    triggerLabel: 'Shopify orders/cancelled webhook',
    estimatedMinutesSaved: 20,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-order-cancel-triage'),
  },
  {
    slug: 'shopify-webhook-48h-unfulfilled-alert',
    title: 'Alert Slack and tag metafield when a Shopify order stays unfulfilled for 48 hours',
    summary: 'Waits 48 hours after orders/create, refreshes the order via shopify_get_order, alerts Slack if still unfulfilled, and records a Shopify metafield.',
    category: 'orders',
    triggerLabel: 'Shopify orders/create webhook',
    estimatedMinutesSaved: 30,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-48h-unfulfilled-alert'),
  },
  {
    slug: 'shopify-webhook-low-inventory-restock',
    title: 'Alert Slack when total Shopify inventory across all locations drops below 10',
    summary: 'Checks aggregated inventory across all locations on inventory_levels/update webhooks and posts a Slack restock alert when complete total available stock is below 10.',
    category: 'inventory',
    triggerLabel: 'Shopify inventory_levels/update webhook',
    estimatedMinutesSaved: 20,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-low-inventory-restock'),
  },
  {
    slug: 'shopify-webhook-high-risk-approval-capture',
    title: 'Require approval before capturing payment on high-risk or high-value Shopify orders',
    summary: 'Checks authorized high-risk or high-value orders for a single unambiguous authorization, requires approval before capturing customer presentment currency, and distinguishes confirmed vs pending captures.',
    category: 'orders',
    triggerLabel: 'Shopify orders/create webhook',
    estimatedMinutesSaved: 30,
    requiredModules: [],
    source: fromConnectorStarter('shopify-webhook-high-risk-approval-capture'),
  },
  {
    slug: 'shopify-loop-return-triage',
    title: 'Verify Loop return order linkage, tag Shopify order, and open Gorgias triage ticket',
    summary: 'Accepts native Loop Returns webhooks (return.created / return.updated, raw or wrapped payload including customer_detail.email and string customer), verifies a linked Shopify provider_order_id via loop_returns_get_return, tags the Shopify order, and opens a Gorgias ticket.',
    category: 'orders',
    triggerLabel: 'Loop Returns return.created / return.updated webhook',
    estimatedMinutesSaved: 25,
    requiredModules: [],
    source: fromConnectorStarter('shopify-loop-return-triage'),
  },
  {
    slug: 'shopify-recharge-failed-charge-recovery',
    title: 'Recover failed Recharge subscription charges via Klaviyo and Resend',
    summary: 'Accepts native Recharge 2021-11 charge/failed webhooks (raw or wrapped), verifies failed status and single-subscription linkage, checks active status via recharge_get_subscription, tracks a Klaviyo dunning event, and sends a Resend recovery email.',
    category: 'retention',
    triggerLabel: 'Recharge charge/failed webhook',
    estimatedMinutesSaved: 25,
    requiredModules: [],
    source: fromConnectorStarter('shopify-recharge-failed-charge-recovery'),
  },
  {
    slug: 'shopify-vip-order-thank-you-email',
    title: 'Tag VIP Shopify customers and send a personal thank-you email via Resend',
    summary: 'Inspects paid orders and customer history on orders/paid webhooks, applies VIP customer tags in Shopify, and sends a personal Resend thank-you email.',
    category: 'marketing',
    triggerLabel: 'Shopify orders/paid webhook',
    estimatedMinutesSaved: 15,
    requiredModules: [],
    source: fromConnectorStarter('shopify-vip-order-thank-you-email'),
  },
];

export const STANDALONE_SHOPIFY_RECIPE_CATALOG: readonly ShopifyRecipe[] = Object.freeze(STANDALONE_RECIPE_SOURCES.map(toRecipe));

function summarize({ slug, title, summary, category, triggerLabel, estimatedMinutesSaved, requiredModules }: ShopifyRecipe): ShopifyRecipeSummary {
  return { slug, title, summary, category, triggerLabel, estimatedMinutesSaved, requiredModules: [...requiredModules] };
}

export function listShopifyRecipes(): ShopifyRecipeSummary[] {
  return SHOPIFY_RECIPE_CATALOG.map(summarize);
}

export function getShopifyRecipe(slug: string): ShopifyRecipe | undefined {
  if (!SHOPIFY_RECIPE_SLUG_RE.test(slug)) return undefined;
  return SHOPIFY_RECIPE_CATALOG.find(recipe => recipe.slug === slug);
}

export function listStandaloneShopifyRecipes(): ShopifyRecipeSummary[] {
  return STANDALONE_SHOPIFY_RECIPE_CATALOG.map(summarize);
}

export function getStandaloneShopifyRecipe(slug: string): ShopifyRecipe | undefined {
  if (!SHOPIFY_RECIPE_SLUG_RE.test(slug)) return undefined;
  return STANDALONE_SHOPIFY_RECIPE_CATALOG.find(recipe => recipe.slug === slug);
}

export const SHOPIFY_BRIDGE_SIGNATURE_CONTEXT = 'shopify-flows-bridge-v1';
export const SHOPIFY_BRIDGE_TOLERANCE_SEC = 300;
const SHOP_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const SHOP_DECIMAL_ID_RE = /^[1-9]\d{0,19}$/;
const SHOP_GID_RE = /^gid:\/\/shopify\/Shop\/([1-9]\d{0,19})$/;
const TIMESTAMP_RE = /^[1-9]\d{0,11}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SIGNATURE_RE = /^v2=([0-9a-f]{64})$/;
const METHOD_RE = /^[A-Z]{3,7}$/;

export interface ShopifyFlowsBridgeSignedRequest {
  readonly method: string;
  readonly pathname: string;
  readonly shopDomain: string;
  readonly shopId: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly rawBody: string | Uint8Array;
}

export interface ShopifyFlowsBridgeVerifyInput extends ShopifyFlowsBridgeSignedRequest {
  readonly secret: string;
  readonly signature: string;
  readonly nowSec?: number;
  readonly toleranceSec?: number;
}

export type ShopifyFlowsBridgeVerifyFailure =
  | 'invalid_secret'
  | 'invalid_method'
  | 'invalid_pathname'
  | 'invalid_shop_domain'
  | 'invalid_shop_id'
  | 'invalid_timestamp'
  | 'timestamp_out_of_window'
  | 'invalid_nonce'
  | 'invalid_signature_format'
  | 'signature_mismatch';

export type ShopifyFlowsBridgeVerifyResult =
  | { readonly ok: true; readonly shopDomain: string; readonly shopId: string; readonly timestampSec: number }
  | { readonly ok: false; readonly reason: ShopifyFlowsBridgeVerifyFailure };

export function canonicalShopifyShopId(shopId: string): string | null {
  if (SHOP_DECIMAL_ID_RE.test(shopId)) return shopId;
  return SHOP_GID_RE.exec(shopId)?.[1] ?? null;
}

export function isShopifyShopDomain(shopDomain: string): boolean {
  return shopDomain.length <= 253 && SHOP_DOMAIN_RE.test(shopDomain);
}

function bridgeDigest(secret: string, request: ShopifyFlowsBridgeSignedRequest): Buffer {
  const head = [
    SHOPIFY_BRIDGE_SIGNATURE_CONTEXT,
    request.method,
    request.pathname,
    request.shopDomain,
    request.shopId,
    request.timestamp,
    request.nonce,
  ].join('\n');
  return createHmac('sha256', secret)
    .update(`${head}\n`, 'utf8')
    .update(typeof request.rawBody === 'string' ? Buffer.from(request.rawBody, 'utf8') : request.rawBody)
    .digest();
}

export function signShopifyFlowsBridgeRequest(input: ShopifyFlowsBridgeSignedRequest & { readonly secret: string }): string {
  return `v2=${bridgeDigest(input.secret, input).toString('hex')}`;
}

export function verifyShopifyFlowsBridgeSignature(input: ShopifyFlowsBridgeVerifyInput): ShopifyFlowsBridgeVerifyResult {
  const fail = (reason: ShopifyFlowsBridgeVerifyFailure): ShopifyFlowsBridgeVerifyResult => ({ ok: false, reason });
  if (typeof input.secret !== 'string' || Buffer.byteLength(input.secret, 'utf8') < 32) return fail('invalid_secret');
  if (typeof input.method !== 'string' || !METHOD_RE.test(input.method)) return fail('invalid_method');
  if (typeof input.pathname !== 'string' || !input.pathname.startsWith('/') || input.pathname.length > 512 || /[\s?#]/.test(input.pathname)) {
    return fail('invalid_pathname');
  }
  if (typeof input.shopDomain !== 'string' || !isShopifyShopDomain(input.shopDomain)) return fail('invalid_shop_domain');
  const shopId = typeof input.shopId === 'string' ? canonicalShopifyShopId(input.shopId) : null;
  if (shopId === null) return fail('invalid_shop_id');
  if (typeof input.timestamp !== 'string' || !TIMESTAMP_RE.test(input.timestamp)) return fail('invalid_timestamp');
  const timestampSec = Number(input.timestamp);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = input.toleranceSec ?? SHOPIFY_BRIDGE_TOLERANCE_SEC;
  if (Math.abs(nowSec - timestampSec) > toleranceSec) return fail('timestamp_out_of_window');
  if (typeof input.nonce !== 'string' || !NONCE_RE.test(input.nonce)) return fail('invalid_nonce');
  const provided = typeof input.signature === 'string' ? SIGNATURE_RE.exec(input.signature)?.[1] : undefined;
  if (!provided) return fail('invalid_signature_format');
  const expected = bridgeDigest(input.secret, input);
  if (!timingSafeEqual(expected, Buffer.from(provided, 'hex'))) return fail('signature_mismatch');
  return { ok: true, shopDomain: input.shopDomain, shopId, timestampSec };
}
