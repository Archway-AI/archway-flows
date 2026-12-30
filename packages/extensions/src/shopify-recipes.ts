import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FlowDefinition } from '@archwayai/flows-config';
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

function shopifyOrderHold(): FlowDefinition {
  const template = fromTemplate('commerce-high-value-order-hold')();
  const positions = template.ui?.positions;
  return {
    ...template,
    description: 'Ask for approval before holding fulfillment on orders of $500 or more. Tag orders if approval is declined or expires.',
    nodes: template.nodes.filter(node => node.id !== 'notify_hold'),
    edges: template.edges.filter(edge => edge.to !== 'notify_hold' && edge.from !== 'notify_hold'),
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
      if (profile !== undefined) definition.tenant = { ...definition.tenant, connectProfileSlug: profile };
      return definition;
    },
  });
}

export const SHOPIFY_RECIPE_CATALOG: readonly ShopifyRecipe[] = Object.freeze(RECIPE_SOURCES.map(toRecipe));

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
