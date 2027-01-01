import { sha256Hex } from './canonical-json.js';
import { isValidKernelPath } from './kernel-expr.js';
import { quoteKernelLiteral as quoteLiteral, translateLiquidTemplate, type LiquidTranslation } from './liquid-translator.js';
import { isValidIanaTimezone, resolveWaitDatetime } from './n8n-import.js';
import { scanRawSecrets } from './secret-scanner.js';
import {
  isValidFiveFieldCron,
  validateFlowDefinition,
  type FlowValidationFinding,
  type FlowValidationResult,
  type ToolSchemaPinDescriptor,
} from './validator.js';

export {
  LIQUID_MAX_FILTERS,
  LIQUID_MAX_LOOP_ITEMS,
  LIQUID_MAX_OUTPUTS,
  LIQUID_MAX_TAG_DEPTH,
  LIQUID_MAX_TAGS,
  LIQUID_MAX_TEMPLATE_CHARS,
  LIQUID_MAX_VARIABLES,
  LIQUID_SUPPORTED_FILTERS,
  translateLiquidTemplate,
  type LiquidResolvedPath,
  type LiquidTranslateOptions,
  type LiquidTranslateResult,
  type LiquidTranslation,
  type LiquidTranslationMode,
} from './liquid-translator.js';

type RecordValue = Record<string, unknown>;

const PARSE_CODE_LIMITS = { maxInputBytes: 1_048_576, maxOutputBytes: 1_048_576, maxFuel: 5_000_000, maxMemoryBytes: 16_777_216, timeoutMs: 5_000 };
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_SHOPIFY_NODES = 200;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_TREE_DEPTH = 64;
const MAX_FILTER_NODES = 48;
const MAX_LOOP_ITEMS = 10_000;
const MAX_LOOP_BODY_BYTES = 512 * 1024;
const MAX_REPORTED_UNRESOLVED_LOOP_REFS = 20;
const MAX_WAIT_SECONDS = 31_536_000;
const HTTP_IDEMPOTENCY_WINDOW_SECONDS = 360 * 86_400;
const needsHttpIdempotencyKey = (node: RecordValue): boolean => {
  if (node.type !== 'http_request') return false;
  if (node.sideEffects === 'non_idempotent') return true;
  const method = String(node.method ?? '').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  return !(node.sideEffects === 'idempotent' && (method === 'PUT' || method === 'DELETE'));
};
const SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;


function explicitCombinatorOf(node: Record<string, unknown>): string | undefined {
  return [node.combinator, node.logic, node.conjunction, node.match, node.mode, node.operator, node.operation].find(
    (v): v is string => typeof v === 'string',
  );
}

const KEY_EXPR =
  "coalesce(trigger.deliveryId, trigger.event_id, trigger.webhook_id, trigger.executionId, concat(trigger.receivedAt, ':', coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id, trigger.id)))";
const CANONICAL_PAYLOAD_ID_EXPR = 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))';
const CANONICAL_CUSTOMER_PAYLOAD_ID_EXPR =
  'coalesce(trigger.payload.customer.admin_graphql_api_id, str(trigger.payload.customer.id))';
const FAMILY_ROOTS: Readonly<Record<string, readonly string[]>> = {
  order: ['order'],
  customer: ['customer'],
  product: ['product'],
  draftOrder: ['draftOrder', 'draft_order'],
  fulfillment: ['fulfillment'],
  fulfillmentOrder: ['fulfillmentOrder', 'fulfillment_order'],
  refund: ['refund'],
  inventoryLevel: ['inventoryLevel', 'inventory_level'],
};
const RESERVED_RESOURCE_ROOTS: ReadonlySet<string> = new Set([
  ...Object.values(FAMILY_ROOTS).flat(),
  'shop',
  'variant',
  'lineItem',
  'line_item',
]);
const REST_MULTI_SEGMENT_FIELDS: Readonly<Record<string, string>> = {
  'totalPriceSet.shopMoney.amount': 'total_price',
  'totalPriceSet.shopMoney.currencyCode': 'currency',
  'totalPriceSet.presentmentMoney.amount': 'total_price_set.presentment_money.amount',
  'totalPriceSet.presentmentMoney.currencyCode': 'total_price_set.presentment_money.currency_code',
  'currentTotalPriceSet.shopMoney.amount': 'current_total_price',
  'currentTotalPriceSet.shopMoney.currencyCode': 'currency',
  'currentTotalPriceSet.presentmentMoney.amount': 'current_total_price_set.presentment_money.amount',
  'currentTotalPriceSet.presentmentMoney.currencyCode': 'current_total_price_set.presentment_money.currency_code',
  'subtotalPriceSet.shopMoney.amount': 'subtotal_price',
  'subtotalPriceSet.presentmentMoney.amount': 'subtotal_price_set.presentment_money.amount',
  'subtotalPriceSet.presentmentMoney.currencyCode': 'subtotal_price_set.presentment_money.currency_code',
  'currentSubtotalPriceSet.shopMoney.amount': 'current_subtotal_price',
  'currentSubtotalPriceSet.presentmentMoney.amount': 'current_subtotal_price_set.presentment_money.amount',
  'currentSubtotalPriceSet.presentmentMoney.currencyCode': 'current_subtotal_price_set.presentment_money.currency_code',
  'totalTaxSet.shopMoney.amount': 'total_tax',
  'totalTaxSet.presentmentMoney.amount': 'total_tax_set.presentment_money.amount',
  'totalTaxSet.presentmentMoney.currencyCode': 'total_tax_set.presentment_money.currency_code',
  'currentTotalTaxSet.shopMoney.amount': 'current_total_tax',
  'currentTotalTaxSet.presentmentMoney.amount': 'current_total_tax_set.presentment_money.amount',
  'currentTotalTaxSet.presentmentMoney.currencyCode': 'current_total_tax_set.presentment_money.currency_code',
  'totalDiscountsSet.shopMoney.amount': 'total_discounts',
  'totalDiscountsSet.presentmentMoney.amount': 'total_discounts_set.presentment_money.amount',
  'totalDiscountsSet.presentmentMoney.currencyCode': 'total_discounts_set.presentment_money.currency_code',
  'currentTotalDiscountsSet.shopMoney.amount': 'current_total_discounts',
  'currentTotalDiscountsSet.presentmentMoney.amount': 'current_total_discounts_set.presentment_money.amount',
  'currentTotalDiscountsSet.presentmentMoney.currencyCode': 'current_total_discounts_set.presentment_money.currency_code',
  'totalShippingPriceSet.shopMoney.amount': 'total_shipping_price',
  'totalShippingPriceSet.presentmentMoney.amount': 'total_shipping_price_set.presentment_money.amount',
  'totalShippingPriceSet.presentmentMoney.currencyCode': 'total_shipping_price_set.presentment_money.currency_code',
  'originalTotalPriceSet.shopMoney.amount': 'total_price',
  'originalTotalPriceSet.presentmentMoney.amount': 'total_price_set.presentment_money.amount',
  'originalTotalPriceSet.presentmentMoney.currencyCode': 'total_price_set.presentment_money.currency_code',
  'originalUnitPriceSet.shopMoney.amount': 'price',
  'discountedUnitPriceSet.shopMoney.amount': 'price',
  'discountedTotalSet.shopMoney.amount': 'price',
  'amountSpent.amount': 'total_spent',
  'amountSpent.currencyCode': 'currency',
  'shopMoney.amount': 'amount',
  'shopMoney.currencyCode': 'currency',
  'presentmentMoney.amount': 'presentment_money.amount',
  'presentmentMoney.currencyCode': 'presentment_money.currency_code',
};
const REST_FIELDS: Readonly<Record<string, string>> = {
  lineItems: 'line_items',
  totalPrice: 'total_price',
  subtotalPrice: 'subtotal_price',
  currencyCode: 'currency',
  presentmentCurrencyCode: 'presentment_currency',
  financialStatus: 'financial_status',
  displayFinancialStatus: 'financial_status',
  fulfillmentStatus: 'fulfillment_status',
  displayFulfillmentStatus: 'fulfillment_status',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  cancelledAt: 'cancelled_at',
  closedAt: 'closed_at',
  processedAt: 'processed_at',
  publishedAt: 'published_at',
  shippingAddress: 'shipping_address',
  billingAddress: 'billing_address',
  shippingLines: 'shipping_lines',
  shippingLine: 'shipping_line',
  countryCodeV2: 'country_code',
  countryCode: 'country_code',
  provinceCode: 'province_code',
  productId: 'product_id',
  variantId: 'variant_id',
  fulfillableQuantity: 'fulfillable_quantity',
  unitPrice: 'price',
  firstName: 'first_name',
  lastName: 'last_name',
  ordersCount: 'orders_count',
  numberOfOrders: 'orders_count',
  totalSpent: 'total_spent',
  verifiedEmail: 'verified_email',
  productType: 'product_type',
  trackingNumber: 'tracking_number',
  trackingCompany: 'tracking_company',
  trackingUrl: 'tracking_url',
  inventoryItemId: 'inventory_item_id',
  inventoryQuantity: 'inventory_quantity',
  inventoryPolicy: 'inventory_policy',
  inventoryManagement: 'inventory_management',
  compareAtPrice: 'compare_at_price',
  requiresShipping: 'requires_shipping',
  fulfillmentService: 'fulfillment_service',
  fulfillmentOrders: 'fulfillment_orders',
  locationId: 'location_id',
  orderId: 'order_id',
  customerId: 'customer_id',
  riskLevel: 'risk_level',
  paymentGatewayNames: 'payment_gateway_names',
  discountCodes: 'discount_codes',
  discountCode: 'discount_code',
  customAttributes: 'note_attributes',
  myshopifyDomain: 'myshopify_domain',
  cancelReason: 'cancel_reason',
  taxExempt: 'tax_exempt',
  taxesIncluded: 'taxes_included',
  acceptsMarketing: 'accepts_marketing',
  emailMarketingConsent: 'email_marketing_consent',
  smsMarketingConsent: 'sms_marketing_consent',
  defaultAddress: 'default_address',
  sourceName: 'source_name',
  sourceIdentifier: 'source_identifier',
  landingSite: 'landing_site',
  referringSite: 'referring_site',
  totalWeight: 'total_weight',
  totalOutstanding: 'total_outstanding',
  totalTipReceived: 'total_tip_received',
  orderNumber: 'order_number',
  confirmationNumber: 'confirmation_number',
  legacyResourceId: 'id',
  displayName: 'name',
  displayAddress: 'address1',
  formattedArea: 'formatted_area',
  zipCode: 'zip',
  postalCode: 'zip',
};
const STATUS_ENUM: Readonly<Record<string, string | null>> = {
  ACTIVE: 'active',
  DRAFT: 'draft',
  ARCHIVED: 'archived',
  ENABLED: 'enabled',
  DISABLED: 'disabled',
  INVITED: 'invited',
  DECLINED: 'declined',
};
const REST_STATUS_ENUMS: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {
  financial_status: {
    PAID: 'paid',
    PENDING: 'pending',
    AUTHORIZED: 'authorized',
    PARTIALLY_PAID: 'partially_paid',
    PARTIALLY_REFUNDED: 'partially_refunded',
    REFUNDED: 'refunded',
    VOIDED: 'voided',
  },
  fulfillment_status: {
    FULFILLED: 'fulfilled',
    PARTIAL: 'partial',
    PARTIALLY_FULFILLED: 'partial',
    RESTOCKED: 'restocked',
    ON_HOLD: 'on_hold',
    IN_PROGRESS: 'in_progress',
    SCHEDULED: 'scheduled',
    OPEN: 'open',
    PENDING_FULFILLMENT: 'pending_fulfillment',
    REQUEST_DECLINED: 'request_declined',
    UNFULFILLED: null,
  },
  status: STATUS_ENUM,
  state: STATUS_ENUM,
};
const KNOWN_ACTION_NAMESPACES = new Set([
  'shopify',
  'admin',
  'shopify::admin',
  'shopify::flow',
  'shopify_admin',
  'flow',
  'shopify_flow',
  'slack',
  'google_sheets',
  'google-sheets',
  'resend',
  'internal',
  'http',
]);
const SENSITIVE_QUERY_KEY_RE = /^(api[_-]?key|apikey|key|token|access[_-]?token|secret|client[_-]?secret|password|passwd|auth|authorization|signature|sig|credential|bearer)$/i;
const MONEY_FIELDS = new Set([
  'total_price',
  'current_total_price',
  'subtotal_price',
  'current_subtotal_price',
  'total_tax',
  'total_discounts',
  'total_shipping_price',
  'price',
  'total_spent',
]);
const PARSE_CODE = [
  'export default function run(input) {',
  '  const parse = raw => (typeof raw === \'number\' && Number.isFinite(raw) ? raw : typeof raw === \'string\' && /^-?\\d+(?:\\.\\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : null);',
  '  const split = raw => (Array.isArray(raw) ? raw : typeof raw === \'string\' ? raw.split(\',\') : []).map(tag => String(tag).trim().toLowerCase()).filter(Boolean);',
  '  const values = {};',
  '  const lists = {};',
  '  for (const key of Object.keys(input)) {',
  '    if (key.startsWith(\'t\')) lists[key] = split(input[key]);',
  '    else {',
  '      const n = parse(input[key]);',
  '      values[key] = n;',
  '      values[`ok_${key}`] = n !== null;',
  '    }',
  '  }',
  '  return { values, lists };',
  '}',
].join('\n');
const GID_RESOURCE_TYPES: Readonly<Record<string, string>> = {
  order: 'Order',
  orders: 'Order',
  customer: 'Customer',
  customers: 'Customer',
  product: 'Product',
  products: 'Product',
  variant: 'ProductVariant',
  variants: 'ProductVariant',
  product_variant: 'ProductVariant',
  draft_order: 'DraftOrder',
  draft_orders: 'DraftOrder',
  fulfillment: 'Fulfillment',
  fulfillments: 'Fulfillment',
  fulfillment_order: 'FulfillmentOrder',
  fulfillment_orders: 'FulfillmentOrder',
  inventory_item: 'InventoryItem',
  inventory_items: 'InventoryItem',
  collection: 'Collection',
  collections: 'Collection',
  location: 'Location',
  locations: 'Location',
  refund: 'Refund',
  refunds: 'Refund',
};

const LOOP_ITEM_GID_TYPES: Readonly<Record<string, string>> = {
  ...GID_RESOURCE_TYPES,
  line_items: 'LineItem',
  transactions: 'OrderTransaction',
  discount_applications: 'DiscountApplication',
};

function expectedGidType(segments: readonly string[], topic: string | null): string | null {
  const last = segments[segments.length - 1] ?? '';
  if (last === 'id') {
    const parent = segments[segments.length - 2] ?? '';
    if (parent === 'payload') return own(GID_RESOURCE_TYPES, (topic ?? '').split('/')[0] ?? '') ?? null;
    return own(GID_RESOURCE_TYPES, parent) ?? null;
  }
  if (last.endsWith('_id')) return own(GID_RESOURCE_TYPES, last.slice(0, -3)) ?? null;
  return null;
}

const MUTABLE_PAYLOAD_FIELDS = new Set([
  'fulfillment_status', 'financial_status', 'cancelled_at', 'closed_at', 'cancel_reason', 'tags', 'inventory_quantity', 'available', 'status', 'note',
  'note_attributes', 'total_price', 'subtotal_price', 'total_tax', 'total_discounts', 'total_outstanding', 'current_total_price', 'current_subtotal_price',
  'current_total_tax', 'current_total_discounts', 'line_items', 'fulfillments', 'refunds', 'shipping_lines', 'shipping_address', 'billing_address',
  'email', 'phone', 'updated_at', 'discount_codes', 'payment_gateway_names', 'confirmed', 'variants', 'inventory_policy', 'price', 'compare_at_price',
  'orders_count', 'total_spent', 'state', 'verified_email', 'accepts_marketing', 'tax_exempt', 'published_at', 'title', 'vendor', 'product_type',
]);

const IMMUTABLE_PAYLOAD_PATHS: ReadonlySet<string> = new Set([
  'id', 'admin_graphql_api_id', 'order_id', 'customer_id', 'product_id', 'variant_id', 'inventory_item_id', 'name', 'order_number', 'created_at', 'currency', 'presentment_currency', 'event_id', 'shop_domain', 'store_id',
  'customer.id', 'customer.admin_graphql_api_id', 'customer.created_at', 'product.id', 'product.admin_graphql_api_id', 'variant.id', 'variant.admin_graphql_api_id',
  'fulfillment.id', 'fulfillment.admin_graphql_api_id', 'inventory_item.id', 'draft_order.id', 'draft_order.admin_graphql_api_id', 'fulfillment_order.id', 'fulfillment_order.admin_graphql_api_id',
]);

const IMMUTABLE_LOOP_PATHS: Readonly<Record<string, ReadonlySet<string>>> = {
  line_items: new Set(['id', 'variant_id', 'product_id', 'created_at', 'currency']),
  fulfillments: new Set(['id', 'order_id', 'created_at']),
  unknown: new Set(['id', 'created_at']),
};

function loopResourceKind(itemsPath: string): string {
  const last = itemsPath.split('.').pop() ?? '';
  return Object.prototype.hasOwnProperty.call(IMMUTABLE_LOOP_PATHS, last) && last !== 'unknown' ? last : 'unknown';
}

function isMutablePayloadPath(path: string, loopKind = 'unknown'): boolean {
  const segments = path.split('.');
  if (segments[0] === 'loop') {
    if (segments[1] !== 'item' || segments.length !== 3) return true;
    return !(own(IMMUTABLE_LOOP_PATHS, loopKind) ?? IMMUTABLE_LOOP_PATHS.unknown!).has(segments[2]!);
  }
  if (segments[0] !== 'trigger' || segments[1] !== 'payload') return false;
  if (segments.length < 3) return true;
  return !IMMUTABLE_PAYLOAD_PATHS.has(segments.slice(2).join('.'));
}

const MAX_ID_MEMBERSHIP_CHOICES = 1024;

function idForms(raw: unknown, expectedType: string | null): unknown[] {
  let text: unknown = raw;
  if (typeof raw === 'string') {
    const gid = /^gid:\/\/shopify\/([A-Za-z]+)\/(\d+)$/.exec(raw.trim());
    if (gid !== null && expectedType !== null && gid[1] !== expectedType) return [raw.trim()];
    text = gid?.[2] ?? raw.trim();
  }
  if (typeof text === 'number' && Number.isSafeInteger(text)) return [text, String(text)];
  if (typeof text === 'string' && /^(?:0|[1-9]\d*)$/.test(text) && Number.isSafeInteger(Number(text))) return [Number(text), text];
  return [raw];
}
const CONDITION_CHILD_KEYS = ['conditions', 'rules', 'children', 'groups', 'items', 'conditionGroups', 'operands', 'criteria'] as const;
const RESERVED_EXPRESSION_KEYS = ['$expr', '$secretRef'];
const COMBINATORS: Readonly<Record<string, 'and' | 'or' | 'not'>> = { AND: 'and', ALL: 'and', OR: 'or', ANY: 'or', NOT: 'not' };
function freshSentinelPrefix(...sources: string[]): string {
  let prefix = 'zzflowvar';
  while (sources.some(source => source.includes(prefix))) prefix = `${prefix}q`;
  return prefix;
}

function replaceItems<T>(target: T[], source: readonly T[]): void {
  target.length = 0;
  for (const item of source) target.push(item);
}

const NO_WAIT_EFFECT: { readonly d: number; readonly a: number } = { d: 0, a: 0 };

function applyWaitEffect(elapsed: number, effect: { readonly d: number; readonly a: number }): number {
  return Math.max(elapsed + effect.d, effect.a);
}

function repeatWaitEffect(effect: { readonly d: number; readonly a: number }, times: number): { readonly d: number; readonly a: number } {
  return times <= 0 ? NO_WAIT_EFFECT : { d: effect.d * times, a: effect.d === 0 ? effect.a : effect.a + effect.d * (times - 1) };
}

const MAX_WAIT_SEARCH_STATES = 20_000;

function maxFeasibleElapsed(
  base: number,
  waiters: ReadonlyArray<{ readonly id: string; readonly effect: { readonly d: number; readonly a: number } }>,
  portsOf: (id: string) => ReadonlyMap<string, string> | undefined,
  seed: ReadonlyMap<string, string>,
): number {
  const active = waiters.filter(waiter => waiter.effect.d !== 0 || waiter.effect.a !== 0);
  let budget = MAX_WAIT_SEARCH_STATES;
  const search = (index: number, elapsed: number, assignment: ReadonlyMap<string, string>): number => {
    let current = elapsed;
    for (let position = index; position < active.length; position++) {
      const waiter = active[position]!;
      const fresh: Array<[string, string]> = [];
      let compatible = true;
      for (const [condition, port] of portsOf(waiter.id) ?? []) {
        const held = assignment.get(condition);
        if (held === undefined) fresh.push([condition, port]);
        else if (held !== port) {
          compatible = false;
          break;
        }
      }
      if (!compatible) continue;
      if (fresh.length === 0 || budget <= 0) {
        current = applyWaitEffect(current, waiter.effect);
        continue;
      }
      budget -= 1;
      const extended = new Map(assignment);
      for (const [condition, port] of fresh) extended.set(condition, port);
      const skipped = search(position + 1, current, assignment);
      const included = search(position + 1, applyWaitEffect(current, waiter.effect), extended);
      return Math.max(skipped, included);
    }
    return current;
  };
  return search(0, base, seed);
}
const KNOWN_TOPICS = new Set([
  'orders/create',
  'orders/paid',
  'orders/fulfilled',
  'orders/cancelled',
  'orders/updated',
  'orders/edited',
  'orders/partially_fulfilled',
  'orders/delete',
  'customers/create',
  'customers/update',
  'customers/delete',
  'products/delete',
  'draft_orders/delete',
  'inventory_levels/disconnect',
  'inventory_levels/update',
  'inventory_levels/connect',
  'products/create',
  'products/update',
  'draft_orders/create',
  'draft_orders/update',
  'fulfillments/create',
  'fulfillments/update',
  'refunds/create',
]);

export interface ShopifyToolDescriptorPin {
  readonly name: string;
  readonly schemaHash: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly readOnly?: boolean;
  readonly idempotent?: boolean;
  readonly nonIdempotent?: boolean;
  readonly sideEffects?: 'none' | 'idempotent' | 'non_idempotent';
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly destructiveHint?: boolean;
  };
}

export type ShopifyMigrationStatus = 'complete' | 'partial' | 'blocked';

export type ShopifyMigrationAssessmentStatus = 'ready' | 'needs_review' | 'blocked';

export type ShopifyMigrationStepDiffStatus = 'translated' | 'manual_review' | 'placeholder' | 'skipped';

export interface ShopifyMigrationStepDiff {
  readonly sourceStepId: string;
  readonly sourceTitle: string;
  readonly sourceNodeType: string;
  readonly targetNodeId?: string;
  readonly targetNodeType?: string;
  readonly status: ShopifyMigrationStepDiffStatus;
  readonly reason?: string;
  readonly suggestedConnectTool?: string;
}

export interface ShopifyMigrationAssessment {
  readonly status: ShopifyMigrationAssessmentStatus;
  readonly totalSteps: number;
  readonly translatedSteps: number;
  readonly unresolvedPlaceholderCount: number;
  readonly manualReviewCount: number;
  readonly accountsRequired: readonly string[];
  readonly activationBlocked: boolean;
  readonly stepDiffs: readonly ShopifyMigrationStepDiff[];
}

const makeDefaultDescriptor = (
  name: string,
  mode: 'readOnly' | 'idempotent' | 'nonIdempotent',
  inputSchema: Record<string, unknown> = { type: 'object', additionalProperties: true },
): ShopifyToolDescriptorPin => {
  const flags =
    mode === 'readOnly'
      ? { readOnly: true as const, idempotent: true as const }
      : mode === 'idempotent'
        ? { idempotent: true as const }
        : { nonIdempotent: true as const };
  const schemaHash = `sha256:${sha256Hex(JSON.stringify({ name, ...flags, inputSchema }))}`;
  return { name, schemaHash, inputSchema, ...flags };
};

export const DEFAULT_COMMERCE_TOOL_DESCRIPTORS: readonly ShopifyToolDescriptorPin[] = [
  makeDefaultDescriptor('shopify_add_order_tag', 'idempotent'),
  makeDefaultDescriptor('shopify_remove_order_tags', 'idempotent'),
  makeDefaultDescriptor('shopify_add_customer_tags', 'idempotent'),
  makeDefaultDescriptor('shopify_remove_customer_tags', 'idempotent'),
  makeDefaultDescriptor('shopify_add_product_tags', 'idempotent'),
  makeDefaultDescriptor('shopify_remove_product_tags', 'idempotent'),
  makeDefaultDescriptor('shopify_update_order_note', 'idempotent'),
  makeDefaultDescriptor('shopify_hold_fulfillment_order', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_release_fulfillment_order_hold', 'idempotent'),
  makeDefaultDescriptor('shopify_cancel_order', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_create_draft_order', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_send_order_invoice', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_set_metafield', 'idempotent'),
  makeDefaultDescriptor('shopify_archive_order', 'idempotent'),
  makeDefaultDescriptor('shopify_capture_payment', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_add_order_line_item', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_publish_product', 'idempotent'),
  makeDefaultDescriptor('shopify_hide_product', 'idempotent'),
  makeDefaultDescriptor('shopify_graphql_request', 'nonIdempotent'),
  makeDefaultDescriptor('shopify_get_order', 'readOnly'),
  makeDefaultDescriptor('shopify_get_customer', 'readOnly'),
  makeDefaultDescriptor('shopify_get_product', 'readOnly'),
  makeDefaultDescriptor('shopify_get_draft_order', 'readOnly'),
  makeDefaultDescriptor('shopify_get_fulfillment_order', 'readOnly'),
  makeDefaultDescriptor('shopify_get_order_data', 'readOnly'),
  makeDefaultDescriptor('shopify_get_customer_data', 'readOnly'),
  makeDefaultDescriptor('shopify_get_product_data', 'readOnly'),
  makeDefaultDescriptor('shopify_get_inventory_data', 'readOnly'),
  makeDefaultDescriptor('slack_post_message', 'idempotent'),
  makeDefaultDescriptor('resend_send_email', 'nonIdempotent'),
  makeDefaultDescriptor('google_sheets_append_row', 'nonIdempotent'),
];

const REFRESH_ENTITY_BY_FAMILY: Readonly<Record<string, { readonly tool: string; readonly idArg: string }>> = {
  order: { tool: 'shopify_get_order', idArg: 'order_id' },
  customer: { tool: 'shopify_get_customer', idArg: 'customer_id' },
  product: { tool: 'shopify_get_product', idArg: 'product_id' },
  draftOrder: { tool: 'shopify_get_draft_order', idArg: 'draft_order_id' },
  fulfillmentOrder: { tool: 'shopify_get_fulfillment_order', idArg: 'fulfillment_order_id' },
};

export const SHOPIFY_REFRESHED_RESOURCE_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  shopify_get_order: new Set([
    'order_id',
    'order_number',
    'total_cents',
    'total_price',
    'currency',
    'fulfillment_status',
    'display_fulfillment_status',
    'financial_status',
    'tags',
    'note',
    'email',
    'customer_id',
    'fulfillment_orders',
  ]),
  shopify_get_customer: new Set([
    'customer_id',
    'email',
    'first_name',
    'last_name',
    'state',
    'tags',
    'orders_count',
    'total_spent',
    'currency',
    'email_marketing_consent',
  ]),
};

export interface ShopifyFlowImportOptions {
  readonly slug?: string;
  readonly title?: string;
  readonly connectProfileSlug?: string;
  readonly timezone?: string;
  readonly now?: string | number;
  readonly toolDescriptors?:
    | ReadonlyMap<string, ShopifyToolDescriptorPin>
    | Readonly<Record<string, ShopifyToolDescriptorPin>>
    | ReadonlyArray<ShopifyToolDescriptorPin>;
  readonly useDefaultCommerceDescriptors?: boolean;
  readonly autoRefreshAfterWait?: boolean;
}

export interface ShopifyFlowImportWarning {
  readonly stepId?: string;
  readonly nodeId?: string;
  readonly code: string;
  readonly message: string;
  readonly suggestedConnectTool?: string;
}

export interface ShopifyFlowImportReport {
  readonly sourceName: string;
  readonly totalSourceNodes: number;
  readonly mappedNodes: number;
  readonly fallbackNodes: number;
  readonly translatedExpressions: number;
  readonly strippedCredentials: number;
  readonly droppedCycles: number;
  readonly warnings: readonly ShopifyFlowImportWarning[];
  readonly validation: FlowValidationResult;
  readonly migrationStatus: ShopifyMigrationStatus;
  readonly unresolvedPlaceholderIds: readonly string[];
  readonly manualReviewNodeIds: readonly string[];
  readonly migrationAssessment: ShopifyMigrationAssessment;
}

export interface ShopifyFlowImportResult {
  readonly ok: boolean;
  readonly definition: RecordValue;
  readonly report: ShopifyFlowImportReport;
  readonly liquidTranslations: readonly LiquidTranslation[];
}

type StepKind = 'TRIGGER' | 'CONDITION' | 'ACTION' | 'FOR_EACH' | 'WAIT' | 'UNKNOWN';
type SideEffects = 'none' | 'idempotent' | 'non_idempotent';

interface StepRec {
  readonly sourceId: string;
  readonly nodeId: string;
  readonly kind: StepKind;
  readonly raw: RecordValue;
  readonly scope: string | null;
  readonly chainable: boolean;
  readonly title: string;
}

interface RawEdge {
  readonly from: string;
  readonly to: string;
  readonly port: string | null;
  readonly explicit: boolean;
  readonly branch?: boolean;
  readonly sibling?: boolean;
  readonly invalidLabel?: string;
  readonly loopPort?: 'body' | 'done';
}

interface ConditionContext {
  left: number;
  readonly money: Map<string, string>;
  readonly parseId: () => string;
  readonly presenceId: (index: number) => string;
  readonly tags: Map<string, string>;
  readonly presence: Map<string, string>;
  readonly unsupportedCombinators: string[];
  readonly unsupportedGroupTypes: string[];
  readonly dynamicValues: string[];
  moneyInvalid: boolean;
  filterTooLarge: boolean;
  readonly guarded: WeakMap<object, { guards: RecordValue[]; core: RecordValue }>;
}

interface WaitEffect {
  readonly d: number;
  readonly a: number;
}

type WaitPlan =
  | { readonly kind: 'conflict'; readonly key: string }
  | { readonly kind: 'duplicate_key'; readonly key: string }
  | { readonly kind: 'mixed_modes' }
  | { readonly kind: 'timezone_invalid'; readonly zone: string }
  | { readonly kind: 'timezone_required' }
  | { readonly kind: 'until_unparseable' }
  | { readonly kind: 'duration_unparseable' }
  | { readonly kind: 'duration_too_long'; readonly seconds: number }
  | { readonly kind: 'templated'; readonly raw: string }
  | { readonly kind: 'absolute'; readonly iso: string }
  | { readonly kind: 'duration'; readonly seconds: number };

interface EmittedStep {
  readonly entry: string;
  readonly exit: string;
  readonly nodes: RecordValue[];
  readonly edges: Array<{ from: string; port: string; to: string }>;
  readonly exitPort: string;
  readonly placeholder?: boolean;
  readonly severed?: boolean;
}

interface StepLiquid {
  readonly nodeId: string;
  readonly title: string;
  readonly translations: Map<string, LiquidTranslation>;
  readonly helpers: Map<string, RecordValue>;
}

interface ActionSpec {
  readonly tool: string;
  readonly nodeType?: 'connect_tool' | 'query';
  readonly sideEffects: SideEffects;
  readonly governed?: boolean;
  readonly resource: 'order' | 'customer' | 'product' | 'fulfillment_order' | 'none';
  readonly build: (reader: ActionReader, resourceId: unknown) => RecordValue;
  readonly suggestedArgs?: boolean;
  readonly perTag?: { readonly idKey: string };
  readonly aliases?: ReadonlyArray<readonly string[]>;
}

interface ActionReader {
  readonly get: (...names: string[]) => unknown;
  readonly text: (label: string, ...names: string[]) => unknown;
  readonly required: (label: string, ...names: string[]) => unknown;
  readonly tags: (...names: string[]) => unknown;
  readonly optionalTags: (...names: string[]) => unknown;
  readonly literal: (label: string, ...names: string[]) => unknown;
  readonly cells: (label: string, ...names: string[]) => unknown[];
  readonly structured: (label: string, ...names: string[]) => unknown;
}

const HOLD_REASONS = new Set(['AWAITING_PAYMENT', 'AWAITING_RETURN_ITEMS', 'HIGH_RISK_OF_FRAUD', 'INCORRECT_ADDRESS', 'INVENTORY_OUT_OF_STOCK', 'OTHER', 'UNKNOWN_DELIVERY_DATE']);
const CANCEL_REASONS = new Set(['CUSTOMER', 'DECLINED', 'FRAUD', 'INVENTORY', 'OTHER', 'STAFF']);

function splitTagList(value: string): string[] {
  return value.match(/(?:\{\{[^{}]*\}\}|[^,])+/g) ?? [];
}

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toSafeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 62);
  if (/^[a-z][a-z0-9-]{1,62}$/.test(cleaned)) return cleaned;
  const prefixed = `flow-${cleaned || 'imported'}`.slice(0, 62).replace(/-+$/, '');
  return /^[a-z][a-z0-9-]{1,62}$/.test(prefixed) ? prefixed : 'imported-shopify-flow';
}

function toSafeNodeId(name: string, used: Set<string>): string {
  let base = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z_]+/, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 50);
  if (!base || FORBIDDEN_KEYS.has(base)) base = 'step';
  if (!/^[a-z_]/.test(base)) base = `step_${base}`;
  let candidate = base;
  let counter = 2;
  while (used.has(candidate) || FORBIDDEN_KEYS.has(candidate)) {
    candidate = `${base}_${counter}`;
    counter += 1;
  }
  used.add(candidate);
  return candidate;
}

function assertSafeTree(value: unknown, depth: number): void {
  if (depth > MAX_TREE_DEPTH) throw new Error('Shopify Flow document exceeds the maximum nesting depth.');
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertSafeTree(item, depth + 1);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`Shopify Flow document contains forbidden key "${key}".`);
    assertSafeTree((value as RecordValue)[key], depth + 1);
  }
}

const MAX_CHECKSUM_PREFIX_BYTES = 1024;
const BINARY_DIGEST_LENGTHS: readonly number[] = [16, 20, 32, 48, 64];
const HEX_DIGEST_LENGTHS: readonly number[] = [32, 40, 64, 96, 128];
const BASE64_DIGEST_LENGTHS: readonly number[] = [22, 24, 27, 28, 43, 44, 64, 86, 88];
const CHECKSUM_LABEL_RE = /^(?:[A-Za-z][A-Za-z0-9_-]{0,15}\s?[:=]\s?)?/;
const HEX_BODY_RE = /^[0-9A-Fa-f]+$/;
const BASE64_BODY_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const METADATA_MARKER_RE = /^\{\s*"__metadata"/;

function isChecksumToken(token: string): boolean {
  const body = token.replace(CHECKSUM_LABEL_RE, '').replace(/\s*:$/, '');
  if (HEX_BODY_RE.test(body)) return HEX_DIGEST_LENGTHS.includes(body.length);
  return BASE64_BODY_RE.test(body) && BASE64_DIGEST_LENGTHS.includes(body.length);
}

function isBinaryDigestPrefix(prefix: string, rest: string): boolean {
  if (!BINARY_DIGEST_LENGTHS.includes(prefix.length)) return false;
  if (!METADATA_MARKER_RE.test(rest)) return false;
  let unusual = false;
  for (let i = 0; i < prefix.length; i += 1) {
    const code = prefix.charCodeAt(i);
    if (code > 0xff) return false;
    if (code < 0x20 || code > 0x7e) unusual = true;
  }
  return unusual;
}

function leadingChecksumPrefix(text: string): string | null {
  const brace = text.indexOf('{');
  if (brace <= 0) return null;
  const prefix = text.slice(0, brace);
  if (new TextEncoder().encode(prefix).length > MAX_CHECKSUM_PREFIX_BYTES) return null;
  const tokens = prefix.replace(/^\ufeff/, '').split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (tokens.length > 4) return null;
  return tokens.length > 0 && tokens.every(isChecksumToken) ? prefix : null;
}

function rejectSecretPrefix(prefix: string): void {
  if (scanRawSecrets(prefix).length > 0) {
    throw new Error('Shopify Flow document is not valid JSON: the leading prefix contains a raw secret.');
  }
}

const MAX_SAFE_INTEGER_DIGITS = String(Number.MAX_SAFE_INTEGER);

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isUnsafeIntegerDigits(digits: string): boolean {
  if (digits.length !== MAX_SAFE_INTEGER_DIGITS.length) {
    return digits.length > MAX_SAFE_INTEGER_DIGITS.length;
  }
  return digits > MAX_SAFE_INTEGER_DIGITS;
}

function quoteUnsafeJsonIntegers(text: string): string | null {
  const len = text.length;
  let i = 0;
  let lastCopy = 0;
  let chunks: string[] | null = null;

  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      i += 1;
      while (i < len) {
        const sc = text.charCodeAt(i);
        if (sc === 0x5c) {
          i += 2;
          continue;
        }
        if (sc === 0x22) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (code === 0x2d || isAsciiDigit(code)) {
      const start = i;
      if (code === 0x2d) i += 1;
      if (i >= len || !isAsciiDigit(text.charCodeAt(i))) {
        continue;
      }

      const intStart = i;
      if (text.charCodeAt(i) === 0x30) {
        i += 1;
        if (i < len && isAsciiDigit(text.charCodeAt(i))) {
          while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
          continue;
        }
      } else {
        while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      }
      const intEnd = i;

      let hasFracOrExp = false;
      if (i < len && text.charCodeAt(i) === 0x2e) {
        hasFracOrExp = true;
        i += 1;
        while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      }
      if (i < len && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
        hasFracOrExp = true;
        i += 1;
        if (i < len && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) {
          i += 1;
        }
        while (i < len && isAsciiDigit(text.charCodeAt(i))) i += 1;
      }

      if (!hasFracOrExp) {
        const digitCount = intEnd - intStart;
        if (
          digitCount > MAX_SAFE_INTEGER_DIGITS.length ||
          (digitCount === MAX_SAFE_INTEGER_DIGITS.length &&
            isUnsafeIntegerDigits(text.slice(intStart, intEnd)))
        ) {
          if (chunks === null) chunks = [];
          chunks.push(text.slice(lastCopy, start), '"', text.slice(start, intEnd), '"');
          lastCopy = intEnd;
        }
      }
      continue;
    }

    i += 1;
  }

  if (chunks === null) return null;
  chunks.push(text.slice(lastCopy));
  return chunks.join('');
}

export function parseShopifyFlowJsonPreservingUnsafeIds(text: string): unknown {
  const rewritten = quoteUnsafeJsonIntegers(text);
  if (rewritten === null) {
    return JSON.parse(text);
  }
  JSON.parse(text);
  return JSON.parse(rewritten);
}

function parseAfterPrefix(rest: string): unknown {
  try {
    return parseShopifyFlowJsonPreservingUnsafeIds(rest);
  } catch {
    throw new Error('Shopify Flow document is not valid JSON.');
  }
}

function parseTextBody(text: string): unknown {
  try {
    return parseShopifyFlowJsonPreservingUnsafeIds(text);
  } catch {
    let brace = text.indexOf('{');
    while (brace > 0) {
      const prefix = text.slice(0, brace);
      if (prefix.length > MAX_CHECKSUM_PREFIX_BYTES) break;
      if (isBinaryDigestPrefix(prefix, text.slice(brace, brace + 64))) {
        rejectSecretPrefix(prefix);
        return parseAfterPrefix(text.slice(brace));
      }
      brace = text.indexOf('{', brace + 1);
    }
    const lead = text.indexOf('{');
    if (lead > 0 && lead <= MAX_CHECKSUM_PREFIX_BYTES) rejectSecretPrefix(text.slice(0, lead));
    const prefix = leadingChecksumPrefix(text);
    if (prefix === null) throw new Error('Shopify Flow document is not valid JSON.');
    return parseAfterPrefix(text.slice(prefix.length));
  }
}

function latin1(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

function parseBytesBody(bytes: Uint8Array): unknown {
  for (const length of BINARY_DIGEST_LENGTHS) {
    if (bytes.length <= length || bytes[length] !== 0x7b) continue;
    const prefix = latin1(bytes.subarray(0, length));
    const rest = latin1(bytes.subarray(length, length + 64));
    if (!isBinaryDigestPrefix(prefix, rest)) continue;
    rejectSecretPrefix(prefix);
    return parseAfterPrefix(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(length)));
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('Shopify Flow document is not valid JSON.');
  }
  return parseTextBody(text);
}

function parseInput(input: unknown): unknown {
  const encoder = new TextEncoder();
  let parsed: unknown = input;
  if (typeof input === 'string') {
    if (encoder.encode(input).length > MAX_INPUT_BYTES) {
      throw new Error('Shopify Flow document exceeds the 2 MiB size limit.');
    }
    parsed = parseTextBody(input);
  } else if (input instanceof Uint8Array) {
    if (input.length > MAX_INPUT_BYTES) {
      throw new Error('Shopify Flow document exceeds the 2 MiB size limit.');
    }
    parsed = parseBytesBody(input);
  } else {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(input);
    } catch {
      throw new Error('Shopify Flow document is not serializable JSON.');
    }
    if (serialized === undefined || encoder.encode(serialized).length > MAX_INPUT_BYTES) {
      throw new Error('Shopify Flow document is empty or exceeds the 2 MiB size limit.');
    }
  }
  assertSafeTree(parsed, 0);
  return parsed;
}

function unwrapEnvelope(root: unknown): RecordValue {
  if (!isRecord(root)) throw new Error('Expected a Shopify Flow JSON object.');
  for (const key of ['workflow', 'flow', 'root']) {
    const inner = root[key];
    if (isRecord(inner)) {
      const merged = { ...root, ...inner };
      if (key !== 'root' && isRecord(merged.root)) return { ...merged, ...merged.root };
      return merged;
    }
  }
  return root;
}

function firstArray(source: RecordValue, ...keys: string[]): unknown[] | null {
  for (const key of keys) {
    const value = source[key];
    if (Array.isArray(value)) return value;
  }
  return null;
}

function normalizeKind(raw: RecordValue): StepKind {
  const label = [raw.type, raw.kind, raw.stepType, raw.nodeType, raw.task_type, raw.taskType].find(
    (v): v is string => typeof v === 'string',
  );
  const key = (label ?? '').toUpperCase().replace(/[^A-Z]+/g, '_');
  if (key === 'TRIGGER' || key === 'EVENT') return 'TRIGGER';
  if (key === 'CONDITION' || key === 'IF' || key === 'BRANCH') return 'CONDITION';
  if (key === 'FOR_EACH' || key === 'FOREACH' || key === 'LOOP') return 'FOR_EACH';
  if (key === 'WAIT' || key === 'DELAY') return 'WAIT';
  const taskIdRaw = [raw.task_id, raw.taskId, raw.action, raw.actionId].find((v): v is string => typeof v === 'string');
  if (taskIdRaw !== undefined) {
    const ns = splitActionNamespace(taskIdRaw);
    const tail = normalizeActionKey(taskIdRaw);
    const flowNs = ns.length === 0 || ns.every(seg => ['shopify', 'flow', 'admin', 'shopify_flow'].includes(seg));
    if (flowNs) {
      if (tail === 'wait' || tail === 'wait_step' || tail === 'delay') return 'WAIT';
      if (tail === 'for_each' || tail === 'foreach' || tail === 'loop') return 'FOR_EACH';
      if (tail === 'condition') return 'CONDITION';
    }
  }
  if (key === 'ACTION') return 'ACTION';
  return 'UNKNOWN';
}

function successorIds(raw: RecordValue, isTrigger = false): string[] {
  const explicit = raw.next ?? raw.nextStepId ?? raw.nextStep ?? raw.nextSteps ?? raw.targetStepId;
  return idList(isTrigger ? (explicit ?? raw.to ?? raw.target) : explicit);
}

function normalizePortLabel(raw: unknown): string | null {
  if (raw === true) return 'true';
  if (raw === false) return 'false';
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (['true', 'yes', 'then', 'if', 'match', 'matched', 'pass'].includes(key)) return 'true';
  if (['false', 'no', 'else', 'otherwise', 'nomatch', 'no_match', 'fail'].includes(key)) return 'false';
  return null;
}

function idList(value: unknown): string[] {
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  if (isRecord(value) && (typeof value.id === 'string' || typeof value.id === 'number')) return [String(value.id)];
  if (Array.isArray(value)) return value.flatMap(item => idList(item));
  return [];
}

export type ShopifyTriggerFidelity = 'exact' | 'derived';

export interface ShopifyTriggerMapping {
  readonly triggerType: 'webhook' | 'schedule';
  readonly topic?: string;
  readonly fidelity: ShopifyTriggerFidelity;
  readonly approximationReason?: string;
}

export const SHOPIFY_TRIGGER_MAPPINGS: Readonly<Record<string, ShopifyTriggerMapping>> = {
  // Exact 1:1 Shopify webhook & schedule triggers
  order_created: { triggerType: 'webhook', topic: 'orders/create', fidelity: 'exact' },
  order_paid: { triggerType: 'webhook', topic: 'orders/paid', fidelity: 'exact' },
  order_cancelled: { triggerType: 'webhook', topic: 'orders/cancelled', fidelity: 'exact' },
  order_canceled: { triggerType: 'webhook', topic: 'orders/cancelled', fidelity: 'exact' },
  order_fulfilled: { triggerType: 'webhook', topic: 'orders/fulfilled', fidelity: 'exact' },
  order_updated: { triggerType: 'webhook', topic: 'orders/updated', fidelity: 'exact' },
  order_edited: { triggerType: 'webhook', topic: 'orders/edited', fidelity: 'exact' },
  order_partially_fulfilled: { triggerType: 'webhook', topic: 'orders/partially_fulfilled', fidelity: 'exact' },
  order_deleted: { triggerType: 'webhook', topic: 'orders/delete', fidelity: 'exact' },
  customer_created: { triggerType: 'webhook', topic: 'customers/create', fidelity: 'exact' },
  customer_updated: { triggerType: 'webhook', topic: 'customers/update', fidelity: 'exact' },
  customer_deleted: { triggerType: 'webhook', topic: 'customers/delete', fidelity: 'exact' },
  product_created: { triggerType: 'webhook', topic: 'products/create', fidelity: 'exact' },
  product_updated: { triggerType: 'webhook', topic: 'products/update', fidelity: 'exact' },
  product_deleted: { triggerType: 'webhook', topic: 'products/delete', fidelity: 'exact' },
  inventory_quantity_changed: { triggerType: 'webhook', topic: 'inventory_levels/update', fidelity: 'exact' },
  product_variant_inventory_quantity_changed: { triggerType: 'webhook', topic: 'inventory_levels/update', fidelity: 'exact' },
  inventory_level_updated: { triggerType: 'webhook', topic: 'inventory_levels/update', fidelity: 'exact' },
  inventory_level_connected: { triggerType: 'webhook', topic: 'inventory_levels/connect', fidelity: 'exact' },
  inventory_level_disconnected: { triggerType: 'webhook', topic: 'inventory_levels/disconnect', fidelity: 'exact' },
  refund_created: { triggerType: 'webhook', topic: 'refunds/create', fidelity: 'exact' },
  fulfillment_created: { triggerType: 'webhook', topic: 'fulfillments/create', fidelity: 'exact' },
  fulfillment_updated: { triggerType: 'webhook', topic: 'fulfillments/update', fidelity: 'exact' },
  draft_order_created: { triggerType: 'webhook', topic: 'draft_orders/create', fidelity: 'exact' },
  draft_order_updated: { triggerType: 'webhook', topic: 'draft_orders/update', fidelity: 'exact' },
  draft_order_deleted: { triggerType: 'webhook', topic: 'draft_orders/delete', fidelity: 'exact' },
  scheduled_time: { triggerType: 'schedule', fidelity: 'exact' },
  // Derived / approximate webhook substitutions — Shopify fires the mapped webhook on unrelated events (or misses events)
  order_risk_analyzed: {
    triggerType: 'webhook',
    topic: 'orders/updated',
    fidelity: 'derived',
    approximationReason:
      'Shopify Flow "order_risk_analyzed" fires only when Shopify fraud risk analysis completes, whereas webhook "orders/updated" fires on every order mutation (tag edits, notes, refunds, fulfillments). Add a guard condition verifying order risk state and preventing repeat runs before activating.',
  },
  order_ready_to_fulfill: {
    triggerType: 'webhook',
    topic: 'orders/updated',
    fidelity: 'derived',
    approximationReason:
      'Shopify Flow "order_ready_to_fulfill" fires only when a fulfillment order becomes ready to fulfill, whereas webhook "orders/updated" fires on every order update regardless of fulfillment readiness. Add a guard condition checking fulfillment readiness/status and guarding against duplicate runs before activating.',
  },
  order_transaction_created: {
    triggerType: 'webhook',
    topic: 'orders/paid',
    fidelity: 'derived',
    approximationReason:
      'Shopify Flow "order_transaction_created" fires on every order transaction (authorizations, captures, voids, refunds, and failed attempts), whereas webhook "orders/paid" fires only when an order becomes paid and misses non-paid, failed, or refund transactions. Review the trigger and add an explicit transaction/financial-status guard condition before activating.',
  },
  product_status_updated: {
    triggerType: 'webhook',
    topic: 'products/update',
    fidelity: 'derived',
    approximationReason:
      'Shopify Flow "product_status_updated" fires only when product status changes, whereas webhook "products/update" fires on any product edit (title, tags, variants, images, metafields). Add a guard condition checking trigger.payload.status before activating.',
  },
  fulfillment_event_created: {
    triggerType: 'webhook',
    topic: 'fulfillments/update',
    fidelity: 'derived',
    approximationReason:
      'Shopify Flow "fulfillment_event_created" fires on shipment tracking events, whereas webhook "fulfillments/update" fires on any fulfillment update. Add a guard condition checking shipment status before activating.',
  },
  inventory_item_created: {
    triggerType: 'webhook',
    topic: 'inventory_levels/connect',
    fidelity: 'derived',
    approximationReason:
      'Shopify Flow "inventory_item_created" fires when a new inventory item is created, whereas webhook "inventory_levels/connect" fires whenever any inventory item (new or existing) is connected to a location. Add a guard condition before activating.',
  },
};

function stripShopifyPrefix(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^shopify(?:::(?:admin|flow))?[/:.\s_-]+/, '')
    .replace(/^(?:admin|flow)::+/, '');
}

type WebhookTriggerMapping = ShopifyTriggerMapping & { readonly triggerType: 'webhook'; readonly topic: string };

function canonicalTopicMapping(raw: string): WebhookTriggerMapping | null {
  const stripped = stripShopifyPrefix(raw);
  const directKey = stripped.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const special = own(SHOPIFY_TRIGGER_MAPPINGS, directKey);
  if (special !== undefined) {
    return special.triggerType === 'webhook' && typeof special.topic === 'string'
      ? (special as WebhookTriggerMapping)
      : null;
  }
  const tokens = stripped
    .replace(/partially[\s_.:-]*fulfilled/g, 'partiallyfulfilled')
    .split(/[/\s_.:-]+/)
    .filter(Boolean);
  if (tokens.length < 2) return null;
  const verbRaw = tokens[tokens.length - 1]!;
  const verbs: Record<string, string> = {
    created: 'create',
    create: 'create',
    updated: 'update',
    update: 'update',
    partiallyfulfilled: 'partially_fulfilled',
    disconnected: 'disconnect',
    disconnect: 'disconnect',
    paid: 'paid',
    fulfilled: 'fulfilled',
    cancelled: 'cancelled',
    canceled: 'cancelled',
    deleted: 'delete',
    delete: 'delete',
    edited: 'edited',
    connected: 'connect',
    connect: 'connect',
  };
  const verb = own(verbs, verbRaw);
  if (!verb) return null;
  const resourceTokens = tokens.slice(0, -1);
  const resourceBase = resourceTokens.join('_');
  const resource = resourceBase.endsWith('s') ? resourceBase : `${resourceBase}s`;
  if (resource === 'orders' && verb === 'update') return { triggerType: 'webhook', topic: 'orders/updated', fidelity: 'exact' };
  return { triggerType: 'webhook', topic: `${resource}/${verb}`, fidelity: 'exact' };
}

function canonicalTopic(raw: string): string | null {
  return canonicalTopicMapping(raw)?.topic ?? null;
}

function resourceFamily(topic: string | null): string | null {
  if (!topic) return null;
  const resource = topic.split('/')[0] ?? '';
  const families: Record<string, string> = {
    orders: 'order',
    customers: 'customer',
    products: 'product',
    draft_orders: 'draftOrder',
    fulfillments: 'fulfillment',
    refunds: 'refund',
    inventory_levels: 'inventoryLevel',
    fulfillment_orders: 'fulfillmentOrder',
  };
  return own(families, resource) ?? null;
}

function isScheduleLabel(raw: string): boolean {
  return ['scheduled', 'schedule', 'scheduled_time', 'scheduledtime', 'recurring', 'time', 'cron'].includes(
    stripShopifyPrefix(raw).replace(/[^a-z]+/g, '_'),
  );
}

function splitActionNamespace(raw: string): string[] {
  const segments = raw.toLowerCase().split(/::|[:/.]+/).map(part => part.trim()).filter(Boolean);
  return segments.slice(0, -1);
}

const MAX_CHOICE_VALUES = 64;

function choiceNode(op: 'in' | 'not_in', path: string, values: unknown[]): RecordValue {
  if (values.length <= MAX_CHOICE_VALUES) return { op, path, values };
  const groups = Math.ceil(values.length / MAX_CHOICE_VALUES);
  const size = Math.ceil(values.length / groups);
  const children: RecordValue[] = [];
  for (let index = 0; index < values.length; index += size) children.push({ op, path, values: values.slice(index, index + size) });
  return { op: op === 'in' ? 'or' : 'and', children };
}

function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function toRestPath(segments: readonly string[]): string[] | null {
  const out: string[] = [];
  let index = 0;
  while (index < segments.length) {
    let matched = false;
    for (const length of [3, 2]) {
      const mapped = own(REST_MULTI_SEGMENT_FIELDS, segments.slice(index, index + length).join('.'));
      if (mapped !== undefined) {
        out.push(...mapped.split('.'));
        index += length;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    const segment = segments[index]!;
    if (/[A-Z]/.test(segment)) {
      const mapped = own(REST_FIELDS, segment);
      if (mapped === undefined) return null;
      out.push(mapped);
    } else {
      out.push(segment);
    }
    index += 1;
  }
  return out;
}

function normalizeActionKey(raw: string): string {
  const segments = raw.toLowerCase().split(/[:/.]+/).filter(Boolean);
  return (segments[segments.length - 1] ?? '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function normalizeOperator(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z]+/g, '');
}

const DURATION_UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3_600,
  hr: 3_600,
  hrs: 3_600,
  hour: 3_600,
  hours: 3_600,
  d: 86_400,
  day: 86_400,
  days: 86_400,
  w: 604_800,
  week: 604_800,
  weeks: 604_800,
};

function durationUnitSeconds(unit: unknown): number | undefined {
  if (typeof unit !== 'string') return undefined;
  const key = unit.trim().toLowerCase();
  return Object.hasOwn(DURATION_UNIT_SECONDS, key) ? DURATION_UNIT_SECONDS[key] : undefined;
}

function sameDurationUnit(units: readonly unknown[]): boolean {
  const first = units[0];
  return units.every(unit => {
    const left = durationUnitSeconds(first);
    const right = durationUnitSeconds(unit);
    if (left !== undefined && right !== undefined) return left === right;
    return typeof first === 'string' && typeof unit === 'string' && first.trim().toLowerCase() === unit.trim().toLowerCase();
  });
}

function durationUnitsConflict(raw: unknown, outerUnit: unknown): boolean {
  const outerSupplied = outerUnit !== undefined && outerUnit !== null;
  if (isRecord(raw)) {
    const own = [raw.unit, raw.units].filter(unit => unit !== undefined && unit !== null);
    const declared = outerSupplied ? [outerUnit, ...own] : own;
    if (declared.length > 1 && !sameDurationUnit(declared)) return true;
    return durationUnitsConflict(raw.amount ?? raw.value ?? raw.duration, declared[0]);
  }
  if (typeof raw !== 'string' || !outerSupplied) return false;
  const text = raw.trim();
  if (/^P(?!$)/i.test(text)) return true;
  const spaced = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(text);
  return spaced !== null && !sameDurationUnit([spaced[2], outerUnit]);
}

function parseDurationSeconds(raw: unknown, unitRaw: unknown): number | null {
  const clamp = (seconds: number): number | null =>
    Number.isFinite(seconds) && seconds >= 1 ? Math.round(seconds) : null;
  if (typeof raw === 'number') {
    const mult = typeof unitRaw === 'string' ? durationUnitSeconds(unitRaw) : 1;
    return mult === undefined ? null : clamp(raw * mult);
  }
  if (isRecord(raw)) return parseDurationSeconds(raw.amount ?? raw.value ?? raw.duration, raw.unit ?? raw.units ?? unitRaw);
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const iso = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(text);
  if (iso && text.length > 1 && !text.endsWith('T')) {
    const [, w, d, h, m, s] = iso;
    return clamp(Number(w ?? 0) * 604_800 + Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(m ?? 0) * 60 + Number(s ?? 0));
  }
  const spaced = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(text);
  if (spaced) {
    const mult = durationUnitSeconds(spaced[2]);
    return mult === undefined ? null : clamp(Number(spaced[1]) * mult);
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const mult = typeof unitRaw === 'string' ? durationUnitSeconds(unitRaw) : 1;
    return mult === undefined ? null : clamp(Number(text) * mult);
  }
  return null;
}

const DRAFT_ORDER_UNSUPPORTED_FIELDS = [
  'billingAddress',
  'billing_address',
  'shippingLine',
  'shipping_line',
  'discountCode',
  'discount_code',
  'metafields',
  'taxLines',
  'tax_lines',
  'paymentTerms',
  'payment_terms',
  'purchasingEntity',
  'purchasing_entity',
  'products',
  'variants',
  'variantId',
  'variant_id',
  'variantIds',
  'variant_ids',
  'productId',
  'product_id',
  'quantity',
  'quantities',
  'phone',
  'currency',
  'currencyCode',
  'currency_code',
  'taxExempt',
  'tax_exempt',
  'sourceName',
  'source_name',
  'reserveInventoryUntil',
  'reserve_inventory_until',
  'presentmentCurrencyCode',
  'presentment_currency_code',
  'locale',
] as const;

const DRAFT_ORDER_LINE_ITEM_KEYS: Readonly<Record<string, string>> = {
  variantId: 'variant_id',
  originalUnitPrice: 'original_unit_price',
  price: 'original_unit_price',
  requiresShipping: 'requires_shipping',
  appliedDiscount: 'applied_discount',
  customAttributes: 'custom_attributes',
};

const DRAFT_ORDER_ADDRESS_KEYS: Readonly<Record<string, string>> = {
  firstName: 'first_name',
  lastName: 'last_name',
  provinceCode: 'province_code',
  countryCode: 'country_code',
};

function normalizeDraftOrderDiscount(raw: unknown): unknown {
  const source = Array.isArray(raw) && raw.length === 1 && isRecord(raw[0]) ? raw[0] : raw;
  if (!isRecord(source)) return source;
  const out: RecordValue = {};
  for (const [key, value] of Object.entries(source)) {
    const target = key === 'valueType' ? 'value_type' : key;
    if (!(target in out) || key === target) out[target] = value;
  }
  return out;
}

function normalizeDraftOrderCustomAttributes(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map(entry => {
    if (!isRecord(entry)) return entry;
    const out: RecordValue = {};
    if (entry.key !== undefined) out.key = typeof entry.key === 'number' || typeof entry.key === 'boolean' ? String(entry.key) : entry.key;
    if (entry.value !== undefined) {
      out.value = entry.value === null ? '' : typeof entry.value === 'number' || typeof entry.value === 'boolean' ? String(entry.value) : entry.value;
    }
    return out;
  });
}

function normalizeDraftOrderAddress(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: RecordValue = {};
  for (const [key, value] of Object.entries(raw)) {
    const target = own(DRAFT_ORDER_ADDRESS_KEYS, key) ?? key;
    if (!(target in out) || key === target) out[target] = value;
  }
  return out;
}

function normalizeDraftOrderLineItems(raw: unknown, stringifyIdFn: (v: unknown) => unknown): unknown {
  const list = isRecord(raw) ? [raw] : Array.isArray(raw) ? raw : null;
  if (!list) return raw;
  return list.map(entry => {
    if (!isRecord(entry)) return entry;
    const out: RecordValue = {};
    for (const [key, value] of Object.entries(entry)) {
      const target = own(DRAFT_ORDER_LINE_ITEM_KEYS, key) ?? key;
      let normalized: unknown = value;
      if (target === 'variant_id') {
        normalized = typeof value === 'number' ? String(value) : stringifyIdFn(value);
      } else if (target === 'applied_discount') {
        normalized = normalizeDraftOrderDiscount(value);
      } else if (target === 'custom_attributes') {
        normalized = normalizeDraftOrderCustomAttributes(value);
      }
      if (!(target in out) || key === target) out[target] = normalized;
    }
    return out;
  });
}

const PROP_CONTAINER_KEYS = [
  'properties',
  'params',
  'parameters',
  'args',
  'input',
  'inputs',
  'settings',
  'fields',
  'configuration',
  'config',
  'config_field_values',
  'configFieldValues',
] as const;

const CONFIG_FIELD_BOOL_KEYS = new Set([
  'restock',
  'restockItems',
  'notifyCustomer',
  'notify_customer',
  'notify',
  'sendNotification',
  'taxExempt',
  'tax_exempt',
  'reverse',
  'allowDuplicates',
  'allow_duplicates',
  'releaseAll',
  'release_all',
]);

function decodeConfigFieldValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length === 0) return value;
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      const parsed: unknown = parseShopifyFlowJsonPreservingUnsafeIds(trimmed);
      if (Array.isArray(parsed) || isRecord(parsed)) {
        assertSafeTree(parsed, 0);
        return parsed;
      }
    } catch (error) {
      if (error instanceof Error && (error.message.includes('forbidden key') || error.message.includes('maximum nesting depth'))) {
        throw error;
      }
    }
  }
  if (CONFIG_FIELD_BOOL_KEYS.has(key) && (trimmed === 'true' || trimmed === 'false')) {
    return trimmed === 'true';
  }
  return value;
}

function arrayParamEntryKey(entry: RecordValue): string | null {
  const key = entry.config_field_id ?? entry.configFieldId ?? entry.name ?? entry.key ?? entry.id;
  return typeof key === 'string' && !FORBIDDEN_KEYS.has(key) ? key : null;
}

function propContainerRecords(step: RecordValue): RecordValue[] {
  const out: RecordValue[] = [];
  for (const name of PROP_CONTAINER_KEYS) {
    const source = step[name];
    if (Array.isArray(source)) {
      const isConfigField = name === 'config_field_values' || name === 'configFieldValues';
      const record: RecordValue = {};
      for (const entry of source) {
        if (!isRecord(entry)) continue;
        const key = arrayParamEntryKey(entry);
        if (key !== null) record[key] = isConfigField ? decodeConfigFieldValue(key, entry.value) : entry.value;
      }
      out.push(record);
    } else if (isRecord(source)) {
      out.push(source);
    }
  }
  return out;
}

const PARAM_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ['orderId', 'order_id', 'order'],
  ['customerId', 'customer_id', 'customer'],
  ['productId', 'product_id', 'product'],
  ['variantId', 'variant_id'],
  ['draftOrderId', 'draft_order_id'],
  ['fulfillmentOrderId', 'fulfillment_order_id'],
  ['inventoryItemId', 'inventory_item_id'],
  ['notifyCustomer', 'notify_customer', 'notify', 'sendNotification'],
  ['restock', 'restockItems'],
  ['reason', 'cancelReason'],
  ['tags', 'tag'],
  ['method', 'httpMethod', 'verb'],
  ['url', 'endpoint', 'uri'],
  ['body', 'payload', 'requestBody'],
  ['headers', 'headerParameters'],
];

function paramAliasMap(groups: ReadonlyArray<readonly string[]>): ReadonlyMap<string, string> {
  return new Map(groups.flatMap(group => group.map(name => [name, group[0]!] as const)));
}

const PARAM_CANONICAL_KEY: ReadonlyMap<string, string> = paramAliasMap(PARAM_ALIAS_GROUPS);

function canonicalParamValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'string') return `s:${String(value).trim()}`;
  return JSON.stringify(value) ?? 'undefined';
}

function propContainerEntryRecords(step: RecordValue, containerKeys: ReadonlyArray<string> = PROP_CONTAINER_KEYS): RecordValue[] {
  const out: RecordValue[] = [];
  for (const name of containerKeys) {
    const source = step[name];
    if (Array.isArray(source)) {
      const isConfigField = name === 'config_field_values' || name === 'configFieldValues';
      for (const entry of source) {
        if (!isRecord(entry)) continue;
        const key = arrayParamEntryKey(entry);
        if (key !== null) out.push({ [key]: isConfigField ? decodeConfigFieldValue(key, entry.value) : entry.value });
      }
    } else if (isRecord(source)) {
      out.push(source);
    }
  }
  return out;
}

function duplicateArrayParamKey(step: RecordValue, containerKeys: ReadonlyArray<string> = PROP_CONTAINER_KEYS): string | null {
  for (const name of containerKeys) {
    const source = step[name];
    if (!Array.isArray(source)) continue;
    const seen = new Set<string>();
    for (const entry of source) {
      if (!isRecord(entry)) continue;
      const key = arrayParamEntryKey(entry);
      if (key === null) continue;
      if (seen.has(key)) return key;
      seen.add(key);
    }
  }
  return null;
}

function propContainerConflict(step: RecordValue, genericIdTarget?: string, extraGroups: ReadonlyArray<readonly string[]> = []): string | null {
  const canonicalKeys = extraGroups.length === 0 ? PARAM_CANONICAL_KEY : paramAliasMap([...PARAM_ALIAS_GROUPS, ...extraGroups]);
  const seen = new Map<string, string>();
  const topLevel: RecordValue = {};
  for (const [name, value] of Object.entries(step)) {
    if (value !== undefined && !STRUCTURAL_ACTION_KEYS.has(name) && !FORBIDDEN_KEYS.has(name)) topLevel[name] = value;
  }
  for (const record of [topLevel, ...propContainerEntryRecords(step)]) {
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined || FORBIDDEN_KEYS.has(key)) continue;
      const canonical = key === 'id' && record !== topLevel && genericIdTarget !== undefined ? genericIdTarget : (canonicalKeys.get(key) ?? key);
      const encoded = canonicalParamValue(value);
      const previous = seen.get(canonical);
      if (previous !== undefined && previous !== encoded) return canonical;
      seen.set(canonical, encoded);
    }
  }
  return null;
}

function normalizeProps(step: RecordValue): RecordValue {
  const records = propContainerRecords(step);
  if (records.length === 0) return step;
  if (records.length === 1) return records[0]!;
  const merged: RecordValue = {};
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (value !== undefined && !FORBIDDEN_KEYS.has(key) && !Object.hasOwn(merged, key)) merged[key] = value;
    }
  }
  return merged;
}

const WAIT_PARAM_ALIASES: ReadonlyMap<string, string> = new Map([
  ['until', 'until'], ['waitUntil', 'until'], ['wait_until', 'until'], ['datetime', 'until'], ['dateTime', 'until'], ['at', 'until'],
  ['timestamp', 'until'], ['resumeAt', 'until'], ['date', 'until'],
  ['duration', 'duration'], ['wait_duration', 'duration'], ['duration_value', 'duration'], ['amount', 'duration'], ['delay', 'duration'], ['time', 'duration'], ['value', 'duration'],
  ['unit', 'unit'], ['units', 'unit'], ['duration_unit', 'unit'], ['time_unit', 'unit'],
  ['timezone', 'timezone'], ['timeZone', 'timezone'], ['time_zone', 'timezone'],
]);

function mergeWaitProps(step: RecordValue): { props: RecordValue; conflict: string | null } {
  const topLevel: RecordValue = {};
  for (const name of WAIT_PARAM_ALIASES.keys()) if (step[name] !== undefined) topLevel[name] = step[name];
  const props: RecordValue = {};
  const seen = new Map<string, string>();
  for (const record of [topLevel, ...propContainerEntryRecords(step)]) {
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined || FORBIDDEN_KEYS.has(key)) continue;
      const canonical = WAIT_PARAM_ALIASES.get(key);
      if (canonical === undefined) continue;
      const encoded = canonicalParamValue(value);
      const previous = seen.get(canonical);
      if (previous !== undefined && previous !== encoded) return { props, conflict: canonical };
      seen.set(canonical, encoded);
      if (props[canonical] === undefined) props[canonical] = value;
    }
  }
  return { props, conflict: null };
}

const LOOP_PARAM_CANONICAL: ReadonlyMap<string, string> = new Map([
  ['variable', 'variable'], ['variableName', 'variable'], ['variable_name', 'variable'], ['itemName', 'variable'], ['item_name', 'variable'], ['as', 'variable'], ['alias', 'variable'], ['item', 'variable'],
  ['list', 'list'], ['list_field', 'list'], ['listField', 'list'], ['items', 'list'], ['collection', 'list'], ['array', 'list'], ['path', 'list'], ['source', 'list'],
  ['maxItems', 'limit'], ['max_items', 'limit'], ['limit', 'limit'],
]);
const LOOP_CONTAINER_KEYS: ReadonlyArray<string> = [...PROP_CONTAINER_KEYS, 'data'];

function mergeLoopProps(step: RecordValue): { props: RecordValue; conflict: string | null } {
  const topLevel: RecordValue = {};
  for (const name of LOOP_PARAM_CANONICAL.keys()) if (step[name] !== undefined) topLevel[name] = step[name];
  const props: RecordValue = {};
  const seen = new Map<string, string>();
  for (const record of [topLevel, ...propContainerEntryRecords(step, LOOP_CONTAINER_KEYS)]) {
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined || value === null || FORBIDDEN_KEYS.has(key)) continue;
      const canonical = LOOP_PARAM_CANONICAL.get(key);
      if (canonical === undefined) continue;
      const encoded = canonicalParamValue(value);
      const previous = seen.get(canonical);
      if (previous !== undefined && previous !== encoded) return { props, conflict: canonical };
      seen.set(canonical, encoded);
      if (props[canonical] === undefined) props[canonical] = value;
    }
  }
  return { props, conflict: null };
}

const STRUCTURAL_ACTION_KEYS: ReadonlySet<string> = new Set([
  'id', 'step_id', 'stepId', 'task_id', 'taskId', 'task_type', 'taskType', 'task_version', 'taskVersion',
  'name', 'label', 'title', 'description', 'type', 'kind', 'action', 'actionId', 'action_id', 'operation',
  'properties', 'params', 'parameters', 'args', 'input', 'inputs', 'settings', 'fields', 'configuration', 'config',
  'config_field_values', 'configFieldValues',
  'next', 'nextStepId', 'next_step_id', 'then', 'else', 'onTrue', 'onFalse', 'edges', 'links', 'steps', 'children',
  'position', 'ui', 'ports', 'metadata', '__metadata',
]);

function normalizeActionProps(step: RecordValue): RecordValue {
  const nested = normalizeProps(step);
  if (nested === step) return step;
  const merged: RecordValue = {};
  for (const [key, value] of Object.entries(step)) {
    if (value !== undefined && !STRUCTURAL_ACTION_KEYS.has(key) && !FORBIDDEN_KEYS.has(key)) merged[key] = value;
  }
  for (const [key, value] of Object.entries(nested)) {
    if (value !== undefined && !FORBIDDEN_KEYS.has(key)) merged[key] = value;
  }
  return merged;
}

function safeDecodeFormComponent(value: string): string {
  const spaced = value.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function hasFormEncodedSecret(body: string): boolean {
  if (!body.includes('=')) return false;
  let counter = 0;
  let fieldCount = 0;
  const sentinelized = body.replace(/\{\{[^{}]*\}\}/g, () => `zzflowtpl${counter++}zz`);
  const record: Record<string, string> = {};
  for (const pair of sentinelized.split(/[&;\n]/)) {
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const key = safeDecodeFormComponent(pair.slice(0, index).trim());
    const value = safeDecodeFormComponent(pair.slice(index + 1).trim());
    if (key.length === 0 || FORBIDDEN_KEYS.has(key)) continue;
    const isTemplate = /zzflowtpl\d+zz/.test(value);
    const literalRemainder = value.replace(/zzflowtpl\d+zz/g, '').replace(/\s+/g, '');
    if (literalRemainder.length > 0 && (SENSITIVE_QUERY_KEY_RE.test(key) || isSensitiveHeaderName(key))) return true;
    if (isTemplate) {
      record[`mixed${counter}_${fieldCount}`] = value;
      fieldCount += 1;
    } else {
      if (!Object.hasOwn(record, key)) fieldCount += 1;
      record[key] = value;
    }
  }
  return scanRawSecrets(record).length > 0;
}

function isSensitiveHeaderName(name: string): boolean {
  return /(authorization|token|secret|api[-_]?key|password|cookie|signature|bearer|credential)/i.test(name);
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const SUGGESTED_TOOLS: Readonly<Record<string, string>> = {
  send_sms: 'twilio_send_sms',
  send_sms_message: 'twilio_send_sms',
  create_zendesk_ticket: 'zendesk_create_ticket',
  create_gorgias_ticket: 'gorgias_create_ticket',
  add_klaviyo_profile: 'klaviyo_track_event',
  track_klaviyo_event: 'klaviyo_track_event',
  create_linear_issue: 'linear_create_issue',
  create_jira_issue: 'jira_create_issue',
  send_postmark_email: 'postmark_send_email',
};

const KNOWN_CONNECTOR_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['google_sheets_', 'google_sheets'],
  ['loop_returns_', 'loop_returns'],
  ['http_webhook_', 'http_webhook'],
  ['shopify_', 'shopify'],
  ['slack_', 'slack'],
  ['resend_', 'resend'],
  ['stripe_', 'stripe'],
  ['gorgias_', 'gorgias'],
  ['zendesk_', 'zendesk'],
  ['klaviyo_', 'klaviyo'],
  ['postmark_', 'postmark'],
  ['linear_', 'linear'],
  ['github_', 'github'],
  ['hubspot_', 'hubspot'],
  ['postgres_', 'postgres'],
  ['airtable_', 'airtable'],
  ['twilio_', 'twilio'],
  ['intercom_', 'intercom'],
  ['notion_', 'notion'],
  ['jira_', 'jira'],
  ['salesforce_', 'salesforce'],
  ['shipstation_', 'shipstation'],
  ['recharge_', 'recharge'],
  ['attentive_', 'attentive'],
  ['segment_', 'segment'],
];

const MANUAL_REVIEW_WARNING_CODES: ReadonlySet<string> = new Set([
  'SHOPIFY_ADMIN_API_HTTP_FALLBACK',
  'SHOPIFY_SECRET_STRIPPED',
  'SHOPIFY_TRIGGER_APPROXIMATION',
  'SHOPIFY_RELEASE_HOLD_SCOPE_WARNING',
  'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW',
]);

const ACTIVATION_BLOCKING_MANUAL_REVIEW_CODES: ReadonlySet<string> = new Set([
  'SHOPIFY_TRIGGER_APPROXIMATION',
  'SHOPIFY_RELEASE_HOLD_SCOPE_WARNING',
  'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW',
]);

const SHOPIFY_SHOP_MONEY_CONTAINER_SEGMENTS: ReadonlySet<string> = new Set([
  'shopMoney',
  'shop_money',
]);

const SHOPIFY_PRESENTMENT_MONEY_SEGMENTS: ReadonlySet<string> = new Set([
  'presentmentMoney',
  'presentment_money',
]);

const SHOPIFY_PRESENTMENT_CURRENCY_SEGMENTS: ReadonlySet<string> = new Set([
  'presentmentCurrencyCode',
  'presentmentCurrency',
  'presentment_currency',
  'presentment_currency_code',
]);

const SHOPIFY_SHOP_MONEY_FIELD_SEGMENTS: ReadonlySet<string> = new Set([
  'currency',
  'currencyCode',
  'currency_code',
  'total_price',
  'totalPrice',
  'current_total_price',
  'currentTotalPrice',
  'subtotal_price',
  'subtotalPrice',
  'current_subtotal_price',
  'currentSubtotalPrice',
  'total_tax',
  'totalTax',
  'current_total_tax',
  'currentTotalTax',
  'total_discounts',
  'totalDiscounts',
  'current_total_discounts',
  'currentTotalDiscounts',
  'total_shipping_price',
  'totalShippingPrice',
  'total_outstanding',
  'totalOutstanding',
  'total_spent',
  'totalSpent',
  'original_total_price',
  'originalTotalPrice',
]);

function extractLiquidCapturePaths(raw: unknown): string[][] {
  if (typeof raw !== 'string' || (!raw.includes('{{') && !raw.includes('{%'))) return [];
  const paths: string[][] = [];
  const tagRe = /\{\{([\s\S]*?)\}\}|\{%([\s\S]*?)%\}/g;
  for (const match of raw.matchAll(tagRe)) {
    const body = (match[1] ?? match[2] ?? '')
      .replace(/\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g, '.$1')
      .replace(/'[^']*'|"[^"]*"/g, ' ')
      .replace(/\|\s*[A-Za-z_][A-Za-z0-9_]*/g, ' ');
    for (const token of body.matchAll(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) {
      paths.push(token[0].split('.'));
    }
  }
  return paths;
}

function extractExprCapturePaths(translated: unknown): string[][] {
  if (!isRecord(translated) || typeof translated.$expr !== 'string') return [];
  const cleaned = translated.$expr
    .replace(/'[^']*'|"[^"]*"/g, ' ')
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\s*(?=\()/g, ' ');
  const paths: string[][] = [];
  for (const token of cleaned.matchAll(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) {
    paths.push(token[0].split('.'));
  }
  return paths;
}

function isExplicitPresentmentPath(segments: readonly string[]): boolean {
  if (segments.length === 0) return false;
  if (segments.some(seg => SHOPIFY_SHOP_MONEY_CONTAINER_SEGMENTS.has(seg))) return false;
  if (segments.some(seg => SHOPIFY_PRESENTMENT_MONEY_SEGMENTS.has(seg))) return true;
  return SHOPIFY_PRESENTMENT_CURRENCY_SEGMENTS.has(segments[segments.length - 1]!);
}

function isShopMoneyPath(segments: readonly string[]): boolean {
  if (segments.length === 0) return false;
  if (segments.some(seg => SHOPIFY_SHOP_MONEY_CONTAINER_SEGMENTS.has(seg))) return true;
  if (isExplicitPresentmentPath(segments)) return false;
  return SHOPIFY_SHOP_MONEY_FIELD_SEGMENTS.has(segments[segments.length - 1]!);
}

function capturePaymentNeedsShopCurrencyReview(
  rawAmount: unknown,
  rawCurrency: unknown,
  translatedAmount: unknown,
  translatedCurrency: unknown,
): boolean {
  const amountSupplied = translatedAmount !== undefined || (rawAmount !== undefined && rawAmount !== null);
  const currencySupplied = translatedCurrency !== undefined || (rawCurrency !== undefined && rawCurrency !== null);
  if (!amountSupplied && !currencySupplied) return false;

  if (amountSupplied) {
    const amountPaths = [...extractLiquidCapturePaths(rawAmount), ...extractExprCapturePaths(translatedAmount)];
    if (amountPaths.some(isShopMoneyPath)) return true;
  }

  if (currencySupplied) {
    const currencyPaths = [...extractLiquidCapturePaths(rawCurrency), ...extractExprCapturePaths(translatedCurrency)];
    if (currencyPaths.some(isShopMoneyPath)) return true;
    if (!currencyPaths.some(isExplicitPresentmentPath)) return true;
  }

  return false;
}

function normalizeToolDescriptor(desc: ShopifyToolDescriptorPin): ShopifyToolDescriptorPin {
  if (desc.readOnly !== undefined || desc.idempotent !== undefined || desc.nonIdempotent !== undefined) {
    return desc;
  }
  if (desc.sideEffects === 'none') {
    return { ...desc, readOnly: true, idempotent: true };
  }
  if (desc.sideEffects === 'idempotent') {
    return { ...desc, idempotent: true };
  }
  if (desc.sideEffects === 'non_idempotent') {
    return { ...desc, nonIdempotent: true };
  }
  if (desc.annotations) {
    if (desc.annotations.readOnlyHint === true) {
      return { ...desc, readOnly: true, idempotent: true };
    }
    if (desc.annotations.idempotentHint === true && desc.annotations.destructiveHint !== true) {
      return { ...desc, idempotent: true };
    }
    if (desc.annotations.idempotentHint === false || desc.annotations.destructiveHint === true) {
      return { ...desc, nonIdempotent: true };
    }
  }
  return desc;
}

function parsePositiveIntArg(value: unknown): unknown {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return value;
}

function adaptQueryArgsForSchema(toolArgs: RecordValue, desc: ShopifyToolDescriptorPin | undefined): RecordValue {
  if (!desc || !isRecord(desc.inputSchema) || !isRecord(desc.inputSchema.properties)) return toolArgs;
  const schemaProps = desc.inputSchema.properties;
  const adapted: RecordValue = { ...toolArgs };
  if (adapted.limit !== undefined && !Object.hasOwn(schemaProps, 'limit')) {
    if (Object.hasOwn(schemaProps, 'first')) {
      adapted.first = adapted.limit;
      delete adapted.limit;
    } else if (Object.hasOwn(schemaProps, 'max_items')) {
      adapted.max_items = adapted.limit;
      delete adapted.limit;
    }
  }
  if (adapted.sort_by !== undefined && !Object.hasOwn(schemaProps, 'sort_by')) {
    if (Object.hasOwn(schemaProps, 'sort_key')) {
      adapted.sort_key = adapted.sort_by;
      delete adapted.sort_by;
    }
  }
  return adapted;
}

function safePlaceholderText(text: string, maxLen: number): string {
  const trimmed = text.trim().slice(0, maxLen);
  return scanRawSecrets(trimmed).length > 0 ? '[REDACTED]' : trimmed;
}

function sourceNodeTypeOf(rec: StepRec): string {
  const raw = rec.raw;
  const props = normalizeProps(raw);
  const candidate = [
    raw.task_id,
    raw.taskId,
    raw.action,
    raw.actionId,
    raw.handle,
    raw.actionType,
    props !== raw ? props.action : undefined,
    raw.type,
    raw.kind,
    raw.stepType,
    raw.nodeType,
    raw.task_type,
    raw.taskType,
  ].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  return safePlaceholderText(candidate ?? rec.kind, 160);
}

function buildMigrationPlaceholderNode(
  id: string,
  title: unknown,
  sourceNodeType: string,
  placeholderReason: string,
  extraConfig?: RecordValue,
): RecordValue {
  const safeType = safePlaceholderText(sourceNodeType, 160);
  const safeReason = safePlaceholderText(placeholderReason, 512);
  const config: RecordValue = {
    migrationPlaceholder: true,
    placeholderReason: safeReason,
    sourceNodeType: safeType,
    ...(extraConfig ?? {}),
  };
  return {
    id,
    type: 'noop',
    title,
    migrationPlaceholder: true,
    placeholderReason: safeReason,
    sourceNodeType: safeType,
    config,
  };
}

function isMigrationPlaceholderNode(node: RecordValue): boolean {
  if (node.type !== 'noop') return false;
  if (node.migrationPlaceholder === true || node.placeholder === true) return true;
  if (isRecord(node.config)) {
    return node.config.migrationPlaceholder === true || node.config.placeholder === true;
  }
  return false;
}

function connectorAccountFromTool(toolName: string): string | null {
  const trimmed = toolName.trim().toLowerCase();
  if (!trimmed) return null;
  for (const [prefix, account] of KNOWN_CONNECTOR_PREFIXES) {
    if (trimmed.startsWith(prefix)) return account;
  }
  const underscore = trimmed.indexOf('_');
  return underscore > 0 ? trimmed.slice(0, underscore) : trimmed;
}

function collectSecretRefs(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 32 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) collectSecretRefs(entry, out, depth + 1);
    return;
  }
  const rec = value as RecordValue;
  if (typeof rec.$secretRef === 'string' && rec.$secretRef.trim().length > 0) {
    out.add(rec.$secretRef.trim());
  }
  for (const child of Object.values(rec)) collectSecretRefs(child, out, depth + 1);
}

export function importShopifyFlow(input: unknown, options: ShopifyFlowImportOptions = {}): ShopifyFlowImportResult {
  const envelope = unwrapEnvelope(parseInput(input));
  const warnings: ShopifyFlowImportWarning[] = [];
  const importErrorFindings: FlowValidationFinding[] = [];
  const pushImportError = (rule: string, path: string, message: string, stepId?: string, nodeId?: string): void => {
    importErrorFindings.push({ rule, severity: 'error', path, message });
    warnings.push({ ...(stepId ? { stepId } : {}), ...(nodeId ? { nodeId } : {}), code: rule, message });
  };
  const placeholderStep = (
    rec: StepRec,
    placeholderReason: string,
    opts: { readonly id?: string; readonly severed?: boolean; readonly extraConfig?: RecordValue } = {},
  ): EmittedStep => {
    const id = opts.id ?? rec.nodeId;
    const node = buildMigrationPlaceholderNode(id, rec.title, sourceNodeTypeOf(rec), placeholderReason, opts.extraConfig);
    return {
      entry: id,
      exit: id,
      nodes: [node],
      edges: [],
      exitPort: 'out',
      placeholder: true,
      ...(opts.severed ? { severed: true } : {}),
    };
  };
  const liquidTranslations: LiquidTranslation[] = [];
  let translatedExpressions = 0;
  let strippedCredentials = 0;
  let droppedCycles = 0;
  let mappedNodes = 0;
  let fallbackNodes = 0;

  const metadata = isRecord(envelope.__metadata) ? envelope.__metadata : {};
  const sourceName =
    [envelope.name, envelope.title, metadata.name, metadata.title].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim().slice(0, 160) ??
    'Imported Shopify Flow';
  const title = options.title?.trim() ? options.title.trim().slice(0, 160) : sourceName;
  const slug = options.slug?.trim() ? toSafeSlug(options.slug.trim()) : toSafeSlug(sourceName);
  const workflowIdentity = [envelope.id, envelope.handle, envelope.slug].find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? '';
  const workflowSecretTag = `${slug.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 16)}_${sha256Hex(`${slug}\0${sourceName}\0${workflowIdentity}`).slice(0, 8)}`.replace(/^_+/, 'w');
  const connectProfileSlug =
    options.connectProfileSlug && /^[a-z][a-z0-9_-]{1,62}$/.test(options.connectProfileSlug) ? options.connectProfileSlug : 'default';
  const explicitDescriptors: ReadonlyArray<ShopifyToolDescriptorPin> = Array.isArray(options.toolDescriptors)
    ? options.toolDescriptors
    : options.toolDescriptors instanceof Map
      ? [...options.toolDescriptors.values()]
      : isRecord(options.toolDescriptors)
        ? Object.values(options.toolDescriptors as Record<string, ShopifyToolDescriptorPin>)
        : [];
  const descriptors = new Map<string, ShopifyToolDescriptorPin>();
  if (options.useDefaultCommerceDescriptors === true) {
    for (const desc of DEFAULT_COMMERCE_TOOL_DESCRIPTORS) descriptors.set(desc.name, desc);
  }
  for (const desc of explicitDescriptors) {
    if (desc && typeof desc.name === 'string' && typeof desc.schemaHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(desc.schemaHash)) {
      descriptors.set(desc.name, normalizeToolDescriptor(desc));
    }
  }

  const stepInputs = firstArray(envelope, 'steps', 'nodes', 'actions') ?? [];
  const edgeInputs = firstArray(envelope, 'edges', 'transitions', 'connections', 'links') ?? [];
  const triggerInput = isRecord(envelope.trigger) ? envelope.trigger : null;
  if (stepInputs.length === 0 && !triggerInput) {
    throw new Error('Shopify Flow document contains no trigger or steps.');
  }

  const usedIds = new Set<string>();
  const duplicateSourceIds = new Set<string>();
  const steps = new Map<string, StepRec>();
  const order: StepRec[] = [];
  const rawEdges: RawEdge[] = [];
  const pendingMoves: Array<{ sourceId: string; scope: string }> = [];
  const ancestorScopes = (start: string | null): string[] => {
    const seen = new Set<string>();
    const chain: string[] = [];
    for (let owner = start; owner !== null && !seen.has(owner); owner = steps.get(owner)?.scope ?? null) {
      seen.add(owner);
      chain.push(owner);
    }
    return chain;
  };
  let totalSourceNodes = 0;

  const countStep = (): void => {
    totalSourceNodes += 1;
    if (totalSourceNodes > MAX_SHOPIFY_NODES) {
      throw new Error(`Shopify Flow document exceeds maximum supported node count (${MAX_SHOPIFY_NODES}).`);
    }
  };

  const isIdValue = (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number';
  const reservedIds = new Set<string>();
  const reserveExplicit = (value: unknown, depth: number): void => {
    if (depth > MAX_TREE_DEPTH) return;
    if (Array.isArray(value)) {
      for (const item of value) reserveExplicit(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    const id = [value.id, value.step_id, value.stepId, value.key, value.handle].find(isIdValue);
    if (id !== undefined) reservedIds.add(String(id));
    for (const field of ['body', 'steps', 'nodes', 'actions', 'then', 'thenSteps', 'onTrue', 'ifTrue', 'trueSteps', 'else', 'elseSteps', 'onFalse', 'ifFalse', 'falseSteps', 'otherwise']) {
      reserveExplicit(value[field], depth + 1);
    }
  };
  reserveExplicit(stepInputs, 0);
  reserveExplicit(triggerInput, 0);
  const autoNameCounts = new Map<string, number>();
  const referencedIds = new Set<string>();
  const noteRef = (id: unknown): void => {
    if (isIdValue(id)) referencedIds.add(String(id));
  };

  const register = (raw: unknown, scope: string | null, chainable: boolean): StepRec | null => {
    if (!isRecord(raw)) return null;
    countStep();
    const explicitId = [raw.id, raw.step_id, raw.stepId, raw.key, raw.handle].find(isIdValue);
    const nameId = explicitId === undefined ? [raw.name].find(isIdValue) : undefined;
    const rawId = explicitId ?? nameId;
    const baseId = rawId === undefined ? `step_${order.length + 1}` : String(rawId);
    let sourceId = baseId;
    const duplicateOf = explicitId !== undefined && steps.has(sourceId) ? sourceId : null;
    if (nameId !== undefined) autoNameCounts.set(baseId, (autoNameCounts.get(baseId) ?? 0) + 1);
    if (explicitId === undefined) {
      for (let attempt = 2; steps.has(sourceId) || reservedIds.has(sourceId); attempt += 1) sourceId = `${baseId}_${attempt}`;
    }
    while (steps.has(sourceId)) sourceId = `${sourceId}_dup`;
    const label = [raw.title, raw.label, raw.name, raw.displayName].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const rec: StepRec = {
      sourceId,
      nodeId: toSafeNodeId(sourceId, usedIds),
      kind: normalizeKind(raw),
      raw,
      scope,
      chainable,
      title: (label ?? sourceId).trim().slice(0, 160),
    };
    steps.set(sourceId, rec);
    order.push(rec);
    if (duplicateOf !== null) {
      duplicateSourceIds.add(duplicateOf);
      duplicateSourceIds.add(sourceId);
      pushImportError(
        'SHOPIFY_DUPLICATE_NODE_ID',
        `$.nodes.${rec.nodeId}`,
        `More than one step declares the explicit id "${duplicateOf}"; edges that reference it cannot tell the steps apart, so both steps were replaced with disconnected placeholders instead of renaming one and binding the edges to the other. Give every step a unique id.`,
        sourceId,
        rec.nodeId,
      );
    }
    for (const target of new Set(successorIds(raw, rec.kind === 'TRIGGER'))) {
      noteRef(target);
      rawEdges.push({ from: sourceId, to: target, port: null, explicit: true });
    }
    if (rec.kind === 'FOR_EACH') registerLoopBody(rec);
    if (rec.kind === 'CONDITION') registerBranches(rec);
    return rec;
  };

  const registerChildren = (
    parent: StepRec,
    children: unknown[],
    scope: string | null,
    firstPort: string | null,
    chainable: boolean,
  ): void => {
    let previous: string | null = null;
    for (const child of children) {
      if (typeof child === 'string' || typeof child === 'number') {
        const sourceId = String(child);
        noteRef(child);
        if (scope !== null) pendingMoves.push({ sourceId, scope });
        rawEdges.push({ from: previous ?? parent.sourceId, to: sourceId, port: previous === null ? firstPort : null, explicit: !chainable, branch: true, ...(previous !== null ? { sibling: true } : {}) });
        previous = sourceId;
        continue;
      }
      const rec = register(child, scope, chainable);
      if (!rec) continue;
      rawEdges.push({ from: previous ?? parent.sourceId, to: rec.sourceId, port: previous === null ? firstPort : null, explicit: !chainable, branch: true, ...(previous !== null ? { sibling: true } : {}) });
      previous = rec.sourceId;
    }
  };

  const loopBodyOrder = new Map<string, string[]>();

  const registerLoopBody = (loop: StepRec): void => {
    const bodyHolder = [loop.raw.body, loop.raw.steps, loop.raw.nodes, loop.raw.actions].find(v => Array.isArray(v) || isRecord(v));
    let children: unknown[] = [];
    let innerEdges: unknown[] = firstArray(loop.raw, 'edges', 'transitions') ?? [];
    if (Array.isArray(bodyHolder)) children = bodyHolder;
    else if (isRecord(bodyHolder)) {
      children = firstArray(bodyHolder, 'steps', 'nodes', 'actions') ?? [];
      innerEdges = [...(firstArray(bodyHolder, 'edges', 'transitions') ?? []), ...innerEdges];
    }
    const declared: string[] = [];
    for (const child of children) {
      if (typeof child === 'string' || typeof child === 'number') {
        noteRef(child);
        pendingMoves.push({ sourceId: String(child), scope: loop.sourceId });
        declared.push(String(child));
      } else {
        const rec = register(child, loop.sourceId, true);
        if (rec) declared.push(rec.sourceId);
      }
    }
    loopBodyOrder.set(loop.sourceId, declared);
    for (const edge of innerEdges) collectEdge(edge);
  };

  const registerBranches = (cond: StepRec): void => {
    const thenList = idOrStepList(cond.raw.then ?? cond.raw.thenSteps ?? cond.raw.onTrue ?? cond.raw.ifTrue ?? cond.raw.trueSteps);
    const elseList = idOrStepList(cond.raw.else ?? cond.raw.elseSteps ?? cond.raw.onFalse ?? cond.raw.ifFalse ?? cond.raw.falseSteps ?? cond.raw.otherwise);
    if (thenList.length > 0) registerChildren(cond, thenList, cond.scope, 'true', false);
    if (elseList.length > 0) registerChildren(cond, elseList, cond.scope, 'false', false);
  };

  const idOrStepList = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string' || typeof value === 'number' || isRecord(value)) return [value];
    return [];
  };

  const collectEdge = (edge: unknown): void => {
    if (!isRecord(edge)) return;
    const from = [edge.from, edge.from_step_id, edge.fromStepId, edge.source, edge.sourceId, edge.fromId, edge.src].find(
      v => typeof v === 'string' || typeof v === 'number',
    );
    const to = [edge.to, edge.to_step_id, edge.toStepId, edge.target, edge.targetId, edge.toId, edge.dst].find(
      v => typeof v === 'string' || typeof v === 'number',
    );
    if (from === undefined || to === undefined) return;
    noteRef(from);
    noteRef(to);
    const label = [edge.port, edge.from_port_id, edge.fromPortId, edge.label, edge.branch, edge.handle, edge.condition, edge.when, edge.outcome].find(
      v => typeof v === 'string' || typeof v === 'boolean',
    );
    const port = normalizePortLabel(label);
    const loopPortKey = typeof label === 'string' ? label.trim().toLowerCase() : '';
    const loopPort: 'body' | 'done' | undefined = ['do', 'foreach', 'for_each', 'loop', 'body', 'item'].includes(loopPortKey)
      ? 'body'
      : ['done', 'after', 'after_loop'].includes(loopPortKey)
        ? 'done'
        : undefined;
    rawEdges.push({
      from: String(from),
      to: String(to),
      port,
      explicit: true,
      ...(loopPort !== undefined ? { loopPort } : {}),
      ...(label !== undefined && port === null ? { invalidLabel: String(label).slice(0, 64) } : {}),
    });
  };

  const triggerSteps: StepRec[] = [];
  for (const raw of stepInputs) {
    const rec = register(raw, null, true);
    if (rec?.kind === 'TRIGGER') triggerSteps.push(rec);
  }
  for (const edge of edgeInputs) collectEdge(edge);

  {
    const flatLoops = order.filter(
      rec => rec.kind === 'FOR_EACH' && rawEdges.some(edge => edge.from === rec.sourceId && edge.loopPort === 'body'),
    );
    if (flatLoops.length > 0) {
      const bodySets = new Map<string, Set<string>>();
      const entryLists = new Map<string, string[]>();
      const outEdgesByFrom = new Map<string, RawEdge[]>();
      for (const edge of rawEdges) {
        const list = outEdgesByFrom.get(edge.from) ?? [];
        list.push(edge);
        outEdgesByFrom.set(edge.from, list);
      }
      for (const loop of flatLoops) {
        const loopId = loop.sourceId;
        const doneSeeds = (outEdgesByFrom.get(loopId) ?? []).filter(e => e.loopPort !== 'body').map(e => e.to);
        const doneReach = new Set<string>();
        const doneQueue = [...doneSeeds];
        while (doneQueue.length > 0) {
          const cur = doneQueue.pop()!;
          if (doneReach.has(cur) || cur === loopId) continue;
          doneReach.add(cur);
          for (const e of outEdgesByFrom.get(cur) ?? []) doneQueue.push(e.to);
        }
        const entries = (outEdgesByFrom.get(loopId) ?? []).filter(e => e.loopPort === 'body').map(e => e.to);
        entryLists.set(loopId, entries);
        const bodySet = new Set<string>();
        const queue = [...entries];
        while (queue.length > 0) {
          const cur = queue.pop()!;
          if (bodySet.has(cur) || cur === loopId || doneReach.has(cur)) continue;
          if (!steps.has(cur)) {
            pendingMoves.push({ sourceId: cur, scope: loopId });
            continue;
          }
          bodySet.add(cur);
          for (const e of outEdgesByFrom.get(cur) ?? []) queue.push(e.to);
        }
        bodySets.set(loopId, bodySet);
      }
      for (const loop of flatLoops) {
        const loopId = loop.sourceId;
        const ownSet = bodySets.get(loopId)!;
        const directMembers: string[] = [];
        const entries = entryLists.get(loopId) ?? [];
        const orderedCandidates = [...new Set([...entries, ...ownSet])];
        for (const memberId of orderedCandidates) {
          if (!ownSet.has(memberId)) continue;
          const ownedByInner = flatLoops.some(
            other => other.sourceId !== loopId && ownSet.has(other.sourceId) && (bodySets.get(other.sourceId)?.has(memberId) ?? false),
          );
          if (ownedByInner) continue;
          pendingMoves.push({ sourceId: memberId, scope: loopId });
          directMembers.push(memberId);
        }
        const existing = loopBodyOrder.get(loopId) ?? [];
        loopBodyOrder.set(loopId, [...new Set([...existing, ...directMembers])]);
      }
      const flatLoopIds = new Set(flatLoops.map(loop => loop.sourceId));
      replaceItems(
        rawEdges,
        rawEdges.filter(edge => !(flatLoopIds.has(edge.from) && edge.loopPort === 'body')),
      );
    }
  }

  const ambiguousConditions = new Set<string>();
  const siblingKept: RawEdge[] = [];
  for (const edge of rawEdges) {
    if (edge.sibling !== true) {
      siblingKept.push(edge);
      continue;
    }
    const from = steps.get(edge.from);
    if (from?.kind !== 'CONDITION') {
      siblingKept.push(edge);
      continue;
    }
    if (ambiguousConditions.has(from.sourceId)) continue;
    ambiguousConditions.add(from.sourceId);
    pushImportError(
      'SHOPIFY_AMBIGUOUS_CONDITION_CONTINUATION',
      `$.nodes.${from.nodeId}`,
      `Condition "${from.title}" is followed by another step in the same then or else list; it is ambiguous whether that step should run after the true branch, the false branch or both, so the condition was replaced with a disconnected placeholder. Wire the continuation with explicit true and false edges.`,
      from.sourceId,
      from.nodeId,
    );
  }
  replaceItems(rawEdges, siblingKept);

  const triggerLabelOf = (triggerRaw: RecordValue | null): string | null => {
    if (!triggerRaw) return null;
    const settings = isRecord(triggerRaw.settings) ? triggerRaw.settings : {};
    const candidates = [
      triggerRaw.task_id,
      triggerRaw.taskId,
      triggerRaw.topic,
      triggerRaw.event,
      triggerRaw.eventType,
      triggerRaw.triggerType,
      triggerRaw.triggerId,
      triggerRaw.handle,
      triggerRaw.action,
      triggerRaw.trigger,
      settings.topic,
      triggerRaw.type,
      triggerRaw.kind,
      triggerRaw.id,
      triggerRaw.name,
      triggerRaw.title,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
      const trimmed = candidate.trim();
      if (isScheduleLabel(trimmed) || canonicalTopic(trimmed)) return trimmed;
    }
    return null;
  };

  const stableJson = (value: unknown): string =>
    Array.isArray(value)
      ? `[${value.map(stableJson).join(',')}]`
      : isRecord(value)
        ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
        : JSON.stringify(value) ?? 'null';
  const triggerIdentity = (raw: RecordValue): string => {
    const label = triggerLabelOf(raw);
    if (label === null) return 'unmapped';
    if (!isScheduleLabel(label)) {
      const mapping = canonicalTopicMapping(label);
      if (mapping === null) return 'unmapped';
      if (mapping.fidelity === 'derived') {
        const directKey = stripShopifyPrefix(label).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        return `derived:${directKey}:${mapping.topic}`;
      }
      return `topic:${mapping.topic}`;
    }
    return `schedule:${stableJson([raw.cron, raw.cronExpression, raw.schedule, raw.settings, raw.timezone, raw.timeZone])}`;
  };
  const allTriggerRecs = order.filter(rec => rec.kind === 'TRIGGER');
  const triggerIdentities = new Set([...(triggerInput ? [triggerInput] : []), ...allTriggerRecs.map(rec => rec.raw)].map(triggerIdentity));
  const triggerConflict = triggerIdentities.size > 1 || allTriggerRecs.some(rec => rec.scope !== null);
  const consolidatedTriggerIds = new Set<string>(!triggerConflict ? triggerSteps.slice(1).map(rec => rec.sourceId) : []);
  if (!triggerConflict && triggerSteps.length > 0) {
    const primary = triggerSteps[0]!.sourceId;
    const duplicates = new Set(triggerSteps.slice(1).map(rec => rec.sourceId));
    const inputAliasRaw = triggerInput ? [triggerInput.id, triggerInput.key, triggerInput.handle].find(v => typeof v === 'string' || typeof v === 'number') : undefined;
    if (inputAliasRaw !== undefined && !steps.has(String(inputAliasRaw))) duplicates.add(String(inputAliasRaw));
    const rewired: RawEdge[] = [];
    for (const edge of rawEdges) {
      if (duplicates.has(edge.to)) continue;
      rewired.push(duplicates.has(edge.from) ? { ...edge, from: primary } : edge);
    }
    replaceItems(rawEdges, rewired);
    if (triggerInput) {
      for (const target of new Set(successorIds(triggerInput, true))) rawEdges.push({ from: primary, to: target, port: null, explicit: true });
    }
  }

  const triggerAliasRaw = triggerInput ? [triggerInput.id, triggerInput.key, triggerInput.handle].find(v => typeof v === 'string' || typeof v === 'number') : undefined;
  const triggerAlias = triggerSteps.length === 0 && triggerAliasRaw !== undefined && !steps.has(String(triggerAliasRaw)) ? String(triggerAliasRaw) : null;
  const aliasTargets = new Set<string>();
  if (triggerAlias !== null) {
    const remaining: RawEdge[] = [];
    for (const edge of rawEdges) {
      if (edge.from === triggerAlias || edge.to === triggerAlias) {
        if (edge.from === triggerAlias && edge.to !== triggerAlias) aliasTargets.add(edge.to);
      } else remaining.push(edge);
    }
    replaceItems(rawEdges, remaining);
  }

  if (triggerInput && triggerSteps.length === 0) {
    for (const target of successorIds(triggerInput, true)) aliasTargets.add(target);
  }

  const movedScope = new Map<string, string>();
  const unresolvedLoopBodies = new Map<string, string[]>();
  const conflictedLoops = new Set<string>();
  const loopOwnership = new Map<string, Set<string>>();
  for (const move of pendingMoves) {
    if (steps.get(move.sourceId)?.kind !== 'FOR_EACH') continue;
    let owned = loopOwnership.get(move.scope);
    if (!owned) {
      owned = new Set<string>();
      loopOwnership.set(move.scope, owned);
    }
    owned.add(move.sourceId);
  }
  for (const rec of steps.values()) {
    if (rec.kind !== 'FOR_EACH' || rec.scope === null || steps.get(rec.scope)?.kind !== 'FOR_EACH') continue;
    let owned = loopOwnership.get(rec.scope);
    if (!owned) {
      owned = new Set<string>();
      loopOwnership.set(rec.scope, owned);
    }
    owned.add(rec.sourceId);
  }
  const cyclicLoops = new Set<string>();
  for (const start of loopOwnership.keys()) {
    const seenOwned = new Set<string>();
    const pendingOwned = [...(loopOwnership.get(start) ?? [])];
    while (pendingOwned.length > 0) {
      const current = pendingOwned.pop()!;
      if (seenOwned.has(current)) continue;
      seenOwned.add(current);
      pendingOwned.push(...(loopOwnership.get(current) ?? []));
    }
    if (seenOwned.has(start)) cyclicLoops.add(start);
  }
  for (const loopId of cyclicLoops) {
    const loop = steps.get(loopId)!;
    conflictedLoops.add(loopId);
    pushImportError(
      'SHOPIFY_LOOP_OWNERSHIP_CYCLE',
      `$.nodes.${loop.nodeId}`,
      `For each "${loop.title}" is part of a circular loop ownership (it lists itself or is owned by a loop it owns); it was replaced with a disconnected placeholder so no step runs from a loop that cannot be entered.`,
      loop.sourceId,
      loop.nodeId,
    );
  }
  for (const move of pendingMoves) {
    if (cyclicLoops.has(move.sourceId)) continue;
    const rec = steps.get(move.sourceId);
    if (!rec) {
      let unresolved = unresolvedLoopBodies.get(move.scope);
      if (!unresolved) {
        unresolved = [];
        unresolvedLoopBodies.set(move.scope, unresolved);
      }
      if (unresolved.length <= MAX_REPORTED_UNRESOLVED_LOOP_REFS) unresolved.push(move.sourceId);
      continue;
    }
    const claimed = movedScope.get(move.sourceId) ?? rec.scope;
    const target = move.scope;
    if (claimed !== null && claimed !== target) {
      conflictedLoops.add(claimed);
      conflictedLoops.add(target);
      pushImportError(
        'SHOPIFY_LOOP_SCOPE_CONFLICT',
        `$.nodes.${rec.nodeId}`,
        `Step "${rec.title}" is declared in the body of both for each "${steps.get(claimed)?.title ?? claimed}" and for each "${steps.get(target)?.title ?? target}"; both loops were replaced with placeholders instead of letting one loop silently take the step.`,
        rec.sourceId,
        rec.nodeId,
      );
      continue;
    }
    if (!movedScope.has(move.sourceId)) movedScope.set(move.sourceId, move.scope);
  }
  const pullBranchSubtrees = (): void => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [movedId, scope] of [...movedScope]) {
        const origin = steps.get(movedId)?.scope ?? null;
        for (const edge of rawEdges) {
          if (edge.from !== movedId || edge.branch !== true || movedScope.has(edge.to)) continue;
          const target = steps.get(edge.to);
          if (!target || target.scope !== origin || target.kind === 'TRIGGER') continue;
          const unshared = rawEdges.filter(other => other.to === edge.to).every(other => movedScope.has(other.from));
          if (!unshared) continue;
          movedScope.set(edge.to, scope);
          changed = true;
        }
      }
    }
  };
  pullBranchSubtrees();
  for (const [sourceId, scope] of movedScope) {
    const rec = steps.get(sourceId)!;
    steps.set(sourceId, { ...rec, scope, chainable: true });
    const index = order.findIndex(item => item.sourceId === sourceId);
    order[index] = steps.get(sourceId)!;
  }

  const triggerRaw: RecordValue | null = triggerInput ?? triggerSteps[0]?.raw ?? null;
  const triggerRec = triggerSteps[0] ?? null;
  const triggerId = triggerRec ? triggerRec.nodeId : toSafeNodeId('trigger', usedIds);

  let trigger: RecordValue;
  let triggerTopic: string | null = null;
  const triggerLabel = triggerLabelOf(triggerRaw);
  if (triggerConflict) {
    trigger = { id: triggerId, type: 'manual' };
    pushImportError(
      'SHOPIFY_CONFLICTING_TRIGGERS',
      '$.trigger',
      `Shopify Flow document declares ${triggerInput ? 'a top-level trigger and ' : ''}${allTriggerRecs.length} trigger step${allTriggerRecs.length === 1 ? '' : 's'} that do not share one trigger identity (${[...triggerIdentities].join(', ').slice(0, 200)}); no steps were connected because one trigger's event must never run another trigger's steps. Keep exactly one trigger.`,
      triggerRec?.sourceId,
      triggerId,
    );
  } else if (!triggerRaw || triggerLabel === null) {
    trigger = { id: triggerId, type: 'manual' };
    pushImportError(
      'SHOPIFY_TRIGGER_UNSUPPORTED',
      '$.trigger',
      triggerRaw
        ? 'Shopify Flow trigger could not be mapped to a webhook topic or schedule; configure the trigger in Studio.'
        : 'Shopify Flow document has no trigger; a manual trigger was added and must be replaced.',
      triggerRec?.sourceId,
      triggerId,
    );
  } else if (isScheduleLabel(triggerLabel)) {
    const triggerProps = normalizeProps(triggerRaw);
    const settings = isRecord(triggerRaw.settings) ? triggerRaw.settings : {};
    const schedule = isRecord(triggerRaw.schedule) ? triggerRaw.schedule : isRecord(triggerProps.schedule) ? triggerProps.schedule : { ...triggerProps, ...settings };
    const cronRaw = [triggerRaw.cron, triggerRaw.cronExpression, triggerProps.cron, triggerProps.cronExpression, schedule.cron, schedule.cronExpression].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    const zoneRaw = [triggerRaw.timezone, triggerRaw.timeZone, triggerProps.timezone, triggerProps.timeZone, triggerProps.time_zone, schedule.timezone, schedule.timeZone, schedule.time_zone].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    const zoneValid = zoneRaw === undefined || (zoneRaw.trim().length <= 64 && isValidIanaTimezone(zoneRaw));
    const scheduleEnvelopeSettings = isRecord(envelope.settings) ? envelope.settings : {};
    const inheritedZone = [scheduleEnvelopeSettings.timezone, envelope.timezone, envelope.timeZone, options.timezone].find(isValidIanaTimezone)?.trim();
    const invalidFields: string[] = [];
    const scheduleField = (key: string, min: number, max: number, fallback: number, altKey?: string): number => {
      const raw = schedule[key] ?? (altKey !== undefined ? schedule[altKey] : undefined);
      if (raw === undefined || raw === null) return fallback;
      const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{1,4}$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
      if (Number.isInteger(parsed) && parsed >= min && parsed <= max) return parsed;
      invalidFields.push(`${key}=${JSON.stringify(raw).slice(0, 32)}`);
      return fallback;
    };
    let cron: string | null = null;
    if (cronRaw && isValidFiveFieldCron(cronRaw.trim())) cron = cronRaw.trim();
    else if (!cronRaw) {
      const frequency = typeof schedule.frequency === 'string' ? schedule.frequency.toLowerCase() : '';
      const hour = scheduleField('hour', 0, 23, 0);
      const minute = scheduleField('minute', 0, 59, 0);
      const day = scheduleField('dayOfWeek', 0, 6, 1, 'day_of_week');
      scheduleField('interval', 1, 1, 1);
      scheduleField('every', 1, 1, 1);
      if (invalidFields.length > 0) cron = null;
      else if (frequency === 'hourly') cron = `${minute} * * * *`;
      else if (frequency === 'daily') cron = `${minute} ${hour} * * *`;
      else if (frequency === 'weekly') cron = `${minute} ${hour} * * ${day}`;
    }
    trigger = { id: triggerId, type: 'schedule', cron: cron ?? '0 * * * *', timezone: zoneValid && zoneRaw !== undefined ? zoneRaw.trim() : (inheritedZone ?? 'UTC') };
    if (zoneRaw === undefined && inheritedZone === undefined) {
      warnings.push({
        ...(triggerRec?.sourceId ? { stepId: triggerRec.sourceId } : {}),
        nodeId: triggerId,
        code: 'SHOPIFY_SCHEDULE_TIMEZONE_DEFAULTED',
        message: 'Scheduled trigger declares no timezone and none is configured in workflow settings.timezone or import options.timezone, so the schedule falls back to UTC; set the intended IANA timezone in Studio.',
      });
    }
    if (invalidFields.length > 0) {
      pushImportError(
        'SHOPIFY_SCHEDULE_FIELD_INVALID',
        '$.trigger.cron',
        `Scheduled trigger has out-of-range or unsupported fields (${invalidFields.join(', ')}); hour must be 0-23, minute 0-59, dayOfWeek 0-6 and repeat intervals other than 1 are not supported. Fix the schedule in Studio.`,
        triggerRec?.sourceId,
        triggerId,
      );
    }
    if (!zoneValid) {
      pushImportError(
        'SHOPIFY_SCHEDULE_TIMEZONE_INVALID',
        '$.trigger.timezone',
        `Scheduled trigger timezone "${zoneRaw.trim().slice(0, 64)}" is not a valid IANA timezone; set a valid timezone such as America/Chicago in Studio.`,
        triggerRec?.sourceId,
        triggerId,
      );
    }
    if (cron === null && invalidFields.length === 0) {
      pushImportError(
        'SHOPIFY_SCHEDULE_UNSUPPORTED',
        '$.trigger.cron',
        'Scheduled trigger could not be converted to a 5-field cron expression; configure the schedule in Studio.',
        triggerRec?.sourceId,
        triggerId,
      );
    }
  } else {
    const triggerMapping = canonicalTopicMapping(triggerLabel);
    triggerTopic = triggerMapping?.topic ?? null;
    if (triggerMapping?.fidelity === 'derived') {
      const approximationReason =
        triggerMapping.approximationReason ??
        `Shopify Flow trigger "${safePlaceholderText(triggerLabel, 120)}" is an approximate substitution mapped to webhook topic "${triggerTopic}"; add an explicit guard condition before activating.`;
      trigger = {
        id: triggerId,
        type: 'webhook',
        provider: 'shopify',
        topic: triggerTopic,
        eventTypes: [triggerTopic],
        manualReviewRequired: true,
        triggerApproximation: true,
        triggerFidelity: 'derived',
        sourceTrigger: safePlaceholderText(triggerLabel, 160),
        approximationReason: safePlaceholderText(approximationReason, 512),
      };
      warnings.push({
        ...(triggerRec?.sourceId ? { stepId: triggerRec.sourceId } : {}),
        nodeId: triggerId,
        code: 'SHOPIFY_TRIGGER_APPROXIMATION',
        message: approximationReason,
      });
    } else {
      trigger = { id: triggerId, type: 'webhook', provider: 'shopify', topic: triggerTopic, eventTypes: [triggerTopic] };
    }
    if (triggerTopic && !KNOWN_TOPICS.has(triggerTopic)) {
      warnings.push({
        stepId: triggerRec?.sourceId,
        nodeId: triggerId,
        code: 'SHOPIFY_TRIGGER_TOPIC_REVIEW',
        message: `Shopify webhook topic "${triggerTopic}" is not a commonly supported topic; confirm it exists for your API version.`,
      });
    }
  }
  const triggerFilterKeys = ['filter', 'filters', 'conditions', 'condition', 'predicate', 'where'];
  const hasTriggerFilter = (source: RecordValue | null): boolean => {
    if (source === null) return false;
    const holders = [source, ...(isRecord(source.settings) ? [source.settings] : [])];
    return holders.some(holder =>
      triggerFilterKeys.some(key => {
        const value = holder[key];
        if (value === undefined || value === null || value === '' || value === false) return false;
        if (Array.isArray(value)) return value.length > 0;
        if (isRecord(value)) return Object.keys(value).length > 0;
        return true;
      }),
    );
  };
  const triggerFilterBlocked =
    !triggerConflict && [...(triggerInput ? [triggerInput] : []), ...allTriggerRecs.map(rec => rec.raw)].some(hasTriggerFilter);
  if (triggerFilterBlocked) {
    pushImportError(
      'SHOPIFY_TRIGGER_FILTER_UNSUPPORTED',
      '$.trigger',
      'Shopify Flow trigger declares a filter or condition set that Archway Flows cannot attach to the trigger; every step was dropped and replaced with a disconnected placeholder instead of running the flow for events the filter would have excluded. Move the predicate into a first condition step or configure it in Studio.',
      triggerRec?.sourceId,
      triggerId,
    );
  }
  const isWebhookTrigger = trigger.type === 'webhook';
  const family = resourceFamily(triggerTopic);
  if (triggerRaw) mappedNodes += 1;
  if (triggerInput && !triggerRec) totalSourceNodes += 1;

  const loopPropsCache = new Map<string, { props: RecordValue; conflict: string | null }>();
  const loopPropsOf = (loop: StepRec): { props: RecordValue; conflict: string | null } => {
    let merged = loopPropsCache.get(loop.sourceId);
    if (merged === undefined) {
      merged = mergeLoopProps(loop.raw);
      loopPropsCache.set(loop.sourceId, merged);
    }
    return merged;
  };

  const loopVariableOf = (loop: StepRec): string => {
    const props = loopPropsOf(loop).props;
    const explicit = typeof props.variable === 'string' && SEGMENT_RE.test(props.variable) ? props.variable : undefined;
    if (explicit) return explicit;
    const list = typeof props.list === 'string' ? props.list : '';
    const last = list.replace(/[{}\s]/g, '').split('.').pop() ?? '';
    return last.endsWith('s') && last.length > 1 ? last.slice(0, -1) : last || 'item';
  };

  let stalePathProbe: Set<string> | null = null;
  let unrefreshedFieldProbe: Map<string, { readonly field: string; readonly tool: string }> | null = null;
  const loopResourceKinds = new Map<string, string>();
  let outerLoopAliasProbe: Set<string> | null = null;
  const refreshNodeIds = new Set<string>();
  let activeRefreshTarget: { readonly nodeId: string; readonly tool: string; readonly markUsed: () => void } | null = null;

  const actionKeyOfStep = (rec: StepRec): string => {
    const props = normalizeActionProps(rec.raw);
    const label = [rec.raw.task_id, rec.raw.taskId, rec.raw.action, rec.raw.actionId, rec.raw.handle, rec.raw.actionType, rec.raw.app, props.action, rec.raw.name].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    return label ? normalizeActionKey(label) : '';
  };

  const ACTION_ALIAS_KEYS: Readonly<Record<string, string>> = {
    runCode: 'run_code',
    run_code: 'run_code',
    getOrderData: 'get_order_data',
    get_order_data: 'get_order_data',
    getCustomerData: 'get_customer_data',
    get_customer_data: 'get_customer_data',
    getProductData: 'get_product_data',
    get_product_data: 'get_product_data',
    getInventoryData: 'get_inventory_data',
    get_inventory_data: 'get_inventory_data',
    holdFulfillmentOrder: 'hold_fulfillment_order',
    hold_fulfillment_order: 'hold_fulfillment_order',
  };

  const resolveActionAliasStep = (root: string, scope: string | null): StepRec | null => {
    const direct = steps.get(root);
    if (direct?.kind === 'ACTION' && !RESERVED_RESOURCE_ROOTS.has(root) && (direct.scope === scope || direct.scope === null || ancestorScopes(scope).includes(direct.scope))) {
      return direct;
    }
    const targetActionKey = own(ACTION_ALIAS_KEYS, root);
    if (targetActionKey === undefined) return null;
    const allowedScopes = new Set<string | null>([scope, null, ...ancestorScopes(scope)]);
    const matches = order.filter(
      rec => rec.kind === 'ACTION' && allowedScopes.has(rec.scope) && actionKeyOfStep(rec) === targetActionKey,
    );
    return matches.length === 1 ? matches[0]! : null;
  };

  const translatePath = (raw: string, scope: string | null): string | null => {
    const cleaned = raw
      .trim()
      .replace(/^\{\{\s*/, '')
      .replace(/\s*\}\}$/, '')
      .trim()
      .replace(/\[['"]([^'"]+)['"]\]/g, '.$1');
    if (!cleaned || /[|()\s'"[\]{}]/.test(cleaned)) return null;
    const segments = cleaned.split('.').filter(Boolean);
    if (segments.length === 0 || segments.length > 12) return null;
    if (segments.some(segment => !SEGMENT_RE.test(segment) || FORBIDDEN_KEYS.has(segment))) return null;
    const root = segments[0]!;
    const rest = segments.slice(1);
    let path: string;
    const loop = scope ? steps.get(scope) : undefined;
    const enclosingLoopAliases = new Set<string>();
    for (const outerId of ancestorScopes(loop?.scope ?? null)) {
      const outerLoop = steps.get(outerId);
      if (outerLoop?.kind === 'FOR_EACH') enclosingLoopAliases.add(loopVariableOf(outerLoop));
    }
    const actionTarget = resolveActionAliasStep(root, scope);
    if (loop && loopVariableOf(loop) !== root && enclosingLoopAliases.has(root)) {
      outerLoopAliasProbe?.add(root);
      return 'loop.item';
    }
    if (loop && loopVariableOf(loop) === root) {
      const restRest = isWebhookTrigger ? toRestPath(rest) : rest;
      if (restRest === null) return null;
      path = ['loop', 'item', ...restRest].join('.');
    } else if (actionTarget !== null) {
      const normalizedRest =
        actionKeyOfStep(actionTarget) === 'hold_fulfillment_order' &&
        ((rest.length === 1 && rest[0] === 'holdId') ||
          (rest.length === 2 && (rest[0] === 'fulfillmentHold' || rest[0] === 'fulfillment_hold') && rest[1] === 'id'))
          ? ['hold_id']
          : rest;
      path = ['steps', actionTarget.nodeId, 'output', ...normalizedRest].join('.');
    } else if (isWebhookTrigger && root === 'order' && rest.length === 1 && rest[0] === 'id' && (family === 'fulfillment' || family === 'refund' || family === 'draftOrder')) {
      path = 'trigger.payload.order_id';
    } else if (isWebhookTrigger && family !== null && (own(FAMILY_ROOTS, family))?.includes(root) === true) {
      const mappedRest = toRestPath(rest);
      if (mappedRest === null) return null;
      path = ['trigger', 'payload', ...mappedRest].join('.');
    } else if (!isWebhookTrigger) {
      return null;
    } else {
      const mappedAll = toRestPath(segments);
      if (mappedAll === null) return null;
      path = ['trigger', 'payload', ...mappedAll].join('.');
    }
    if (!isValidKernelPath(path)) return null;
    translatedExpressions += 1;
    if (stalePathProbe !== null && isMutablePayloadPath(path, loop ? loopResourceKinds.get(loop.sourceId) : undefined)) {
      if (activeRefreshTarget !== null && (path === 'trigger.payload' || path.startsWith('trigger.payload.'))) {
        const allowedFields = own(SHOPIFY_REFRESHED_RESOURCE_FIELDS, activeRefreshTarget.tool);
        if (path === 'trigger.payload') {
          activeRefreshTarget.markUsed();
          path = `steps.${activeRefreshTarget.nodeId}.output`;
        } else {
          const relPath = path.slice('trigger.payload.'.length);
          const topField = relPath.split('.')[0]!;
          if (allowedFields !== undefined && !allowedFields.has(topField)) {
            unrefreshedFieldProbe?.set(path, { field: topField, tool: activeRefreshTarget.tool });
          } else {
            activeRefreshTarget.markUsed();
            path = `steps.${activeRefreshTarget.nodeId}.output.${relPath}`;
          }
        }
      } else {
        stalePathProbe.add(path);
      }
    }
    return path;
  };

  const translateTemplate = (raw: string, scope: string | null): unknown => {
    if (raw.includes('{%')) return null;
    const matches = [...raw.matchAll(/\{\{([^{}]*)\}\}/g)];
    if (matches.length === 0) return raw.includes('{{') ? null : raw;
    const parts: string[] = [];
    let cursor = 0;
    for (const match of matches) {
      const index = match.index ?? 0;
      if (index > cursor) parts.push(quoteLiteral(raw.slice(cursor, index)));
      const inner = (match[1] ?? '').trim();
      const innerSegments = inner.replace(/\[['"]([^'"]+)['"]\]/g, '.$1').split('.').filter(Boolean);
      if (innerSegments.length > 1 && innerSegments.slice(1).some(seg => seg === 'size' || seg === 'first' || seg === 'last')) {
        return null;
      }
      const path = translatePath(inner, scope);
      if (path === null) return null;
      parts.push(path);
      cursor = index + match[0].length;
    }
    if (cursor < raw.length) parts.push(quoteLiteral(raw.slice(cursor)));
    if (raw.replace(/\{\{[^{}]*\}\}/g, '').includes('{{')) return null;
    if (parts.length === 1 && matches.length === 1 && matches[0]![0] === raw.trim()) return { $expr: parts[0]! };
    return { $expr: `concat(${parts.join(', ')})` };
  };

  let stepLiquid: StepLiquid | null = null;

  const translateText = (raw: string, scope: string | null): unknown => {
    const countBefore = translatedExpressions;
    const direct = translateTemplate(raw, scope);
    const liquid = stepLiquid;
    if (liquid === null || !/\{[{%]/.test(raw)) return direct;
    if (direct !== null) {
      const { $expr: expression } = direct as { $expr: string };
      if (scanRawSecrets(raw).length === 0) liquid.translations.set(raw, { source: raw, targetKind: 'expr', expression, warnings: [] });
      return direct;
    }
    const countAfter = translatedExpressions;
    translatedExpressions = countBefore;
    const nowPath = trigger.type === 'webhook' ? 'trigger.receivedAt' : trigger.type === 'schedule' ? 'trigger.scheduledAt' : null;
    const isCommaTagPath = (resolved: string): boolean => {
      if (/^trigger\.payload\.(?:.*\.)?tags$/.test(resolved)) return true;
      const segs = resolved.split('.');
      return segs[0] === 'steps' && segs[2] === 'output' && refreshNodeIds.has(segs[1]!) && segs.at(-1) === 'tags';
    };
    const translated = translateLiquidTemplate(raw, {
      resolvePath: path => {
        const resolved = translatePath(path, scope);
        return resolved !== null && isCommaTagPath(resolved) ? { path: resolved, commaSeparatedList: true } : resolved;
      },
      nowPath: stalePathProbe === null ? nowPath : null,
      normalizePropertyPath: segments => (isWebhookTrigger ? toRestPath(segments) : segments),
    });
    const translation = translated.liquidTranslations[0]!;
    liquid.translations.set(raw, translation);
    if (translated.mode === 'unsupported') {
      translatedExpressions = countAfter;
      return null;
    }
    if (translated.mode === 'expr') return { $expr: translated.expression };
    let helper = liquid.helpers.get(raw);
    if (helper === undefined) {
      helper = {
        id: toSafeNodeId(`${liquid.nodeId}_liquid`, usedIds),
        type: 'code',
        title: `${liquid.title.slice(0, 140)} Liquid text`,
        language: 'javascript',
        code: translated.jsCode,
        input: translated.input,
        limits: PARSE_CODE_LIMITS,
        sideEffects: 'none',
      };
      liquid.helpers.set(raw, helper);
    }
    return { $expr: `steps.${String(helper.id)}.output.value` };
  };

  const withLiquidHelpers = (rec: StepRec, step: EmittedStep, liquid: StepLiquid): EmittedStep => {
    if (liquid.translations.size === 0) return step;
    const emitted = JSON.stringify(step.nodes);
    const helpers: RecordValue[] = [];
    for (const [raw, translation] of liquid.translations) {
      const helper = liquid.helpers.get(raw);
      const reference = helper === undefined ? translation.expression : `steps.${String(helper.id)}.output.value`;
      if (reference !== undefined && !emitted.includes(JSON.stringify(reference).slice(1, -1))) continue;
      liquidTranslations.push(translation);
      if (helper === undefined) continue;
      helpers.push(helper);
      warnings.push({
        stepId: rec.sourceId,
        nodeId: String(helper.id),
        code: 'SHOPIFY_LIQUID_TRANSLATED',
        message: [`Translated a Liquid template on "${rec.title}" into the code step "${String(helper.id)}".`, ...translation.warnings].join(' '),
      });
    }
    if (helpers.length === 0) return step;
    const targets = [...helpers.slice(1).map(helper => String(helper.id)), step.entry];
    return {
      ...step,
      entry: String(helpers[0]!.id),
      nodes: [...helpers, ...step.nodes],
      edges: [...helpers.map((helper, index) => ({ from: String(helper.id), port: 'out', to: targets[index]! })), ...step.edges],
    };
  };

  const hasReservedKey = (value: unknown, depth = 0): boolean => {
    if (value === null || typeof value !== 'object') return false;
    if (depth > MAX_TREE_DEPTH) return true;
    if (Array.isArray(value)) return value.some(entry => hasReservedKey(entry, depth + 1));
    return Object.entries(value).some(([key, entry]) => RESERVED_EXPRESSION_KEYS.includes(key) || hasReservedKey(entry, depth + 1));
  };

  const secretSafe = (value: unknown, label: string, stepId: string, nodeId: string): boolean => {
    if (scanRawSecrets(value).length === 0) return true;
    strippedCredentials += 1;
    warnings.push({
      stepId,
      nodeId,
      code: 'SHOPIFY_SECRET_STRIPPED',
      message: `Dropped ${label} on step "${stepId}" because it contained a raw credential. Use a $secretRef or Archway Connect profile instead.`,
    });
    return false;
  };

  const filterFailClosed: RecordValue = { op: 'exists', path: 'trigger', value: false };

  const buildLeaf = (leaf: RecordValue, scope: string | null, reasons: string[], context: ConditionContext): RecordValue | null => {
    const lhsUnwrapped = isRecord(leaf.lhs) ? (leaf.lhs.value ?? leaf.lhs.path ?? leaf.lhs.field ?? leaf.lhs.variable) : leaf.lhs;
    const fieldRaw = [leaf.field, leaf.path, leaf.left, leaf.leftOperand, lhsUnwrapped, leaf.property, leaf.variable, leaf.subject].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    const opRaw = [leaf.operator, leaf.comparator, leaf.op, leaf.condition, leaf.comparison, leaf.operation, leaf.type].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    if (!fieldRaw || !opRaw) {
      reasons.push('condition is missing a field or operator');
      return null;
    }
    const path = translatePath(fieldRaw, scope);
    if (path === null || path.split('.').length > 8) {
      reasons.push(`variable "${fieldRaw}" cannot be resolved to a payload path`);
      return null;
    }
    const op = normalizeOperator(opRaw);
    const rhsUnwrapped = isRecord(leaf.rhs) && Object.hasOwn(leaf.rhs, 'value') ? leaf.rhs.value : leaf.rhs;
    const valueRaw = leaf.value ?? leaf.right ?? leaf.rightOperand ?? rhsUnwrapped ?? leaf.operand ?? leaf.values;
    const segments = path.split('.');
    const lastSegment = segments[segments.length - 1]!;
    const isRefreshedOutput = segments[0] === 'steps' && segments[2] === 'output' && refreshNodeIds.has(segments[1]!);
    const inPayload = path.startsWith('trigger.payload.') || path.startsWith('loop.item.') || isRefreshedOutput;
    const enumTable = inPayload ? own(REST_STATUS_ENUMS, lastSegment) : undefined;
    const enumValue = (raw: unknown): unknown => {
      if (typeof raw !== 'string' || enumTable === undefined) return raw;
      const key = raw.trim().toUpperCase();
      return Object.hasOwn(enumTable, key) ? enumTable[key] : raw;
    };
    const presenceGuard = (): RecordValue => {
      let key = context.presence.get(path);
      if (key === undefined) {
        key = context.presenceId(context.presence.size);
        context.presence.set(path, key);
      }
      return { op: 'eq', path: `steps.${key}.output.present`, value: true };
    };
    const emptyNode = (): RecordValue => ({
      op: 'or',
      children: [
        { op: 'exists', path, value: false },
        { op: 'eq', path, value: '' },
        { op: 'none', path, where: { op: 'or', children: [{ op: 'exists', path: 'id', value: true }, { op: 'exists', path: 'id', value: false }] } },
      ],
    });
    if (['isempty', 'empty', 'isblank', 'isnotset', 'doesnotexist'].includes(op)) return emptyNode();
    if (['isnotempty', 'notempty', 'isnotblank', 'isset', 'exists'].includes(op)) return { op: 'not', child: emptyNode() };
    if (typeof valueRaw === 'string' && /\{\{|\{%/.test(valueRaw)) {
      context.dynamicValues.push(valueRaw);
      reasons.push(`comparison against dynamic value "${valueRaw}" for operator "${opRaw}"`);
      return null;
    }
    const isMoney = MONEY_FIELDS.has(lastSegment) && inPayload;
    const gidType = (): string | null => {
      if (segments[0] === 'loop' && segments.length === 3 && lastSegment === 'id') {
        const loop = scope ? steps.get(scope) : undefined;
        if (loop === undefined) return null;
        const loopProps = loopPropsOf(loop).props;
        const list = typeof loopProps.list === 'string' ? loopProps.list : '';
        const tail = list.replace(/[{}\s]/g, '').split('.').pop() ?? '';
        const snake = tail.replace(/[A-Z]/g, ch => `_${ch.toLowerCase()}`);
        return own(LOOP_ITEM_GID_TYPES, snake) ?? null;
      }
      if (isRefreshedOutput && lastSegment === 'id' && segments.length === 4) {
        return own(GID_RESOURCE_TYPES, (triggerTopic ?? '').split('/')[0] ?? '') ?? null;
      }
      return expectedGidType(segments, triggerTopic);
    };
    const isIdField = inPayload && (lastSegment === 'id' || lastSegment.endsWith('_id')) && lastSegment !== 'admin_graphql_api_id';
    const moneyPath = (): string => {
      let key = context.money.get(path);
      if (key === undefined) {
        key = `m${context.money.size}`;
        context.money.set(path, key);
      }
      warnings.push({
        code: 'SHOPIFY_MONEY_STRING_PARSED',
        message: `Numeric comparison on "${fieldRaw}" parses the REST decimal string into a number first; unparseable amounts fail closed.`,
      });
      return `steps.${context.parseId()}.output.values.${key}`;
    };
    const moneyCheck = (comparison: string, value: number | number[]): RecordValue => {
      const parsedPath = moneyPath();
      const lastDot = parsedPath.lastIndexOf('.');
      const okPath = `${parsedPath.slice(0, lastDot)}.ok_${parsedPath.slice(lastDot + 1)}`;
      const guard: RecordValue = { op: 'eq', path: okPath, value: true };
      const core: RecordValue = Array.isArray(value) ? choiceNode(comparison === 'not_in' ? 'not_in' : 'in', parsedPath, value) : { op: comparison, path: parsedPath, value };
      const node: RecordValue = { op: 'and', children: [guard, core] };
      context.guarded.set(node, { guards: [guard], core });
      return node;
    };
    if (['isoneof', 'oneof', 'in', 'isnotoneof', 'notoneof', 'notin'].includes(op)) {
      const dynamicEntry = Array.isArray(valueRaw) ? valueRaw.find(v => typeof v === 'string' && /\{\{|\{%/.test(v)) : undefined;
      if (typeof dynamicEntry === 'string') {
        context.dynamicValues.push(dynamicEntry);
        reasons.push(`comparison against dynamic list value "${dynamicEntry}" for operator "${opRaw}"`);
        return null;
      }
      if (!Array.isArray(valueRaw) || valueRaw.length === 0 || valueRaw.some(v => typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')) {
        reasons.push(`operator "${opRaw}" requires a non-empty list of scalar values`);
        return null;
      }
      const listValues = valueRaw.map(enumValue);
      if (listValues.includes(null)) {
        if (lastSegment !== 'fulfillment_status') {
          reasons.push(`operator "${opRaw}" cannot match a null status value`);
          return null;
        }
        const seenValues = new Set<string>();
        const nonNullValues: unknown[] = [];
        for (const entry of listValues) {
          const normalized = entry === null ? 'unfulfilled' : entry;
          const dedupeKey = `${typeof normalized}:${String(normalized)}`;
          if (seenValues.has(dedupeKey)) continue;
          seenValues.add(dedupeKey);
          nonNullValues.push(normalized);
        }
        const guard = presenceGuard();
        const isNotList = op.includes('not');
        if (isNotList) {
          const notInCore: RecordValue =
            nonNullValues.length === 1
              ? { op: 'neq', path, value: nonNullValues[0] }
              : choiceNode('not_in', path, nonNullValues);
          const core: RecordValue = { op: 'and', children: [notInCore, { op: 'neq', path, value: null }] };
          const node: RecordValue = { ...core };
          context.guarded.set(node, { guards: [guard], core });
          return node;
        }
        const inCore: RecordValue =
          nonNullValues.length === 1
            ? { op: 'eq', path, value: nonNullValues[0] }
            : choiceNode('in', path, nonNullValues);
        const core: RecordValue = { op: 'or', children: [inCore, { op: 'eq', path, value: null }] };
        const node: RecordValue = {
          op: 'or',
          children: [inCore, { op: 'and', children: [guard, { op: 'eq', path, value: null }] }],
        };
        context.guarded.set(node, { guards: [guard], core });
        return node;
      }
      if (isIdField) {
        const idType = gidType();
        if (listValues.length > MAX_ID_MEMBERSHIP_CHOICES) {
          context.filterTooLarge = true;
          reasons.push(`membership list for operator "${opRaw}" on "${fieldRaw}" has ${listValues.length} entries, above the ${MAX_ID_MEMBERSHIP_CHOICES} entry limit`);
          return null;
        }
        const seenChoices = new Set<string>();
        const expanded = listValues.flatMap(v => idForms(v, idType)).filter(v => {
          const key = `${typeof v}:${String(v)}`;
          if (seenChoices.has(key)) return false;
          seenChoices.add(key);
          return true;
        });
        return choiceNode(op.includes('not') ? 'not_in' : 'in', path, expanded);
      }
      if (isMoney) {
        const moneyValues = listValues.map(v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : null));
        if (moneyValues.some(v => v === null)) {
          context.moneyInvalid = true;
          reasons.push(`money list for operator "${opRaw}" on "${fieldRaw}" contains a non-numeric entry`);
          return null;
        }
        return moneyCheck(op.includes('not') ? 'not_in' : 'in', moneyValues as number[]);
      }
      return choiceNode(op.includes('not') ? 'not_in' : 'in', path, listValues);
    }
    const scalar = typeof valueRaw === 'string' || typeof valueRaw === 'boolean' || (typeof valueRaw === 'number' && Number.isFinite(valueRaw));
    const numeric = (): number | null => {
      if (typeof valueRaw === 'number' && Number.isFinite(valueRaw)) return valueRaw;
      if (typeof valueRaw === 'string' && /^-?\d+(?:\.\d+)?$/.test(valueRaw.trim())) return Number(valueRaw.trim());
      return null;
    };
    const isEqual = ['equalto', 'equals', 'equal', 'eq', 'is'].includes(op);
    const isNotEqual = ['notequalto', 'notequals', 'notequal', 'ne', 'neq', 'isnot'].includes(op);
    if ((isEqual || isNotEqual) && isMoney) {
      const amount = numeric();
      if (amount === null) {
        context.moneyInvalid = true;
        reasons.push(`money comparison on "${fieldRaw}" requires a finite numeric amount`);
        return null;
      }
      return moneyCheck(isEqual ? 'eq' : 'neq', amount);
    }
    if ((isEqual || isNotEqual) && enumTable !== undefined && typeof valueRaw === 'string') {
      const mapped = enumValue(valueRaw);
      if (mapped !== null) return { op: isEqual ? 'eq' : 'neq', path, value: mapped };
      const guard = presenceGuard();
      if (lastSegment === 'fulfillment_status') {
        if (isNotEqual) {
          const core: RecordValue = {
            op: 'and',
            children: [
              { op: 'neq', path, value: 'unfulfilled' },
              { op: 'neq', path, value: null },
            ],
          };
          const node: RecordValue = { ...core };
          context.guarded.set(node, { guards: [guard], core });
          return node;
        }
        const core: RecordValue = {
          op: 'or',
          children: [
            { op: 'eq', path, value: 'unfulfilled' },
            { op: 'eq', path, value: null },
          ],
        };
        const node: RecordValue = {
          op: 'or',
          children: [
            { op: 'eq', path, value: 'unfulfilled' },
            { op: 'and', children: [guard, { op: 'eq', path, value: null }] },
          ],
        };
        context.guarded.set(node, { guards: [guard], core });
        return node;
      }
      const core: RecordValue = { op: isEqual ? 'eq' : 'neq', path, value: null };
      const node: RecordValue = { op: 'and', children: [guard, core] };
      context.guarded.set(node, { guards: [guard], core });
      return node;
    }
    if ((isEqual || isNotEqual) && isIdField && scalar) {
      const forms = idForms(valueRaw, gidType());
      if (forms.length > 1) return { op: isEqual ? 'in' : 'not_in', path, values: forms };
      return { op: isEqual ? 'eq' : 'neq', path, value: forms[0] };
    }
    if (isEqual && scalar) return { op: 'eq', path, value: valueRaw };
    if (isNotEqual && scalar) return { op: 'neq', path, value: valueRaw };
    const comparisons: Record<string, string> = {
      greaterthan: 'gt',
      gt: 'gt',
      greaterthanorequal: 'gte',
      greaterthanorequalto: 'gte',
      gte: 'gte',
      lessthan: 'lt',
      lt: 'lt',
      lessthanorequal: 'lte',
      lessthanorequalto: 'lte',
      lte: 'lte',
    };
    const comparison = own(comparisons, op);
    if (comparison) {
      const number = numeric();
      if (number === null) {
        if (isMoney) context.moneyInvalid = true;
        reasons.push(`operator "${opRaw}" requires a numeric value`);
        return null;
      }
      if (isMoney) return moneyCheck(comparison, number);
      warnings.push({
        code: 'SHOPIFY_NUMERIC_COMPARISON_REVIEW',
        message: `Numeric comparison on "${fieldRaw}" only matches payload fields delivered as JSON numbers; string amounts fail closed.`,
      });
      return { op: comparison, path, value: number };
    }
    const isTags = lastSegment === 'tags' && inPayload;
    const tagMembership = (value: string): RecordValue => {
      let key = context.tags.get(path);
      if (key === undefined) {
        key = `t${context.tags.size}`;
        context.tags.set(path, key);
      }
      warnings.push({
        code: 'SHOPIFY_TAGS_EXACT_MATCH',
        message: `Tag check on "${fieldRaw}" splits the comma-separated Shopify tags and compares whole tags case-insensitively instead of matching substrings.`,
      });
      return { op: 'contains', path: `steps.${context.parseId()}.output.lists.${key}`, value: value.trim().toLowerCase() };
    };
    if (['includes', 'contains'].includes(op) && typeof valueRaw === 'string') {
      return isTags ? tagMembership(valueRaw) : { op: 'contains', path, value: valueRaw };
    }
    if (['doesnotinclude', 'doesnotcontain', 'notincludes', 'notcontains'].includes(op) && typeof valueRaw === 'string') {
      return { op: 'not', child: isTags ? tagMembership(valueRaw) : { op: 'contains', path, value: valueRaw } };
    }
    if (['startswith', 'beginswith'].includes(op) && typeof valueRaw === 'string') return { op: 'starts_with', path, value: valueRaw };
    if (['doesnotstartwith', 'doesnotstartswith', 'notstartswith'].includes(op) && typeof valueRaw === 'string') return { op: 'not', child: { op: 'starts_with', path, value: valueRaw } };
    if (['endswith'].includes(op) && typeof valueRaw === 'string') return { op: 'ends_with', path, value: valueRaw };
    if (['doesnotendwith', 'doesnotendswith', 'notendswith'].includes(op) && typeof valueRaw === 'string') return { op: 'not', child: { op: 'ends_with', path, value: valueRaw } };
    reasons.push(`operator "${opRaw}" is not supported for the provided value`);
    return null;
  };

  const buildCondition = (node: unknown, scope: string | null, reasons: string[], budget: ConditionContext): RecordValue | null => {
    budget.left -= 1;
    if (budget.left < 0) {
      reasons.push('condition tree exceeds the supported size');
      return null;
    }
    if (Array.isArray(node)) return buildCondition({ conditions: node }, scope, reasons, budget);
    if (!isRecord(node)) {
      reasons.push('condition is not an object');
      return null;
    }
    if (Array.isArray(node.and)) return buildCondition({ combinator: 'AND', conditions: node.and }, scope, reasons, budget);
    if (Array.isArray(node.or)) return buildCondition({ combinator: 'OR', conditions: node.or }, scope, reasons, budget);
    if (node.not !== undefined && (Array.isArray(node.not) || isRecord(node.not))) {
      return buildCondition({ combinator: 'NOT', conditions: Array.isArray(node.not) ? node.not : [node.not] }, scope, reasons, budget);
    }
    const children = firstArray(node, ...CONDITION_CHILD_KEYS);
    if (children === null) return buildLeaf(node, scope, reasons, budget);
    const explicitCombinator = explicitCombinatorOf(node);
    if (typeof node.type === 'string' && own(COMBINATORS, node.type.trim().toUpperCase()) === undefined) {
      budget.unsupportedGroupTypes.push(node.type);
      reasons.push(`condition group type "${node.type.slice(0, 32)}" is not supported; use AND, ALL, OR, ANY or NOT`);
      return null;
    }
    const typeCombinator = typeof node.type === 'string' ? node.type : undefined;
    const combinatorRaw = explicitCombinator ?? typeCombinator;
    const op = combinatorRaw === undefined ? 'and' : own(COMBINATORS, combinatorRaw.trim().toUpperCase());
    if (op === undefined) {
      budget.unsupportedCombinators.push(combinatorRaw ?? '');
      reasons.push(`condition combinator "${String(combinatorRaw).slice(0, 32)}" is not supported; use AND, OR or NOT`);
      return null;
    }
    if (children.length === 0) {
      reasons.push('condition group has no conditions');
      return null;
    }
    const built: RecordValue[] = [];
    for (const child of children) {
      const entry = buildCondition(child, scope, reasons, budget);
      if (entry === null) return null;
      built.push(entry);
    }
    if (op === 'not') {
      const guards: RecordValue[] = [];
      const stripGuards = (value: RecordValue): RecordValue => {
        const info = budget.guarded.get(value);
        if (info) {
          for (const guard of info.guards) if (!guards.some(existing => existing.path === guard.path)) guards.push(guard);
          return info.core === value ? value : stripGuards(info.core);
        }
        if (Array.isArray(value.children)) return { ...value, children: value.children.map(child => stripGuards(child as RecordValue)) };
        if (isRecord(value.child)) return { ...value, child: stripGuards(value.child) };
        return value;
      };
      const inner = stripGuards(built.length === 1 ? built[0]! : { op: 'and', children: built });
      const negated: RecordValue = { op: 'not', child: inner };
      if (guards.length === 0) return negated;
      const hoisted: RecordValue = { op: 'and', children: [...guards, negated] };
      budget.guarded.set(hoisted, { guards, core: negated });
      return hoisted;
    }
    return built.length === 1 ? built[0]! : { op, children: built };
  };

  const loopDepthOf = (scope: string | null): number => {
    const seen = new Set<string>();
    let depth = 0;
    let cursor = scope;
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      depth += 1;
      cursor = steps.get(cursor)?.scope ?? null;
    }
    return depth;
  };

  const idempotencyFor = (nodeId: string, scope: string | null): RecordValue => {
    if (loopDepthOf(scope) > 1) {
      pushImportError(
        'SHOPIFY_NESTED_LOOP_WRITE_UNSUPPORTED',
        `$.nodes.${nodeId}.idempotencyKey`,
        `Write "${nodeId}" runs inside nested for_each loops, and only the innermost loop.index is available, so its idempotency key would collide across outer iterations; move the write out of the nested loop or make it idempotent.`,
        undefined,
        nodeId,
      );
    }
    return {
      $expr: scope === null ? `concat('${slug}:${nodeId}:', ${KEY_EXPR})` : `concat('${slug}:${nodeId}:', ${KEY_EXPR}, ':', loop.index)`,
    };
  };

  const defaultResourceId = (resource: ActionSpec['resource']): string | null => {
    if (resource === 'order') {
      if (family === 'order') return CANONICAL_PAYLOAD_ID_EXPR;
      if (family === 'fulfillment' || family === 'refund' || family === 'draftOrder') return 'trigger.payload.order_id';
      return null;
    }
    if (resource === 'customer') {
      if (family === 'customer') return CANONICAL_PAYLOAD_ID_EXPR;
      if (family === 'order' || family === 'draftOrder') return CANONICAL_CUSTOMER_PAYLOAD_ID_EXPR;
      return null;
    }
    if (resource === 'product') return family === 'product' ? CANONICAL_PAYLOAD_ID_EXPR : null;
    if (resource === 'fulfillment_order') return family === 'fulfillmentOrder' ? CANONICAL_PAYLOAD_ID_EXPR : null;
    return null;
  };

  const stringifyId = (value: unknown): unknown => {
    if (!isRecord(value) || typeof value.$expr !== 'string') return value;
    const expr = value.$expr;
    if (expr === 'trigger.payload.id' || expr === 'str(trigger.payload.id)') {
      return { $expr: CANONICAL_PAYLOAD_ID_EXPR };
    }
    if (expr === 'trigger.payload.customer.id' || expr === 'str(trigger.payload.customer.id)') {
      return { $expr: CANONICAL_CUSTOMER_PAYLOAD_ID_EXPR };
    }
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(expr)) return value;
    const last = expr.split('.').pop()!;
    if (last === 'admin_graphql_api_id') return value;
    return last === 'id' || last.endsWith('_id') ? { $expr: `str(${expr})` } : value;
  };

  const asStringExpr = (value: unknown): unknown =>
    isRecord(value) &&
    typeof value.$expr === 'string' &&
    !/^(?:concat|str)\(/.test(value.$expr) &&
    value.$expr !== CANONICAL_PAYLOAD_ID_EXPR &&
    value.$expr !== CANONICAL_CUSTOMER_PAYLOAD_ID_EXPR
      ? { $expr: `str(${value.$expr})` }
      : value;

  const metafieldOwnerId = (
    gidType: 'Order' | 'Customer' | 'Product' | 'Shop' | 'Company',
    rawId: unknown,
  ): unknown => {
    if (rawId === undefined || rawId === null) return undefined;
    if (typeof rawId === 'number' && Number.isFinite(rawId)) return `gid://shopify/${gidType}/${String(rawId)}`;
    if (typeof rawId === 'string') {
      const trimmed = rawId.trim();
      if (!trimmed) return undefined;
      return trimmed.startsWith('gid://shopify/') ? trimmed : `gid://shopify/${gidType}/${trimmed}`;
    }
    if (isRecord(rawId) && typeof rawId.$expr === 'string') {
      const expr = rawId.$expr;
      if (expr === CANONICAL_PAYLOAD_ID_EXPR) {
        return {
          $expr: `coalesce(trigger.payload.admin_graphql_api_id, concat('gid://shopify/${gidType}/', str(trigger.payload.id)))`,
        };
      }
      if (expr === CANONICAL_CUSTOMER_PAYLOAD_ID_EXPR) {
        return {
          $expr: `coalesce(trigger.payload.customer.admin_graphql_api_id, concat('gid://shopify/${gidType}/', str(trigger.payload.customer.id)))`,
        };
      }
      if (expr.includes('gid://shopify/') || expr.includes('admin_graphql_api_id')) return rawId;
      if (/^(?:str\()?(?:trigger\.payload\.(?:id|order_id|customer\.id)|steps\.[A-Za-z0-9_]+\.output\.id)\)?$/.test(expr)) {
        const strExpr = expr.startsWith('str(') ? expr : `str(${expr})`;
        return { $expr: `concat('gid://shopify/${gidType}/', ${strExpr})` };
      }
      return rawId;
    }
    return rawId;
  };

  const tagsOf = (value: unknown, scope: string | null, isSafe: (translated: unknown) => boolean): unknown[] | null | 'too_large' | 'secret' => {
    const list = Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? splitTagList(value)
        : [];
    const out: unknown[] = [];
    for (const entry of list) {
      if (typeof entry !== 'string') return null;
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const translated = translateText(trimmed, scope);
      if (translated === null) return null;
      if (!isSafe(translated)) return 'secret';
      out.push(asStringExpr(translated));
    }
    if (out.length > 50) return 'too_large';
    return out.length > 0 ? out : null;
  };

  const ACTIONS: Record<string, ActionSpec> = {
    add_order_tags: {
      tool: 'shopify_add_order_tag',
      sideEffects: 'idempotent',
      resource: 'order',
      perTag: { idKey: 'order_id' },
      build: (r, id) => ({ order_id: id, tags: r.tags('tags', 'tag') }),
    },
    remove_order_tags: {
      tool: 'shopify_remove_order_tags',
      sideEffects: 'idempotent',
      resource: 'order',
      build: (r, id) => ({ order_id: id, tags: r.tags('tags', 'tag') }),
    },
    add_customer_tags: {
      tool: 'shopify_add_customer_tags',
      sideEffects: 'idempotent',
      resource: 'customer',
      build: (r, id) => ({ customer_id: id, tags: r.tags('tags', 'tag') }),
    },
    remove_customer_tags: {
      tool: 'shopify_remove_customer_tags',
      sideEffects: 'idempotent',
      resource: 'customer',
      build: (r, id) => ({ customer_id: id, tags: r.tags('tags', 'tag') }),
    },
    add_product_tags: {
      tool: 'shopify_add_product_tags',
      sideEffects: 'idempotent',
      resource: 'product',
      build: (r, id) => ({ product_id: id, tags: r.tags('tags', 'tag') }),
    },
    remove_product_tags: {
      tool: 'shopify_remove_product_tags',
      sideEffects: 'idempotent',
      resource: 'product',
      build: (r, id) => ({ product_id: id, tags: r.tags('tags', 'tag') }),
    },
    update_order_note: {
      tool: 'shopify_update_order_note',
      sideEffects: 'idempotent',
      resource: 'order',
      aliases: [['note', 'text', 'value']],
      build: (r, id) => ({ order_id: id, note: r.text('note', 'note', 'text', 'value') }),
    },
    hold_fulfillment_order: {
      tool: 'shopify_hold_fulfillment_order',
      sideEffects: 'non_idempotent',
      resource: 'fulfillment_order',
      aliases: [['reasonNotes', 'notes', 'note']],
      build: (r, id) => ({
        fulfillment_order_id: id,
        reason: typeof r.get('reason') === 'string' ? String(r.get('reason')).trim().toUpperCase() : 'OTHER',
        reason_notes: r.text('reason notes', 'reasonNotes', 'notes', 'note'),
      }),
    },
    release_fulfillment_order_hold: {
      tool: 'shopify_release_fulfillment_order_hold',
      sideEffects: 'idempotent',
      resource: 'fulfillment_order',
      aliases: [
        ['holdId', 'hold_id', 'fulfillmentHoldId', 'fulfillment_hold_id', 'fulfillmentOrderHoldId', 'fulfillment_order_hold_id'],
        ['holdIds', 'hold_ids', 'fulfillmentHoldIds', 'fulfillment_hold_ids', 'fulfillmentOrderHoldIds', 'fulfillment_order_hold_ids'],
        ['releaseAll', 'release_all'],
      ],
      build: (_r, id) => ({ fulfillment_order_id: id }),
    },
    cancel_order: {
      tool: 'shopify_cancel_order',
      sideEffects: 'non_idempotent',
      governed: true,
      resource: 'order',
      build: (r, id) => ({
        order_id: id,
        reason: typeof r.get('reason', 'cancelReason') === 'string' ? String(r.get('reason', 'cancelReason')).trim().toUpperCase() : 'OTHER',
        restock: r.get('restock', 'restockItems') === true,
        notify_customer: r.get('notifyCustomer', 'notify_customer', 'notify', 'sendNotification') === true,
      }),
    },
    create_draft_order: {
      tool: 'shopify_create_draft_order',
      sideEffects: 'non_idempotent',
      resource: 'none',
      aliases: [
        ['lineItems', 'line_items', 'lineItem', 'items'],
        ['customerId', 'customer_id'],
        ['shippingAddress', 'shipping_address'],
        ['appliedDiscount', 'applied_discount', 'discount', 'discounts'],
        ['customAttributes', 'custom_attributes'],
      ],
      build: r => {
        const out: RecordValue = {
          email: r.text('email', 'email'),
          note: r.text('note', 'note'),
          tags: r.optionalTags('tags'),
        };
        const explicitCustomerId = r.text('customer id', 'customerId', 'customer_id');
        if (explicitCustomerId !== undefined) {
          out.customer_id =
            typeof explicitCustomerId === 'number'
              ? String(explicitCustomerId)
              : asStringExpr(stringifyId(explicitCustomerId));
        }
        const rawCustomer = r.get('customer');
        if (rawCustomer !== undefined && rawCustomer !== null) {
          if (typeof rawCustomer === 'string' || typeof rawCustomer === 'number') {
            const customerText = r.text('customer id', 'customer');
            if (out.customer_id === undefined && customerText !== undefined) {
              out.customer_id =
                typeof customerText === 'number' ? String(customerText) : asStringExpr(stringifyId(customerText));
            }
          } else {
            const customerObj = r.structured('customer', 'customer');
            if (isRecord(customerObj)) {
              if (out.customer_id === undefined && customerObj.id !== undefined && customerObj.id !== null) {
                out.customer_id =
                  typeof customerObj.id === 'number'
                    ? String(customerObj.id)
                    : asStringExpr(stringifyId(customerObj.id));
              }
              if (out.email === undefined && customerObj.email !== undefined && customerObj.email !== null) {
                out.email = asStringExpr(customerObj.email);
              }
            }
          }
        }
        const lineItems = r.structured('line_items', 'lineItems', 'line_items', 'lineItem', 'items');
        if (lineItems !== undefined) out.line_items = normalizeDraftOrderLineItems(lineItems, value => asStringExpr(stringifyId(value)));
        const shippingAddress = r.structured('shipping_address', 'shippingAddress', 'shipping_address');
        if (shippingAddress !== undefined) out.shipping_address = normalizeDraftOrderAddress(shippingAddress);
        const appliedDiscount = r.structured('applied_discount', 'appliedDiscount', 'applied_discount', 'discount', 'discounts');
        if (appliedDiscount !== undefined) out.applied_discount = normalizeDraftOrderDiscount(appliedDiscount);
        const customAttributes = r.structured('custom_attributes', 'customAttributes', 'custom_attributes');
        if (customAttributes !== undefined) out.custom_attributes = normalizeDraftOrderCustomAttributes(customAttributes);
        return out;
      },
    },
    archive_order: {
      tool: 'shopify_archive_order',
      sideEffects: 'idempotent',
      resource: 'order',
      build: (_r, id) => ({ order_id: id }),
    },
    capture_payment: {
      tool: 'shopify_capture_payment',
      sideEffects: 'non_idempotent',
      resource: 'order',
      aliases: [['currency', 'currencyCode', 'currency_code']],
      build: (r, id) => ({
        order_id: id,
        amount: r.text('amount', 'amount'),
        currency: r.text('currency', 'currency', 'currencyCode', 'currency_code'),
      }),
    },
    add_order_line_item: {
      tool: 'shopify_add_order_line_item',
      sideEffects: 'non_idempotent',
      resource: 'order',
      aliases: [['variantId', 'variant_id'], ['quantity', 'qty'], ['allowDuplicates', 'allow_duplicates']],
      build: (r, id) => ({
        order_id: id,
        variant_id: r.required('variant id', 'variantId', 'variant_id'),
        quantity: parsePositiveIntArg(r.structured('quantity', 'quantity', 'qty') ?? 1),
        allow_duplicates: r.get('allowDuplicates', 'allow_duplicates'),
      }),
    },
    publish_product: {
      tool: 'shopify_publish_product',
      sideEffects: 'idempotent',
      resource: 'product',
      aliases: [['publicationId', 'publication_id', 'channel', 'channelId']],
      build: (r, id) => ({
        product_id: id,
        publication_id: r.text('publication id', 'publicationId', 'publication_id', 'channel', 'channelId'),
      }),
    },
    hide_product: {
      tool: 'shopify_hide_product',
      sideEffects: 'idempotent',
      resource: 'product',
      aliases: [['publicationId', 'publication_id', 'channel', 'channelId']],
      build: (r, id) => ({
        product_id: id,
        publication_id: r.text('publication id', 'publicationId', 'publication_id', 'channel', 'channelId'),
      }),
    },
    update_order_metafield: {
      tool: 'shopify_set_metafield',
      sideEffects: 'idempotent',
      resource: 'order',
      aliases: [['namespace', 'metafield_namespace', 'metafieldNamespace'], ['key', 'metafield_key', 'metafieldKey'], ['value', 'metafield_value', 'metafieldValue'], ['type', 'value_type', 'valueType', 'metafield_type', 'metafieldType']],
      build: (r, id) => ({
        owner_id: metafieldOwnerId('Order', id),
        namespace: r.required('namespace', 'namespace', 'metafield_namespace', 'metafieldNamespace'),
        key: r.required('key', 'key', 'metafield_key', 'metafieldKey'),
        type: r.text('metafield type', 'type', 'value_type', 'valueType', 'metafield_type', 'metafieldType') ?? 'single_line_text_field',
        value: r.required('value', 'value', 'metafield_value', 'metafieldValue'),
      }),
    },
    update_customer_metafield: {
      tool: 'shopify_set_metafield',
      sideEffects: 'idempotent',
      resource: 'customer',
      aliases: [['namespace', 'metafield_namespace', 'metafieldNamespace'], ['key', 'metafield_key', 'metafieldKey'], ['value', 'metafield_value', 'metafieldValue'], ['type', 'value_type', 'valueType', 'metafield_type', 'metafieldType']],
      build: (r, id) => ({
        owner_id: metafieldOwnerId('Customer', id),
        namespace: r.required('namespace', 'namespace', 'metafield_namespace', 'metafieldNamespace'),
        key: r.required('key', 'key', 'metafield_key', 'metafieldKey'),
        type: r.text('metafield type', 'type', 'value_type', 'valueType', 'metafield_type', 'metafieldType') ?? 'single_line_text_field',
        value: r.required('value', 'value', 'metafield_value', 'metafieldValue'),
      }),
    },
    update_product_metafield: {
      tool: 'shopify_set_metafield',
      sideEffects: 'idempotent',
      resource: 'product',
      aliases: [['namespace', 'metafield_namespace', 'metafieldNamespace'], ['key', 'metafield_key', 'metafieldKey'], ['value', 'metafield_value', 'metafieldValue'], ['type', 'value_type', 'valueType', 'metafield_type', 'metafieldType']],
      build: (r, id) => ({
        owner_id: metafieldOwnerId('Product', id),
        namespace: r.required('namespace', 'namespace', 'metafield_namespace', 'metafieldNamespace'),
        key: r.required('key', 'key', 'metafield_key', 'metafieldKey'),
        type: r.text('metafield type', 'type', 'value_type', 'valueType', 'metafield_type', 'metafieldType') ?? 'single_line_text_field',
        value: r.required('value', 'value', 'metafield_value', 'metafieldValue'),
      }),
    },
    update_shop_metafield: {
      tool: 'shopify_set_metafield',
      sideEffects: 'idempotent',
      resource: 'none',
      aliases: [['namespace', 'metafield_namespace', 'metafieldNamespace'], ['key', 'metafield_key', 'metafieldKey'], ['value', 'metafield_value', 'metafieldValue'], ['type', 'value_type', 'valueType', 'metafield_type', 'metafieldType']],
      build: r => ({
        owner_id: metafieldOwnerId('Shop', r.text('shop id', 'shopId', 'shop_id', 'ownerId', 'owner_id')) ?? 'gid://shopify/Shop/current',
        namespace: r.required('namespace', 'namespace', 'metafield_namespace', 'metafieldNamespace'),
        key: r.required('key', 'key', 'metafield_key', 'metafieldKey'),
        type: r.text('metafield type', 'type', 'value_type', 'valueType', 'metafield_type', 'metafieldType') ?? 'single_line_text_field',
        value: r.required('value', 'value', 'metafield_value', 'metafieldValue'),
      }),
    },
    update_company_metafield: {
      tool: 'shopify_set_metafield',
      sideEffects: 'idempotent',
      resource: 'none',
      aliases: [['namespace', 'metafield_namespace', 'metafieldNamespace'], ['key', 'metafield_key', 'metafieldKey'], ['value', 'metafield_value', 'metafieldValue'], ['type', 'value_type', 'valueType', 'metafield_type', 'metafieldType']],
      build: r => ({
        owner_id: metafieldOwnerId('Company', r.required('company id', 'companyId', 'company_id', 'ownerId', 'owner_id')),
        namespace: r.required('namespace', 'namespace', 'metafield_namespace', 'metafieldNamespace'),
        key: r.required('key', 'key', 'metafield_key', 'metafieldKey'),
        type: r.text('metafield type', 'type', 'value_type', 'valueType', 'metafield_type', 'metafieldType') ?? 'single_line_text_field',
        value: r.required('value', 'value', 'metafield_value', 'metafieldValue'),
      }),
    },
    get_order_data: {
      tool: 'shopify_get_order_data',
      nodeType: 'query',
      sideEffects: 'none',
      resource: 'none',
      aliases: [
        ['query', 'filter', 'search'],
        ['limit', 'first', 'max_items', 'maxItems', 'max_root_records'],
        ['sort_by', 'sortBy', 'sort_key', 'sortKey'],
      ],
      build: r => ({
        query: r.text('query', 'query', 'filter', 'search'),
        limit: parsePositiveIntArg(r.structured('limit', 'limit', 'first', 'max_items', 'maxItems', 'max_root_records')),
        sort_by: r.text('sort by', 'sort_by', 'sortBy', 'sort_key', 'sortKey'),
        reverse: r.get('reverse'),
      }),
    },
    get_customer_data: {
      tool: 'shopify_get_customer_data',
      nodeType: 'query',
      sideEffects: 'none',
      resource: 'none',
      aliases: [
        ['query', 'filter', 'search'],
        ['limit', 'first', 'max_items', 'maxItems', 'max_root_records'],
        ['sort_by', 'sortBy', 'sort_key', 'sortKey'],
      ],
      build: r => ({
        query: r.text('query', 'query', 'filter', 'search'),
        limit: parsePositiveIntArg(r.structured('limit', 'limit', 'first', 'max_items', 'maxItems', 'max_root_records')),
        sort_by: r.text('sort by', 'sort_by', 'sortBy', 'sort_key', 'sortKey'),
        reverse: r.get('reverse'),
      }),
    },
    get_product_data: {
      tool: 'shopify_get_product_data',
      nodeType: 'query',
      sideEffects: 'none',
      resource: 'none',
      aliases: [
        ['query', 'filter', 'search'],
        ['limit', 'first', 'max_items', 'maxItems', 'max_root_records'],
        ['sort_by', 'sortBy', 'sort_key', 'sortKey'],
      ],
      build: r => ({
        query: r.text('query', 'query', 'filter', 'search'),
        limit: parsePositiveIntArg(r.structured('limit', 'limit', 'first', 'max_items', 'maxItems', 'max_root_records')),
        sort_by: r.text('sort by', 'sort_by', 'sortBy', 'sort_key', 'sortKey'),
        reverse: r.get('reverse'),
      }),
    },
    get_inventory_data: {
      tool: 'shopify_get_inventory_data',
      nodeType: 'query',
      sideEffects: 'none',
      resource: 'none',
      aliases: [
        ['query', 'filter', 'search'],
        ['limit', 'first', 'max_items', 'maxItems', 'max_root_records'],
        ['sort_by', 'sortBy', 'sort_key', 'sortKey'],
      ],
      build: r => ({
        query: r.text('query', 'query', 'filter', 'search'),
        limit: parsePositiveIntArg(r.structured('limit', 'limit', 'first', 'max_items', 'maxItems', 'max_root_records')),
        sort_by: r.text('sort by', 'sort_by', 'sortBy', 'sort_key', 'sortKey'),
        reverse: r.get('reverse'),
      }),
    },
    send_order_invoice: {
      tool: 'shopify_send_order_invoice',
      sideEffects: 'non_idempotent',
      resource: 'order',
      aliases: [['recipient', 'to', 'email'], ['message', 'body']],
      build: (r, id) => ({
        order_id: id,
        to: r.text('recipient', 'to', 'email', 'recipient'),
        subject: r.text('subject', 'subject'),
        message: r.text('message', 'message', 'body'),
      }),
    },
    send_slack_message: {
      tool: 'slack_post_message',
      sideEffects: 'idempotent',
      resource: 'none',
      aliases: [['channel', 'channelId'], ['message', 'text', 'body']],
      build: r => ({ channel: r.text('channel', 'channel', 'channelId'), text: r.text('message', 'message', 'text', 'body') }),
    },
    send_internal_email: {
      tool: 'resend_send_email',
      sideEffects: 'non_idempotent',
      resource: 'none',
      aliases: [['sender', 'from', 'fromEmail', 'from_email'], ['recipient', 'to', 'email'], ['body', 'message', 'text']],
      build: r => ({
        from: r.required('sender', 'from', 'sender', 'fromEmail', 'from_email'),
        to: r.text('recipient', 'to', 'recipient', 'email'),
        subject: r.text('subject', 'subject'),
        text: r.text('body', 'body', 'message', 'text'),
      }),
    },
    send_email: {
      tool: 'resend_send_email',
      sideEffects: 'non_idempotent',
      resource: 'none',
      aliases: [['sender', 'from', 'fromEmail', 'from_email'], ['recipient', 'to', 'email'], ['body', 'message', 'text']],
      build: r => ({
        from: r.required('sender', 'from', 'sender', 'fromEmail', 'from_email'),
        to: r.text('recipient', 'to', 'recipient', 'email'),
        subject: r.text('subject', 'subject'),
        text: r.text('body', 'body', 'message', 'text'),
      }),
    },
    add_row_to_spreadsheet: {
      tool: 'google_sheets_append_row',
      sideEffects: 'non_idempotent',
      resource: 'none',
      aliases: [['spreadsheet', 'spreadsheetId', 'spreadsheet_id', 'file'], ['range', 'sheet', 'worksheet'], ['row', 'values', 'columns']],
      build: r => {
        const row = r.cells('row', 'values', 'row', 'columns');
        return {
          spreadsheet_id: r.required('spreadsheet', 'spreadsheetId', 'spreadsheet_id', 'spreadsheet', 'file'),
          range: r.required('range', 'range', 'sheet', 'worksheet'),
          values: row,
        };
      },
    },
  };
  ACTIONS.update_order_notes = ACTIONS.update_order_note!;
  ACTIONS.add_order_tag = ACTIONS.add_order_tags!;
  ACTIONS.add_customer_tag = ACTIONS.add_customer_tags!;
  ACTIONS.add_product_tag = ACTIONS.add_product_tags!;


  const convertAction = (rec: StepRec): EmittedStep => {
    const nodeId = rec.nodeId;
    const scope = rec.scope;
    const props = normalizeActionProps(rec.raw);
    const duplicateKey = duplicateArrayParamKey(rec.raw);
    if (duplicateKey !== null) {
      pushImportError('SHOPIFY_PARAMS_DUPLICATE_KEY', `$.nodes.${nodeId}.args`, `Action "${rec.title}" declares the parameter "${duplicateKey.slice(0, 64)}" more than once in one parameter list; it was replaced with a noop placeholder and the steps after it were disconnected instead of letting a later entry overwrite an earlier one.`, rec.sourceId, nodeId);
      return placeholderStep(rec, 'Action declares a duplicate parameter key.', { severed: true });
    }
    const conflictingKey = propContainerConflict(rec.raw);
    if (conflictingKey !== null) {
      pushImportError('SHOPIFY_ACTION_PARAMS_AMBIGUOUS', `$.nodes.${nodeId}.args`, `Action "${rec.title}" supplies conflicting values for "${conflictingKey}" across its parameter containers; it was replaced with a noop placeholder and the steps after it were disconnected instead of guessing which value applies.`, rec.sourceId, nodeId);
      return placeholderStep(rec, 'Action supplies conflicting values across parameter containers.', { severed: true });
    }
    const actionLabel = [rec.raw.task_id, rec.raw.taskId, rec.raw.action, rec.raw.actionId, rec.raw.handle, rec.raw.actionType, rec.raw.app, props.action, rec.raw.name].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    const actionKey = actionLabel ? normalizeActionKey(actionLabel) : '';
    const nestedProps = props !== rec.raw;
    const translateStructuredArg = (value: unknown, label: string, depth: number): { ok: true; value: unknown } | { ok: false } => {
      if (depth > 16) return { ok: false };
      if (typeof value === 'string') {
        if (!value.includes('{{') && !value.includes('{%')) return { ok: true, value };
        const translated = translateText(value, scope);
        return translated === null ? { ok: false } : { ok: true, value: translated };
      }
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const entry of value) {
          const item = translateStructuredArg(entry, label, depth + 1);
          if (!item.ok) return item;
          out.push(item.value);
        }
        return { ok: true, value: out };
      }
      if (isRecord(value)) {
        const out: RecordValue = {};
        for (const [key, entry] of Object.entries(value)) {
          if (RESERVED_EXPRESSION_KEYS.includes(key)) {
            pushImportError('SHOPIFY_RESERVED_EXPRESSION_KEY', `$.nodes.${nodeId}.args`, `Action "${rec.title}" ${label} contains a reserved $expr or $secretRef key supplied by the source; only importer-generated expressions are allowed.`, rec.sourceId, nodeId);
            return { ok: false };
          }
          if (FORBIDDEN_KEYS.has(key) || key.includes('{{')) return { ok: false };
          const item = translateStructuredArg(entry, label, depth + 1);
          if (!item.ok) return item;
          out[key] = item.value;
        }
        return { ok: true, value: out };
      }
      return { ok: true, value };
    };
    const reader: ActionReader = {
      get: (...names) => {
        for (const name of names) if (props[name] !== undefined) return props[name];
        return undefined;
      },
      text: (label, ...names) => {
        const raw = names.map(name => props[name]).find(v => v !== undefined);
        if (raw === undefined) return undefined;
        if (hasReservedKey(raw)) {
          pushImportError('SHOPIFY_RESERVED_EXPRESSION_KEY', `$.nodes.${nodeId}.args`, `Action "${rec.title}" ${label} contains a reserved $expr or $secretRef key supplied by the source; only importer-generated expressions are allowed.`, rec.sourceId, nodeId);
          return undefined;
        }
        if (typeof raw !== 'string') return raw;
        const translated = label === 'resource id' ? translateTemplate(raw, scope) : translateText(raw, scope);
        if (translated === null) {
          pushImportError('SHOPIFY_TEMPLATE_UNSUPPORTED', `$.nodes.${nodeId}.args`, `Action "${rec.title}" ${label} uses a Liquid expression that cannot be translated; rewrite it with plain variable paths.`, rec.sourceId, nodeId);
          return undefined;
        }
        if (!secretSafe(translated, label, rec.sourceId, nodeId)) return undefined;
        return label === 'resource id' ? translated : asStringExpr(translated);
      },
      required: (label, ...names) => {
        const value = reader.text(label, ...names);
        if (value === undefined && names.every(name => props[name] === undefined)) {
          pushImportError('SHOPIFY_ACTION_ARGS_UNRESOLVED', `$.nodes.${nodeId}.args`, `Action "${rec.title}" requires ${label}; the target Connect tool needs it and the source did not supply one.`, rec.sourceId, nodeId);
        }
        return value;
      },
      tags: (...names) => {
        const raw = names.map(name => props[name]).find(v => v !== undefined);
        const tags = tagsOf(raw, scope, translated => secretSafe(translated, 'tag', rec.sourceId, nodeId));
        if (tags === 'secret') {
          pushImportError('SHOPIFY_TAG_CONTAINS_SECRET', `$.nodes.${nodeId}.args.tags`, `Action "${rec.title}" has a tag that contains a raw credential; it was not imported. Remove the credential from the tag.`, rec.sourceId, nodeId);
          return [];
        }
        if (tags === 'too_large') {
          pushImportError('SHOPIFY_TAG_LIST_TOO_LARGE', `$.nodes.${nodeId}.args.tags`, `Action "${rec.title}" has more than 50 tags; split it into several actions so no tag is silently dropped.`, rec.sourceId, nodeId);
          return [];
        }
        if (tags === null) {
          pushImportError('SHOPIFY_TEMPLATE_UNSUPPORTED', `$.nodes.${nodeId}.args.tags`, `Action "${rec.title}" has tags that are missing or cannot be translated.`, rec.sourceId, nodeId);
          return [];
        }
        return tags;
      },
      optionalTags: (...names) => {
        const raw = names.map(name => props[name]).find(v => v !== undefined);
        return raw === undefined ? undefined : reader.tags(...names);
      },
      cells: (label, ...names) => {
        const raw = names.map(name => props[name]).find(v => v !== undefined);
        if (!Array.isArray(raw)) return [];
        return raw.map((cell, index) => {
          if (hasReservedKey(cell)) {
            pushImportError('SHOPIFY_RESERVED_EXPRESSION_KEY', `$.nodes.${nodeId}.args.values[${index}]`, `Action "${rec.title}" ${label} cell ${index} contains a reserved $expr or $secretRef key supplied by the source.`, rec.sourceId, nodeId);
            return '';
          }
          if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell);
          if (cell === null) return '';
          if (typeof cell !== 'string') return cell;
          const translated = translateText(cell, scope);
          if (translated === null) {
            pushImportError('SHOPIFY_TEMPLATE_UNSUPPORTED', `$.nodes.${nodeId}.args.values[${index}]`, `Action "${rec.title}" ${label} cell ${index} uses a Liquid expression that cannot be translated; rewrite it with plain variable paths.`, rec.sourceId, nodeId);
            return '';
          }
          if (!secretSafe(translated, label, rec.sourceId, nodeId)) return '';
          return asStringExpr(translated);
        });
      },
      literal: (label, ...names) => {
        const raw = names.map(name => props[name]).find(v => v !== undefined);
        if (typeof raw !== 'string' || !/^[A-Za-z0-9_ -]{1,64}$/.test(raw)) return undefined;
        return secretSafe(raw, label, rec.sourceId, nodeId) ? raw : undefined;
      },
      structured: (label, ...names) => {
        const raw = names.map(name => props[name]).find(v => v !== undefined);
        if (raw === undefined || raw === null) return undefined;
        if (hasReservedKey(raw)) {
          pushImportError('SHOPIFY_RESERVED_EXPRESSION_KEY', `$.nodes.${nodeId}.args`, `Action "${rec.title}" ${label} contains a reserved $expr or $secretRef key supplied by the source; only importer-generated expressions are allowed.`, rec.sourceId, nodeId);
          return undefined;
        }
        const translated = translateStructuredArg(raw, label, 0);
        if (!translated.ok) {
          pushImportError('SHOPIFY_TEMPLATE_UNSUPPORTED', `$.nodes.${nodeId}.args`, `Action "${rec.title}" ${label} uses an expression that cannot be translated safely.`, rec.sourceId, nodeId);
          return undefined;
        }
        if (!secretSafe(translated.value, label, rec.sourceId, nodeId)) return undefined;
        return translated.value;
      },
    };

    const namespaceSegments = actionLabel ? splitActionNamespace(actionLabel) : [];
    const appField = [rec.raw.app, props.app].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const namespaceKnown =
      namespaceSegments.every(segment => KNOWN_ACTION_NAMESPACES.has(segment)) &&
      (appField === undefined || KNOWN_ACTION_NAMESPACES.has(appField.trim().toLowerCase()));
    if (namespaceKnown && (actionKey === 'send_http_request' || actionKey === 'send_http' || actionKey === 'http_request')) {
      mappedNodes += 1;
      return convertHttp(rec, props);
    }
    if (namespaceKnown && actionKey === 'run_code') {
      mappedNodes += 1;
      return convertRunCode(rec, props, reader);
    }
    if (namespaceKnown && (actionKey === 'send_admin_api_request' || actionKey === 'send_shopify_admin_api_request' || actionKey === 'admin_api_request')) {
      mappedNodes += 1;
      return convertAdminApiRequest(rec, props, reader);
    }
    const spec = namespaceKnown ? own(ACTIONS, actionKey) : undefined;
    if (!spec) {
      fallbackNodes += 1;
      const namespace = actionLabel ? (actionLabel.toLowerCase().split(/[:/.]+/).filter(Boolean).slice(0, -1).pop() ?? '') : '';
      const appSource = [rec.raw.app, props.app, namespace].find((v): v is string => typeof v === 'string' && v.length > 0) ?? '';
      const appRaw = normalizeActionKey(appSource);
      const suggested = own(SUGGESTED_TOOLS, actionKey) ?? (appRaw && appRaw !== actionKey ? `${appRaw}_${actionKey}` : `custom_app_${actionKey || 'action'}`);
      warnings.push({
        stepId: rec.sourceId,
        nodeId,
        code: 'SHOPIFY_ACTION_UNSUPPORTED',
        message: `Action "${actionLabel ?? rec.sourceId}" has no direct mapping and was converted to a noop placeholder. Replace with Connect tool "${suggested}".`,
        suggestedConnectTool: suggested,
      });
      return placeholderStep(
        rec,
        `Unsupported Shopify Flow action; replace with Connect tool "${suggested}".`,
        { extraConfig: { suggestedConnectTool: suggested } },
      );
    }
    const resourceIdGroup = { order: 'orderId', customer: 'customerId', product: 'productId', fulfillment_order: 'fulfillmentOrderId', none: undefined }[spec.resource];
    const resourceConflict = propContainerConflict(rec.raw, resourceIdGroup, spec.aliases);
    if (resourceConflict !== null) {
      pushImportError('SHOPIFY_ACTION_PARAMS_AMBIGUOUS', `$.nodes.${nodeId}.args`, `Action "${rec.title}" supplies conflicting values for "${resourceConflict}" across its parameter containers; it was replaced with a noop placeholder and the steps after it were disconnected instead of guessing which value applies.`, rec.sourceId, nodeId);
      fallbackNodes += 1;
      return placeholderStep(rec, 'Action supplies conflicting parameter values.', { severed: true });
    }
    mappedNodes += 1;
    let resourceId: unknown;
    if (spec.resource !== 'none') {
      const genericId = nestedProps ? ['id'] : [];
      const names =
        spec.resource === 'order'
          ? ['orderId', 'order_id', 'order', ...genericId]
          : spec.resource === 'customer'
            ? ['customerId', 'customer_id', 'customer', ...genericId]
            : spec.resource === 'product'
              ? ['productId', 'product_id', 'product', ...genericId]
              : ['fulfillmentOrderId', 'fulfillment_order_id', 'fulfillmentOrder', ...genericId];
      const explicit = reader.text('resource id', ...names);
      const fallback = defaultResourceId(spec.resource);
      const explicitSupplied = names.some(name => props[name] !== undefined);
      if (explicit !== undefined) resourceId = stringifyId(explicit);
      else if (explicitSupplied) {
        pushImportError(
          'SHOPIFY_RESOURCE_ID_UNPRESERVED',
          `$.nodes.${nodeId}.args`,
          `Action "${rec.title}" supplied an explicit ${spec.resource.replace('_', ' ')} id that could not be preserved; it was replaced with a noop placeholder and the steps after it were disconnected instead of targeting the triggering resource.`,
          rec.sourceId,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        return placeholderStep(rec, 'Action explicit resource identifier could not be preserved.', { severed: true });
      } else if (fallback !== null) {
        resourceId = stringifyId({ $expr: fallback });
        translatedExpressions += 1;
      } else if (spec.resource === 'fulfillment_order') {
        pushImportError(
          'SHOPIFY_MISSING_FULFILLMENT_ORDER_ID',
          `$.nodes.${nodeId}.args.fulfillment_order_id`,
          `Action "${rec.title}" needs an explicit fulfillment_order_id; the trigger does not supply a fulfillment order id.`,
          rec.sourceId,
          nodeId,
        );
      } else {
        pushImportError(
          'SHOPIFY_ACTION_ARGS_UNRESOLVED',
          `$.nodes.${nodeId}.args`,
          `Action "${rec.title}" needs a ${spec.resource.replace('_', ' ')} id that the trigger does not supply; set it explicitly.`,
          rec.sourceId,
          nodeId,
        );
      }
    }
    if (spec.tool === 'shopify_hold_fulfillment_order') {
      const suppliedHoldReason = reader.get('reason');
      if (suppliedHoldReason !== undefined && suppliedHoldReason !== null && !(typeof suppliedHoldReason === 'string' && HOLD_REASONS.has(suppliedHoldReason.trim().toUpperCase()))) {
        pushImportError(
          'SHOPIFY_HOLD_REASON_UNSUPPORTED',
          `$.nodes.${nodeId}.args.reason`,
          `Fulfillment hold "${rec.title}" supplied a reason that is not one of the static hold reasons (Liquid expressions and unknown values cannot be preserved); it was replaced with a noop placeholder and the steps after it were disconnected instead of holding with reason OTHER.`,
          rec.sourceId,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        return placeholderStep(rec, 'Fulfillment hold reason is not a supported static enum value.', { severed: true });
      }
    }
    if (spec.tool === 'shopify_cancel_order') {
      const invalid: string[] = [];
      const suppliedReason = reader.get('reason', 'cancelReason');
      if (suppliedReason !== undefined && suppliedReason !== null && !(typeof suppliedReason === 'string' && CANCEL_REASONS.has(suppliedReason.trim().toUpperCase()))) invalid.push('reason');
      for (const [label, names] of [['restock', ['restock', 'restockItems']], ['notifyCustomer', ['notifyCustomer', 'notify_customer', 'notify', 'sendNotification']]] as const) {
        const supplied = reader.get(...names);
        if (supplied !== undefined && supplied !== null && typeof supplied !== 'boolean') invalid.push(label);
      }
      if (invalid.length > 0) {
        pushImportError(
          'SHOPIFY_CANCEL_ARG_UNSUPPORTED',
          `$.nodes.${nodeId}.args`,
          `Order cancellation "${rec.title}" supplied ${invalid.join(', ')} as a value that cannot be preserved (Liquid expressions and invalid enum or non-boolean values are not supported); it was replaced with a noop placeholder and the steps after it were disconnected instead of cancelling with substituted defaults.`,
          rec.sourceId,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        return placeholderStep(rec, 'Order cancellation arguments cannot be preserved safely.', { severed: true });
      }
    }
    if (spec.tool === 'shopify_create_draft_order') {
      const dropped: string[] = DRAFT_ORDER_UNSUPPORTED_FIELDS.filter(name => props[name] !== undefined && props[name] !== null);
      const rawCustomer = props.customer;
      if (rawCustomer !== undefined && rawCustomer !== null && typeof rawCustomer !== 'string' && typeof rawCustomer !== 'number') {
        if (!isRecord(rawCustomer)) {
          dropped.push('customer');
        } else {
          const customerKeys = Object.entries(rawCustomer)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([key]) => key);
          if (customerKeys.length === 0 || customerKeys.some(key => key !== 'id' && key !== 'email')) {
            dropped.push('customer');
          }
        }
      }
      if (dropped.length > 0) {
        pushImportError(
          'SHOPIFY_DRAFT_ORDER_FIELDS_UNSUPPORTED',
          `$.nodes.${nodeId}.args`,
          `Draft order "${rec.title}" supplied ${dropped.join(', ')}, which the Connect draft-order tool cannot carry (supported fields: email, customer_id, note, tags, line_items, shipping_address, applied_discount, custom_attributes); it was replaced with a noop placeholder and the steps after it were disconnected instead of creating a draft order without those fields.`,
          rec.sourceId,
          nodeId,
        );
        mappedNodes -= 1;
        fallbackNodes += 1;
        return placeholderStep(rec, 'Draft order supplies unsupported fields not carried by the Connect tool.', { severed: true });
      }
    }
    const built = spec.build(reader, resourceId);
    const args: RecordValue = {};
    for (const [key, value] of Object.entries(built)) if (value !== undefined) args[key] = value;
    if (spec.tool === 'shopify_release_fulfillment_order_hold') {
      const holdIdKeys = ['holdId', 'hold_id', 'fulfillmentHoldId', 'fulfillment_hold_id', 'fulfillmentOrderHoldId', 'fulfillment_order_hold_id'] as const;
      const holdIdsKeys = ['holdIds', 'hold_ids', 'fulfillmentHoldIds', 'fulfillment_hold_ids', 'fulfillmentOrderHoldIds', 'fulfillment_order_hold_ids'] as const;
      const rawHoldId = reader.get(...holdIdKeys);
      if (rawHoldId !== undefined && rawHoldId !== null) {
        if (typeof rawHoldId === 'number' && Number.isFinite(rawHoldId)) {
          args.hold_id = String(rawHoldId);
        } else if (typeof rawHoldId === 'string') {
          const translatedHoldId = reader.text('hold id', ...holdIdKeys);
          if (typeof translatedHoldId === 'string') {
            const trimmed = translatedHoldId.trim();
            if (trimmed.length > 0) args.hold_id = trimmed;
          } else if (isRecord(translatedHoldId) && typeof translatedHoldId.$expr === 'string') {
            args.hold_id = asStringExpr(stringifyId(translatedHoldId));
          }
        } else if (hasReservedKey(rawHoldId)) {
          pushImportError(
            'SHOPIFY_RESERVED_EXPRESSION_KEY',
            `$.nodes.${nodeId}.args.hold_id`,
            `Action "${rec.title}" hold id contains a reserved $expr or $secretRef key supplied by the source; only importer-generated expressions are allowed.`,
            rec.sourceId,
            nodeId,
          );
        } else {
          pushImportError(
            'SHOPIFY_ACTION_ARGS_UNRESOLVED',
            `$.nodes.${nodeId}.args.hold_id`,
            `Action "${rec.title}" supplied a hold_id value that is not a string or expression.`,
            rec.sourceId,
            nodeId,
          );
        }
      }
      const rawHoldIds = reader.get(...holdIdsKeys);
      if (rawHoldIds !== undefined && rawHoldIds !== null) {
        if (hasReservedKey(rawHoldIds)) {
          pushImportError(
            'SHOPIFY_RESERVED_EXPRESSION_KEY',
            `$.nodes.${nodeId}.args.hold_ids`,
            `Action "${rec.title}" hold_ids contains a reserved $expr or $secretRef key supplied by the source; only importer-generated expressions are allowed.`,
            rec.sourceId,
            nodeId,
          );
        } else if (Array.isArray(rawHoldIds) || typeof rawHoldIds === 'string') {
          const entries = Array.isArray(rawHoldIds) ? rawHoldIds : splitTagList(rawHoldIds);
          const resolvedHoldIds: unknown[] = [];
          let holdIdsValid = true;
          for (const entry of entries) {
            if (typeof entry === 'number' && Number.isFinite(entry)) {
              resolvedHoldIds.push(String(entry));
              continue;
            }
            if (typeof entry !== 'string') {
              holdIdsValid = false;
              pushImportError(
                'SHOPIFY_ACTION_ARGS_UNRESOLVED',
                `$.nodes.${nodeId}.args.hold_ids`,
                `Action "${rec.title}" hold_ids must contain string or numeric hold identifiers.`,
                rec.sourceId,
                nodeId,
              );
              break;
            }
            const trimmed = entry.trim();
            if (!trimmed) continue;
            const translated = translateText(trimmed, scope);
            if (translated === null) {
              holdIdsValid = false;
              pushImportError(
                'SHOPIFY_TEMPLATE_UNSUPPORTED',
                `$.nodes.${nodeId}.args.hold_ids`,
                `Action "${rec.title}" hold_ids uses a Liquid expression that cannot be translated; rewrite it with plain variable paths.`,
                rec.sourceId,
                nodeId,
              );
              break;
            }
            if (!secretSafe(translated, 'hold id', rec.sourceId, nodeId)) {
              holdIdsValid = false;
              break;
            }
            resolvedHoldIds.push(asStringExpr(stringifyId(translated)));
          }
          if (holdIdsValid && resolvedHoldIds.length > 50) {
            pushImportError(
              'SHOPIFY_ACTION_ARGS_UNRESOLVED',
              `$.nodes.${nodeId}.args.hold_ids`,
              `Action "${rec.title}" specifies more than 50 hold_ids; split into multiple release actions.`,
              rec.sourceId,
              nodeId,
            );
          } else if (holdIdsValid && resolvedHoldIds.length > 0) {
            args.hold_ids = resolvedHoldIds;
          }
        } else {
          pushImportError(
            'SHOPIFY_ACTION_ARGS_UNRESOLVED',
            `$.nodes.${nodeId}.args.hold_ids`,
            `Action "${rec.title}" supplied a hold_ids value that is not an array or string list.`,
            rec.sourceId,
            nodeId,
          );
        }
      }
      const rawReleaseAll = reader.get('releaseAll', 'release_all');
      if (rawReleaseAll !== undefined && rawReleaseAll !== null) {
        if (typeof rawReleaseAll !== 'boolean') {
          pushImportError(
            'SHOPIFY_ACTION_ARGS_UNRESOLVED',
            `$.nodes.${nodeId}.args.release_all`,
            `Action "${rec.title}" release_all must be a boolean.`,
            rec.sourceId,
            nodeId,
          );
        } else if (rawReleaseAll === true) {
          args.release_all = true;
        }
      }
      if (args.hold_id === undefined && args.hold_ids === undefined) {
        warnings.push({
          stepId: rec.sourceId,
          nodeId,
          code: 'SHOPIFY_RELEASE_HOLD_SCOPE_WARNING',
          message: `Action "${rec.title}" releases fulfillment holds without specifying hold_id or hold_ids. Releasing without a specific hold_id requires release_all: true and removes ALL holds on the fulfillment order (including unrelated fraud, payment, or manual holds). Set hold_id/hold_ids or explicitly enable release_all: true after manual review.`,
        });
      }
    }
    const manualReviewReasons: string[] = [];
    if (spec.tool === 'shopify_capture_payment') {
      const rawAmount = reader.get('amount');
      const rawCurrency = reader.get('currency', 'currencyCode', 'currency_code');
      if (capturePaymentNeedsShopCurrencyReview(rawAmount, rawCurrency, args.amount, args.currency)) {
        manualReviewReasons.push('SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW');
        warnings.push({
          stepId: rec.sourceId,
          nodeId,
          code: 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW',
          message: `Action "${rec.title}" captures payment using shop money or a currency not explicitly sourced from presentmentMoney/presentment_currency. Shopify OrderCaptureInput requires customer presentment currency and an explicit authorization transaction rather than shop money; omit amount/currency so the connector resolves the unambiguous presentment authorization, or switch to presentmentMoney / presentment_currency before activating.`,
        });
      }
    }
    const descriptor = descriptors.get(spec.tool);
    const emitTool = (id: string, rawToolArgs: RecordValue): EmittedStep => {
      const toolArgs = spec.nodeType === 'query' ? adaptQueryArgsForSchema(rawToolArgs, descriptor) : rawToolArgs;
      if (!descriptor) {
        warnings.push({
          stepId: rec.sourceId,
          nodeId: id,
          code: 'SHOPIFY_CONNECT_TOOL_PIN_REQUIRED',
          message: `Connect tool "${spec.tool}" for "${rec.title}" has no live descriptor, so a noop placeholder was emitted; pass options.toolDescriptors with the live Connect descriptor to emit a pinned ${spec.nodeType ?? 'connect_tool'}.`,
          suggestedConnectTool: spec.tool,
        });
        return placeholderStep(
          rec,
          `Missing Connect tool descriptor for "${spec.tool}"; pass toolDescriptors to emit a pinned ${spec.nodeType ?? 'connect_tool'}.`,
          {
            id,
            extraConfig: {
              suggestedConnectTool: spec.tool,
              ...(spec.nodeType === 'query' ? { suggestedNodeType: 'query' } : {}),
              suggestedArgs: toolArgs,
              suggestedSideEffects: spec.sideEffects,
              suggestedGovernance: spec.governed
                ? { required: true, risk: 'high', ledgerAction: 'shopify.order.cancel' }
                : { required: false },
            },
          },
        );
      }
      const schemaHash = descriptor.schemaHash;
      if (spec.nodeType === 'query') {
        if (descriptor.readOnly === true) {
          const queryNode: RecordValue = {
            id,
            type: 'query',
            title: rec.title,
            tool: spec.tool,
            schemaHash,
            sideEffects: 'none',
            args: toolArgs,
          };
          return { entry: id, exit: id, nodes: [queryNode], edges: [], exitPort: 'out' };
        }
        const permitsIdempotent = descriptor.nonIdempotent !== true && descriptor.idempotent === true;
        const fallbackSideEffects: SideEffects = permitsIdempotent ? 'idempotent' : 'non_idempotent';
        const fallbackNode: RecordValue = {
          id,
          type: 'connect_tool',
          title: rec.title,
          tool: spec.tool,
          schemaHash,
          sideEffects: fallbackSideEffects,
          args: toolArgs,
          ...(fallbackSideEffects === 'non_idempotent' ? { idempotencyKey: idempotencyFor(id, scope) } : {}),
        };
        return { entry: id, exit: id, nodes: [fallbackNode], edges: [], exitPort: 'out' };
      }
      const permitsIdempotent =
        descriptor.nonIdempotent !== true && (descriptor.idempotent === true || (descriptor.idempotent === undefined && descriptor.readOnly === true));
      const sideEffects: SideEffects = spec.sideEffects === 'idempotent' && !permitsIdempotent ? 'non_idempotent' : spec.sideEffects;
      if (spec.governed) {
        const approvalId = toSafeNodeId(`${id}_approval`, usedIds);
        const declinedId = toSafeNodeId(`${id}_declined`, usedIds);
        const targetExpr =
          isRecord(resourceId) && typeof resourceId.$expr === 'string'
            ? `concat('order:', ${resourceId.$expr})`
            : typeof resourceId === 'string' || typeof resourceId === 'number'
              ? quoteLiteral(`order:${String(resourceId)}`)
              : "'order:unknown'";
        const approval: RecordValue = {
          id: approvalId,
          type: 'approval',
          title: `Approve ${rec.title}`,
          ledgerAction: 'shopify.order.cancel',
          governedTool: spec.tool,
          governedSchemaHash: schemaHash,
          governedArgs: structuredClone(toolArgs),
          risk: 'high',
          target: { $expr: targetExpr },
          expiresInSec: 86_400,
          input: structuredClone(toolArgs),
        };
        const tool: RecordValue = {
          id,
          type: 'connect_tool',
          title: rec.title,
          tool: spec.tool,
          schemaHash,
          sideEffects,
          governance: { required: true, risk: 'high', ledgerAction: 'shopify.order.cancel' },
          warrantRef: { $expr: `steps.${approvalId}.output.warrant` },
          idempotencyKey: { $expr: `steps.${approvalId}.output.warrant.actionId` },
          args: toolArgs,
        };
        warnings.push({
          stepId: rec.sourceId,
          nodeId: id,
          code: 'SHOPIFY_GOVERNANCE_APPROVAL_ADDED',
          message: `High-risk action "${rec.title}" now requires an Action Ledger approval before it runs; rejected or expired approvals stop the branch.`,
        });
        return {
          entry: approvalId,
          exit: id,
          nodes: [approval, tool, { id: declinedId, type: 'noop', title: `${rec.title} declined` }],
          edges: [
            { from: approvalId, port: 'approved', to: id },
            { from: approvalId, port: 'rejected', to: declinedId },
            { from: approvalId, port: 'expired', to: declinedId },
          ],
          exitPort: 'out',
        };
      }
      const node: RecordValue = {
        id,
        type: 'connect_tool',
        title: rec.title,
        tool: spec.tool,
        schemaHash,
        sideEffects,
        args: toolArgs,
        ...(sideEffects === 'non_idempotent' ? { idempotencyKey: idempotencyFor(id, scope) } : {}),
        ...(manualReviewReasons.length > 0
          ? {
              manualReviewRequired: true,
              config: {
                manualReviewRequired: true,
                manualReviewReasons: [...manualReviewReasons],
              },
            }
          : {}),
      };
      return { entry: id, exit: id, nodes: [node], edges: [], exitPort: 'out' };
    };
    if (spec.perTag !== undefined && Array.isArray(args.tags) && args.tags.length > 0) {
      const pieces = args.tags.map((tag, index) =>
        emitTool(index === 0 ? nodeId : toSafeNodeId(`${nodeId}_tag_${index + 1}`, usedIds), { [spec.perTag!.idKey]: args[spec.perTag!.idKey], tag }),
      );
      const links = pieces.slice(1).map((piece, index) => ({ from: pieces[index]!.exit, port: pieces[index]!.exitPort, to: piece.entry }));
      return {
        entry: pieces[0]!.entry,
        exit: pieces[pieces.length - 1]!.exit,
        nodes: pieces.flatMap(piece => piece.nodes),
        edges: [...pieces.flatMap(piece => piece.edges), ...links],
        exitPort: pieces[pieces.length - 1]!.exitPort,
        ...(pieces.some(piece => piece.placeholder === true) ? { placeholder: true } : {}),
      };
    }
    if (spec.perTag !== undefined) delete args.tags;
    return emitTool(nodeId, args);
  };

  const adaptRunCodeEntrypoint = (rawCode: string): string => {
    const trimmed = rawCode.trim();
    if (/\bexport\s+default\s+(?:async\s+)?function\s+run\b/.test(trimmed)) return trimmed;
    if (/\bexport\s+default\s+async\s+function\s+main\b/.test(trimmed)) {
      return trimmed.replace(/\bexport\s+default\s+async\s+function\s+main\b/, 'export default async function run');
    }
    if (/\bexport\s+default\s+function\s+main\b/.test(trimmed)) {
      return trimmed.replace(/\bexport\s+default\s+function\s+main\b/, 'export default function run');
    }
    if (/\bexport\s+default\b/.test(trimmed)) return trimmed;
    if (/\b(?:async\s+)?function\s+main\s*\(/.test(trimmed)) {
      return `${trimmed}\nexport default function run(input) { return main(input); }`;
    }
    return `export default function run(input) {\n${trimmed}\n}`;
  };

  const convertRunCode = (rec: StepRec, props: RecordValue, reader: ActionReader): EmittedStep => {
    const nodeId = rec.nodeId;
    const scope = rec.scope;
    const codeRaw = [props.code, props.script, props.source, props.jsCode, props.js_code].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    );
    if (codeRaw === undefined) {
      pushImportError(
        'SHOPIFY_RUN_CODE_UNSUPPORTED',
        `$.nodes.${nodeId}.code`,
        `Run code step "${rec.title}" has no JavaScript code; it was replaced with a noop placeholder and downstream steps were disconnected.`,
        rec.sourceId,
        nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'Run code step has no JavaScript source.', { severed: true });
    }
    if (new TextEncoder().encode(codeRaw).byteLength > 524_288) {
      pushImportError(
        'SHOPIFY_RUN_CODE_UNSUPPORTED',
        `$.nodes.${nodeId}.code`,
        `Run code step "${rec.title}" exceeds the 512 KiB inline code limit; it was replaced with a noop placeholder.`,
        rec.sourceId,
        nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'Run code step exceeds the 512 KiB inline code limit.', { severed: true });
    }
    if (!secretSafe(codeRaw, 'run_code script', rec.sourceId, nodeId)) {
      pushImportError(
        'SHOPIFY_RUN_CODE_CONTAINS_SECRET',
        `$.nodes.${nodeId}.code`,
        `Run code step "${rec.title}" contains a raw credential in its JavaScript source; it was replaced with a noop placeholder. Store credentials in Archway Connect.`,
        rec.sourceId,
        nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'Run code step contained a raw credential and was replaced with a placeholder.', { severed: true });
    }
    const explicitInput = reader.structured('input', 'input_data', 'inputData', 'variables');
    let inputObj: RecordValue = {};
    if (isRecord(explicitInput)) {
      inputObj = explicitInput;
    } else {
      const loop = scope ? steps.get(scope) : undefined;
      if (loop && loop.kind === 'FOR_EACH') {
        inputObj[loopVariableOf(loop)] = { $expr: 'loop.item' };
      }
      if (isWebhookTrigger && family !== null) {
        const rootName = FAMILY_ROOTS[family]?.[0] ?? family;
        const payloadPath = translatePath(rootName, scope);
        if (payloadPath !== null) inputObj[rootName] = { $expr: payloadPath };
      }
    }
    const codeNode: RecordValue = {
      id: nodeId,
      type: 'code',
      title: rec.title,
      language: 'javascript',
      code: adaptRunCodeEntrypoint(codeRaw),
      input: inputObj,
      limits: PARSE_CODE_LIMITS,
      sideEffects: 'none',
    };
    return { entry: nodeId, exit: nodeId, nodes: [codeNode], edges: [], exitPort: 'out' };
  };

  const convertAdminApiRequest = (rec: StepRec, props: RecordValue, reader: ActionReader): EmittedStep => {
    const nodeId = rec.nodeId;
    const scope = rec.scope;
    const queryTranslated = reader.text('GraphQL query', 'query', 'mutation', 'graphql', 'document');
    const mutationNameTranslated = reader.text('mutation name', 'mutation_name', 'mutationName');
    const variablesTranslated = reader.structured('variables', 'variables', 'mutation_input', 'mutationInput', 'payload', 'body');
    const apiVersionRaw = [props.api_version, props.apiVersion].find((v): v is string => typeof v === 'string' && /^\d{4}-\d{2}$/.test(v.trim()));
    const apiVersion = apiVersionRaw?.trim() ?? '2026-10';
    const hasQuery = queryTranslated !== undefined && queryTranslated !== '';
    const hasMutationName = typeof mutationNameTranslated === 'string' && mutationNameTranslated.trim().length > 0;
    if (!hasQuery && !hasMutationName) {
      pushImportError(
        'SHOPIFY_ACTION_ARGS_UNRESOLVED',
        `$.nodes.${nodeId}.args`,
        `Action "${rec.title}" requires a GraphQL query/mutation or mutation_name.`,
        rec.sourceId,
        nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'Admin API request requires a GraphQL query, mutation, or mutation_name.', { severed: true });
    }
    const effectiveQuery = hasQuery
      ? queryTranslated
      : `mutation ${String(mutationNameTranslated).trim()}($input: JSON!) { ${String(mutationNameTranslated).trim()}(input: $input) { userErrors { field message } } }`;
    const descriptor = descriptors.get('shopify_graphql_request');
    if (descriptor) {
      const permitsIdempotent =
        descriptor.nonIdempotent !== true && (descriptor.idempotent === true || (descriptor.idempotent === undefined && descriptor.readOnly === true));
      const isReadOnlyQuery = typeof effectiveQuery === 'string' && /^\s*query\b/i.test(effectiveQuery) && descriptor.readOnly === true;
      const sideEffects: SideEffects = isReadOnlyQuery ? 'none' : permitsIdempotent ? 'idempotent' : 'non_idempotent';
      const args: RecordValue = {
        query: effectiveQuery,
        ...(variablesTranslated !== undefined ? { variables: variablesTranslated } : {}),
      };
      const node: RecordValue = {
        id: nodeId,
        type: 'connect_tool',
        title: rec.title,
        tool: 'shopify_graphql_request',
        schemaHash: descriptor.schemaHash,
        sideEffects,
        args,
        ...(sideEffects === 'non_idempotent' ? { idempotencyKey: idempotencyFor(nodeId, scope) } : {}),
      };
      return { entry: nodeId, exit: nodeId, nodes: [node], edges: [], exitPort: 'out' };
    }
    const explicitUrl = [props.url, props.endpoint].find((v): v is string => typeof v === 'string' && isSafeHttpUrl(v.trim()));
    const url = explicitUrl ? explicitUrl.trim() : `https://store.myshopify.com/admin/api/${apiVersion}/graphql.json`;
    const secretPath = `connect:${connectProfileSlug}/shopify_admin_api_token`;
    warnings.push({
      stepId: rec.sourceId,
      nodeId,
      code: 'SHOPIFY_ADMIN_API_HTTP_FALLBACK',
      message: `Mapped "${rec.title}" to http_request with $secretRef ${secretPath} because no shopify_graphql_request descriptor was provided; pass useDefaultCommerceDescriptors or live toolDescriptors to emit a pinned connect_tool.`,
      suggestedConnectTool: 'shopify_graphql_request',
    });
    const body: RecordValue = {
      query: effectiveQuery,
      ...(variablesTranslated !== undefined ? { variables: variablesTranslated } : {}),
    };
    const httpNode: RecordValue = {
      id: nodeId,
      type: 'http_request',
      title: rec.title,
      method: 'POST',
      url,
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': { $secretRef: secretPath },
      },
      body,
      sideEffects: 'non_idempotent',
      idempotencyKey: idempotencyFor(nodeId, scope),
    };
    return { entry: nodeId, exit: nodeId, nodes: [httpNode], edges: [], exitPort: 'out' };
  };

  const convertHttp = (rec: StepRec, props: RecordValue): EmittedStep => {
    const nodeId = rec.nodeId;
    const scope = rec.scope;
    const methodRaw = [props.method, props.httpMethod, props.verb].find((v): v is string => typeof v === 'string');
    const methodUpper = (methodRaw ?? 'POST').toUpperCase();
    const methodSupported = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(methodUpper);
    let httpBlocked = false;
    if (!methodSupported) {
      httpBlocked = true;
      pushImportError(
        'SHOPIFY_HTTP_METHOD_UNSUPPORTED',
        `$.nodes.${nodeId}.method`,
        `HTTP action "${rec.title}" uses unsupported method "${String(methodRaw).slice(0, 32)}"; use GET, HEAD, OPTIONS, POST, PUT, PATCH or DELETE.`,
        rec.sourceId,
        nodeId,
      );
    }
    const method = methodSupported ? methodUpper : 'GET';
    const readOnly = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
    const idempotentWrite = method === 'PUT' || method === 'DELETE';
    const urlRaw = [props.url, props.endpoint, props.uri].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    let url: unknown = null;
    let credentialUrl = false;
    let dynamicAuthority = false;
    let dynamicAuthoritySecretReported = false;
    if (urlRaw === undefined) {
      pushImportError('SHOPIFY_HTTP_URL_UNSUPPORTED', `$.nodes.${nodeId}.url`, `HTTP action "${rec.title}" has no URL.`, rec.sourceId, nodeId);
    } else {
      const trimmedUrl = urlRaw.trim();
      const tokens: string[] = [];
      const urlSentinel = freshSentinelPrefix(trimmedUrl);
      const urlSentinelRe = new RegExp(`${urlSentinel}(\\d+)zz`, 'g');
      const sentinelized = trimmedUrl.replace(/\{\{[^{}]*\}\}/g, match => {
        tokens.push(match);
        return `${urlSentinel}${tokens.length - 1}zz`;
      });
      const restore = (text: string): string => text.replace(urlSentinelRe, (whole, index: string) => tokens[Number(index)] ?? whole);
      const authority = /^https:\/\/([^\/\\?#]*)/i.exec(sentinelized)?.[1];
      dynamicAuthority = /\{\{|\{%/.test(trimmedUrl) && (authority === undefined || authority.includes(urlSentinel) || /[{}]/.test(authority));
      const leadingScheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmedUrl)?.[1]?.toLowerCase();
      const literalNonHttpsPrefix = tokens.length > 0 && !trimmedUrl.startsWith('{{') && !/^https:\/\//i.test(trimmedUrl);
      const stripUrlSecrets = (parsed: URL): void => {
        if (parsed.username || parsed.password) {
          parsed.username = '';
          parsed.password = '';
          strippedCredentials += 1;
          warnings.push({ stepId: rec.sourceId, nodeId, code: 'SHOPIFY_SECRET_STRIPPED', message: `Stripped embedded credentials from the URL on "${rec.title}". Configure a $secretRef header instead.` });
        }
        for (const key of [...new Set([...parsed.searchParams.keys()])]) {
          if (SENSITIVE_QUERY_KEY_RE.test(key) || isSensitiveHeaderName(key) || scanRawSecrets(parsed.searchParams.get(key)).length > 0) {
            parsed.searchParams.delete(key);
            strippedCredentials += 1;
            warnings.push({ stepId: rec.sourceId, nodeId, code: 'SHOPIFY_SECRET_STRIPPED', message: `Stripped sensitive URL query param "${key}" on "${rec.title}". Configure a $secretRef header instead.` });
          }
        }
      };
      if ((leadingScheme !== undefined && leadingScheme !== 'https') || literalNonHttpsPrefix) {
        httpBlocked = true;
        pushImportError('SHOPIFY_HTTP_URL_HTTPS_REQUIRED', `$.nodes.${nodeId}.url`, `HTTP action "${rec.title}" URL does not use https://${leadingScheme !== undefined ? ` (scheme "${leadingScheme.slice(0, 32)}")` : ''}; the worker's SSRF policy only allows https, so it was replaced with a noop placeholder and the steps after it were disconnected instead of importing a URL that cannot run.`, rec.sourceId, nodeId);
      } else if (isSafeHttpUrl(sentinelized)) {
        const parsed = new URL(sentinelized);
        stripUrlSecrets(parsed);
        const cleaned = parsed.toString();
        if (scanRawSecrets(cleaned).length === 0) {
          const translated = translateTemplate(restore(cleaned), scope);
          if (translated === null) {
            pushImportError('SHOPIFY_HTTP_URL_UNSUPPORTED', `$.nodes.${nodeId}.url`, `HTTP action "${rec.title}" URL is not a valid http(s) URL or translatable template.`, rec.sourceId, nodeId);
          } else {
            url = translated;
          }
        } else {
          strippedCredentials += 1;
          credentialUrl = true;
          pushImportError('SHOPIFY_HTTP_URL_CONTAINS_CREDENTIAL', `$.nodes.${nodeId}.url`, `HTTP action "${rec.title}" URL embeds a credential or webhook secret; it was not imported. Store the endpoint in Archway Connect and reference it with a $secretRef.`, rec.sourceId, nodeId);
        }
      } else {
        const literalQuery = sentinelized.includes('?') ? sentinelized.slice(sentinelized.indexOf('?') + 1) : '';
        const hasSensitiveQuery = literalQuery
          .split(/[&#]/)
          .some(pair => pair.includes('=') && (SENSITIVE_QUERY_KEY_RE.test(pair.slice(0, pair.indexOf('='))) || isSensitiveHeaderName(pair.slice(0, pair.indexOf('=')))));
        const translated = hasSensitiveQuery || scanRawSecrets(sentinelized).length > 0 ? null : translateTemplate(trimmedUrl, scope);
        if (isRecord(translated)) url = translated;
        else {
          pushImportError('SHOPIFY_HTTP_URL_UNSUPPORTED', `$.nodes.${nodeId}.url`, `HTTP action "${rec.title}" URL is not a valid http(s) URL or translatable template.`, rec.sourceId, nodeId);
        }
      }
    }
    const headers: RecordValue = {};
    const headerList: Array<[string, unknown]> = [];
    const headerSource = props.headers ?? props.headerParameters;
    if (Array.isArray(headerSource)) {
      for (const entry of headerSource) {
        if (isRecord(entry) && typeof (entry.key ?? entry.name) === 'string') headerList.push([String(entry.key ?? entry.name), entry.value]);
        else if (typeof entry === 'string' && entry.includes(':')) headerList.push([entry.slice(0, entry.indexOf(':')), entry.slice(entry.indexOf(':') + 1)]);
      }
    } else if (isRecord(headerSource)) {
      for (const [key, value] of Object.entries(headerSource)) headerList.push([key, value]);
    } else if (typeof headerSource === 'string') {
      for (const line of headerSource.split(/\r?\n/)) {
        if (line.includes(':')) headerList.push([line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]);
      }
    }
    if (headerList.length > 32) {
      pushImportError('SHOPIFY_HTTP_HEADERS_TOO_MANY', `$.nodes.${nodeId}.headers`, `HTTP action "${rec.title}" declares ${headerList.length} headers, more than the 32 the Archway HTTP step accepts; it was replaced with a noop placeholder and the steps after it were disconnected instead of silently dropping headers.`, rec.sourceId, nodeId);
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'HTTP action exceeds the 32-header limit.', { severed: true });
    }
    const seenHeaderNames = new Set<string>();
    for (const [rawName, rawValue] of headerList) {
      const name = rawName.trim();
      if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || FORBIDDEN_KEYS.has(name)) {
        httpBlocked = true;
        pushImportError('SHOPIFY_HTTP_HEADER_INVALID', `$.nodes.${nodeId}.headers`, `HTTP action "${rec.title}" declares header name "${name.slice(0, 64)}", which is not a valid header name (letters, digits and hyphens, at most 64 characters); it was replaced with a noop placeholder and the steps after it were disconnected instead of silently dropping the header.`, rec.sourceId, nodeId);
        continue;
      }
      const headerKey = name.toLowerCase();
      if (seenHeaderNames.has(headerKey)) {
        httpBlocked = true;
        pushImportError('SHOPIFY_HTTP_HEADER_DUPLICATE', `$.nodes.${nodeId}.headers`, `HTTP action "${rec.title}" declares header "${name}" more than once, ignoring case; the worker rejects case-insensitive duplicate headers, so it was replaced with a noop placeholder and the steps after it were disconnected.`, rec.sourceId, nodeId);
        continue;
      }
      seenHeaderNames.add(headerKey);
      const valueText = typeof rawValue === 'string' ? rawValue.trim() : '';
      if (isSensitiveHeaderName(name) || scanRawSecrets(valueText).length > 0) {
        strippedCredentials += 1;
        if (dynamicAuthority) {
          httpBlocked = true;
          if (!dynamicAuthoritySecretReported) {
            dynamicAuthoritySecretReported = true;
            pushImportError('SHOPIFY_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN', `$.nodes.${nodeId}.url`, `HTTP action "${rec.title}" sends a secret header to a URL whose scheme, host or port is a template expression, so the credential could be delivered to a destination chosen by event data; it was replaced with a noop placeholder and the steps after it were disconnected. Use a fixed https host before attaching a secret header.`, rec.sourceId, nodeId);
          }
          continue;
        }
        const secretHash = sha256Hex(JSON.stringify([slug, nodeId, name])).slice(0, 8);
        const secretKey = `${`shopify_flow_${workflowSecretTag}_${nodeId}_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`.slice(0, 91).replace(/_+$/, '')}_${secretHash}`;
        const secretPath = `connect:${connectProfileSlug}/${secretKey}`;
        const prefix = /^bearer\s/i.test(valueText) ? 'Bearer ' : /^basic\s/i.test(valueText) ? 'Basic ' : undefined;
        headers[name] = prefix ? { $secretRef: secretPath, prefix } : { $secretRef: secretPath };
        warnings.push({
          stepId: rec.sourceId,
          nodeId,
          code: 'SHOPIFY_HTTP_AUTH_MAPPED',
          message: `Header "${name}" on "${rec.title}" was replaced by $secretRef ${secretPath}; bind the key "${secretKey}" in Archway Connect profile "${connectProfileSlug}" before publishing.`,
        });
        continue;
      }
      const translated = translateTemplate(valueText, scope);
      if (typeof translated === 'string') headers[name] = translated;
      else if (isRecord(translated) && typeof translated.$expr === 'string') headers[name] = /^str\(.*\)$/s.test(translated.$expr) || translated.$expr.startsWith('concat(') ? translated : { $expr: `str(${translated.$expr})` };
      else {
        httpBlocked = true;
        pushImportError('SHOPIFY_TEMPLATE_UNSUPPORTED', `$.nodes.${nodeId}.headers.${name}`, `HTTP action "${rec.title}" header "${name}" uses a Liquid expression that cannot be translated; rewrite it with plain variable paths.`, rec.sourceId, nodeId);
      }
    }
    let body: unknown;
    let reservedKeyFound = false;
    const bodyRaw = props.body ?? props.payload ?? props.requestBody;
    const translateStructured = (value: unknown, depth: number): { ok: true; value: unknown } | { ok: false } => {
      if (depth > 16) return { ok: false };
      if (typeof value === 'string') {
        if (!value.includes('{{') && !value.includes('{%')) return { ok: true, value };
        const translated = translateText(value, scope);
        return translated === null ? { ok: false } : { ok: true, value: translated };
      }
      if (Array.isArray(value)) {
        const out: unknown[] = [];
        for (const entry of value) {
          const result = translateStructured(entry, depth + 1);
          if (!result.ok) return result;
          out.push(result.value);
        }
        return { ok: true, value: out };
      }
      if (isRecord(value)) {
        const out: RecordValue = {};
        for (const [key, entry] of Object.entries(value)) {
          if (RESERVED_EXPRESSION_KEYS.includes(key)) {
            reservedKeyFound = true;
            return { ok: false };
          }
          if (FORBIDDEN_KEYS.has(key) || key.includes('{{')) return { ok: false };
          const result = translateStructured(entry, depth + 1);
          if (!result.ok) return result;
          out[key] = result.value;
        }
        return { ok: true, value: out };
      }
      return { ok: true, value };
    };
    let bodyHasSecret = false;
    let formBodySecret = false;
    const bodySafe = (value: unknown): boolean => {
      if (secretSafe(value, 'request body', rec.sourceId, nodeId)) return true;
      bodyHasSecret = true;
      return false;
    };
    const bodyUnsupported = (): void => {
      httpBlocked = true;
      return reservedKeyFound || hasReservedKey(bodyRaw)
        ? pushImportError('SHOPIFY_RESERVED_EXPRESSION_KEY', `$.nodes.${nodeId}.body`, `HTTP action "${rec.title}" body contains a reserved $expr or $secretRef key supplied by the source; only importer-generated expressions are allowed.`, rec.sourceId, nodeId)
        : pushImportError('SHOPIFY_TEMPLATE_UNSUPPORTED', `$.nodes.${nodeId}.body`, `HTTP action "${rec.title}" body uses a Liquid expression or JSON shape that cannot be translated safely.`, rec.sourceId, nodeId);
    };
    if (!readOnly && bodyRaw !== undefined) {
      if (isRecord(bodyRaw) || Array.isArray(bodyRaw)) {
        const result = translateStructured(bodyRaw, 0);
        if (!result.ok) bodyUnsupported();
        else if (bodySafe(result.value)) body = result.value;
      } else if (typeof bodyRaw === 'string' && bodyRaw.trim()) {
        const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
        const tokens: string[] = [];
        const bodySentinel = freshSentinelPrefix(bodyRaw);
        const bodySentinelRe = new RegExp(`${bodySentinel}(\\d+)zz`, 'g');
        const sentinelized = bodyRaw.replace(/\{\{[^{}]*\}\}/g, match => {
          tokens.push(match);
          return `${bodySentinel}${tokens.length - 1}zz`;
        });
        const jsonLike = /^\s*[\[{]/.test(sentinelized) || (typeof contentType === 'string' && /json/i.test(contentType));
        let parsed: unknown;
        let parsedOk = false;
        try {
          parsed = parseShopifyFlowJsonPreservingUnsafeIds(sentinelized);
          parsedOk = true;
        } catch {
          parsedOk = false;
        }
        if (parsedOk && (isRecord(parsed) || Array.isArray(parsed))) {
          const restore = (value: unknown, depth: number): unknown => {
            if (depth > 16) throw new Error('depth');
            if (typeof value === 'string') return value.replace(bodySentinelRe, (whole, index: string) => tokens[Number(index)] ?? whole);
            if (Array.isArray(value)) return value.map(entry => restore(entry, depth + 1));
            if (isRecord(value)) {
              const out: RecordValue = {};
              for (const [key, entry] of Object.entries(value)) {
                if (new RegExp(`${bodySentinel}\\d+zz`).test(key)) throw new Error('key');
                out[key] = restore(entry, depth + 1);
              }
              return out;
            }
            return value;
          };
          let restored: unknown;
          try {
            restored = restore(parsed, 0);
          } catch {
            restored = undefined;
          }
          const result = restored === undefined ? ({ ok: false } as const) : translateStructured(restored, 0);
          if (!result.ok) bodyUnsupported();
          else if (bodySafe(result.value)) body = result.value;
        } else if (jsonLike) {
          bodyUnsupported();
        } else {
          const formSecret = hasFormEncodedSecret(bodyRaw);
          const translated = formSecret ? null : translateText(bodyRaw, scope);
          if (formSecret) {
            strippedCredentials += 1;
            bodyHasSecret = true;
            formBodySecret = true;
            warnings.push({
              stepId: rec.sourceId,
              nodeId,
              code: 'SHOPIFY_SECRET_STRIPPED',
              message: `Dropped request body on step "${rec.sourceId}" because it contained a raw credential. Use a $secretRef or Archway Connect profile instead.`,
            });
          } else if (translated === null) bodyUnsupported();
          else if (bodySafe(translated)) body = translated;
        }
      }
    }
    if (formBodySecret) {
      pushImportError('SHOPIFY_SECRET_IN_FORM_BODY', `$.nodes.${nodeId}.body`, `HTTP action "${rec.title}" form-encoded body carries a literal credential value (even when mixed with a Liquid expression); it was stripped and the step is a noop placeholder. Store the secret in Archway Connect and reference it with a $secretRef.`, rec.sourceId, nodeId);
    }
    if (bodyHasSecret) {
      pushImportError('SHOPIFY_HTTP_BODY_CONTAINS_SECRET', `$.nodes.${nodeId}.body`, `HTTP action "${rec.title}" request body contains a raw credential; it was not imported and the step is a noop placeholder. Store the secret in Archway Connect and reference it with a $secretRef.`, rec.sourceId, nodeId);
    }
    if (credentialUrl || bodyHasSecret || url === null || httpBlocked) {
      const httpReason = credentialUrl
        ? 'HTTP action URL contained an embedded credential.'
        : bodyHasSecret
          ? 'HTTP action request body contained a raw credential.'
          : url === null
            ? 'HTTP action URL is missing or unsupported.'
            : 'HTTP action configuration failed import safety checks.';
      return placeholderStep(rec, httpReason, { severed: httpBlocked });
    }
    const node: RecordValue = {
      id: nodeId,
      type: 'http_request',
      title: rec.title,
      method,
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      sideEffects: readOnly ? 'none' : idempotentWrite ? 'idempotent' : 'non_idempotent',
      ...(readOnly || idempotentWrite ? {} : { idempotencyKey: idempotencyFor(nodeId, scope) }),
    };
    return { entry: nodeId, exit: nodeId, nodes: [node], edges: [], exitPort: 'out' };
  };

  const convertCondition = (rec: StepRec): EmittedStep => {
    if (ambiguousConditions.has(rec.sourceId)) {
      fallbackNodes += 1;
      return placeholderStep(rec, 'Condition has ambiguous or conflicting branch wiring.', { severed: true });
    }
    mappedNodes += 1;
    const condProps = normalizeProps(rec.raw);
    let source = [
      rec.raw.conditions,
      rec.raw.condition,
      rec.raw.rules,
      rec.raw.rule,
      rec.raw.group,
      condProps !== rec.raw ? condProps.condition : undefined,
      condProps !== rec.raw ? condProps.conditions : undefined,
      condProps !== rec.raw ? condProps.criteria : undefined,
      condProps !== rec.raw ? condProps.rules : undefined,
      condProps !== rec.raw ? condProps.rule : undefined,
      isRecord(rec.raw.settings) ? rec.raw.settings.conditions : undefined,
    ].find(v => v !== undefined);
    if (typeof source === 'string' && /^[\[{]/.test(source.trim())) {
      try {
        const parsed: unknown = parseShopifyFlowJsonPreservingUnsafeIds(source.trim());
        assertSafeTree(parsed, 0);
        source = parsed;
      } catch {
      }
    }
    const reasons: string[] = [];
    const settings = isRecord(rec.raw.settings) ? rec.raw.settings : {};
    const stepCombinator = [explicitCombinatorOf(rec.raw), explicitCombinatorOf(settings), condProps !== rec.raw ? explicitCombinatorOf(condProps) : undefined].find(
      (v): v is string => v !== undefined && v.trim().length > 0,
    );
    const hasOwnCombinator = (value: RecordValue): boolean =>
      [value.combinator, value.logic, value.conjunction, value.match, value.mode, value.operator, value.operation, value.type].some(v => typeof v === 'string');
    let effective: unknown = source;
    if (stepCombinator !== undefined) {
      if (Array.isArray(source)) effective = { combinator: stepCombinator, conditions: source };
      else if (isRecord(source) && firstArray(source, ...CONDITION_CHILD_KEYS) === null) effective = { combinator: stepCombinator, conditions: [source] };
      else if (isRecord(source) && !hasOwnCombinator(source)) effective = { ...source, combinator: stepCombinator };
      else if (isRecord(source) && stepCombinator.trim().toUpperCase() === 'NOT') effective = { combinator: stepCombinator, conditions: [source] };
    }
    let parseNodeId: string | null = null;
    const context: ConditionContext = {
      left: MAX_FILTER_NODES,
      money: new Map<string, string>(),
      tags: new Map<string, string>(),
      presence: new Map<string, string>(),
      unsupportedCombinators: [],
      unsupportedGroupTypes: [],
      dynamicValues: [],
      moneyInvalid: false,
      filterTooLarge: false,
      guarded: new WeakMap<object, { guards: RecordValue[]; core: RecordValue }>(),
      parseId: () => (parseNodeId ??= toSafeNodeId(`${rec.nodeId}_parse`, usedIds)),
      presenceId: index => toSafeNodeId(`${rec.nodeId}_presence_${index}`, usedIds),
    };
    const built = effective === undefined ? null : buildCondition(effective, rec.scope, reasons, context);
    if (source === undefined) reasons.push('condition step has no conditions');
    let condition: RecordValue = built ?? filterFailClosed;
    if (built !== null && scanRawSecrets(built).length > 0) {
      strippedCredentials += 1;
      condition = filterFailClosed;
      reasons.push('condition contains a raw credential');
    }
    if (built === null || condition === filterFailClosed) {
      pushImportError(
        context.filterTooLarge
          ? 'SHOPIFY_FILTER_TOO_LARGE'
          : context.moneyInvalid
          ? 'SHOPIFY_MONEY_VALUE_INVALID'
          : context.unsupportedGroupTypes.length > 0
          ? 'SHOPIFY_CONDITION_GROUP_UNSUPPORTED'
          : context.unsupportedCombinators.length > 0
            ? 'SHOPIFY_CONDITION_COMBINATOR_UNSUPPORTED'
            : context.dynamicValues.length > 0
              ? 'SHOPIFY_CONDITION_DYNAMIC_VALUE_UNSUPPORTED'
              : 'SHOPIFY_CONDITION_UNSUPPORTED',
        `$.nodes.${rec.nodeId}.condition`,
        `Condition "${rec.title}" cannot be represented exactly (${reasons.join('; ')}); it was replaced with a noop placeholder and both its true and false branches were disconnected so neither runs until it is fixed in Studio.`,
        rec.sourceId,
        rec.nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      const condReason = context.filterTooLarge
        ? 'Condition exceeds maximum supported filter complexity.'
        : context.moneyInvalid
          ? 'Condition compares a money field against an invalid numeric value.'
          : context.unsupportedGroupTypes.length > 0
            ? 'Condition uses an unsupported group type.'
            : context.unsupportedCombinators.length > 0
              ? 'Condition uses an unsupported boolean combinator.'
              : context.dynamicValues.length > 0
                ? 'Condition compares against an unsupported dynamic value.'
                : 'Condition cannot be represented exactly in Archway Flows.';
      return placeholderStep(rec, condReason, { severed: true });
    }
    const branchNode: RecordValue = { id: rec.nodeId, type: 'branch', title: rec.title, condition };
    const chain: RecordValue[] = [];
    const conditionJson = JSON.stringify(condition);
    for (const [path, presenceId] of context.presence) {
      if (!conditionJson.includes(`steps.${presenceId}.output.present`)) continue;
      const cut = path.lastIndexOf('.');
      warnings.push({
        stepId: rec.sourceId,
        nodeId: presenceId,
        code: 'SHOPIFY_NULL_STATUS_PRESENCE_CHECKED',
        message: `Status check on "${path}" matches both normalized "unfulfilled" and REST null only when the field is present; a missing field fails closed.`,
      });
      chain.push({
        id: presenceId,
        type: 'code',
        title: `${rec.title} field presence`,
        language: 'javascript',
        code: `export default function run(input) {\n  return { present: input !== null && typeof input === 'object' && !Array.isArray(input) && Object.prototype.hasOwnProperty.call(input, ${JSON.stringify(path.slice(cut + 1))}) };\n}`,
        input: { $expr: path.slice(0, cut) },
        limits: PARSE_CODE_LIMITS,
        sideEffects: 'none',
      });
    }
    if (parseNodeId !== null) {
      chain.push({
        id: parseNodeId,
        type: 'code',
        title: `${rec.title} parsed fields`,
        language: 'javascript',
        code: PARSE_CODE,
        input: Object.fromEntries([...context.money, ...context.tags].map(([path, key]) => [key, { $expr: path }])),
        limits: PARSE_CODE_LIMITS,
        sideEffects: 'none',
      });
    }
    if (chain.length === 0) {
      return { entry: rec.nodeId, exit: rec.nodeId, nodes: [branchNode], edges: [], exitPort: 'out' };
    }
    const order = [...chain, branchNode];
    return {
      entry: String(chain[0]!.id),
      exit: rec.nodeId,
      nodes: order,
      edges: order.slice(1).map((node, index) => ({ from: String(order[index]!.id), port: 'out', to: String(node.id) })),
      exitPort: 'out',
    };
  };

  const convertWait = (rec: StepRec): EmittedStep => {
    mappedNodes += 1;
    const severedWait = (rule: string, path: string, message: string, reason: string): EmittedStep => {
      pushImportError(rule, path, message, rec.sourceId, rec.nodeId);
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, reason, { severed: true });
    };
    const plan = planWait(rec);
    switch (plan.kind) {
      case 'conflict':
        return severedWait('SHOPIFY_WAIT_PARAMS_AMBIGUOUS', `$.nodes.${rec.nodeId}`, `Wait "${rec.title}" supplies conflicting values for "${plan.key}" across its top-level and nested parameter containers or its aliases; it was replaced with a noop placeholder and the steps after it were disconnected instead of guessing which value applies.`, 'Wait step supplies conflicting parameter values.');
      case 'duplicate_key':
        return severedWait('SHOPIFY_PARAMS_DUPLICATE_KEY', `$.nodes.${rec.nodeId}`, `Wait "${rec.title}" declares the parameter "${plan.key.slice(0, 64)}" more than once in one parameter list; it was replaced with a noop placeholder and the steps after it were disconnected instead of letting a later entry overwrite an earlier one.`, 'Wait step declares a duplicate parameter key.');
      case 'mixed_modes':
        return severedWait('SHOPIFY_WAIT_PARAMS_AMBIGUOUS', `$.nodes.${rec.nodeId}`, `Wait "${rec.title}" supplies both an absolute time (until, waitUntil or datetime) and a relative duration (duration, amount, delay or time); it was replaced with a noop placeholder and the steps after it were disconnected instead of guessing which one applies.`, 'Wait step supplies both an absolute timestamp and a relative duration.');
      case 'timezone_invalid':
        return severedWait('SHOPIFY_WAIT_TIMEZONE_INVALID', `$.nodes.${rec.nodeId}.timezone`, `Wait "${rec.title}" declares timezone "${plan.zone.slice(0, 64)}", which is not a valid IANA timezone; it was replaced with a noop placeholder and the steps after it were disconnected instead of falling back to the workflow or import timezone.`, 'Wait step declares an invalid IANA timezone.');
      case 'timezone_required':
        return severedWait('SHOPIFY_WAIT_TIMEZONE_AMBIGUOUS', `$.nodes.${rec.nodeId}.waitUntil`, `Wait "${rec.title}" target time has no UTC offset and no IANA timezone is configured (step timezone, workflow settings.timezone or import options.timezone); it was replaced with a noop placeholder and the steps after it were disconnected. Add an explicit offset or a timezone instead of relying on the host timezone.`, 'Wait step target time requires an explicit UTC offset or IANA timezone.');
      case 'until_unparseable':
        return severedWait('SHOPIFY_WAIT_UNSUPPORTED', `$.nodes.${rec.nodeId}.waitUntil`, `Wait "${rec.title}" target time could not be parsed; it was replaced with a noop placeholder and the steps after it were disconnected instead of waiting a default delay.`, 'Wait step target time could not be parsed.');
      case 'duration_unparseable':
        return severedWait('SHOPIFY_WAIT_UNSUPPORTED', `$.nodes.${rec.nodeId}.durationSec`, `Wait "${rec.title}" duration could not be parsed; it was replaced with a noop placeholder and the steps after it were disconnected instead of waiting a default delay.`, 'Wait step duration could not be parsed.');
      case 'duration_too_long':
        return severedWait('SHOPIFY_DURATION_EXCEEDS_MAX', `$.nodes.${rec.nodeId}.durationSec`, `Wait "${rec.title}" lasts ${plan.seconds} seconds, which exceeds the maximum supported wait of ${MAX_WAIT_SECONDS} seconds (365 days); it was replaced with a noop placeholder and the steps after it were disconnected instead of shortening the wait.`, 'Wait step duration exceeds the maximum supported limit.');
      case 'templated': {
        const translated = translateTemplate(plan.raw, rec.scope);
        if (!isRecord(translated)) {
          return severedWait('SHOPIFY_WAIT_UNSUPPORTED', `$.nodes.${rec.nodeId}.waitUntil`, `Wait "${rec.title}" target time could not be translated; it was replaced with a noop placeholder and the steps after it were disconnected.`, 'Wait step templated target time could not be translated.');
        }
        return { entry: rec.nodeId, exit: rec.nodeId, nodes: [{ id: rec.nodeId, type: 'wait', title: rec.title, waitUntil: translated }], edges: [], exitPort: 'out' };
      }
      case 'absolute':
        return { entry: rec.nodeId, exit: rec.nodeId, nodes: [{ id: rec.nodeId, type: 'wait', title: rec.title, waitUntil: plan.iso }], edges: [], exitPort: 'out' };
      case 'duration':
        return { entry: rec.nodeId, exit: rec.nodeId, nodes: [{ id: rec.nodeId, type: 'wait', title: rec.title, durationSec: plan.seconds }], edges: [], exitPort: 'out' };
    }
  };

  const loopMaxItemsOf = (rec: StepRec): number => {
    const limit = loopPropsOf(rec).props.limit;
    return typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 ? Math.min(MAX_LOOP_ITEMS, limit) : 1000;
  };

  const convertLoop = (rec: StepRec): EmittedStep => {
    mappedNodes += 1;
    const loopDuplicateKey = duplicateArrayParamKey(rec.raw, LOOP_CONTAINER_KEYS);
    if (loopDuplicateKey !== null) {
      pushImportError(
        'SHOPIFY_PARAMS_DUPLICATE_KEY',
        `$.nodes.${rec.nodeId}`,
        `For each "${rec.title}" declares the parameter "${loopDuplicateKey.slice(0, 64)}" more than once in one parameter list; it was replaced with a noop placeholder and the steps after it were disconnected instead of letting a later entry overwrite an earlier one.`,
        rec.sourceId,
        rec.nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'For-each loop declares a duplicate parameter key.', { severed: true });
    }
    const loopParamConflict = loopPropsOf(rec).conflict;
    if (loopParamConflict !== null) {
      pushImportError(
        'SHOPIFY_LOOP_PARAMS_AMBIGUOUS',
        `$.nodes.${rec.nodeId}`,
        `For each "${rec.title}" supplies conflicting values for "${loopParamConflict}" across its top-level and nested parameter containers; it was replaced with a noop placeholder and the steps after it were disconnected instead of guessing which value applies.`,
        rec.sourceId,
        rec.nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'For-each loop supplies conflicting parameter values.', { severed: true });
    }
    const listValue = loopPropsOf(rec).props.list;
    const listRaw = typeof listValue === 'string' && listValue.trim().length > 0 ? listValue : undefined;
    let items: RecordValue = { $expr: 'trigger.payload' };
    if (listRaw === undefined) {
      pushImportError('SHOPIFY_LOOP_UNSUPPORTED', `$.nodes.${rec.nodeId}.items`, `For each "${rec.title}" has no list to iterate.`, rec.sourceId, rec.nodeId);
    } else {
      const translated = translatePath(listRaw, rec.scope);
      if (translated === null) {
        pushImportError('SHOPIFY_LOOP_UNSUPPORTED', `$.nodes.${rec.nodeId}.items`, `For each "${rec.title}" list "${listRaw}" cannot be resolved to a payload path.`, rec.sourceId, rec.nodeId);
      } else {
        items = { $expr: translated };
        loopResourceKinds.set(rec.sourceId, loopResourceKind(translated));
      }
    }
    const limitRaw = loopPropsOf(rec).props.limit;
    if (limitRaw !== undefined && !(typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw >= MAX_LOOP_ITEMS)) {
      pushImportError(
        'SHOPIFY_LOOP_LIMIT_UNSUPPORTED',
        `$.nodes.${rec.nodeId}.maxItems`,
        `For each "${rec.title}" requests a custom item limit, and neither the simulator nor the worker truncates a loop to a per-loop maxItems; remove the limit or enforce it before the loop.`,
        rec.sourceId,
        rec.nodeId,
      );
    }
    const requestedMax = loopMaxItemsOf(rec);
    if (conflictedLoops.has(rec.sourceId)) {
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'For-each loop has conflicting or cyclic body membership.', { severed: cyclicLoops.has(rec.sourceId) });
    }
    const body = buildScope(rec.sourceId, loopEntries(rec.sourceId));
    const unreachableMembers = scopeMembers(rec.sourceId).filter(member => !body.reachable.has(member.sourceId));
    if (unreachableMembers.length > 0) {
      pushImportError(
        'SHOPIFY_LOOP_BODY_CYCLE',
        `$.nodes.${rec.nodeId}.body`,
        `For each "${rec.title}" body step${unreachableMembers.length > 1 ? 's' : ''} ${unreachableMembers.map(member => `"${member.sourceId}"`).join(', ')} cannot be reached from a body entry step because the body forms a cycle or has no entry; the loop was replaced with a placeholder so later steps never run against a skipped body. Give the body one entry step and remove the cycle.`,
        rec.sourceId,
        rec.nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'For-each loop body contains unreachable or cyclic steps.');
    }
    const missingBody = unresolvedLoopBodies.get(rec.sourceId) ?? [];
    if (missingBody.length > 0) {
      const truncatedRefs = missingBody.length > MAX_REPORTED_UNRESOLVED_LOOP_REFS;
      const shownRefs = missingBody.slice(0, MAX_REPORTED_UNRESOLVED_LOOP_REFS);
      pushImportError(
        'SHOPIFY_UNRESOLVED_LOOP_BODY_STEP',
        `$.nodes.${rec.nodeId}.body`,
        `For each "${rec.title}" body references unknown step${missingBody.length > 1 ? 's' : ''} ${shownRefs.map(id => `"${id}"`).join(', ')}${truncatedRefs ? ' and more' : ''}; fix the reference so downstream steps never run against an incomplete loop.`,
        rec.sourceId,
        rec.nodeId,
      );
    }
    if (body.nodes.length === 0) {
      pushImportError(
        'SHOPIFY_LOOP_BODY_EMPTY',
        `$.nodes.${rec.nodeId}.body`,
        `For each "${rec.title}" has no body steps that could be imported, so the loop would do none of its work while later steps still run; the loop was replaced with a disconnected noop placeholder and the steps after it were disconnected.`,
        rec.sourceId,
        rec.nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'For-each loop has no importable body steps.', { severed: true });
    }
    const entry = body.entry ?? String(body.nodes[0]!.id);
    const bodyNodes = [...body.nodes.filter(n => n.id === entry), ...body.nodes.filter(n => n.id !== entry)];
    const node: RecordValue = {
      id: rec.nodeId,
      type: 'for_each',
      title: rec.title,
      items,
      maxItems: requestedMax,
      maxConcurrency: 1,
      batchSize: 1,
      body: { nodes: bodyNodes, edges: body.edges, entry },
    };
    const bodyBytes = new TextEncoder().encode(JSON.stringify(node.body)).length;
    if (bodyBytes > MAX_LOOP_BODY_BYTES) {
      pushImportError(
        'SHOPIFY_LOOP_BODY_TOO_LARGE',
        `$.nodes.${rec.nodeId}.body`,
        `For each "${rec.title}" body serializes to ${bodyBytes} bytes, above the ${MAX_LOOP_BODY_BYTES} byte limit that leaves room for the worker's 1048576 byte batch payload (body, context and items); it was replaced with a noop placeholder and the steps after it were disconnected. Move work into a subflow or shrink the body.`,
        rec.sourceId,
        rec.nodeId,
      );
      mappedNodes -= 1;
      fallbackNodes += 1;
      return placeholderStep(rec, 'For-each loop body exceeds the maximum serialized size limit.', { severed: true });
    }
    if (isRecord(items) && typeof items.$expr === 'string' && (items.$expr === 'trigger.payload' || items.$expr.startsWith('trigger.payload.'))) {
      warnings.push({
        stepId: rec.sourceId,
        nodeId: rec.nodeId,
        code: 'SHOPIFY_LOOP_BATCH_PAYLOAD_LIMIT',
        message: `For each "${rec.title}" iterates the trigger payload list "${items.$expr}". The worker sends every batch with the full run context (the whole trigger payload) plus the batch items and the ${bodyBytes} byte body, and rejects any batch above 1048576 bytes with PAYLOAD_TOO_LARGE, so a large webhook payload can fail at runtime even though the body is under the ${MAX_LOOP_BODY_BYTES} byte import limit.`,
      });
    }
    const bodyHasPlaceholder = missingBody.length > 0 || scopeMembers(rec.sourceId).some(member => emitted.get(member.sourceId)?.placeholder === true);
    return { entry: rec.nodeId, exit: rec.nodeId, nodes: [node], edges: [], exitPort: 'after_loop', ...(bodyHasPlaceholder ? { placeholder: true } : {}) };
  };

  const scopeMembers = (scope: string | null): StepRec[] => order.filter(rec => rec.scope === scope && rec.kind !== 'TRIGGER');

  const loopEntries = (scope: string): string[] => {
    const members = scopeMembers(scope);
    const targets = new Set(rawEdges.filter(e => steps.get(e.from)?.scope === scope && steps.get(e.to)?.scope === scope).map(e => e.to));
    return members.filter(rec => !targets.has(rec.sourceId)).map(rec => rec.sourceId);
  };

  const singleEntry = (roots: string[]): string[] => {
    if (roots.length <= 1) return roots;
    const [first, ...rest] = roots;
    for (const extra of rest) {
      const rec = steps.get(extra);
      pushImportError(
        'SHOPIFY_AMBIGUOUS_ENTRY',
        rec ? `$.nodes.${rec.nodeId}` : '$.edges',
        `Step "${rec?.title ?? extra}" has no incoming edge while "${steps.get(first!)?.title ?? first}" is already the trigger's successor; it was not attached to the trigger, because that would run it unconditionally. Wire it with explicit edges or remove it.`,
        extra,
        rec?.nodeId,
      );
    }
    return [first!];
  };

  const chainScope = (scope: string | null): void => {
    const declaredOrder = scope === null ? undefined : loopBodyOrder.get(scope);
    const rank = (rec: StepRec): number => {
      const index = declaredOrder?.indexOf(rec.sourceId) ?? -1;
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    const members = order
      .filter(rec => rec.scope === scope && rec.chainable && !consolidatedTriggerIds.has(rec.sourceId))
      .map((rec, position) => ({ rec, position }))
      .sort((a, b) => rank(a.rec) - rank(b.rec) || a.position - b.position)
      .map(entry => entry.rec);
    const memberIds = new Set(members.map(rec => rec.sourceId));
    const hasChain = rawEdges.some(e => e.explicit && e.branch !== true && memberIds.has(e.from) && memberIds.has(e.to));
    if (hasChain || (scope === null && aliasTargets.size > 0)) {
      if (hasChain && !(scope === null && aliasTargets.size > 0)) {
        const explicitBranchTargets = new Set(rawEdges.filter(e => e.branch === true).map(e => e.to));
        const sequence = members.filter(rec => !explicitBranchTargets.has(rec.sourceId));
        const explicitlyWiredFrom = new Set(rawEdges.map(e => e.from));
        const explicitlyWiredTo = new Set(rawEdges.map(e => e.to));
        const chainedTo = new Set<string>();
        const pivot = sequence.findIndex(rec => rec.kind !== 'TRIGGER' && explicitlyWiredFrom.has(rec.sourceId));
        for (let index = 0; index < pivot; index++) {
          const from = sequence[index]!;
          if (explicitlyWiredFrom.has(from.sourceId) || explicitlyWiredTo.has(from.sourceId)) continue;
          const to = sequence.slice(index + 1).find(rec => rec.kind !== 'TRIGGER' && !explicitlyWiredTo.has(rec.sourceId) && !chainedTo.has(rec.sourceId));
          if (!to) continue;
          rawEdges.push({ from: from.sourceId, to: to.sourceId, port: null, explicit: false });
          chainedTo.add(to.sourceId);
        }
      }
      if (scope === null && triggerRec && !rawEdges.some(e => e.from === triggerRec.sourceId)) {
        const roots = singleEntry(members.filter(member => member.kind !== 'TRIGGER' && !rawEdges.some(e => e.to === member.sourceId)).map(member => member.sourceId));
        for (const root of roots) rawEdges.push({ from: triggerRec.sourceId, to: root, port: null, explicit: false });
      }
      return;
    }
    const branchTargets = new Set(rawEdges.filter(e => e.branch === true).map(e => e.to));
    const sequence = members.filter(rec => !branchTargets.has(rec.sourceId));
    for (let index = 1; index < sequence.length; index++) {
      const from = sequence[index - 1]!;
      const to = sequence[index]!;
      if (rawEdges.some(e => e.from === from.sourceId)) {
        if (rawEdges.some(e => e.from === from.sourceId && e.branch === true) && !rawEdges.some(e => e.to === to.sourceId)) {
          pushImportError(
            'SHOPIFY_AMBIGUOUS_CONTINUATION',
            `$.nodes.${to.nodeId}`,
            `Step "${to.title}" follows branched condition "${from.title}" but no edge connects it; wire it with explicit edges so it is not silently dropped.`,
            to.sourceId,
            to.nodeId,
          );
        }
        continue;
      }
      rawEdges.push({ from: from.sourceId, to: to.sourceId, port: null, explicit: false });
    }
  };

  const loopScopes = new Set<string>(order.filter(rec => rec.kind === 'FOR_EACH').map(rec => rec.sourceId));
  chainScope(null);
  for (const scope of loopScopes) chainScope(scope);

  if (triggerInput) for (const target of successorIds(triggerInput, true)) noteRef(target);
  for (const [name, count] of autoNameCounts) {
    if (count < 2 || reservedIds.has(name) || !referencedIds.has(name)) continue;
    pushImportError(
      'SHOPIFY_AMBIGUOUS_STEP_NAME',
      '$.edges',
      `More than one step is named "${name}" and none declares it as an explicit id, so an edge, next or branch reference to "${name}" cannot tell the steps apart. Give each step a unique id.`,
      name,
    );
  }

  const unknownEndpoints = new Set<string>();
  const edgeDedupe = new Set<string>();
  const usableEdges: RawEdge[] = [];
  for (const edge of rawEdges) {
    const from = steps.get(edge.from);
    const to = steps.get(edge.to);
    if (!from || !to) {
      unknownEndpoints.add(!from ? edge.from : edge.to);
      continue;
    }
    if (from.scope !== to.scope) {
      pushImportError(
        'SHOPIFY_CROSS_SCOPE_EDGE',
        '$.edges',
        `Edge ${edge.from} to ${edge.to} crosses a for_each body boundary and cannot be represented; move both steps into the same scope or remove the edge.`,
        edge.from,
      );
      continue;
    }
    const key = `${edge.from}\0${edge.to}\0${edge.port ?? ''}`;
    if (edgeDedupe.has(key)) continue;
    edgeDedupe.add(key);
    usableEdges.push(edge);
  }
  for (const edge of rawEdges) {
    if (triggerRec && edge.from === triggerRec.sourceId && !steps.has(edge.to)) {
      pushImportError('SHOPIFY_UNRESOLVED_TARGET', '$.trigger', `Trigger declares successor "${edge.to}" that does not exist; no steps are activated until it is fixed.`, triggerRec.sourceId, triggerId);
    }
  }
  for (const missing of unknownEndpoints) {
    pushImportError('SHOPIFY_UNRESOLVED_EDGE_ENDPOINT', '$.edges', `An edge references unknown step "${missing}"; fix or remove it so downstream steps are not silently rewired.`, missing);
  }

  const severedSources = new Set<string>();
  for (const edge of rawEdges) {
    const rec = steps.get(edge.from);
    if (edge.invalidLabel === undefined || rec?.kind !== 'CONDITION' || severedSources.has(edge.from)) continue;
    severedSources.add(edge.from);
    pushImportError(
      'SHOPIFY_BRANCH_LABEL_INVALID',
      `$.nodes.${rec.nodeId}`,
      `Condition "${rec.title}" has an outgoing edge labeled "${edge.invalidLabel}", which is not a recognized branch label (true, then, yes, false, else or no); both branches were disconnected instead of assigning ports by edge order. Label each edge true or false.`,
      rec.sourceId,
      rec.nodeId,
    );
  }

  const conflictedConditions = new Set<string>();
  {
    const portedByCondition = new Map<string, RawEdge[]>();
    for (const edge of usableEdges) {
      if (steps.get(edge.from)?.kind !== 'CONDITION' || (edge.port !== 'true' && edge.port !== 'false')) continue;
      portedByCondition.set(edge.from, [...(portedByCondition.get(edge.from) ?? []), edge]);
    }
    for (const [sourceId, group] of portedByCondition) {
      const conflicts = group.some(edge =>
        group.some(other => other !== edge && (edge.branch === true) !== (other.branch === true) && (other.to === edge.to ? other.port !== edge.port : other.port === edge.port)),
      );
      if (!conflicts) continue;
      conflictedConditions.add(sourceId);
      const rec = steps.get(sourceId)!;
      pushImportError(
        'SHOPIFY_CONDITION_BRANCH_CONFLICT',
        `$.nodes.${rec.nodeId}`,
        `Condition "${rec.title}" assigns branches both inline (then/else) and through explicit true/false edges, and the two disagree about which step belongs to which branch; it was replaced with a disconnected noop placeholder instead of guessing. Declare each branch once.`,
        rec.sourceId,
        rec.nodeId,
      );
    }
  }

  const assignConditionPorts = (edges: RawEdge[]): Map<RawEdge, string | null> => {
    const assigned = new Map<RawEdge, string | null>();
    const bySource = new Map<string, RawEdge[]>();
    for (const edge of edges) {
      if (steps.get(edge.from)?.kind !== 'CONDITION') continue;
      bySource.set(edge.from, [...(bySource.get(edge.from) ?? []), edge]);
    }
    for (const [sourceId, group] of bySource) {
      const reserved = new Set<string>();
      const boundTargets = new Set<string>();
      const unlabeled: RawEdge[] = [];
      for (const edge of group) {
        if (edge.port === 'true' || edge.port === 'false') {
          reserved.add(edge.port);
          boundTargets.add(edge.to);
          assigned.set(edge, edge.port);
        }
      }
      for (const edge of group) {
        if (edge.port === 'true' || edge.port === 'false') continue;
        if (boundTargets.has(edge.to)) {
          assigned.set(edge, null);
          continue;
        }
        boundTargets.add(edge.to);
        unlabeled.push(edge);
      }
      const free = ['true', 'false'].filter(port => !reserved.has(port));
      if (unlabeled.length > free.length) {
        const rec = steps.get(sourceId)!;
        pushImportError(
          'SHOPIFY_CONDITION_PORT_AMBIGUOUS',
          `$.nodes.${rec.nodeId}`,
          `Condition "${rec.title}" has ${unlabeled.length} unlabeled outgoing edge(s) but only ${free.length} unused branch port(s); label each edge true or false.`,
          rec.sourceId,
          rec.nodeId,
        );
        for (const edge of unlabeled) assigned.set(edge, null);
        continue;
      }
      unlabeled.forEach((edge, index) => assigned.set(edge, free[index]!));
    }
    return assigned;
  };

  const emitted = new Map<string, EmittedStep>();

  const nowMs = ((): number => {
    if (typeof options.now === 'number' && Number.isFinite(options.now)) return options.now;
    if (typeof options.now === 'string' && Number.isFinite(Date.parse(options.now))) return Date.parse(options.now);
    return Date.now();
  })();

  const planWait = (rec: StepRec): WaitPlan => {
    const duplicate = duplicateArrayParamKey(rec.raw);
    if (duplicate !== null) return { kind: 'duplicate_key', key: duplicate };
    const { props, conflict } = mergeWaitProps(rec.raw);
    if (conflict !== null) return { kind: 'conflict', key: conflict };
    const supplied = (value: unknown): boolean => value !== undefined && value !== null && !(typeof value === 'string' && value.trim().length === 0);
    if (supplied(props.until) && supplied(props.duration)) return { kind: 'mixed_modes' };
    if (supplied(props.duration) && durationUnitsConflict(props.duration, props.unit)) return { kind: 'conflict', key: 'unit' };
    const untilRaw = typeof props.until === 'string' && props.until.trim().length > 0 ? props.until : undefined;
    if (untilRaw !== undefined) {
      if (/\{\{/.test(untilRaw)) return { kind: 'templated', raw: untilRaw };
      if (props.timezone !== undefined && !(typeof props.timezone === 'string' && props.timezone.trim().length <= 64 && isValidIanaTimezone(props.timezone))) {
        return { kind: 'timezone_invalid', zone: typeof props.timezone === 'string' ? props.timezone.trim() : String(props.timezone) };
      }
      const envelopeSettings = isRecord(envelope.settings) ? envelope.settings : {};
      const waitZone = [props.timezone, envelopeSettings.timezone, envelope.timezone, envelope.timeZone, options.timezone].find(isValidIanaTimezone)?.trim() ?? null;
      const zoned = resolveWaitDatetime(untilRaw, waitZone);
      if (zoned.ok) return { kind: 'absolute', iso: zoned.iso };
      return zoned.reason === 'timezone_required' ? { kind: 'timezone_required' } : { kind: 'until_unparseable' };
    }
    const seconds = parseDurationSeconds(props.duration, props.unit);
    if (seconds === null) return { kind: 'duration_unparseable' };
    if (seconds > MAX_WAIT_SECONDS) return { kind: 'duration_too_long', seconds };
    return { kind: 'duration', seconds };
  };

  const NO_WAIT: WaitEffect = NO_WAIT_EFFECT;
  const applyEffect = applyWaitEffect;
  const repeatEffect = repeatWaitEffect;

  const stepWaitEffect = (rec: StepRec): WaitEffect => {
    if (rec.kind !== 'WAIT') return NO_WAIT;
    const plan = planWait(rec);
    switch (plan.kind) {
      case 'duration':
      case 'duration_too_long':
        return { d: plan.seconds, a: 0 };
      case 'absolute':
        return { d: 0, a: Math.max(0, Math.ceil((Date.parse(plan.iso) - nowMs) / 1000)) };
      case 'templated':
        return { d: 0, a: Number.POSITIVE_INFINITY };
      default:
        return NO_WAIT;
    }
  };

  const loopBodyEffectCache = new Map<string, WaitEffect>();
  const loopBodyEffect = (loopId: string, trail: ReadonlySet<string> = new Set()): WaitEffect => {
    const cached = loopBodyEffectCache.get(loopId);
    if (cached !== undefined) return cached;
    if (trail.has(loopId)) return { d: 0, a: Number.POSITIVE_INFINITY };
    const nextTrail = new Set(trail).add(loopId);
    let durations = 0;
    let absolute = 0;
    for (const member of steps.values()) {
      if (member.scope !== loopId) continue;
      const effect = member.kind === 'FOR_EACH' ? repeatEffect(loopBodyEffect(member.sourceId, nextTrail), MAX_LOOP_ITEMS) : stepWaitEffect(member);
      durations += effect.d;
      absolute = Math.max(absolute, effect.a);
    }
    const total: WaitEffect = { d: durations, a: absolute === 0 ? 0 : absolute + durations };
    loopBodyEffectCache.set(loopId, total);
    return total;
  };
  const stepEffect = (rec: StepRec): WaitEffect =>
    rec.kind === 'FOR_EACH' ? repeatEffect(loopBodyEffect(rec.sourceId), MAX_LOOP_ITEMS) : stepWaitEffect(rec);
  const priorIterationEffect = (loopId: string): WaitEffect =>
    steps.get(loopId)?.kind === 'FOR_EACH' ? repeatEffect(loopBodyEffect(loopId), MAX_LOOP_ITEMS - 1) : NO_WAIT;

  const requiredPorts = new Map<string, Map<string, string>>();
  {
    const incomingEdges = new Map<string, RawEdge[]>();
    for (const edge of usableEdges) {
      const list = incomingEdges.get(edge.to);
      if (list) list.push(edge);
      else incomingEdges.set(edge.to, [edge]);
    }
    for (const id of steps.keys()) if (!incomingEdges.has(id)) requiredPorts.set(id, new Map());
    for (let pass = 0; pass <= steps.size; pass++) {
      let changed = false;
      for (const [id, edgesIn] of incomingEdges) {
        let merged: Map<string, string> | null = null;
        for (const edge of edgesIn) {
          const fromRequired = requiredPorts.get(edge.from);
          if (fromRequired === undefined) continue;
          const via = new Map(fromRequired);
          if (steps.get(edge.from)?.kind === 'CONDITION' && (edge.port === 'true' || edge.port === 'false')) via.set(edge.from, edge.port);
          if (merged === null) merged = via;
          else for (const key of [...merged.keys()]) if (via.get(key) !== merged.get(key)) merged.delete(key);
        }
        if (merged === null) continue;
        const previous = requiredPorts.get(id);
        if (previous === undefined || previous.size !== merged.size || [...merged].some(([key, value]) => previous.get(key) !== value)) {
          requiredPorts.set(id, merged);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }
  const mutuallyExclusive = (left: string, right: string): boolean => {
    const leftPorts = requiredPorts.get(left);
    const rightPorts = requiredPorts.get(right);
    if (leftPorts === undefined || rightPorts === undefined) return false;
    for (const [condition, port] of leftPorts) {
      const other = rightPorts.get(condition);
      if (other !== undefined && other !== port) return true;
    }
    return false;
  };

  const executionOrder = (scope: string | null): StepRec[] => {
    const members = [...steps.values()].filter(rec => rec.scope === scope);
    const memberIds = new Set(members.map(rec => rec.sourceId));
    const byId = new Map(members.map(rec => [rec.sourceId, rec]));
    const remaining = new Map(members.map(rec => [rec.sourceId, 0]));
    const successors = new Map<string, string[]>();
    for (const edge of usableEdges) {
      if (!memberIds.has(edge.from) || !memberIds.has(edge.to)) continue;
      remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
      const list = successors.get(edge.from);
      if (list) list.push(edge.to);
      else successors.set(edge.from, [edge.to]);
    }
    const result: StepRec[] = [];
    const placed = new Set<string>();
    const ready = new Set<string>([...remaining].filter(([, count]) => count === 0).map(([id]) => id));
    const nextReady = (pool: Iterable<string>): string | undefined => {
      let best: string | undefined;
      for (const id of pool) if (best === undefined || byId.get(id)!.nodeId < byId.get(best)!.nodeId) best = id;
      return best;
    };
    for (;;) {
      const id = nextReady(ready);
      if (id === undefined) break;
      ready.delete(id);
      placed.add(id);
      result.push(byId.get(id)!);
      for (const next of successors.get(id) ?? []) {
        const count = (remaining.get(next) ?? 0) - 1;
        remaining.set(next, count);
        if (count === 0) ready.add(next);
      }
    }
    for (const rec of members) if (!placed.has(rec.sourceId)) result.push(rec);
    return result;
  };

  const waitingLoops = new Set<string>();
  for (const rec of steps.values()) {
    if (rec.kind !== 'WAIT') continue;
    for (const owner of ancestorScopes(rec.scope)) waitingLoops.add(owner);
  }
  const priorWaiters = new Map<string, StepRec[]>();
  {
    const scopes = new Set<string | null>([...steps.values()].map(rec => rec.scope));
    for (const scope of scopes) {
      const ordered = executionOrder(scope);
      const waiters: StepRec[] = [];
      for (const rec of ordered) {
        const eligible = waiters.filter(waiter => !mutuallyExclusive(waiter.sourceId, rec.sourceId));
        if (eligible.length > 0) priorWaiters.set(rec.sourceId, eligible);
        if (rec.kind === 'WAIT' || (rec.kind === 'FOR_EACH' && waitingLoops.has(rec.sourceId))) waiters.push(rec);
      }
    }
  }

  const postWaitSources = new Set<string>();
  {
    const pending = [...steps.values()].filter(rec => rec.kind === 'WAIT').map(rec => rec.sourceId);
    for (const id of priorWaiters.keys()) {
      if (!postWaitSources.has(id)) {
        postWaitSources.add(id);
        pending.push(id);
      }
    }
    const continuationOnly = new Set<string>();
    for (const waitId of [...pending]) {
      for (const owner of ancestorScopes(steps.get(waitId)?.scope ?? null)) {
        if (continuationOnly.has(owner)) break;
        continuationOnly.add(owner);
        pending.push(owner);
      }
    }
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const edge of usableEdges) {
        if (edge.from !== current || postWaitSources.has(edge.to)) continue;
        postWaitSources.add(edge.to);
        pending.push(edge.to);
      }
      if (continuationOnly.has(current) && !postWaitSources.has(current)) continue;
      for (const rec of steps.values()) {
        if (rec.scope === current && !postWaitSources.has(rec.sourceId)) {
          postWaitSources.add(rec.sourceId);
          pending.push(rec.sourceId);
        }
      }
    }
    for (const waitRec of steps.values()) {
      if (waitRec.kind !== 'WAIT') continue;
      for (const owner of ancestorScopes(waitRec.scope)) {
        for (const rec of steps.values()) {
          if (ancestorScopes(rec.scope).includes(owner)) postWaitSources.add(rec.sourceId);
        }
      }
    }
  }

  const waitBefore = new Map<string, number>();
  {
    const incoming = new Map<string, number>();
    const exitOf = (rec: StepRec): number => applyEffect(incoming.get(rec.sourceId) ?? 0, stepEffect(rec));
    const raise = (id: string, value: number): boolean => {
      if (value <= (incoming.get(id) ?? 0)) return false;
      incoming.set(id, value);
      return true;
    };
    for (let pass = 0; pass <= steps.size; pass++) {
      let changed = false;
      for (const edge of usableEdges) {
        const from = steps.get(edge.from);
        if (from !== undefined && raise(edge.to, exitOf(from))) changed = true;
      }
      for (const rec of steps.values()) {
        if (rec.scope !== null && raise(rec.sourceId, applyEffect(incoming.get(rec.scope) ?? 0, priorIterationEffect(rec.scope)))) changed = true;
      }
      if (!changed) break;
    }
    for (const [id, waiters] of priorWaiters) {
      const rec = steps.get(id)!;
      const base = rec.scope === null ? 0 : applyEffect(incoming.get(rec.scope) ?? 0, priorIterationEffect(rec.scope));
      const elapsed = maxFeasibleElapsed(
        base,
        waiters.map(waiter => ({ id: waiter.sourceId, effect: stepEffect(waiter) })),
        waiterId => requiredPorts.get(waiterId),
        requiredPorts.get(id) ?? new Map<string, string>(),
      );
      if (elapsed > (incoming.get(id) ?? 0)) incoming.set(id, elapsed);
    }
    for (const [id, value] of incoming) waitBefore.set(id, value);
  }

  const refreshSpec = family ? own(REFRESH_ENTITY_BY_FAMILY, family) : undefined;
  const refreshDesc = refreshSpec ? descriptors.get(refreshSpec.tool) : undefined;
  const canAutoRefresh =
    isWebhookTrigger &&
    options.autoRefreshAfterWait !== false &&
    refreshSpec !== undefined &&
    refreshDesc !== undefined &&
    refreshDesc.readOnly === true;

  const dominatingWaitAnchor = new Map<string, string>();
  if (canAutoRefresh) {
    const scopes = new Set<string | null>([...steps.values()].map(rec => rec.scope));
    const isWaitAnchor = (rec: StepRec): boolean => rec.kind === 'WAIT' || (rec.kind === 'FOR_EACH' && waitingLoops.has(rec.sourceId));
    const computeScopeDominators = (scope: string | null): Map<string, Set<string>> => {
      const members = [...steps.values()].filter(rec => rec.scope === scope);
      const memberIds = new Set(members.map(rec => rec.sourceId));
      const preds = new Map<string, string[]>();
      for (const id of memberIds) preds.set(id, []);
      for (const edge of usableEdges) {
        if (memberIds.has(edge.from) && memberIds.has(edge.to)) preds.get(edge.to)!.push(edge.from);
      }
      const entries = new Set(members.filter(rec => (preds.get(rec.sourceId)?.length ?? 0) === 0).map(rec => rec.sourceId));
      const dom = new Map<string, Set<string>>();
      for (const id of memberIds) dom.set(id, entries.has(id) ? new Set([id]) : new Set(memberIds));
      for (let pass = 0; pass <= memberIds.size; pass += 1) {
        let changed = false;
        for (const id of memberIds) {
          if (entries.has(id)) continue;
          const ps = preds.get(id)!;
          if (ps.length === 0) continue;
          const next = new Set(dom.get(ps[0]!)!);
          for (let i = 1; i < ps.length; i += 1) {
            const pDom = dom.get(ps[i]!)!;
            for (const x of [...next]) if (!pDom.has(x)) next.delete(x);
          }
          next.add(id);
          const prev = dom.get(id)!;
          if (next.size !== prev.size || [...next].some(x => !prev.has(x))) {
            dom.set(id, next);
            changed = true;
          }
        }
        if (!changed) break;
      }
      return dom;
    };
    const domByScope = new Map<string | null, Map<string, Set<string>>>();
    for (const scope of scopes) domByScope.set(scope, computeScopeDominators(scope));
    for (const rec of steps.values()) {
      if (!postWaitSources.has(rec.sourceId)) continue;
      let cursor: StepRec | undefined = rec;
      while (cursor !== undefined) {
        const dom = domByScope.get(cursor.scope);
        const myDom = dom?.get(cursor.sourceId);
        if (dom && myDom) {
          const candidates = [...myDom].filter(id => id !== cursor!.sourceId && isWaitAnchor(steps.get(id)!));
          if (candidates.length > 0) {
            const nearest = candidates.find(cand =>
              candidates.every(other => other === cand || (dom.get(cand)?.has(other) ?? false)),
            );
            if (nearest !== undefined) {
              dominatingWaitAnchor.set(rec.sourceId, nearest);
              break;
            }
          }
        }
        cursor = cursor.scope === null ? undefined : steps.get(cursor.scope);
      }
    }
  }

  const anchorRefreshNodeId = new Map<string, string>();
  const anchorRefreshConsumers = new Map<string, Set<string>>();
  const getAnchorRefreshId = (anchorSourceId: string): string => {
    let id = anchorRefreshNodeId.get(anchorSourceId);
    if (id === undefined) {
      const anchorRec = steps.get(anchorSourceId)!;
      id = toSafeNodeId(`${anchorRec.nodeId}_refresh`, usedIds);
      anchorRefreshNodeId.set(anchorSourceId, id);
      refreshNodeIds.add(id);
    }
    return id;
  };
  const buildRefreshEntityNode = (refreshId: string, label: string): RecordValue => ({
    id: refreshId,
    type: 'refresh_entity',
    title: `Refresh ${family ?? 'entity'} after ${label}`.slice(0, 160),
    tool: refreshSpec!.tool,
    schemaHash: refreshDesc!.schemaHash,
    sideEffects: 'none',
    args: { [refreshSpec!.idArg]: { $expr: CANONICAL_PAYLOAD_ID_EXPR } },
  });

  const convertGuardedStep = (rec: StepRec, convert: (rec: StepRec) => EmittedStep): EmittedStep => {
    if (conflictedConditions.has(rec.sourceId)) {
      fallbackNodes += 1;
      return placeholderStep(rec, 'Condition assigns conflicting inline and explicit branches.', { severed: true });
    }
    const probe = new Set<string>();
    const unrefreshedProbe = new Map<string, { readonly field: string; readonly tool: string }>();
    const aliasProbe = new Set<string>();
    const outer = stalePathProbe;
    const outerUnrefreshed = unrefreshedFieldProbe;
    const outerAlias = outerLoopAliasProbe;
    const outerLiquid = stepLiquid;
    const outerRefresh = activeRefreshTarget;
    const liquid: StepLiquid = { nodeId: rec.nodeId, title: rec.title, translations: new Map(), helpers: new Map() };
    stepLiquid = liquid;
    const isPostWait = postWaitSources.has(rec.sourceId);
    stalePathProbe = isPostWait ? probe : null;
    unrefreshedFieldProbe = isPostWait ? unrefreshedProbe : null;
    outerLoopAliasProbe = aliasProbe;
    let selfRefreshId: string | null = null;
    let selfRefreshUsed = false;
    let anchorIdUsed: string | null = null;
    if (isPostWait && canAutoRefresh && rec.kind !== 'WAIT') {
      const anchorId = dominatingWaitAnchor.get(rec.sourceId);
      if (anchorId !== undefined) {
        const refreshId = getAnchorRefreshId(anchorId);
        activeRefreshTarget = {
          nodeId: refreshId,
          tool: refreshSpec!.tool,
          markUsed: () => {
            anchorIdUsed = anchorId;
          },
        };
      } else {
        selfRefreshId = toSafeNodeId(`${rec.nodeId}_refresh`, usedIds);
        refreshNodeIds.add(selfRefreshId);
        activeRefreshTarget = {
          nodeId: selfRefreshId,
          tool: refreshSpec!.tool,
          markUsed: () => {
            selfRefreshUsed = true;
          },
        };
      }
    } else {
      activeRefreshTarget = null;
    }
    let result: EmittedStep;
    try {
      result = convert(rec);
    } finally {
      stalePathProbe = outer;
      unrefreshedFieldProbe = outerUnrefreshed;
      outerLoopAliasProbe = outerAlias;
      stepLiquid = outerLiquid;
      activeRefreshTarget = outerRefresh;
    }
    const placeholder = (reason: string): EmittedStep => placeholderStep(rec, reason, { severed: true });
    if (aliasProbe.size > 0) {
      pushImportError(
        'SHOPIFY_OUTER_LOOP_VAR_UNSUPPORTED',
        `$.nodes.${rec.nodeId}`,
        `Step "${rec.title}" runs inside a nested for_each and reads the outer loop variable ${[...aliasProbe].map(alias => `"${alias}"`).join(', ')}, but only the innermost loop.item is available, so it cannot be represented exactly; it was replaced with a noop placeholder and the steps after it were disconnected. Compute the value before the inner loop or move the step out of the nested loop.`,
        rec.sourceId,
        rec.nodeId,
      );
      if (result.placeholder !== true) {
        mappedNodes -= 1;
        fallbackNodes += 1;
      }
      return withLiquidHelpers(rec, placeholder('Nested for-each step references an outer loop variable.'), liquid);
    }
    const hasConvertedWork = liquid.helpers.size > 0 || !(result.placeholder === true && result.nodes.every(node => node.type === 'noop'));
    const staleHit = probe.size > 0 && hasConvertedWork;
    const unrefreshedHit = unrefreshedProbe.size > 0 && hasConvertedWork;
    const waitedSeconds = waitBefore.get(rec.sourceId) ?? 0;
    const windowHit = rec.kind === 'ACTION' && result.placeholder !== true && waitedSeconds >= HTTP_IDEMPOTENCY_WINDOW_SECONDS && result.nodes.some(needsHttpIdempotencyKey);
    if (windowHit) {
      const waited = !Number.isFinite(waitedSeconds) ? 'a wait that cannot be bounded below the window (an absolute or dynamic wait-until, or a for_each loop with an unbounded wait)' : `waits totalling ${waitedSeconds} seconds`;
      pushImportError(
        'SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW',
        `$.nodes.${rec.nodeId}`,
        `Step "${rec.title}" performs an HTTP write that needs an idempotency key after ${waited}, which can reach the ${HTTP_IDEMPOTENCY_WINDOW_SECONDS} second (360 day) idempotency window the worker enforces, so the write would fail with IDEMPOTENCY_WINDOW_EXCEEDED; it was replaced with a noop placeholder and the steps after it were disconnected. Shorten the wait or split the flow.`,
        rec.sourceId,
        rec.nodeId,
      );
    }
    if (unrefreshedHit) {
      const entries = [...unrefreshedProbe.entries()];
      const tool = entries[0]![1].tool;
      const allowed = [...(own(SHOPIFY_REFRESHED_RESOURCE_FIELDS, tool) ?? [])].join(', ');
      const missingPaths = entries.map(([p, info]) => `"${p}" (field "${info.field}")`).join(', ');
      pushImportError(
        'SHOPIFY_POST_WAIT_UNREFRESHED_FIELD',
        `$.nodes.${rec.nodeId}`,
        `Step "${rec.title}" runs after a wait and reads ${missingPaths}, which "${tool}" does not return in its refreshed output (${allowed}); it was replaced with a noop placeholder and the steps after it were disconnected instead of silently reading undefined. Read a field returned by ${tool} or fetch the missing data explicitly (for example via shopify_graphql_request).`,
        rec.sourceId,
        rec.nodeId,
      );
    }
    if (staleHit) {
      pushImportError(
        'SHOPIFY_POST_WAIT_STALE_SNAPSHOT',
        `$.nodes.${rec.nodeId}`,
        `Step "${rec.title}" runs after a wait but reads ${[...probe].join(', ')} from the original webhook snapshot, which can be stale by then; it was replaced with a noop placeholder and the steps after it were disconnected instead of evaluating pre-wait values. Refresh the resource after the wait or read only immutable fields.`,
        rec.sourceId,
        rec.nodeId,
      );
    }
    if (!staleHit && !unrefreshedHit && !windowHit) {
      const withLiquid = withLiquidHelpers(rec, result, liquid);
      if (anchorIdUsed !== null && hasConvertedWork) {
        let consumers = anchorRefreshConsumers.get(anchorIdUsed);
        if (!consumers) {
          consumers = new Set<string>();
          anchorRefreshConsumers.set(anchorIdUsed, consumers);
        }
        consumers.add(rec.sourceId);
      }
      if (selfRefreshUsed && selfRefreshId !== null && hasConvertedWork) {
        const refreshNode = buildRefreshEntityNode(selfRefreshId, rec.title);
        warnings.push({
          stepId: rec.sourceId,
          nodeId: selfRefreshId,
          code: 'SHOPIFY_POST_WAIT_REFRESH_INSERTED',
          message: `Automatically inserted refresh_entity step "${selfRefreshId}" (${refreshSpec!.tool}) before "${rec.title}" so it reads fresh ${family} state after a wait.`,
        });
        return {
          ...withLiquid,
          entry: selfRefreshId,
          nodes: [refreshNode, ...withLiquid.nodes],
          edges: [{ from: selfRefreshId, port: 'out', to: withLiquid.entry }, ...withLiquid.edges],
        };
      }
      return withLiquid;
    }
    if (result.placeholder !== true) {
      mappedNodes -= 1;
      fallbackNodes += 1;
    }
    const guardPlaceholderReason = windowHit
      ? 'HTTP write follows a wait that can exceed the 360-day idempotency window.'
      : unrefreshedHit
        ? 'Post-wait step reads fields not returned by the resource refresh tool.'
        : 'Post-wait step reads mutable fields from the pre-wait webhook snapshot.';
    return withLiquidHelpers(rec, placeholder(guardPlaceholderReason), liquid);
  };

  const convertStep = (rec: StepRec): EmittedStep => {
    if (duplicateSourceIds.has(rec.sourceId)) {
      fallbackNodes += 1;
      return placeholderStep(rec, 'Step shares a duplicate explicit step id.', { severed: true });
    }
    if (rec.kind === 'CONDITION') return convertGuardedStep(rec, convertCondition);
    if (rec.kind === 'WAIT') return convertGuardedStep(rec, convertWait);
    if (rec.kind === 'FOR_EACH') return convertGuardedStep(rec, convertLoop);
    if (rec.kind === 'ACTION') return convertGuardedStep(rec, convertAction);
    fallbackNodes += 1;
    warnings.push({
      stepId: rec.sourceId,
      nodeId: rec.nodeId,
      code: 'SHOPIFY_STEP_UNSUPPORTED',
      message: `Step "${rec.title}" has an unrecognized kind and was converted to a noop placeholder.`,
    });
    return placeholderStep(rec, 'Shopify Flow step has an unrecognized kind.');
  };

  interface ScopeResult {
    nodes: RecordValue[];
    edges: Array<{ from: string; port: string; to: string }>;
    entry: string | null;
    reachable: Set<string>;
  }

  const buildScope = (scope: string | null, entries: string[]): ScopeResult => {
    const adjacency = new Map<string, RawEdge[]>();
    for (const edge of usableEdges) {
      const from = steps.get(edge.from);
      if (from ? from.scope !== scope : edge.from !== triggerRec?.sourceId) continue;
      const list = adjacency.get(edge.from) ?? [];
      list.push(edge);
      adjacency.set(edge.from, list);
    }
    const keptEdges: RawEdge[] = [];
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const visit = (current: string): void => {
      visited.add(current);
      onStack.add(current);
      for (const edge of adjacency.get(current) ?? []) {
        const target = steps.get(edge.to);
        if (!target || target.scope !== scope || target.kind === 'TRIGGER') continue;
        if (onStack.has(edge.to) || edge.to === current) {
          droppedCycles += 1;
          warnings.push({ stepId: current, code: 'SHOPIFY_CYCLE_DROPPED', message: `Dropped cyclic edge ${current} to ${edge.to}; use a for_each step for repeated work.` });
          continue;
        }
        keptEdges.push(edge);
        if (!visited.has(edge.to)) visit(edge.to);
      }
      onStack.delete(current);
    };
    for (const entry of entries) visit(entry);
    const nodes: RecordValue[] = [];
    const edges: Array<{ from: string; port: string; to: string }> = [];
    const reachableRecs = scopeMembers(scope).filter(rec => visited.has(rec.sourceId));
    const hasInlineBranches = rawEdges.some(edge => edge.branch === true);
    for (const rec of scopeMembers(scope)) {
      if (!visited.has(rec.sourceId)) {
        warnings.push({ stepId: rec.sourceId, nodeId: rec.nodeId, code: 'SHOPIFY_ORPHAN_SKIPPED', message: `Unreachable step "${rec.title}" had no path from its entry and was skipped.` });
        const chainHead = !usableEdges.some(edge => edge.to === rec.sourceId) && usableEdges.some(edge => edge.from === rec.sourceId);
        if (!hasInlineBranches && chainHead && rec.kind !== 'TRIGGER') {
          pushImportError(
            'SHOPIFY_DISCONNECTED_STEP',
            `$.nodes.${rec.nodeId}`,
            `Step "${rec.title}" is not connected to the trigger or to any step that runs from it, so it would be silently dropped; wire it with an explicit edge or remove it.`,
            rec.sourceId,
            rec.nodeId,
          );
        }
        const reachesSelf = (start: string): boolean => {
          const seen = new Set<string>();
          const pending = usableEdges.filter(edge => edge.from === start).map(edge => edge.to);
          while (pending.length > 0) {
            const next = pending.pop()!;
            if (next === start) return true;
            if (seen.has(next) || visited.has(next)) continue;
            seen.add(next);
            for (const edge of usableEdges) if (edge.from === next) pending.push(edge.to);
          }
          return false;
        };
        if (scope === null && rec.kind !== 'TRIGGER' && !chainHead && reachesSelf(rec.sourceId)) {
          pushImportError(
            'SHOPIFY_UNREACHABLE_CYCLE',
            `$.nodes.${rec.nodeId}`,
            `Step "${rec.title}" is part of a cycle of steps that no edge connects to the trigger, so it would be silently dropped; wire the cycle to the trigger or remove it.`,
            rec.sourceId,
            rec.nodeId,
          );
        }
        if (hasInlineBranches && chainHead) {
          pushImportError(
            'SHOPIFY_DISCONNECTED_CHAIN',
            `$.nodes.${rec.nodeId}`,
            `Step "${rec.title}" starts a chain of steps that no edge connects to the trigger or to a branch of the flow's inline conditions; it is ambiguous where it should run, so the import fails closed instead of dropping it or running it unconditionally. Wire it with explicit edges or remove it.`,
            rec.sourceId,
            rec.nodeId,
          );
        }
      }
    }
    for (const rec of reachableRecs) {
      const result = convertStep(rec);
      emitted.set(rec.sourceId, result);
      if (result.severed === true) severedSources.add(rec.sourceId);
    }
    const live = new Set<string>();
    const walk = [...entries];
    while (walk.length > 0) {
      const current = walk.pop()!;
      if (live.has(current)) continue;
      live.add(current);
      if (severedSources.has(current)) continue;
      for (const edge of keptEdges) if (edge.from === current) walk.push(edge.to);
    }
    for (const rec of reachableRecs) {
      if (!live.has(rec.sourceId)) {
        emitted.delete(rec.sourceId);
        warnings.push({
          stepId: rec.sourceId,
          nodeId: rec.nodeId,
          code: 'SHOPIFY_BRANCH_PRUNED',
          message: `Step "${rec.title}" only runs after a disconnected condition or wait placeholder, so it was not imported.`,
        });
        continue;
      }
      if (canAutoRefresh && !severedSources.has(rec.sourceId)) {
        const consumers = anchorRefreshConsumers.get(rec.sourceId);
        const refreshId = anchorRefreshNodeId.get(rec.sourceId);
        const hasLiveConsumer =
          consumers !== undefined &&
          [...consumers].some(consumerId => {
            const consumer = steps.get(consumerId);
            if (!consumer) return false;
            if (consumer.scope === scope) return live.has(consumerId);
            return ancestorScopes(consumer.scope).some(anc => steps.get(anc)?.scope === scope && live.has(anc));
          });
        if (hasLiveConsumer && refreshId !== undefined) {
          const current = emitted.get(rec.sourceId)!;
          if (current.placeholder !== true) {
            const refreshNode = buildRefreshEntityNode(refreshId, rec.title);
            const spliced: EmittedStep = {
              ...current,
              exit: refreshId,
              exitPort: 'out',
              nodes: [...current.nodes, refreshNode],
              edges: [...current.edges, { from: current.exit, port: current.exitPort, to: refreshId }],
            };
            emitted.set(rec.sourceId, spliced);
            warnings.push({
              stepId: rec.sourceId,
              nodeId: refreshId,
              code: 'SHOPIFY_POST_WAIT_REFRESH_INSERTED',
              message: `Automatically inserted refresh_entity step "${refreshId}" (${refreshSpec!.tool}) after "${rec.title}" so downstream steps read fresh ${family} state instead of the pre-wait webhook snapshot.`,
            });
          }
        }
      }
      const result = emitted.get(rec.sourceId)!;
      nodes.push(...result.nodes);
      edges.push(...result.edges);
    }
    const liveEdges = keptEdges.filter(edge => live.has(edge.from) && live.has(edge.to) && !severedSources.has(edge.from));
    replaceItems(keptEdges, liveEdges);
    const seen = new Set<string>();
    const conditionPorts = assignConditionPorts(keptEdges);
    const isExecutableNode = (node: RecordValue): boolean =>
      ['connect_tool', 'http_request', 'approval', 'agent'].includes(String(node.type)) ||
      (node.type === 'for_each' && isRecord(node.body) && Array.isArray(node.body.nodes) && node.body.nodes.some(inner => isRecord(inner) && isExecutableNode(inner)));
    const reachesExecutable = (startId: string): boolean => {
      const walked = new Set<string>();
      const pending = [startId];
      while (pending.length > 0) {
        const current = pending.pop()!;
        if (walked.has(current)) continue;
        walked.add(current);
        if (emitted.get(current)?.nodes.some(isExecutableNode) === true) return true;
        for (const next of keptEdges) if (next.from === current) pending.push(next.to);
      }
      return false;
    };
    const blockedPlaceholders = new Set<string>();
    for (const edge of keptEdges) {
      if (emitted.get(edge.from)?.placeholder !== true || blockedPlaceholders.has(edge.from) || !reachesExecutable(edge.to)) continue;
      blockedPlaceholders.add(edge.from);
      const rec = steps.get(edge.from)!;
      pushImportError(
        'SHOPIFY_UNMAPPED_PREREQUISITE',
        `$.nodes.${rec.nodeId}`,
        `Step "${rec.title}" was not mapped to an executable action, so the steps after it would run even though it was skipped; map it to a pinned Connect tool before importing.`,
        rec.sourceId,
        rec.nodeId,
      );
    }
    for (const edge of keptEdges) {
      if (blockedPlaceholders.has(edge.from)) continue;
      const from = steps.get(edge.from);
      const fromEmit = scope === null && edge.from === triggerRec?.sourceId ? { exit: triggerId, exitPort: 'out' } : emitted.get(edge.from);
      const toEmit = emitted.get(edge.to);
      if (!fromEmit || !toEmit) continue;
      const port = from?.kind === 'CONDITION' ? (conditionPorts.get(edge) ?? null) : fromEmit.exitPort;
      if (port === null) continue;
      const finalPort = port;
      const key = `${fromEmit.exit}\0${finalPort}\0${toEmit.entry}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from: fromEmit.exit, port: finalPort, to: toEmit.entry });
    }
    const firstEntry = entries.map(id => emitted.get(id)).find((value): value is EmittedStep => value !== undefined);
    return { nodes, edges, entry: firstEntry?.entry ?? null, reachable: visited };
  };

  const topEntries = triggerRec ? [triggerRec.sourceId] : [];
  let convertedNodes: RecordValue[] = [];
  let edges: Array<{ from: string; port: string; to: string }> = [];
  if (triggerFilterBlocked) {
    convertedNodes = [];
    edges = [];
  } else if (triggerRec && !triggerConflict) {
    const result = buildScope(null, topEntries);
    convertedNodes = result.nodes;
    edges = result.edges;
  } else if (!triggerConflict) {
    const aliasEntries = [...aliasTargets].filter(id => steps.get(id)?.scope === null && steps.get(id)?.kind !== 'TRIGGER');
    for (const target of aliasTargets) {
      if (steps.get(target)?.scope === null && steps.get(target)?.kind !== 'TRIGGER') continue;
      pushImportError('SHOPIFY_UNRESOLVED_TARGET', '$.trigger', `Trigger declares successor "${target}" that does not resolve to a top-level step; no steps are activated until it is fixed.`, undefined, triggerId);
    }
    const entries =
      aliasTargets.size > 0
        ? aliasEntries
        : singleEntry(
            scopeMembers(null)
              .filter(rec => !rawEdges.some(edge => edge.to === rec.sourceId && (!steps.has(edge.from) || steps.get(edge.from)?.scope === null)))
              .map(rec => rec.sourceId),
          );
    const result = buildScope(null, entries);
    convertedNodes = result.nodes;
    edges = result.edges;
    const entryEdges: Array<{ from: string; port: string; to: string }> = [];
    for (const id of entries) {
      const emit = emitted.get(id);
      if (emit && !entryEdges.some(edge => edge.to === emit.entry)) entryEdges.push({ from: triggerId, port: 'out', to: emit.entry });
    }
    edges.unshift(...entryEdges);
  }

  interface FinalEdge {
    from: string;
    port: string;
    to: string;
  }
  interface FinalUnit {
    nodes: RecordValue[];
    edges: FinalEdge[];
    readonly loop: RecordValue | null;
    readonly parent: FinalUnit | null;
  }
  interface FinalHit {
    readonly stale: Set<string>;
    window: number | null;
  }

  const finalBodyOf = (node: RecordValue): { nodes: RecordValue[]; edges: FinalEdge[] } | null =>
    node.type === 'for_each' && isRecord(node.body) && Array.isArray(node.body.nodes) && Array.isArray(node.body.edges)
      ? { nodes: node.body.nodes as RecordValue[], edges: node.body.edges as FinalEdge[] }
      : null;
  const finalHasWait = (node: RecordValue): boolean => {
    if (node.type === 'wait') return true;
    const body = finalBodyOf(node);
    return body !== null && body.nodes.some(finalHasWait);
  };
  const finalBodyEffect = (nodes: readonly RecordValue[]): WaitEffect => {
    let durations = 0;
    let absolute = 0;
    for (const member of nodes) {
      const effect = finalNodeEffect(member);
      durations += effect.d;
      absolute = Math.max(absolute, effect.a);
    }
    return { d: durations, a: absolute === 0 ? 0 : absolute + durations };
  };
  const finalNodeEffect = (node: RecordValue): WaitEffect => {
    if (node.type === 'wait') {
      if (typeof node.durationSec === 'number') return { d: node.durationSec, a: 0 };
      if (typeof node.waitUntil === 'string') {
        const target = Date.parse(node.waitUntil);
        return Number.isFinite(target) ? { d: 0, a: Math.max(0, Math.ceil((target - nowMs) / 1000)) } : NO_WAIT_EFFECT;
      }
      return node.waitUntil === undefined ? NO_WAIT_EFFECT : { d: 0, a: Number.POSITIVE_INFINITY };
    }
    const body = finalBodyOf(node);
    return body === null ? NO_WAIT_EFFECT : repeatWaitEffect(finalBodyEffect(body.nodes), MAX_LOOP_ITEMS);
  };
  const stripQuotedLiterals = (text: string): string => text.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  const collectPayloadPaths = (value: unknown, out: Set<string>, depth: number): void => {
    if (depth > MAX_TREE_DEPTH || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) collectPayloadPaths(entry, out, depth + 1);
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (key === '$expr' && typeof entry === 'string') {
        for (const match of stripQuotedLiterals(entry).matchAll(/(?:trigger\.payload|loop\.item)(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) out.add(match[0]);
      } else if (key === 'path' && typeof entry === 'string') {
        out.add(entry);
      } else {
        collectPayloadPaths(entry, out, depth + 1);
      }
    }
  };

  const guardFinalGraph = (): void => {
    const sourceIdByNodeId = new Map<string, string>();
    for (const rec of steps.values()) sourceIdByNodeId.set(rec.nodeId, rec.sourceId);
    const ownerOfNode = new Map<string, string>();
    for (const [sourceId, step] of emitted) for (const emittedNode of step.nodes) ownerOfNode.set(String(emittedNode.id), sourceId);
    const units: FinalUnit[] = [];
    const discover = (unit: FinalUnit): void => {
      units.push(unit);
      for (const member of unit.nodes) {
        const body = finalBodyOf(member);
        if (body !== null) discover({ nodes: body.nodes, edges: body.edges, loop: member, parent: unit });
      }
    };
    discover({ nodes: convertedNodes, edges, loop: null, parent: null });

    const hits = new Map<string, FinalHit>();
    const hitFor = (sourceId: string): FinalHit => {
      let hit = hits.get(sourceId);
      if (hit === undefined) {
        hit = { stale: new Set<string>(), window: null };
        hits.set(sourceId, hit);
      }
      return hit;
    };
    const unitWait = new Map<FinalUnit, { base: number; post: boolean }>();
    const loopWaitBefore = new Map<RecordValue, { elapsed: number; post: boolean }>();

    for (const unit of units) {
      const ids = new Set(unit.nodes.map(member => String(member.id)));
      const byId = new Map(unit.nodes.map(member => [String(member.id), member] as const));
      const inside = unit.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to));
      const parentInfo = unit.loop === null ? null : loopWaitBefore.get(unit.loop);
      const base =
        unit.loop === null
          ? 0
          : applyWaitEffect(parentInfo?.elapsed ?? 0, repeatWaitEffect(finalBodyEffect(unit.nodes), MAX_LOOP_ITEMS - 1));
      const unitPost = unit.loop !== null && (parentInfo?.post === true || finalHasWait(unit.loop));
      const effects = new Map<string, WaitEffect>(unit.nodes.map(member => [String(member.id), finalNodeEffect(member)] as const));
      const incomingEdges = new Map<string, FinalEdge[]>();
      const remaining = new Map<string, number>([...ids].map(id => [id, 0] as const));
      const successorsOf = new Map<string, string[]>();
      for (const edge of inside) {
        remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
        const targets = successorsOf.get(edge.from);
        if (targets) targets.push(edge.to);
        else successorsOf.set(edge.from, [edge.to]);
        const list = incomingEdges.get(edge.to);
        if (list) list.push(edge);
        else incomingEdges.set(edge.to, [edge]);
      }
      const ordered: string[] = [];
      const ready = new Set<string>([...remaining].filter(([, count]) => count === 0).map(([id]) => id));
      for (;;) {
        let next: string | undefined;
        for (const id of ready) if (next === undefined || id < next) next = id;
        if (next === undefined) break;
        ready.delete(next);
        ordered.push(next);
        for (const target of successorsOf.get(next) ?? []) {
          const count = (remaining.get(target) ?? 0) - 1;
          remaining.set(target, count);
          if (count === 0) ready.add(target);
        }
      }
      const placedIds = new Set(ordered);
      for (const id of ids) if (!placedIds.has(id)) ordered.push(id);

      const required = new Map<string, Map<string, string>>();
      for (const id of ids) if (!incomingEdges.has(id)) required.set(id, new Map<string, string>());
      for (let pass = 0; pass <= ids.size; pass++) {
        let changed = false;
        for (const [id, edgesIn] of incomingEdges) {
          let merged: Map<string, string> | null = null;
          for (const edge of edgesIn) {
            const fromRequired = required.get(edge.from);
            if (fromRequired === undefined) continue;
            const via = new Map(fromRequired);
            if (byId.get(edge.from)?.type === 'branch' && (edge.port === 'true' || edge.port === 'false')) via.set(edge.from, edge.port);
            if (merged === null) merged = via;
            else for (const key of [...merged.keys()]) if (via.get(key) !== merged.get(key)) merged.delete(key);
          }
          if (merged === null) continue;
          const previous = required.get(id);
          if (previous === undefined || previous.size !== merged.size || [...merged].some(([key, value]) => previous.get(key) !== value)) {
            required.set(id, merged);
            changed = true;
          }
        }
        if (!changed) break;
      }
      const exclusive = (left: string, right: string): boolean => {
        const leftPorts = required.get(left);
        const rightPorts = required.get(right);
        if (leftPorts === undefined || rightPorts === undefined) return false;
        for (const [condition, port] of leftPorts) {
          const other = rightPorts.get(condition);
          if (other !== undefined && other !== port) return true;
        }
        return false;
      };

      const incoming = new Map<string, number>([...ids].map(id => [id, base] as const));
      for (let pass = 0; pass <= ids.size; pass++) {
        let changed = false;
        for (const edge of inside) {
          const exit = applyWaitEffect(incoming.get(edge.from) ?? base, effects.get(edge.from) ?? NO_WAIT_EFFECT);
          if (exit > (incoming.get(edge.to) ?? base)) {
            incoming.set(edge.to, exit);
            changed = true;
          }
        }
        if (!changed) break;
      }
      const priorEligible = new Map<string, string[]>();
      const waiters: string[] = [];
      for (const id of ordered) {
        const eligible = waiters.filter(waiterId => !exclusive(waiterId, id));
        priorEligible.set(id, eligible);
        const member = byId.get(id)!;
        if (member.type === 'wait' || (member.type === 'for_each' && finalHasWait(member))) waiters.push(id);
      }
      for (const id of ordered) {
        const eligible = priorEligible.get(id) ?? [];
        if (eligible.length === 0) continue;
        const elapsed = maxFeasibleElapsed(
          base,
          eligible.map(waiterId => ({ id: waiterId, effect: effects.get(waiterId) ?? NO_WAIT_EFFECT })),
          waiterId => required.get(waiterId),
          required.get(id) ?? new Map<string, string>(),
        );
        if (elapsed > (incoming.get(id) ?? base)) incoming.set(id, elapsed);
      }
      unitWait.set(unit, { base, post: unitPost });

      const loopSourceId = unit.loop === null ? undefined : sourceIdByNodeId.get(String(unit.loop.id));
      const loopKind = loopSourceId === undefined ? undefined : loopResourceKinds.get(loopSourceId);
      for (const id of ordered) {
        const member = byId.get(id)!;
        if (member.type === 'for_each') loopWaitBefore.set(member, { elapsed: incoming.get(id) ?? base, post: unitPost || (priorEligible.get(id)?.length ?? 0) > 0 });
        if (member.type === 'noop') continue;
        const owner = ownerOfNode.get(id);
        if (owner === undefined) continue;
        const postWait = unitPost || (priorEligible.get(id)?.length ?? 0) > 0;
        if (postWait) {
          const paths = new Set<string>();
          collectPayloadPaths(Object.fromEntries(Object.entries(member).filter(([key]) => key !== 'body')), paths, 0);
          for (const path of paths) if (isMutablePayloadPath(path, loopKind)) hitFor(owner).stale.add(path);
        }
        const waited = incoming.get(id) ?? base;
        if (needsHttpIdempotencyKey(member) && waited >= HTTP_IDEMPOTENCY_WINDOW_SECONDS) {
          const hit = hitFor(owner);
          hit.window = Math.max(hit.window ?? 0, waited);
        }
      }
    }
    if (hits.size === 0) return;

    for (const [sourceId, hit] of hits) {
      const rec = steps.get(sourceId);
      if (rec === undefined) continue;
      if (hit.window !== null) {
        const waited = !Number.isFinite(hit.window) ? 'a wait that cannot be bounded below the window (an absolute or dynamic wait-until, or a for_each loop with an unbounded wait)' : `waits totalling ${hit.window} seconds`;
        pushImportError(
          'SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW',
          `$.nodes.${rec.nodeId}`,
          `Step "${rec.title}" performs an HTTP write that needs an idempotency key after ${waited}, which can reach the ${HTTP_IDEMPOTENCY_WINDOW_SECONDS} second (360 day) idempotency window the worker enforces, so the write would fail with IDEMPOTENCY_WINDOW_EXCEEDED; it was replaced with a noop placeholder and the steps after it were disconnected. Shorten the wait or split the flow.`,
          rec.sourceId,
          rec.nodeId,
        );
      }
      if (hit.stale.size > 0) {
        pushImportError(
          'SHOPIFY_POST_WAIT_STALE_SNAPSHOT',
          `$.nodes.${rec.nodeId}`,
          `Step "${rec.title}" runs after a wait in the worker's execution order but reads ${[...hit.stale].join(', ')} from the original webhook snapshot, which can be stale by then; it was replaced with a noop placeholder and the steps after it were disconnected instead of evaluating pre-wait values. Refresh the resource after the wait or read only immutable fields.`,
          rec.sourceId,
          rec.nodeId,
        );
      }
      mappedNodes -= 1;
      fallbackNodes += 1;
    }

    for (const unit of units) {
      const ids = new Set(unit.nodes.map(member => String(member.id)));
      const ownedBy = new Map<string, string>();
      for (const sourceId of hits.keys()) {
        for (const emittedNode of emitted.get(sourceId)?.nodes ?? []) if (ids.has(String(emittedNode.id))) ownedBy.set(String(emittedNode.id), sourceId);
      }
      if (ownedBy.size === 0) continue;
      const placeholderOf = (nodeId: string): string => {
        const owner = ownedBy.get(nodeId);
        return owner === undefined ? nodeId : (steps.get(owner)?.nodeId ?? nodeId);
      };
      const hasIncoming = new Set(unit.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)).map(edge => edge.to));
      const roots = new Set(unit.nodes.map(member => String(member.id)).filter(id => !hasIncoming.has(id)).map(placeholderOf));
      const rewritten: RecordValue[] = [];
      const placed = new Set<string>();
      for (const member of unit.nodes) {
        const id = String(member.id);
        const owner = ownedBy.get(id);
        if (owner === undefined) {
          rewritten.push(member);
          continue;
        }
        const rec = steps.get(owner);
        if (rec === undefined || placed.has(rec.nodeId)) continue;
        placed.add(rec.nodeId);
        const hit = hits.get(owner);
        const guardReason =
          hit && hit.window !== null && hit.stale.size > 0
            ? 'Step reads stale post-wait fields and exceeds the 360-day HTTP idempotency window.'
            : hit && hit.window !== null
              ? 'HTTP write follows a wait that can exceed the 360-day idempotency window.'
              : 'Post-wait step reads mutable fields from the pre-wait webhook snapshot.';
        rewritten.push(buildMigrationPlaceholderNode(rec.nodeId, rec.title, sourceNodeTypeOf(rec), guardReason));
      }
      const seenEdges = new Set<string>();
      const rewrittenEdges: FinalEdge[] = [];
      for (const edge of unit.edges) {
        if (ownedBy.has(edge.from)) continue;
        const target = placeholderOf(edge.to);
        const key = `${edge.from}\0${edge.port}\0${target}`;
        if (seenEdges.has(key)) continue;
        seenEdges.add(key);
        rewrittenEdges.push({ from: edge.from, port: edge.port, to: target });
      }
      const reachable = new Set<string>();
      const pending = [...roots];
      while (pending.length > 0) {
        const current = pending.pop()!;
        if (reachable.has(current)) continue;
        reachable.add(current);
        for (const edge of rewrittenEdges) if (edge.from === current) pending.push(edge.to);
      }
      replaceItems(unit.nodes, rewritten.filter(member => reachable.has(String(member.id))));
      replaceItems(unit.edges, rewrittenEdges.filter(edge => (reachable.has(edge.from) || !ids.has(edge.from)) && reachable.has(edge.to)));
      if (unit.loop !== null && isRecord(unit.loop.body) && typeof unit.loop.body.entry === 'string') unit.loop.body.entry = placeholderOf(unit.loop.body.entry);
    }
  };
  guardFinalGraph();

  if (convertedNodes.length === 0) {
    const doneId = toSafeNodeId('done', usedIds);
    convertedNodes.push({ id: doneId, type: 'noop', title: 'Done' });
    edges.push({ from: triggerId, port: 'out', to: doneId });
  }

  if (isWebhookTrigger && translatedExpressions > 0) {
    warnings.push({
      code: 'SHOPIFY_PAYLOAD_SHAPE_REVIEW',
      message: 'Shopify Flow variables use GraphQL field names while webhook payloads use REST field names; confirm each translated trigger.payload path against a sample delivery.',
    });
  }

  const definition: RecordValue = {
    schema: 'archway.flows.definition.v1',
    slug,
    title,
    tenant: { connectProfileSlug },
    trigger,
    nodes: convertedNodes,
    edges,
  };

  const toolSchemas = new Map<string, ToolSchemaPinDescriptor>(
    [...descriptors.values()].map(desc => [desc.name, { ...desc, inputSchema: desc.inputSchema ?? {} }]),
  );
  const baseValidation = validateFlowDefinition(
    definition,
    descriptors.size > 0 ? { strict: true, toolSchemasByProfile: new Map([[connectProfileSlug, toolSchemas]]) } : { strict: true },
  );
  const validation: FlowValidationResult = {
    ok: baseValidation.ok && importErrorFindings.length === 0,
    findings: [...baseValidation.findings, ...importErrorFindings],
  };

  const finalNodesById = new Map<string, RecordValue>();
  const unresolvedPlaceholderIds: string[] = [];
  const accountsRequiredSet = new Set<string>();
  if (isRecord(trigger) && trigger.type === 'webhook' && typeof trigger.provider === 'string' && trigger.provider.trim()) {
    accountsRequiredSet.add(trigger.provider.trim().toLowerCase());
  }
  collectSecretRefs(trigger, accountsRequiredSet);

  const visitFinalNodes = (nodesList: readonly unknown[], depth = 0): void => {
    if (depth > 16) return;
    for (const entry of nodesList) {
      if (!isRecord(entry)) continue;
      const id = typeof entry.id === 'string' ? entry.id : '';
      if (id) finalNodesById.set(id, entry);
      if (isMigrationPlaceholderNode(entry)) {
        if (id && !unresolvedPlaceholderIds.includes(id)) unresolvedPlaceholderIds.push(id);
        if (isRecord(entry.config) && typeof entry.config.suggestedConnectTool === 'string') {
          const account = connectorAccountFromTool(entry.config.suggestedConnectTool);
          if (account) accountsRequiredSet.add(account);
        }
      } else if (
        (entry.type === 'connect_tool' || entry.type === 'query' || entry.type === 'refresh_entity') &&
        typeof entry.tool === 'string'
      ) {
        const account = connectorAccountFromTool(entry.tool);
        if (account) accountsRequiredSet.add(account);
      }
      const { body, ...ownFields } = entry;
      collectSecretRefs(ownFields, accountsRequiredSet);
      if (Array.isArray(body)) {
        visitFinalNodes(body, depth + 1);
      } else if (isRecord(body) && Array.isArray(body.nodes)) {
        visitFinalNodes(body.nodes, depth + 1);
      }
    }
  };
  visitFinalNodes(convertedNodes);

  const manualReviewReasonByNodeId = new Map<string, string>();
  let hasActivationBlockingManualReview = false;
  for (const w of warnings) {
    if (!w.nodeId || !MANUAL_REVIEW_WARNING_CODES.has(w.code)) continue;
    const isTriggerWarning = w.nodeId === triggerId;
    const liveNode = isTriggerWarning ? trigger : finalNodesById.get(w.nodeId);
    if (!liveNode || (!isTriggerWarning && isMigrationPlaceholderNode(liveNode))) continue;
    if (!manualReviewReasonByNodeId.has(w.nodeId)) {
      manualReviewReasonByNodeId.set(w.nodeId, safePlaceholderText(w.message, 512));
    }
    if (ACTIVATION_BLOCKING_MANUAL_REVIEW_CODES.has(w.code)) {
      hasActivationBlockingManualReview = true;
    }
  }
  const manualReviewNodeIds = [...manualReviewReasonByNodeId.keys()];

  const warningByStepId = new Map<string, ShopifyFlowImportWarning[]>();
  for (const w of warnings) {
    if (!w.stepId) continue;
    const list = warningByStepId.get(w.stepId);
    if (list) list.push(w);
    else warningByStepId.set(w.stepId, [w]);
  }

  const stepDiffs: ShopifyMigrationStepDiff[] = [];
  if (triggerInput && !triggerRec) {
    const triggerTypeLabel =
      [triggerInput.task_id, triggerInput.taskId, triggerInput.type, triggerInput.kind, triggerInput.topic].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      ) ?? 'TRIGGER';
    const triggerTitle =
      [triggerInput.title, triggerInput.label, triggerInput.name].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      ) ?? 'Trigger';
    const triggerError = importErrorFindings.find(f => f.path.startsWith('$.trigger'));
    const triggerReviewReason = triggerError
      ? safePlaceholderText(triggerError.message, 512)
      : manualReviewReasonByNodeId.get(triggerId);
    stepDiffs.push({
      sourceStepId: 'trigger',
      sourceTitle: safePlaceholderText(triggerTitle, 160),
      sourceNodeType: safePlaceholderText(triggerTypeLabel, 160),
      targetNodeId: triggerId,
      targetNodeType: String(trigger.type),
      status: triggerReviewReason ? 'manual_review' : 'translated',
      ...(triggerReviewReason ? { reason: triggerReviewReason } : {}),
    });
  }

  for (const rec of order) {
    if (consolidatedTriggerIds.has(rec.sourceId)) continue;
    if (rec.kind === 'TRIGGER') {
      const triggerError = importErrorFindings.find(f => f.path.startsWith('$.trigger'));
      const triggerReviewReason = triggerError
        ? safePlaceholderText(triggerError.message, 512)
        : manualReviewReasonByNodeId.get(triggerId);
      stepDiffs.push({
        sourceStepId: rec.sourceId,
        sourceTitle: safePlaceholderText(rec.title, 160),
        sourceNodeType: sourceNodeTypeOf(rec),
        targetNodeId: triggerId,
        targetNodeType: String(trigger.type),
        status: triggerReviewReason ? 'manual_review' : 'translated',
        ...(triggerReviewReason ? { reason: triggerReviewReason } : {}),
      });
      continue;
    }
    const stepEmit = emitted.get(rec.sourceId);
    const liveNodes: RecordValue[] = [];
    if (stepEmit) {
      for (const emittedNode of stepEmit.nodes) {
        const id = typeof emittedNode.id === 'string' ? emittedNode.id : '';
        const live = id ? finalNodesById.get(id) : undefined;
        if (live) liveNodes.push(live);
      }
    }
    if (liveNodes.length === 0) {
      const directLive = finalNodesById.get(rec.nodeId);
      if (directLive) liveNodes.push(directLive);
    }
    const placeholderNode = liveNodes.find(isMigrationPlaceholderNode);
    if (placeholderNode) {
      const reason =
        typeof placeholderNode.placeholderReason === 'string'
          ? placeholderNode.placeholderReason
          : 'Step was converted to a migration placeholder.';
      const suggested =
        isRecord(placeholderNode.config) && typeof placeholderNode.config.suggestedConnectTool === 'string'
          ? placeholderNode.config.suggestedConnectTool
          : undefined;
      stepDiffs.push({
        sourceStepId: rec.sourceId,
        sourceTitle: safePlaceholderText(rec.title, 160),
        sourceNodeType: sourceNodeTypeOf(rec),
        targetNodeId: String(placeholderNode.id),
        targetNodeType: 'noop',
        status: 'placeholder',
        reason,
        ...(suggested ? { suggestedConnectTool: suggested } : {}),
      });
      continue;
    }
    if (liveNodes.length === 0) {
      const stepWarn = (warningByStepId.get(rec.sourceId) ?? []).find(
        w => w.code === 'SHOPIFY_ORPHAN_SKIPPED' || w.code === 'SHOPIFY_BRANCH_PRUNED',
      );
      stepDiffs.push({
        sourceStepId: rec.sourceId,
        sourceTitle: safePlaceholderText(rec.title, 160),
        sourceNodeType: sourceNodeTypeOf(rec),
        status: 'skipped',
        reason: safePlaceholderText(stepWarn?.message ?? 'Step was not included in the imported flow graph.', 512),
      });
      continue;
    }
    const primaryNode = liveNodes.find(n => n.id === rec.nodeId) ?? liveNodes[liveNodes.length - 1]!;
    const reviewNode = liveNodes.find(n => typeof n.id === 'string' && manualReviewReasonByNodeId.has(n.id));
    if (reviewNode && typeof reviewNode.id === 'string') {
      stepDiffs.push({
        sourceStepId: rec.sourceId,
        sourceTitle: safePlaceholderText(rec.title, 160),
        sourceNodeType: sourceNodeTypeOf(rec),
        targetNodeId: String(reviewNode.id),
        targetNodeType: String(reviewNode.type),
        status: 'manual_review',
        reason: manualReviewReasonByNodeId.get(reviewNode.id)!,
      });
      continue;
    }
    stepDiffs.push({
      sourceStepId: rec.sourceId,
      sourceTitle: safePlaceholderText(rec.title, 160),
      sourceNodeType: sourceNodeTypeOf(rec),
      targetNodeId: String(primaryNode.id),
      targetNodeType: String(primaryNode.type),
      status: 'translated',
    });
  }

  const migrationStatus: ShopifyMigrationStatus = !validation.ok
    ? 'blocked'
    : unresolvedPlaceholderIds.length > 0 || manualReviewNodeIds.length > 0
      ? 'partial'
      : 'complete';

  const activationBlocked = !validation.ok || unresolvedPlaceholderIds.length > 0 || hasActivationBlockingManualReview;
  const assessmentStatus: ShopifyMigrationAssessmentStatus = activationBlocked
    ? 'blocked'
    : manualReviewNodeIds.length > 0
      ? 'needs_review'
      : 'ready';

  const migrationAssessment: ShopifyMigrationAssessment = {
    status: assessmentStatus,
    totalSteps: stepDiffs.length,
    translatedSteps: stepDiffs.filter(diff => diff.status === 'translated').length,
    unresolvedPlaceholderCount: unresolvedPlaceholderIds.length,
    manualReviewCount: manualReviewNodeIds.length,
    accountsRequired: [...accountsRequiredSet].sort(),
    activationBlocked,
    stepDiffs,
  };

  return {
    ok: validation.ok,
    definition,
    report: {
      sourceName,
      totalSourceNodes,
      mappedNodes,
      fallbackNodes,
      translatedExpressions,
      strippedCredentials,
      droppedCycles,
      warnings,
      validation,
      migrationStatus,
      unresolvedPlaceholderIds,
      manualReviewNodeIds,
      migrationAssessment,
    },
    liquidTranslations,
  };
}
