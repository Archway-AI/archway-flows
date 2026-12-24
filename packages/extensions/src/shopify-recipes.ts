import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FlowDefinition } from '@archwayai/flows-config';
import { TOP25_CONNECTOR_PACK } from './connectors/top25.js';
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

function top25Pin(name: string): string {
  for (const entry of TOP25_CONNECTOR_PACK) {
    const tool = entry.tools.find(candidate => candidate.name === name);
    if (tool) return tool.schemaHash;
  }
  throw new Error(`Unknown Top-25 tool: ${name}`);
}

function abandonedCheckoutRecovery(): FlowDefinition {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-abandoned-checkout-recovery',
    title: 'Recover abandoned Shopify checkouts',
    description: 'Waits 1 hour after an incomplete Shopify checkout update with a shopper email and abandoned checkout URL, confirms the shopper is subscribed in Klaviyo, and tracks a recovery event.',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'on_checkout_abandoned',
      type: 'webhook',
      provider: 'shopify',
      topic: 'checkouts/update',
      eventTypes: ['checkouts/update'],
      webhookSecretRef: { $secretRef: 'vault:webhooks/shopify-checkouts-signing' },
      idempotencyKey: { $expr: 'trigger.deliveryId' },
    },
    nodes: [
      {
        id: 'is_abandoned_candidate',
        type: 'branch',
        condition: {
          op: 'and',
          children: [
            { op: 'exists', path: 'trigger.payload.email', value: true },
            { op: 'exists', path: 'trigger.payload.abandoned_checkout_url', value: true },
            { op: 'eq', path: 'trigger.payload.completed_at', value: null },
          ],
        },
      },
      {
        id: 'wait_abandonment_window',
        type: 'wait',
        durationSec: 3600,
      },
      {
        id: 'get_profile',
        type: 'query',
        tool: 'klaviyo_get_profile',
        schemaHash: top25Pin('klaviyo_get_profile'),
        sideEffects: 'none',
        args: { profile_id: { $expr: 'trigger.payload.email' } },
      },
      {
        id: 'is_subscribed',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.get_profile.output.subscribed', value: true },
      },
      {
        id: 'track_recovery',
        type: 'connect_tool',
        tool: 'klaviyo_track_event',
        schemaHash: top25Pin('klaviyo_track_event'),
        sideEffects: 'idempotent',
        args: {
          profile_id: { $expr: 'steps.get_profile.output.profile_id' },
          metric_name: 'Checkout Recovery Started',
          event_id: { $expr: "concat('checkout-recovery:', trigger.payload.id)" },
        },
        idempotencyKey: { $expr: "concat('track_recovery:', trigger.payload.id)" },
      },
    ],
    edges: [
      { from: 'on_checkout_abandoned', port: 'out', to: 'is_abandoned_candidate' },
      { from: 'is_abandoned_candidate', port: 'true', to: 'wait_abandonment_window' },
      { from: 'wait_abandonment_window', port: 'out', to: 'get_profile' },
      { from: 'get_profile', port: 'out', to: 'is_subscribed' },
      { from: 'is_subscribed', port: 'true', to: 'track_recovery' },
    ],
    pinData: {
      on_checkout_abandoned: {
        deliveryId: 'whd_checkout_0001',
        payload: {
          id: 450789469,
          email: 'shopper@example.com',
          abandoned_checkout_url: 'https://store.myshopify.com/checkouts/ac_450789469',
          completed_at: null,
          total_price: '149.00',
          currency: 'USD',
        },
      },
      get_profile: { profile_id: 'prof_207119551', email: 'shopper@example.com', subscribed: true },
    },
    ui: {
      positions: {
        on_checkout_abandoned: { x: 0, y: 200 },
        is_abandoned_candidate: { x: 320, y: 200 },
        wait_abandonment_window: { x: 640, y: 200 },
        get_profile: { x: 960, y: 200 },
        is_subscribed: { x: 1280, y: 200 },
        track_recovery: { x: 1600, y: 200 },
      },
    },
  } as FlowDefinition;
}

function fromTemplate(templateSlug: string): () => FlowDefinition {
  return () => {
    const template = getFlowTemplate(templateSlug);
    if (!template) throw new Error(`Unknown flow template: ${templateSlug}`);
    return template.definition;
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
    summary: 'Holds fulfillment on orders of $500 or more until a teammate approves, then posts the decision to Slack.',
    category: 'orders',
    triggerLabel: 'Order created',
    estimatedMinutesSaved: 20,
    requiredModules: [],
    source: fromTemplate('commerce-high-value-order-hold'),
  },
  {
    slug: 'shopify-abandoned-checkout-recovery',
    title: 'Recover abandoned checkouts',
    summary: 'Waits 1 hour after an incomplete checkout update with a shopper email, verifies Klaviyo consent, and tracks a recovery event.',
    category: 'marketing',
    triggerLabel: 'Checkout abandoned',
    estimatedMinutesSaved: 15,
    requiredModules: [],
    source: abandonedCheckoutRecovery,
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
