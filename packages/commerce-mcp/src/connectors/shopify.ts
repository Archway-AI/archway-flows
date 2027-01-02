import { isObject } from '@archwayai/flows-extensions';
import {
  assertOpaqueCursorInputLength,
  assertOpaqueCursorLength,
  assertUpstreamOk,
  boundedHttpFetch,
  sleepWithAbortSignal,
} from '../http-client.js';
import { CommerceMcpError, type ShopifyProviderConfig, type ToolCallContext } from '../types.js';

export type ToolHandler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<Record<string, unknown>>;

interface ShopifyDeadlineContext extends ToolCallContext {
  readonly deadlineMs: number;
}

function withShopifyToolDeadline(
  ctx: ToolCallContext,
  nowMs: () => number,
): ShopifyDeadlineContext {
  const existing = (ctx as Partial<ShopifyDeadlineContext>).deadlineMs;
  if (typeof existing === 'number' && Number.isFinite(existing)) {
    return ctx as ShopifyDeadlineContext;
  }
  return {
    ...ctx,
    deadlineMs: nowMs() + ctx.timeoutMs,
  };
}

function getRemainingBudgetMs(
  ctx: ToolCallContext,
  nowMs: () => number,
): number {
  const deadlineMs = (ctx as Partial<ShopifyDeadlineContext>).deadlineMs;
  if (typeof deadlineMs === 'number' && Number.isFinite(deadlineMs)) {
    return deadlineMs - nowMs();
  }
  return ctx.timeoutMs;
}

function toShopifyGid(
  resource:
    | 'Order'
    | 'Customer'
    | 'Product'
    | 'ProductVariant'
    | 'FulfillmentOrder'
    | 'FulfillmentHold'
    | 'OrderTransaction'
    | 'Publication',
  rawId: string,
): string {
  const trimmed = rawId.trim();
  if (trimmed.startsWith('gid://shopify/')) return trimmed;
  return `gid://shopify/${resource}/${trimmed}`;
}

function parseBoundedIntArg(
  raw: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === null) return fallback;
  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    parsed = Number(raw.trim());
  } else {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `shopify ${field} must be an integer between ${min} and ${max}`, {
      provider: 'shopify',
    });
  }
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `shopify ${field} must be an integer between ${min} and ${max}`, {
      provider: 'shopify',
    });
  }
  return parsed;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);
const FOUR_DECIMAL_CURRENCIES = new Set(['CLF', 'UYW']);
const TWO_DECIMAL_CURRENCIES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BMD', 'BND', 'BOB', 'BOV', 'BRL', 'BSD', 'BTN', 'BWP', 'BYN', 'BZD',
  'CAD', 'CDF', 'CHE', 'CHF', 'CHW', 'CNY', 'COP', 'COU', 'CRC', 'CUC', 'CUP', 'CVE', 'CZK',
  'DKK', 'DOP', 'DZD',
  'EGP', 'ERN', 'ETB', 'EUR',
  'FJD', 'FKP',
  'GBP', 'GEL', 'GHS', 'GIP', 'GMD', 'GTQ', 'GYD',
  'HKD', 'HNL', 'HTG', 'HUF',
  'IDR', 'ILS', 'INR', 'IRR',
  'JMD',
  'KES', 'KGS', 'KHR', 'KPW', 'KYD', 'KZT',
  'LAK', 'LBP', 'LKR', 'LRD', 'LSL',
  'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MXV', 'MYR', 'MZN',
  'NAD', 'NGN', 'NIO', 'NOK', 'NPR', 'NZD',
  'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN',
  'QAR',
  'RON', 'RSD', 'RUB',
  'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP', 'SZL',
  'THB', 'TJS', 'TMT', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS',
  'UAH', 'USD', 'USN', 'UYU', 'UZS',
  'VED', 'VES',
  'WST',
  'XAD', 'XCD', 'XCG',
  'YER',
  'ZAR', 'ZMW', 'ZWG',
]);
const HOLDABLE_FULFILLMENT_ORDER_STATUSES = new Set(['open', 'in_progress', 'scheduled']);
const SHOPIFY_TRANSACTIONS_PAGE_LIMIT = 250;
const SHOPIFY_FULFILLMENT_ORDERS_MAX_PAGES = 5;
const SHOPIFY_FULFILLMENT_ORDERS_MAX_ITEMS = 250;

export function getIsoCurrencyDecimals(currency?: string): number {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  if (FOUR_DECIMAL_CURRENCIES.has(code)) return 4;
  if (TWO_DECIMAL_CURRENCIES.has(code)) return 2;
  throw new CommerceMcpError(
    'INVALID_ARGUMENTS',
    `shopify currency "${code || '(empty)'}" is not a recognized ISO-4217 3-letter currency code`,
    { provider: 'shopify' },
  );
}

function normalizeDecimalToExactString(raw: unknown, allowNegative = false): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const pattern = allowNegative ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/;
    return pattern.test(trimmed) ? trimmed : undefined;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return undefined;
    if (!allowNegative && raw < 0) return undefined;
    const isNeg = raw < 0;
    const absStr = String(Math.abs(raw));
    if (/^\d+(?:\.\d+)?$/.test(absStr)) {
      return isNeg && absStr !== '0' ? `-${absStr}` : absStr;
    }
    const sciMatch = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(absStr);
    if (!sciMatch) return undefined;
    const intPart = sciMatch[1]!;
    const fracPart = sciMatch[2] ?? '';
    const exp = Number(sciMatch[3]!);
    const digits = `${intPart}${fracPart}`;
    const decimalPos = intPart.length + exp;
    let expanded: string;
    if (decimalPos <= 0) {
      expanded = `0.${'0'.repeat(-decimalPos)}${digits}`.replace(/0+$/, '').replace(/\.$/, '') || '0';
    } else if (decimalPos >= digits.length) {
      expanded = `${digits}${'0'.repeat(decimalPos - digits.length)}`;
    } else {
      expanded = `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`.replace(/0+$/, '').replace(/\.$/, '');
    }
    return isNeg && expanded !== '0' ? `-${expanded}` : expanded;
  }
  return undefined;
}

export function parsePositiveAmountString(
  raw: unknown,
  field: string,
  currency?: string,
  options?: { readonly allowTrailingZeroTrim?: boolean },
): string {
  const decimalStr = normalizeDecimalToExactString(raw, false);
  if (!decimalStr) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `shopify ${field} must be a positive decimal amount`, {
      provider: 'shopify',
    });
  }
  const [rawIntPart = '0', rawFracPart = ''] = decimalStr.split('.');
  const normalizedInt = BigInt(rawIntPart).toString();
  if (BigInt(`${normalizedInt}${rawFracPart}`) <= 0n) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `shopify ${field} must be a positive decimal amount`, {
      provider: 'shopify',
    });
  }

  // When currency is not yet known during pre-lookup validation, defer scale enforcement until resolved
  if (currency === undefined) {
    return rawFracPart.length > 0 ? `${normalizedInt}.${rawFracPart}` : normalizedInt;
  }

  const decimals = getIsoCurrencyDecimals(currency);
  let fracPart = rawFracPart;
  if (fracPart.length > decimals) {
    if (options?.allowTrailingZeroTrim && /^0+$/.test(fracPart.slice(decimals))) {
      fracPart = fracPart.slice(0, decimals);
    } else {
      const currencyLabel = currency.trim().toUpperCase() || 'target currency';
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `shopify ${field} "${decimalStr}" exceeds ${currencyLabel} minor-unit precision (${decimals} decimal ${decimals === 1 ? 'place' : 'places'})`,
        { provider: 'shopify' },
      );
    }
  }

  if (decimals === 0) {
    return normalizedInt;
  }
  return `${normalizedInt}.${fracPart.padEnd(decimals, '0')}`;
}

function formatExactMoney(raw: unknown, currency?: string): string {
  const decimals = getIsoCurrencyDecimals(currency ?? 'USD');
  const normalized = normalizeDecimalToExactString(raw, true);
  if (normalized) {
    const neg = normalized.startsWith('-');
    const unsigned = neg ? normalized.slice(1) : normalized;
    const [rawInt = '0', rawFrac = ''] = unsigned.split('.');
    const intPart = BigInt(rawInt).toString();
    let fracPart = rawFrac;
    if (fracPart.length > decimals && /^0+$/.test(fracPart.slice(decimals))) {
      fracPart = fracPart.slice(0, decimals);
    }
    const prefix = neg && BigInt(`${intPart}${fracPart}`) > 0n ? '-' : '';
    if (decimals === 0) {
      return fracPart.length > 0 ? `${prefix}${intPart}.${fracPart}` : `${prefix}${intPart}`;
    }
    const paddedFrac = fracPart.length < decimals ? fracPart.padEnd(decimals, '0') : fracPart;
    return `${prefix}${intPart}.${paddedFrac}`;
  }
  return decimals === 0 ? '0' : `0.${'0'.repeat(decimals)}`;
}

function selectPresentmentMoneyFromBag(
  bag: unknown,
): { readonly amount: unknown; readonly currencyCode: string } | undefined {
  if (!isObject(bag)) return undefined;
  const presentment = isObject(bag.presentmentMoney) ? bag.presentmentMoney : undefined;
  if (
    presentment &&
    presentment.amount !== undefined &&
    presentment.amount !== null &&
    typeof presentment.currencyCode === 'string' &&
    presentment.currencyCode.trim().length > 0
  ) {
    return {
      amount: presentment.amount,
      currencyCode: presentment.currencyCode.trim().toUpperCase(),
    };
  }
  return undefined;
}

function selectMoneyFromBag(bag: unknown): { readonly amount?: unknown; readonly currencyCode?: string } | undefined {
  if (!isObject(bag)) return undefined;
  const presentment = isObject(bag.presentmentMoney) ? bag.presentmentMoney : undefined;
  const shop = isObject(bag.shopMoney) ? bag.shopMoney : undefined;
  const shopCurrency = typeof shop?.currencyCode === 'string' && shop.currencyCode.trim()
    ? shop.currencyCode.trim().toUpperCase()
    : undefined;
  if (presentment && presentment.amount !== undefined && presentment.amount !== null) {
    const presentmentCurrency = typeof presentment.currencyCode === 'string' && presentment.currencyCode.trim()
      ? presentment.currencyCode.trim().toUpperCase()
      : shopCurrency;
    return { amount: presentment.amount, currencyCode: presentmentCurrency };
  }
  if (shop && shop.amount !== undefined && shop.amount !== null) {
    return { amount: shop.amount, currencyCode: shopCurrency };
  }
  return undefined;
}

function selectMoneyMatchingCurrency(
  bag: unknown,
  targetCurrency?: string,
  options?: { readonly requireCurrencyCode?: boolean },
): { readonly amount: unknown; readonly currencyCode?: string } | undefined {
  if (!isObject(bag)) return undefined;
  const target = typeof targetCurrency === 'string' && targetCurrency.trim()
    ? targetCurrency.trim().toUpperCase()
    : undefined;
  const requireCode = options?.requireCurrencyCode === true && target !== undefined;
  const presentment = isObject(bag.presentmentMoney) ? bag.presentmentMoney : undefined;
  const shop = isObject(bag.shopMoney) ? bag.shopMoney : undefined;
  const presentmentCurrency = typeof presentment?.currencyCode === 'string' && presentment.currencyCode.trim()
    ? presentment.currencyCode.trim().toUpperCase()
    : undefined;
  const shopCurrency = typeof shop?.currencyCode === 'string' && shop.currencyCode.trim()
    ? shop.currencyCode.trim().toUpperCase()
    : undefined;

  if (presentment && presentment.amount !== undefined && presentment.amount !== null) {
    if (!target || (requireCode ? presentmentCurrency === target : !presentmentCurrency || presentmentCurrency === target)) {
      return { amount: presentment.amount, currencyCode: presentmentCurrency ?? target };
    }
  }
  if (shop && shop.amount !== undefined && shop.amount !== null) {
    if (!target || (requireCode ? shopCurrency === target : !shopCurrency || shopCurrency === target)) {
      return { amount: shop.amount, currencyCode: shopCurrency ?? target };
    }
  }
  return undefined;
}

function isTransactionHistoryIncomplete(
  order: Record<string, unknown>,
  rawTxs: readonly Record<string, unknown>[],
): boolean {
  const rawCountObj = isObject(order.transactionsCount) ? order.transactionsCount : undefined;
  if (!rawCountObj) return true;
  const rawCount = rawCountObj.count;
  const parsedCount =
    typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount >= 0
      ? rawCount
      : typeof rawCount === 'string' && /^\d+$/.test(rawCount.trim()) && Number.isSafeInteger(Number(rawCount.trim()))
        ? Number(rawCount.trim())
        : undefined;
  const precision =
    typeof rawCountObj.precision === 'string' && rawCountObj.precision.trim().length > 0
      ? rawCountObj.precision.trim().toUpperCase()
      : undefined;

  if (parsedCount === undefined) return true;
  // AT_LEAST is lower-bound-only (and any non-EXACT precision is unverified for financial preflight)
  if (precision !== 'EXACT') return true;
  // Reject both truncated (count > returned) and contradictory (count < returned) metadata
  if (parsedCount !== rawTxs.length) return true;
  // Allow exact 250-item histories when Shopify confirms precision === 'EXACT' && count === 250
  if (rawTxs.length > SHOPIFY_TRANSACTIONS_PAGE_LIMIT) return true;
  return false;
}

function isSuccessfulAuthorization(tx: Record<string, unknown>): boolean {
  return (
    typeof tx.id === 'string' &&
    tx.id.trim().length > 0 &&
    String(tx.kind ?? '').trim().toUpperCase() === 'AUTHORIZATION' &&
    String(tx.status ?? '').trim().toUpperCase() === 'SUCCESS'
  );
}

function isPendingCapture(tx: Record<string, unknown>): boolean {
  const kind = String(tx.kind ?? '').trim().toUpperCase();
  const status = String(tx.status ?? '').trim().toUpperCase();
  return kind === 'CAPTURE' && (status === 'PENDING' || status === 'AWAITING_RESPONSE');
}

function isPriorCaptureOrVoid(tx: Record<string, unknown>): boolean {
  const kind = String(tx.kind ?? '').trim().toUpperCase();
  const status = String(tx.status ?? '').trim().toUpperCase();
  return (kind === 'CAPTURE' || kind === 'VOID') && status !== 'FAILURE' && status !== 'ERROR';
}

function parseDecimalToScaledBigInt(raw: unknown): { readonly scaled: bigint; readonly scale: number } | undefined {
  const str = normalizeDecimalToExactString(raw, true) ?? '';
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) return undefined;
  const neg = match[1] === '-';
  const intPart = match[2]!;
  const fracPart = match[3] ?? '';
  const magnitude = BigInt(`${intPart}${fracPart}`);
  return { scaled: neg ? -magnitude : magnitude, scale: fracPart.length };
}

function compareDecimalAmounts(a: unknown, b: unknown): number | undefined {
  const pa = parseDecimalToScaledBigInt(a);
  const pb = parseDecimalToScaledBigInt(b);
  if (!pa || !pb) return undefined;
  const maxScale = Math.max(pa.scale, pb.scale);
  const va = pa.scaled * (10n ** BigInt(maxScale - pa.scale));
  const vb = pb.scaled * (10n ** BigInt(maxScale - pb.scale));
  return va < vb ? -1 : va > vb ? 1 : 0;
}

function extractConnectionNodes(conn: unknown): Record<string, unknown>[] {
  if (!isObject(conn)) return [];
  if (Array.isArray(conn.nodes)) {
    return conn.nodes.filter(isObject);
  }
  if (Array.isArray(conn.edges)) {
    return conn.edges
      .map(edge => (isObject(edge) ? edge.node : undefined))
      .filter(isObject);
  }
  return [];
}

function extractAvailableQuantity(level: Record<string, unknown>): number {
  if (Array.isArray(level.quantities)) {
    const avail = level.quantities.find(
      (entry): entry is Record<string, unknown> => isObject(entry) && entry.name === 'available',
    );
    if (avail && typeof avail.quantity === 'number' && Number.isFinite(avail.quantity)) {
      return Math.trunc(avail.quantity);
    }
  }
  if (typeof level.available === 'number' && Number.isFinite(level.available)) {
    return Math.trunc(level.available);
  }
  return 0;
}

const METAFIELD_OWNER_RESOURCES: Readonly<Record<string, string>> = {
  order: 'Order',
  customer: 'Customer',
  product: 'Product',
  variant: 'ProductVariant',
  product_variant: 'ProductVariant',
  productvariant: 'ProductVariant',
  draft_order: 'DraftOrder',
  draftorder: 'DraftOrder',
  collection: 'Collection',
  shop: 'Shop',
  company: 'Company',
  company_location: 'CompanyLocation',
  companylocation: 'CompanyLocation',
  location: 'Location',
};

function resolveMetafieldOwnerId(rawOwnerId: string, rawOwnerType: unknown): string {
  const trimmed = rawOwnerId.trim();
  if (trimmed.startsWith('gid://shopify/')) return trimmed;
  if (typeof rawOwnerType === 'string' && rawOwnerType.trim()) {
    const normalized = rawOwnerType.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const resource = METAFIELD_OWNER_RESOURCES[normalized];
    if (resource) {
      return `gid://shopify/${resource}/${trimmed}`;
    }
  }
  return trimmed;
}

function mapCustomAttributes(raw: unknown): Array<{ key: string; value: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ key: string; value: string }> = [];
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.key !== 'string' || !entry.key) continue;
    out.push({ key: entry.key, value: entry.value === undefined || entry.value === null ? '' : String(entry.value) });
  }
  return out.length > 0 ? out : undefined;
}

function mapAppliedDiscount(raw: unknown): Record<string, unknown> | undefined {
  if (!isObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof raw.title === 'string' && raw.title) out.title = raw.title;
  if (typeof raw.description === 'string' && raw.description) out.description = raw.description;
  const rawValue = raw.value;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
    out.value = rawValue;
  } else if (typeof rawValue === 'string' && /^-?\d+(?:\.\d+)?$/.test(rawValue.trim())) {
    out.value = Number(rawValue.trim());
  }
  const rawValueType = typeof raw.value_type === 'string' ? raw.value_type : typeof raw.valueType === 'string' ? raw.valueType : undefined;
  if (rawValueType && rawValueType.trim()) {
    out.valueType = rawValueType.trim().toUpperCase();
  } else if (out.value !== undefined) {
    out.valueType = 'FIXED_AMOUNT';
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapShippingAddress(raw: unknown): Record<string, unknown> | undefined {
  if (!isObject(raw)) return undefined;
  const fieldMap: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['firstName', ['first_name', 'firstName']],
    ['lastName', ['last_name', 'lastName']],
    ['company', ['company']],
    ['address1', ['address1']],
    ['address2', ['address2']],
    ['city', ['city']],
    ['province', ['province']],
    ['provinceCode', ['province_code', 'provinceCode']],
    ['country', ['country']],
    ['countryCode', ['country_code', 'countryCode']],
    ['zip', ['zip']],
    ['phone', ['phone']],
  ];
  const out: Record<string, unknown> = {};
  for (const [target, sources] of fieldMap) {
    for (const src of sources) {
      if (typeof raw[src] === 'string' && raw[src]) {
        out[target] = raw[src];
        break;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapDraftOrderLineItems(raw: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const item: Record<string, unknown> = {};
    const rawVariantId = typeof entry.variant_id === 'string' ? entry.variant_id : typeof entry.variantId === 'string' ? entry.variantId : undefined;
    if (rawVariantId && rawVariantId.trim()) item.variantId = toShopifyGid('ProductVariant', rawVariantId);
    if (typeof entry.title === 'string' && entry.title) item.title = entry.title;
    if (typeof entry.quantity === 'number' && Number.isInteger(entry.quantity) && entry.quantity >= 1) {
      item.quantity = entry.quantity;
    }
    const rawPrice = entry.original_unit_price ?? entry.originalUnitPrice ?? entry.price;
    if (typeof rawPrice === 'string' && rawPrice.trim()) item.originalUnitPrice = rawPrice.trim();
    else if (typeof rawPrice === 'number' && Number.isFinite(rawPrice)) item.originalUnitPrice = String(rawPrice);
    if (typeof entry.sku === 'string' && entry.sku) item.sku = entry.sku;
    if (typeof entry.taxable === 'boolean') item.taxable = entry.taxable;
    const rawReqShip = typeof entry.requires_shipping === 'boolean' ? entry.requires_shipping : typeof entry.requiresShipping === 'boolean' ? entry.requiresShipping : undefined;
    if (rawReqShip !== undefined) item.requiresShipping = rawReqShip;
    const itemDiscount = mapAppliedDiscount(entry.applied_discount ?? entry.appliedDiscount);
    if (itemDiscount) item.appliedDiscount = itemDiscount;
    const itemAttrs = mapCustomAttributes(entry.custom_attributes ?? entry.customAttributes);
    if (itemAttrs) item.customAttributes = itemAttrs;
    if (Object.keys(item).length > 0) out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function stripGid(rawId: string): string {
  const match = /^gid:\/\/shopify\/[^/]+\/(.+)$/.exec(rawId);
  return match ? match[1]! : rawId;
}

function normalizeShopifyResourceId(
  rawId: unknown,
  resourceType: 'Order' | 'Customer' | 'Product',
): string | undefined {
  let text: string;
  if (typeof rawId === 'string') {
    text = rawId.trim();
  } else if (typeof rawId === 'number' && Number.isFinite(rawId)) {
    text = String(rawId);
  } else {
    return undefined;
  }
  if (!text) return undefined;
  if (text.startsWith('gid://shopify/')) {
    const prefix = `gid://shopify/${resourceType}/`;
    if (!text.startsWith(prefix)) return undefined;
    const suffix = text.slice(prefix.length).trim();
    return suffix.length > 0 ? suffix : undefined;
  }
  return text;
}

function assertMatchingShopifyResourceId(
  requestedId: string,
  returnedId: unknown,
  resourceType: 'Order' | 'Customer' | 'Product',
  toolName: string,
): string {
  const expected = normalizeShopifyResourceId(requestedId, resourceType);
  const actual = normalizeShopifyResourceId(returnedId, resourceType);
  if (!expected || !actual || actual !== expected) {
    const rawActual = typeof returnedId === 'string' || typeof returnedId === 'number' ? String(returnedId) : '';
    throw new CommerceMcpError(
      'UPSTREAM_ERROR',
      `shopify ${toolName}: upstream returned mismatched ${resourceType.toLowerCase()} id "${rawActual}" for requested "${requestedId}"`,
      { provider: 'shopify' },
    );
  }
  return actual;
}

function moneyAmountToCents(raw: unknown): number {
  const normalized = normalizeDecimalToExactString(raw, true);
  if (!normalized) return 0;
  const neg = normalized.startsWith('-');
  const unsigned = neg ? normalized.slice(1) : normalized;
  const [rawInt = '0', rawFrac = ''] = unsigned.split('.');
  const centsFrac = rawFrac.slice(0, 2).padEnd(2, '0');
  const magnitude = BigInt(`${BigInt(rawInt).toString()}${centsFrac}`);
  const signed = neg ? -magnitude : magnitude;
  const num = Number(signed);
  return Number.isSafeInteger(num) ? num : 0;
}

function normalizeFulfillmentStatus(raw: unknown): string {
  const upper = String(raw ?? 'UNFULFILLED').trim().toUpperCase() || 'UNFULFILLED';
  if (upper === 'PARTIALLY_FULFILLED') return 'partial';
  return upper.toLowerCase();
}

function normalizeTagsArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((v): v is string => typeof v === 'string')
      .map(v => v.trim())
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map(v => v.trim())
      .filter(Boolean);
  }
  return [];
}

function stringList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  return [];
}

function normalizeTagsCsv(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string').join(', ');
  return '';
}

function collectShopifyUserErrors(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectShopifyUserErrors(item, depth + 1, out);
    }
    return out;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (
      (key === 'userErrors' || key.endsWith('UserErrors')) &&
      Array.isArray(child) &&
      child.length > 0
    ) {
      for (const entry of child) {
        if (!isObject(entry)) continue;
        const hasErrorShape =
          typeof entry.message === 'string' ||
          entry.field !== undefined ||
          entry.code !== undefined;
        if (!hasErrorShape) continue;
        const message = typeof entry.message === 'string' && entry.message.trim()
          ? entry.message.trim()
          : typeof entry.code === 'string' && entry.code.trim()
            ? entry.code.trim()
            : 'Shopify mutation rejected';
        const fieldSuffix = Array.isArray(entry.field) && entry.field.length > 0
          ? ` (${entry.field.map(String).join('.')})`
          : typeof entry.field === 'string' && entry.field.trim()
            ? ` (${entry.field.trim()})`
            : '';
        out.push(`${message}${fieldSuffix}`);
      }
    } else if (child !== null && typeof child === 'object') {
      collectShopifyUserErrors(child, depth + 1, out);
    }
  }
  return out;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) {
    return Promise.reject(new CommerceMcpError('UPSTREAM_TIMEOUT', 'shopify job poll aborted', { provider: 'shopify' }));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CommerceMcpError('UPSTREAM_TIMEOUT', 'shopify job poll aborted', { provider: 'shopify' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function checkUserErrors(errors: unknown, action: string): void {
  if (!Array.isArray(errors) || errors.length === 0) return;
  const first = errors[0];
  const msg = isObject(first) && typeof first.message === 'string' ? first.message : 'Shopify mutation rejected';
  throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', `shopify ${action}: ${msg}`, { provider: 'shopify' });
}

function requireMutationPayload(
  data: Record<string, unknown>,
  field: string,
  action: string,
): Record<string, unknown> {
  const payload = data[field];
  if (!isObject(payload)) {
    throw new CommerceMcpError(
      'SHOPIFY_MUTATION_EMPTY_PAYLOAD',
      `shopify ${action}: GraphQL mutation payload "${field}" was null or missing`,
      { provider: 'shopify' },
    );
  }
  return payload;
}

function requireMutationEntity(
  payload: Record<string, unknown>,
  field: string,
  action: string,
): Record<string, unknown> {
  const entity = payload[field];
  if (!isObject(entity) || typeof entity.id !== 'string' || !entity.id.trim()) {
    throw new CommerceMcpError(
      'SHOPIFY_MUTATION_EMPTY_PAYLOAD',
      `shopify ${action}: GraphQL mutation returned empty "${field}"`,
      { provider: 'shopify' },
    );
  }
  return entity;
}

const DEFAULT_OAUTH_EXPIRES_IN_SECONDS = 86_399;
const OAUTH_REFRESH_BUFFER_SECONDS = 300;
const OAUTH_MIN_REFRESH_SECONDS = 60;

interface CachedShopifyToken {
  readonly token: string;
  readonly refreshAtMs: number;
  readonly expiresAtMs: number;
}

interface ShopifyTokenManager {
  readonly supportsRefresh: boolean;
  getToken(ctx: ToolCallContext, options?: { readonly forceRefresh?: boolean; readonly failedToken?: string }): Promise<string>;
}

function getShopifyMonotonicNowMs(cfg: ShopifyProviderConfig): () => number {
  return cfg.monotonicNowMs ?? (() => performance.now());
}

function getShopifyWallClockNowMs(cfg: ShopifyProviderConfig): () => number {
  return cfg.nowMs ?? (() => Date.now());
}

function createShopifyTokenManager(cfg: ShopifyProviderConfig): ShopifyTokenManager {
  const hasClientCredentials = Boolean(cfg.clientId && cfg.clientSecret);
  if (!hasClientCredentials) {
    return {
      supportsRefresh: false,
      async getToken() {
        if (!cfg.accessToken) {
          throw new CommerceMcpError('PROVIDER_UNCONFIGURED', 'Shopify credentials are not configured', {
            provider: 'shopify',
            status: 503,
          });
        }
        return cfg.accessToken;
      },
    };
  }

  const monotonicNowMs = getShopifyMonotonicNowMs(cfg);
  const wallClockNowMs = getShopifyWallClockNowMs(cfg);
  let cached: CachedShopifyToken | undefined;
  let inFlight: Promise<CachedShopifyToken> | undefined;

  const exchangeToken = async (ctx: ToolCallContext): Promise<CachedShopifyToken> => {
    const base = cfg.baseUrl ?? `https://${cfg.shopDomain}`;
    const tokenUrl = `${base}/admin/oauth/access_token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.clientId!,
      client_secret: cfg.clientSecret!,
    }).toString();

    const response = await boundedHttpFetch(
      'shopify',
      tokenUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
        retry: { safeToRetry: false, monotonicNowMs, nowMs: wallClockNowMs },
      },
      ctx,
    );
    if (!response.ok) {
      throw new CommerceMcpError(
        'UPSTREAM_HTTP_ERROR',
        `shopify oauth client_credentials token exchange failed with HTTP ${response.status}`,
        { provider: 'shopify', status: response.status },
      );
    }
    if (!isObject(response.json) || typeof response.json.access_token !== 'string' || !response.json.access_token.trim()) {
      throw new CommerceMcpError(
        'UPSTREAM_HTTP_ERROR',
        'shopify oauth client_credentials token exchange returned no access_token',
        { provider: 'shopify', status: response.status },
      );
    }

    const rawExpiresIn = response.json.expires_in;
    const expiresInSec =
      typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
        ? rawExpiresIn
        : DEFAULT_OAUTH_EXPIRES_IN_SECONDS;
    const refreshDelaySec = Math.min(
      expiresInSec,
      Math.max(OAUTH_MIN_REFRESH_SECONDS, expiresInSec - OAUTH_REFRESH_BUFFER_SECONDS),
    );
    const issuedAtMs = monotonicNowMs();
    const nextToken: CachedShopifyToken = {
      token: response.json.access_token.trim(),
      refreshAtMs: issuedAtMs + refreshDelaySec * 1000,
      expiresAtMs: issuedAtMs + expiresInSec * 1000,
    };
    cached = nextToken;
    return nextToken;
  };

  return {
    supportsRefresh: true,
    async getToken(ctx, options = {}) {
      const deadlineCtx = withShopifyToolDeadline(ctx, monotonicNowMs);
      while (true) {
        const currentTime = monotonicNowMs();
        if (!options.forceRefresh && cached && currentTime < cached.refreshAtMs) {
          return cached.token;
        }
        if (
          options.forceRefresh &&
          options.failedToken &&
          cached &&
          cached.token !== options.failedToken &&
          currentTime < cached.refreshAtMs
        ) {
          return cached.token;
        }
        const remainingWaitMs = getRemainingBudgetMs(deadlineCtx, monotonicNowMs);
        if (remainingWaitMs <= 0 || deadlineCtx.signal.aborted) {
          throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'shopify oauth token acquisition timed out', {
            provider: 'shopify',
          });
        }
        const joinedExisting = Boolean(inFlight);
        if (!inFlight) {
          inFlight = exchangeToken({ ...deadlineCtx, timeoutMs: remainingWaitMs }).finally(() => {
            inFlight = undefined;
          });
        }
        const pending = inFlight;
        try {
          const resolved = await new Promise<CachedShopifyToken>((resolve, reject) => {
            let settled = false;
            const cleanup = (): void => {
              clearTimeout(timer);
              deadlineCtx.signal.removeEventListener('abort', onAbort);
            };
            const onTimeoutOrAbort = (message: string): void => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(new CommerceMcpError('UPSTREAM_TIMEOUT', message, { provider: 'shopify' }));
            };
            const onAbort = (): void => onTimeoutOrAbort('shopify oauth token acquisition aborted');
            const timer = setTimeout(
              () => onTimeoutOrAbort('shopify oauth token acquisition timed out'),
              Math.max(1, Math.ceil(remainingWaitMs)),
            );
            if (typeof timer.unref === 'function') timer.unref();
            deadlineCtx.signal.addEventListener('abort', onAbort, { once: true });
            pending.then(
              val => {
                if (settled) return;
                settled = true;
                cleanup();
                if (getRemainingBudgetMs(deadlineCtx, monotonicNowMs) <= 0 || deadlineCtx.signal.aborted) {
                  reject(
                    new CommerceMcpError('UPSTREAM_TIMEOUT', 'shopify oauth token acquisition timed out', {
                      provider: 'shopify',
                    }),
                  );
                  return;
                }
                resolve(val);
              },
              err => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
              },
            );
          });
          return resolved.token;
        } catch (err) {
          if (
            joinedExisting &&
            err instanceof CommerceMcpError &&
            err.code === 'UPSTREAM_TIMEOUT' &&
            !deadlineCtx.signal.aborted &&
            getRemainingBudgetMs(deadlineCtx, monotonicNowMs) > 0 &&
            inFlight !== pending
          ) {
            continue;
          }
          throw err;
        }
      }
    },
  };
}

const DEFAULT_SHOPIFY_THROTTLE_ATTEMPTS = 3;
const DEFAULT_SHOPIFY_THROTTLE_FALLBACK_MS = 250;

function isStrictPreExecutionThrottleError(entry: unknown): boolean {
  if (!isObject(entry)) return false;
  if (!isObject(entry.extensions) || entry.extensions.code !== 'THROTTLED') {
    return false;
  }
  if (entry.path !== undefined && (!Array.isArray(entry.path) || entry.path.length > 0)) {
    return false;
  }
  return true;
}

function hasNoResolvedGraphqlData(data: unknown): boolean {
  if (data === undefined || data === null) return true;
  if (isObject(data) && Object.keys(data).length === 0) return true;
  return false;
}

interface ShopifyThrottleCostParams {
  readonly requestedQueryCost: number;
  readonly currentlyAvailable: number;
  readonly restoreRate: number;
}

export type ShopifyGraphqlExecutionCostState = 'zero' | 'positive' | 'unknown';

export interface ShopifyGraphqlCostEvidence {
  readonly executionCostState: ShopifyGraphqlExecutionCostState;
  readonly hasExecutionEvidence: boolean;
  readonly throttleCost?: ShopifyThrottleCostParams;
}

function inspectCostContainer(
  extensions: unknown,
  acc: { executionCostState: ShopifyGraphqlExecutionCostState; throttleCost?: ShopifyThrottleCostParams },
): void {
  if (!isObject(extensions) || !Object.hasOwn(extensions, 'cost')) return;
  const rawCost = extensions.cost;
  if (rawCost === undefined || rawCost === null) return;
  if (!isObject(rawCost)) {
    acc.executionCostState = 'positive';
    return;
  }
  if (Object.hasOwn(rawCost, 'actualQueryCost')) {
    const actual = rawCost.actualQueryCost;
    if (actual !== undefined && actual !== null) {
      if (Object.is(actual, 0)) {
        if (acc.executionCostState === 'unknown') {
          acc.executionCostState = 'zero';
        }
      } else {
        acc.executionCostState = 'positive';
      }
    }
  }
  if (!acc.throttleCost && isObject(rawCost.throttleStatus)) {
    const requested =
      typeof rawCost.requestedQueryCost === 'number' && Number.isFinite(rawCost.requestedQueryCost)
        ? rawCost.requestedQueryCost
        : undefined;
    const available =
      typeof rawCost.throttleStatus.currentlyAvailable === 'number' &&
      Number.isFinite(rawCost.throttleStatus.currentlyAvailable)
        ? rawCost.throttleStatus.currentlyAvailable
        : undefined;
    const restoreRate =
      typeof rawCost.throttleStatus.restoreRate === 'number' &&
      Number.isFinite(rawCost.throttleStatus.restoreRate) &&
      rawCost.throttleStatus.restoreRate > 0
        ? rawCost.throttleStatus.restoreRate
        : undefined;
    if (requested !== undefined && available !== undefined && restoreRate !== undefined) {
      acc.throttleCost = {
        requestedQueryCost: requested,
        currentlyAvailable: available,
        restoreRate,
      };
    }
  }
}

export function parseShopifyGraphqlCostEvidence(
  payload: Record<string, unknown>,
): ShopifyGraphqlCostEvidence {
  const acc: { executionCostState: ShopifyGraphqlExecutionCostState; throttleCost?: ShopifyThrottleCostParams } = {
    executionCostState: 'unknown',
  };
  inspectCostContainer(payload.extensions, acc);
  if (Array.isArray(payload.errors)) {
    for (const err of payload.errors) {
      if (isObject(err)) {
        inspectCostContainer(err.extensions, acc);
      }
    }
  }
  return {
    executionCostState: acc.executionCostState,
    hasExecutionEvidence: acc.executionCostState === 'positive',
    ...(acc.throttleCost ? { throttleCost: acc.throttleCost } : {}),
  };
}

function computeShopifyThrottleWaitMsFromEvidence(
  evidence: ShopifyGraphqlCostEvidence,
  fallbackDelayMs = DEFAULT_SHOPIFY_THROTTLE_FALLBACK_MS,
): number {
  if (evidence.throttleCost) {
    const deficit = Math.max(
      0,
      evidence.throttleCost.requestedQueryCost - evidence.throttleCost.currentlyAvailable,
    );
    return Math.ceil((deficit / evidence.throttleCost.restoreRate) * 1000);
  }
  return fallbackDelayMs;
}

export function computeShopifyThrottleWaitMs(
  payload: Record<string, unknown>,
  fallbackDelayMs = DEFAULT_SHOPIFY_THROTTLE_FALLBACK_MS,
): number {
  return computeShopifyThrottleWaitMsFromEvidence(
    parseShopifyGraphqlCostEvidence(payload),
    fallbackDelayMs,
  );
}

type ShopifyGraphqlOperationKind = 'read' | 'mutation';

interface ShopifyPreExecutionThrottleCheck {
  readonly isStrictPreExecutionThrottle: boolean;
  readonly hasGraphqlErrors: boolean;
  readonly firstErrorMessage?: string;
  readonly costEvidence: ShopifyGraphqlCostEvidence;
}

function inspectShopifyGraphqlThrottlePayload(
  payload: unknown,
  operationKind: ShopifyGraphqlOperationKind,
): ShopifyPreExecutionThrottleCheck {
  if (!isObject(payload)) {
    return {
      isStrictPreExecutionThrottle: false,
      hasGraphqlErrors: false,
      costEvidence: { executionCostState: 'unknown', hasExecutionEvidence: false },
    };
  }
  const gqlErrors = payload.errors;
  if (!Array.isArray(gqlErrors) || gqlErrors.length === 0) {
    return {
      isStrictPreExecutionThrottle: false,
      hasGraphqlErrors: false,
      costEvidence: parseShopifyGraphqlCostEvidence(payload),
    };
  }
  const costEvidence = parseShopifyGraphqlCostEvidence(payload);
  const costAllowsRetry =
    operationKind === 'mutation'
      ? costEvidence.executionCostState === 'zero'
      : costEvidence.executionCostState !== 'positive';
  const isStrictPreExecutionThrottle =
    gqlErrors.every(isStrictPreExecutionThrottleError) &&
    hasNoResolvedGraphqlData(payload.data) &&
    costAllowsRetry;
  const first = gqlErrors[0];
  const firstErrorMessage =
    isObject(first) && typeof first.message === 'string' && first.message.trim()
      ? first.message.trim()
      : 'GraphQL error';
  return {
    isStrictPreExecutionThrottle,
    hasGraphqlErrors: true,
    firstErrorMessage,
    costEvidence,
  };
}

async function shopifyGraphql(
  cfg: ShopifyProviderConfig,
  tokenManager: ShopifyTokenManager,
  query: string,
  variables: Record<string, unknown>,
  ctx: ToolCallContext,
  action: string,
  operationKind: ShopifyGraphqlOperationKind,
): Promise<Record<string, unknown>> {
  const base = cfg.baseUrl ?? `https://${cfg.shopDomain}`;
  const url = `${base}/admin/api/${encodeURIComponent(cfg.apiVersion)}/graphql.json`;
  const monotonicNowMs = getShopifyMonotonicNowMs(cfg);
  const wallClockNowMs = getShopifyWallClockNowMs(cfg);
  const sleep = cfg.sleepMs ?? ((ms: number, signal: AbortSignal) => sleepWithAbortSignal(ms, signal, 'shopify', 'GraphQL throttle backoff'));
  const maxAttempts = Math.max(1, Math.min(Math.trunc(cfg.maxThrottleAttempts ?? DEFAULT_SHOPIFY_THROTTLE_ATTEMPTS), 5));
  const deadlineCtx = withShopifyToolDeadline(ctx, monotonicNowMs);
  const deadlineMs = deadlineCtx.deadlineMs;

  const sendOnce = (accessToken: string, remainingTimeoutMs: number) =>
    boundedHttpFetch(
      'shopify',
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-shopify-access-token': accessToken,
        },
        body: JSON.stringify({ query, variables }),
        retry: { safeToRetry: false, monotonicNowMs, nowMs: wallClockNowMs },
      },
      { ...deadlineCtx, timeoutMs: remainingTimeoutMs },
    );

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingBeforeAuth = deadlineMs - monotonicNowMs();
    if (remainingBeforeAuth <= 0 || deadlineCtx.signal.aborted) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', `shopify ${action} timed out`, { provider: 'shopify' });
    }

    let token = await tokenManager.getToken({ ...deadlineCtx, timeoutMs: remainingBeforeAuth });
    const remainingBeforeSend = deadlineMs - monotonicNowMs();
    if (remainingBeforeSend <= 0 || deadlineCtx.signal.aborted) {
      throw new CommerceMcpError('UPSTREAM_TIMEOUT', `shopify ${action} timed out`, { provider: 'shopify' });
    }

    let response;
    try {
      response = await sendOnce(token, remainingBeforeSend);
      if (response.status === 401 && tokenManager.supportsRefresh) {
        const remainingBeforeRefresh = deadlineMs - monotonicNowMs();
        if (remainingBeforeRefresh <= 0 || deadlineCtx.signal.aborted) {
          throw new CommerceMcpError('UPSTREAM_TIMEOUT', `shopify ${action} timed out`, { provider: 'shopify' });
        }
        token = await tokenManager.getToken(
          { ...deadlineCtx, timeoutMs: remainingBeforeRefresh },
          { forceRefresh: true, failedToken: token },
        );
        const remainingAfterRefresh = deadlineMs - monotonicNowMs();
        if (remainingAfterRefresh <= 0 || deadlineCtx.signal.aborted) {
          throw new CommerceMcpError('UPSTREAM_TIMEOUT', `shopify ${action} timed out`, { provider: 'shopify' });
        }
        response = await sendOnce(token, remainingAfterRefresh);
      }
    } catch (error) {
      if (error instanceof CommerceMcpError && error.code === 'UPSTREAM_RATE_LIMITED') {
        const check = inspectShopifyGraphqlThrottlePayload(error.responseJson, operationKind);
        if (check.hasGraphqlErrors && !check.isStrictPreExecutionThrottle) {
          throw new CommerceMcpError(
            'UPSTREAM_GRAPHQL_ERROR',
            `shopify ${action}: ${check.firstErrorMessage ?? 'GraphQL error'}`,
            { provider: 'shopify', status: error.status ?? 429 },
          );
        }
        const canRetryRateLimit = operationKind === 'read' || check.isStrictPreExecutionThrottle;
        if (!canRetryRateLimit) {
          throw error;
        }
        const costWaitMs = check.costEvidence.throttleCost
          ? computeShopifyThrottleWaitMsFromEvidence(check.costEvidence)
          : undefined;
        const fallbackWaitMs = DEFAULT_SHOPIFY_THROTTLE_FALLBACK_MS * (2 ** (attempt - 1));
        const waitMs =
          error.retryAfterMs !== undefined && costWaitMs !== undefined
            ? Math.max(error.retryAfterMs, costWaitMs)
            : error.retryAfterMs ?? costWaitMs ?? fallbackWaitMs;
        const budgetLeft = deadlineMs - monotonicNowMs();
        if (budgetLeft <= 0 || deadlineCtx.signal.aborted) {
          throw new CommerceMcpError('UPSTREAM_TIMEOUT', `shopify ${action} timed out`, { provider: 'shopify' });
        }
        if (attempt < maxAttempts && waitMs < budgetLeft) {
          const waitSignal = AbortSignal.any([
            deadlineCtx.signal,
            AbortSignal.timeout(Math.max(1, Math.ceil(budgetLeft))),
          ]);
          await sleep(waitMs, waitSignal);
          continue;
        }
        throw new CommerceMcpError(
          'UPSTREAM_RATE_LIMITED',
          `shopify ${action}: GraphQL request throttled`,
          { provider: 'shopify', status: 429, retryAfterMs: waitMs },
        );
      }
      throw error;
    }

    assertUpstreamOk('shopify', response, action);
    if (!isObject(response.json)) {
      throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', `shopify ${action} returned non-JSON body`, {
        provider: 'shopify',
        status: response.status,
      });
    }
    const check = inspectShopifyGraphqlThrottlePayload(response.json, operationKind);
    if (check.hasGraphqlErrors) {
      if (check.isStrictPreExecutionThrottle) {
        const waitMs = computeShopifyThrottleWaitMsFromEvidence(
          check.costEvidence,
          DEFAULT_SHOPIFY_THROTTLE_FALLBACK_MS * (2 ** (attempt - 1)),
        );
        const budgetLeft = deadlineMs - monotonicNowMs();
        if (budgetLeft <= 0 || deadlineCtx.signal.aborted) {
          throw new CommerceMcpError('UPSTREAM_TIMEOUT', `shopify ${action} timed out`, { provider: 'shopify' });
        }
        if (attempt < maxAttempts && waitMs < budgetLeft) {
          const waitSignal = AbortSignal.any([
            deadlineCtx.signal,
            AbortSignal.timeout(Math.max(1, Math.ceil(budgetLeft))),
          ]);
          await sleep(waitMs, waitSignal);
          continue;
        }
        throw new CommerceMcpError(
          'UPSTREAM_RATE_LIMITED',
          `shopify ${action}: GraphQL request throttled`,
          { provider: 'shopify', status: 429, retryAfterMs: waitMs },
        );
      }
      throw new CommerceMcpError(
        'UPSTREAM_GRAPHQL_ERROR',
        `shopify ${action}: ${check.firstErrorMessage ?? 'GraphQL error'}`,
        { provider: 'shopify' },
      );
    }
    return isObject(response.json.data) ? response.json.data : {};
  }

  throw new CommerceMcpError('UPSTREAM_RATE_LIMITED', `shopify ${action}: GraphQL request throttled`, {
    provider: 'shopify',
    status: 429,
  });
}

export function createShopifyHandlers(cfg: ShopifyProviderConfig): Record<string, ToolHandler> {
  const monotonicNowMs = getShopifyMonotonicNowMs(cfg);
  const tokenManager = createShopifyTokenManager(cfg);
  const runGraphql = (
    query: string,
    variables: Record<string, unknown>,
    ctx: ToolCallContext,
    action: string,
    operationKind: ShopifyGraphqlOperationKind,
  ) => shopifyGraphql(cfg, tokenManager, query, variables, ctx, action, operationKind);

  const handlers: Record<string, ToolHandler> = {
    async shopify_get_order(args, ctx) {
      const gid = toShopifyGid('Order', String(args.order_id));
      const data = await runGraphql(
        `query GetOrder($id: ID!) {
          order(id: $id) {
            id name email note tags displayFulfillmentStatus displayFinancialStatus
            currentTotalPriceSet {
              shopMoney { amount currencyCode }
              presentmentMoney { amount currencyCode }
            }
            totalPriceSet {
              shopMoney { amount currencyCode }
              presentmentMoney { amount currencyCode }
            }
            totalCapturableSet {
              presentmentMoney { amount currencyCode }
              shopMoney { amount currencyCode }
            }
            totalOutstandingSet {
              presentmentMoney { amount currencyCode }
              shopMoney { amount currencyCode }
            }
            customer { id }
            fulfillmentOrders(first: 50) { nodes { id status } pageInfo { hasNextPage endCursor } }
            transactionsCount { count precision }
            transactions(first: 250) {
              id kind status
              amountSet {
                presentmentMoney { amount currencyCode }
                shopMoney { amount currencyCode }
              }
              totalUnsettledSet {
                presentmentMoney { amount currencyCode }
                shopMoney { amount currencyCode }
              }
            }
          }
        }`,
        { id: gid },
        ctx,
        'shopify_get_order',
        'read',
      );
      const order = data.order;
      if (!isObject(order)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify order not found', { provider: 'shopify', status: 404 });
      }
      const verifiedOrderId = assertMatchingShopifyResourceId(
        String(args.order_id),
        order.id,
        'Order',
        'shopify_get_order',
      );
      const currentPriceSet = isObject(order.currentTotalPriceSet) ? order.currentTotalPriceSet : undefined;
      const totalPriceSet = isObject(order.totalPriceSet) ? order.totalPriceSet : undefined;
      const shopMoney =
        (isObject(currentPriceSet?.shopMoney) ? currentPriceSet.shopMoney : undefined) ??
        (isObject(totalPriceSet?.shopMoney) ? totalPriceSet.shopMoney : undefined) ??
        {};
      const currency = String(shopMoney.currencyCode ?? 'USD').trim().toUpperCase() || 'USD';
      const totalCents = moneyAmountToCents(shopMoney.amount);
      const totalPrice = formatExactMoney(shopMoney.amount, currency);

      const rawPresentmentMoney =
        selectPresentmentMoneyFromBag(currentPriceSet) ??
        selectPresentmentMoneyFromBag(totalPriceSet);
      const presentmentCurrency = rawPresentmentMoney ? rawPresentmentMoney.currencyCode : currency;
      const presentmentTotalPrice = rawPresentmentMoney
        ? formatExactMoney(rawPresentmentMoney.amount, presentmentCurrency)
        : totalPrice;

      const rawTxs = Array.isArray(order.transactions)
        ? order.transactions.filter(isObject)
        : extractConnectionNodes(order.transactions);
      const txHistoryIncomplete = isTransactionHistoryIncomplete(order, rawTxs);
      const successfulAuths = rawTxs.filter(isSuccessfulAuthorization);
      const priorCapturesOrVoids = rawTxs.filter(isPriorCaptureOrVoid);
      const hasPendingCapture = rawTxs.some(isPendingCapture);
      const orderCapturableMoney =
        selectPresentmentMoneyFromBag(order.totalCapturableSet) ??
        selectMoneyFromBag(order.totalCapturableSet);
      const orderHasNoCapturableBalance =
        order.totalCapturableSet === null ||
        order.totalCapturableSet === undefined ||
        orderCapturableMoney === undefined ||
        (compareDecimalAmounts(orderCapturableMoney.amount, '0') ?? 0) <= 0;
      const orderOutstandingMoney =
        selectPresentmentMoneyFromBag(order.totalOutstandingSet) ??
        selectMoneyFromBag(order.totalOutstandingSet);
      const orderHasNoOutstandingBalance =
        order.totalOutstandingSet === null ||
        (orderOutstandingMoney !== undefined &&
          (compareDecimalAmounts(orderOutstandingMoney.amount, '0') ?? -1) <= 0);
      let authorizationTransactionId: string | null = null;
      let capturableAmount: string | null = null;
      let capturableCurrency: string | null = null;
      if (
        !txHistoryIncomplete &&
        successfulAuths.length === 1 &&
        !hasPendingCapture &&
        !orderHasNoCapturableBalance &&
        !orderHasNoOutstandingBalance
      ) {
        const authTx = successfulAuths[0]!;
        const canFallbackToOriginalAuthAmount =
          authTx.totalUnsettledSet === undefined && priorCapturesOrVoids.length === 0;
        const authMoney =
          selectPresentmentMoneyFromBag(authTx.totalUnsettledSet) ??
          selectPresentmentMoneyFromBag(order.totalUnsettledSet) ??
          (canFallbackToOriginalAuthAmount ? selectPresentmentMoneyFromBag(authTx.amountSet) : undefined);
        const allowOrderOnlyFallback = authTx.totalUnsettledSet !== null && priorCapturesOrVoids.length === 0;
        let chosenAmount = authMoney?.amount ?? (allowOrderOnlyFallback ? orderCapturableMoney?.amount : undefined);
        let chosenCurrency = authMoney?.currencyCode ?? (allowOrderOnlyFallback ? orderCapturableMoney?.currencyCode : undefined);
        if (
          authMoney &&
          orderCapturableMoney &&
          orderCapturableMoney.amount !== undefined &&
          (!orderCapturableMoney.currencyCode || orderCapturableMoney.currencyCode === authMoney.currencyCode) &&
          (compareDecimalAmounts(authMoney.amount, orderCapturableMoney.amount) ?? 0) > 0
        ) {
          chosenAmount = orderCapturableMoney.amount;
          chosenCurrency = orderCapturableMoney.currencyCode ?? authMoney.currencyCode;
        }
        if (chosenAmount !== undefined && chosenCurrency && order.totalOutstandingSet !== undefined) {
          const matchingOutstanding = selectMoneyMatchingCurrency(order.totalOutstandingSet, chosenCurrency, {
            requireCurrencyCode: true,
          });
          if (
            !matchingOutstanding ||
            matchingOutstanding.amount === undefined ||
            matchingOutstanding.amount === null ||
            (compareDecimalAmounts(matchingOutstanding.amount, '0') ?? -1) <= 0
          ) {
            chosenAmount = undefined;
          } else if ((compareDecimalAmounts(chosenAmount, matchingOutstanding.amount) ?? 0) > 0) {
            chosenAmount = matchingOutstanding.amount;
          }
        }
        if (chosenAmount !== undefined && chosenCurrency && (compareDecimalAmounts(chosenAmount, '0') ?? 0) > 0) {
          authorizationTransactionId = stripGid(String(authTx.id).trim());
          capturableCurrency = chosenCurrency;
          capturableAmount = formatExactMoney(chosenAmount, capturableCurrency);
        }
      }

      const displayFulfillmentStatus = String(order.displayFulfillmentStatus ?? 'UNFULFILLED').trim().toUpperCase() || 'UNFULFILLED';
      const fulfillmentStatus = normalizeFulfillmentStatus(displayFulfillmentStatus);
      const financialStatus = String(order.displayFinancialStatus ?? 'PENDING').trim().toLowerCase() || 'pending';
      const email = typeof order.email === 'string' && order.email.trim() ? order.email.trim() : null;
      const note = typeof order.note === 'string' && order.note.length > 0 ? order.note : null;
      const customerId = isObject(order.customer) && typeof order.customer.id === 'string' && order.customer.id.trim()
        ? stripGid(order.customer.id.trim())
        : null;
      const parseFulfillmentOrderPage = (rawConn: unknown) => {
        const conn = isObject(rawConn) ? rawConn : {};
        const nodes = Array.isArray(conn.nodes)
          ? conn.nodes
          : Array.isArray(conn.edges)
            ? conn.edges.map(edge => (isObject(edge) ? edge.node : null))
            : [];
        const items = nodes
          .filter((node): node is Record<string, unknown> => isObject(node) && typeof node.id === 'string' && node.id.trim().length > 0)
          .map(node => ({
            id: stripGid(String(node.id).trim()),
            status: String(node.status ?? 'OPEN').trim().toLowerCase() || 'open',
          }));
        const pageInfo = isObject(conn.pageInfo) ? conn.pageInfo : {};
        const hasNextPage = pageInfo.hasNextPage === true;
        const rawEndCursor = typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.length > 0
          ? pageInfo.endCursor
          : undefined;
        const endCursor = assertOpaqueCursorLength('shopify', 'fulfillment_orders.endCursor', rawEndCursor);
        return { items, hasNextPage, endCursor };
      };
      const firstFoPage = parseFulfillmentOrderPage(order.fulfillmentOrders);
      const fulfillmentOrders = [...firstFoPage.items];
      let foHasNextPage = firstFoPage.hasNextPage;
      let foCursor = firstFoPage.endCursor;
      let foPagesFetched = 1;
      let fulfillmentOrdersTruncated = false;

      while (foHasNextPage) {
        if (foPagesFetched >= SHOPIFY_FULFILLMENT_ORDERS_MAX_PAGES || !foCursor) {
          fulfillmentOrdersTruncated = true;
          break;
        }
        const nextFoData = await runGraphql(
          `query GetOrderFulfillmentOrdersPage($id: ID!, $after: String!) {
            order(id: $id) {
              fulfillmentOrders(first: 50, after: $after) {
                nodes { id status }
                pageInfo { hasNextPage endCursor }
              }
            }
          }`,
          { id: gid, after: foCursor },
          ctx,
          'shopify_get_order_fulfillment_orders_page',
          'read',
        );
        foPagesFetched += 1;
        const nextOrder = isObject(nextFoData.order) ? nextFoData.order : undefined;
        if (!nextOrder || !isObject(nextOrder.fulfillmentOrders)) {
          fulfillmentOrdersTruncated = true;
          break;
        }
        const nextPage = parseFulfillmentOrderPage(nextOrder.fulfillmentOrders);
        fulfillmentOrders.push(...nextPage.items);
        foHasNextPage = nextPage.hasNextPage;
        if (foHasNextPage && (!nextPage.endCursor || nextPage.endCursor === foCursor)) {
          fulfillmentOrdersTruncated = true;
          break;
        }
        foCursor = nextPage.endCursor;
      }
      if (fulfillmentOrders.length > SHOPIFY_FULFILLMENT_ORDERS_MAX_ITEMS) {
        fulfillmentOrders.length = SHOPIFY_FULFILLMENT_ORDERS_MAX_ITEMS;
        fulfillmentOrdersTruncated = true;
      }
      const holdableFulfillmentOrders = fulfillmentOrders.filter(fo =>
        HOLDABLE_FULFILLMENT_ORDER_STATUSES.has(fo.status),
      );
      const orderNumber = String(order.name ?? args.order_id);

      return {
        order_id: verifiedOrderId,
        order_number: orderNumber,
        name: orderNumber,
        total_cents: totalCents,
        total_price: totalPrice,
        currency,
        presentment_total_price: presentmentTotalPrice,
        presentment_currency: presentmentCurrency,
        capturable_amount: capturableAmount,
        capturable_currency: capturableCurrency,
        authorization_transaction_id: authorizationTransactionId,
        fulfillment_status: fulfillmentStatus,
        display_fulfillment_status: displayFulfillmentStatus,
        financial_status: financialStatus,
        tags: normalizeTagsArray(order.tags),
        note,
        email,
        ...(email ? { customer_email: email } : {}),
        customer_id: customerId,
        fulfillment_orders: fulfillmentOrders,
        holdable_fulfillment_orders: holdableFulfillmentOrders,
        fulfillment_orders_truncated: fulfillmentOrdersTruncated,
      };
    },

    async shopify_list_orders(args, ctx) {
      const first = parseBoundedIntArg(args.limit, 'limit', 25, 1, 250);
      const after = typeof args.cursor === 'string' && args.cursor.length > 0
        ? assertOpaqueCursorInputLength('shopify', 'cursor', args.cursor)
        : undefined;
      const filterParts: string[] = [];
      if (typeof args.query === 'string' && args.query.trim()) {
        filterParts.push(args.query.trim());
      }
      const appendFilterToken = (field: 'status' | 'financial_status' | 'fulfillment_status', raw: unknown): void => {
        if (raw === undefined || raw === null) return;
        if (typeof raw !== 'string' || !raw.trim()) {
          throw new CommerceMcpError('INVALID_ARGUMENTS', `shopify ${field} must be a non-empty string`, {
            provider: 'shopify',
          });
        }
        const value = raw.trim();
        if (!/^[A-Za-z0-9_-]+$/.test(value)) {
          throw new CommerceMcpError('INVALID_ARGUMENTS', `shopify ${field} contains invalid filter characters`, {
            provider: 'shopify',
          });
        }
        filterParts.push(`${field}:${value}`);
      };
      appendFilterToken('status', args.status);
      appendFilterToken('financial_status', args.financial_status);
      appendFilterToken('fulfillment_status', args.fulfillment_status);
      const queryFilter = filterParts.length > 0 ? filterParts.join(' ') : undefined;
      const data = await runGraphql(
        `query ListOrders($first: Int!, $after: String, $query: String) {
          orders(first: $first, after: $after, query: $query) {
            edges {
              node {
                id name displayFulfillmentStatus
                currentTotalPriceSet { shopMoney { amount } }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { first, ...(after ? { after } : {}), ...(queryFilter ? { query: queryFilter } : {}) },
        ctx,
        'shopify_list_orders',
        'read',
      );
      const conn = isObject(data.orders) ? data.orders : {};
      const edges = Array.isArray(conn.edges) ? conn.edges : [];
      const orders = edges
        .filter((edge): edge is { node: Record<string, unknown> } => isObject(edge) && isObject(edge.node))
        .map(({ node }) => {
          const shopMoney = isObject(node.currentTotalPriceSet) && isObject(node.currentTotalPriceSet.shopMoney)
            ? node.currentTotalPriceSet.shopMoney
            : {};
          return {
            order_id: stripGid(String(node.id ?? '')),
            order_number: String(node.name ?? ''),
            total_cents: moneyAmountToCents(shopMoney.amount),
            fulfillment_status: String(node.displayFulfillmentStatus ?? 'UNFULFILLED').toLowerCase(),
          };
        });
      const pageInfo = isObject(conn.pageInfo) ? conn.pageInfo : {};
      const rawNextCursor = pageInfo.hasNextPage === true && typeof pageInfo.endCursor === 'string' && pageInfo.endCursor
        ? pageInfo.endCursor
        : undefined;
      const nextCursor = assertOpaqueCursorLength('shopify', 'next_cursor', rawNextCursor);
      return { orders, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async shopify_add_order_tag(args, ctx) {
      const orderId = String(args.order_id);
      const tag = String(args.tag);
      const data = await runGraphql(
        `mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Order', orderId), tags: [tag] },
        ctx,
        'shopify_add_order_tag',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'tagsAdd', 'shopify_add_order_tag');
      checkUserErrors(payload.userErrors, 'shopify_add_order_tag');
      requireMutationEntity(payload, 'node', 'shopify_add_order_tag');
      return { order_id: stripGid(orderId), tag, applied: true };
    },

    async shopify_remove_order_tags(args, ctx) {
      const orderId = String(args.order_id);
      const tags = stringList(args.tags);
      const data = await runGraphql(
        `mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Order', orderId), tags },
        ctx,
        'shopify_remove_order_tags',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'tagsRemove', 'shopify_remove_order_tags');
      checkUserErrors(payload.userErrors, 'shopify_remove_order_tags');
      requireMutationEntity(payload, 'node', 'shopify_remove_order_tags');
      return { order_id: stripGid(orderId), tags, removed: true };
    },

    async shopify_update_order_note(args, ctx) {
      const orderId = String(args.order_id);
      const note = String(args.note);
      const data = await runGraphql(
        `mutation OrderUpdate($input: OrderInput!) {
          orderUpdate(input: $input) { order { id note } userErrors { field message } }
        }`,
        { input: { id: toShopifyGid('Order', orderId), note } },
        ctx,
        'shopify_update_order_note',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'orderUpdate', 'shopify_update_order_note');
      checkUserErrors(payload.userErrors, 'shopify_update_order_note');
      requireMutationEntity(payload, 'order', 'shopify_update_order_note');
      return { order_id: stripGid(orderId), note, updated: true };
    },

    async shopify_hold_fulfillment_order(args, ctx) {
      const foId = String(args.fulfillment_order_id);
      const reason = String(args.reason).trim().toUpperCase();
      const reasonNotes = typeof args.reason_notes === 'string' ? args.reason_notes : undefined;
      const data = await runGraphql(
        `mutation FulfillmentOrderHold($id: ID!, $fulfillmentHold: FulfillmentOrderHoldInput!) {
          fulfillmentOrderHold(id: $id, fulfillmentHold: $fulfillmentHold) {
            fulfillmentHold { id reason }
            fulfillmentOrder { id status }
            userErrors { field message }
          }
        }`,
        {
          id: toShopifyGid('FulfillmentOrder', foId),
          fulfillmentHold: { reason, ...(reasonNotes ? { reasonNotes } : {}) },
        },
        ctx,
        'shopify_hold_fulfillment_order',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'fulfillmentOrderHold', 'shopify_hold_fulfillment_order');
      checkUserErrors(payload.userErrors, 'shopify_hold_fulfillment_order');
      const createdHold = requireMutationEntity(payload, 'fulfillmentHold', 'shopify_hold_fulfillment_order');
      const fo = isObject(payload.fulfillmentOrder) ? payload.fulfillmentOrder : {};
      return {
        fulfillment_order_id: stripGid(String(fo.id ?? foId)),
        hold_id: String(createdHold.id).trim(),
        status: String(fo.status ?? 'ON_HOLD').toLowerCase(),
      };
    },

    async shopify_release_fulfillment_order_hold(args, ctx) {
      const foId = String(args.fulfillment_order_id);
      const releaseAll = args.release_all === true;
      const rawHoldIds: string[] = [];
      if (typeof args.hold_id === 'string' && args.hold_id.trim()) {
        rawHoldIds.push(args.hold_id.trim());
      }
      if (Array.isArray(args.hold_ids)) {
        for (const item of args.hold_ids) {
          if (typeof item === 'string' && item.trim()) {
            rawHoldIds.push(item.trim());
          }
        }
      }
      const resolvedHoldIds = [...new Set(rawHoldIds.map(id => toShopifyGid('FulfillmentHold', id)))];

      if (releaseAll && resolvedHoldIds.length > 0) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          'shopify shopify_release_fulfillment_order_hold: specify either hold_id/hold_ids or release_all: true, not both',
          { provider: 'shopify' },
        );
      }
      if (!releaseAll && resolvedHoldIds.length === 0) {
        throw new CommerceMcpError(
          'HOLD_ID_REQUIRED',
          'shopify shopify_release_fulfillment_order_hold requires hold_id, non-empty hold_ids, or explicit release_all: true',
          { provider: 'shopify' },
        );
      }

      const data = releaseAll
        ? await runGraphql(
            `mutation FulfillmentOrderReleaseHold($id: ID!) {
              fulfillmentOrderReleaseHold(id: $id) {
                fulfillmentOrder { id status }
                userErrors { field message }
              }
            }`,
            { id: toShopifyGid('FulfillmentOrder', foId) },
            ctx,
            'shopify_release_fulfillment_order_hold',
            'mutation',
          )
        : await runGraphql(
            `mutation FulfillmentOrderReleaseHold($id: ID!, $holdIds: [ID!]) {
              fulfillmentOrderReleaseHold(id: $id, holdIds: $holdIds) {
                fulfillmentOrder { id status }
                userErrors { field message }
              }
            }`,
            { id: toShopifyGid('FulfillmentOrder', foId), holdIds: resolvedHoldIds },
            ctx,
            'shopify_release_fulfillment_order_hold',
            'mutation',
          );
      const payload = requireMutationPayload(
        data,
        'fulfillmentOrderReleaseHold',
        'shopify_release_fulfillment_order_hold',
      );
      checkUserErrors(payload.userErrors, 'shopify_release_fulfillment_order_hold');
      requireMutationEntity(payload, 'fulfillmentOrder', 'shopify_release_fulfillment_order_hold');
      return {
        fulfillment_order_id: stripGid(foId),
        released: true,
        ...(releaseAll ? { released_all: true } : { released_hold_ids: resolvedHoldIds, released_all: false }),
      };
    },

    async shopify_cancel_order(args, ctx) {
      const orderId = String(args.order_id);
      const reason = typeof args.reason === 'string' ? args.reason.trim().toUpperCase() : 'OTHER';
      const restock = args.restock === true;
      const notifyCustomer = args.notify_customer === true;
      const data = await runGraphql(
        `mutation OrderCancel($orderId: ID!, $reason: OrderCancelReason!, $restock: Boolean!, $notifyCustomer: Boolean) {
          orderCancel(orderId: $orderId, reason: $reason, restock: $restock, notifyCustomer: $notifyCustomer) {
            job { id done }
            orderCancelUserErrors { field message code }
          }
        }`,
        { orderId: toShopifyGid('Order', orderId), reason, restock, notifyCustomer },
        ctx,
        'shopify_cancel_order',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'orderCancel', 'shopify_cancel_order');
      checkUserErrors(payload.orderCancelUserErrors, 'shopify_cancel_order');
      const job = requireMutationEntity(payload, 'job', 'shopify_cancel_order');
      const jobId = String(job.id).trim();
      let jobDone = job.done === true;

      if (!jobDone && jobId) {
        const pollDelayMs = cfg.jobPollDelayMs ?? 250;
        const sleepPoll = cfg.sleepMs ?? sleepWithSignal;
        for (let attempt = 0; attempt < 3 && !jobDone; attempt += 1) {
          const remainingBeforeSleep = getRemainingBudgetMs(ctx, monotonicNowMs);
          if (remainingBeforeSleep <= 0 || ctx.signal.aborted || pollDelayMs >= remainingBeforeSleep) {
            throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'shopify shopify_cancel_order timed out while polling job', {
              provider: 'shopify',
            });
          }
          const sleepSignal = AbortSignal.any([
            ctx.signal,
            AbortSignal.timeout(Math.max(1, Math.ceil(remainingBeforeSleep))),
          ]);
          await sleepPoll(pollDelayMs, sleepSignal);
          const remainingBeforePoll = getRemainingBudgetMs(ctx, monotonicNowMs);
          if (remainingBeforePoll <= 0 || ctx.signal.aborted) {
            throw new CommerceMcpError('UPSTREAM_TIMEOUT', 'shopify shopify_cancel_order timed out while polling job', {
              provider: 'shopify',
            });
          }
          const jobData = await runGraphql(
            `query GetCancelJob($id: ID!) {
              job(id: $id) { id done }
            }`,
            { id: jobId },
            ctx,
            'shopify_cancel_order_job',
            'read',
          );
          const polledJob = isObject(jobData.job) ? jobData.job : {};
          if (polledJob.done === true) {
            jobDone = true;
          }
        }
      }

      return {
        order_id: stripGid(orderId),
        cancelled: jobDone,
        status: jobDone ? 'cancelled' : 'cancellation_queued',
        job_id: jobId,
      };
    },

    async shopify_create_draft_order(args, ctx) {
      const input: Record<string, unknown> = {};
      if (typeof args.email === 'string') input.email = args.email;
      if (typeof args.customer_id === 'string' && args.customer_id.trim()) {
        input.purchasingEntity = { customerId: toShopifyGid('Customer', args.customer_id) };
      }
      if (typeof args.note === 'string') input.note = args.note;
      if (Array.isArray(args.tags)) input.tags = stringList(args.tags);
      const lineItems = mapDraftOrderLineItems(args.line_items);
      if (lineItems) input.lineItems = lineItems;
      const shippingAddress = mapShippingAddress(args.shipping_address);
      if (shippingAddress) input.shippingAddress = shippingAddress;
      const appliedDiscount = mapAppliedDiscount(args.applied_discount);
      if (appliedDiscount) input.appliedDiscount = appliedDiscount;
      const customAttributes = mapCustomAttributes(args.custom_attributes);
      if (customAttributes) input.customAttributes = customAttributes;
      const data = await runGraphql(
        `mutation DraftOrderCreate($input: DraftOrderInput!) {
          draftOrderCreate(input: $input) {
            draftOrder { id name invoiceUrl status }
            userErrors { field message }
          }
        }`,
        { input },
        ctx,
        'shopify_create_draft_order',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'draftOrderCreate', 'shopify_create_draft_order');
      checkUserErrors(payload.userErrors, 'shopify_create_draft_order');
      const draft = requireMutationEntity(payload, 'draftOrder', 'shopify_create_draft_order');
      return {
        draft_order_id: stripGid(String(draft.id).trim()),
        ...(typeof draft.name === 'string' && draft.name ? { name: draft.name } : {}),
        ...(typeof draft.invoiceUrl === 'string' && draft.invoiceUrl ? { invoice_url: draft.invoiceUrl } : {}),
        status: String(draft.status ?? 'OPEN').toLowerCase(),
      };
    },

    async shopify_send_order_invoice(args, ctx) {
      const orderId = String(args.order_id);
      const email: Record<string, unknown> = {};
      if (typeof args.to === 'string') email.to = args.to;
      if (typeof args.subject === 'string') email.subject = args.subject;
      if (typeof args.message === 'string') email.customMessage = args.message;
      const data = await runGraphql(
        `mutation OrderInvoiceSend($id: ID!, $email: EmailInput) {
          orderInvoiceSend(id: $id, email: $email) {
            order { id }
            userErrors { field message }
          }
        }`,
        { id: toShopifyGid('Order', orderId), ...(Object.keys(email).length > 0 ? { email } : {}) },
        ctx,
        'shopify_send_order_invoice',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'orderInvoiceSend', 'shopify_send_order_invoice');
      checkUserErrors(payload.userErrors, 'shopify_send_order_invoice');
      requireMutationEntity(payload, 'order', 'shopify_send_order_invoice');
      return { order_id: stripGid(orderId), sent: true };
    },

    async shopify_get_customer(args, ctx) {
      const gid = toShopifyGid('Customer', String(args.customer_id));
      const data = await runGraphql(
        `query GetCustomer($id: ID!) {
          customer(id: $id) {
            id email firstName lastName state numberOfOrders tags
            amountSpent { amount currencyCode }
            emailMarketingConsent { marketingState }
          }
        }`,
        { id: gid },
        ctx,
        'shopify_get_customer',
        'read',
      );
      const customer = data.customer;
      if (!isObject(customer)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify customer not found', { provider: 'shopify', status: 404 });
      }
      const verifiedCustomerId = assertMatchingShopifyResourceId(
        String(args.customer_id),
        customer.id,
        'Customer',
        'shopify_get_customer',
      );
      const ordersCount = Number(customer.numberOfOrders ?? 0);
      const amountSpent = isObject(customer.amountSpent) ? customer.amountSpent : {};
      const rawSpentAmount = amountSpent.amount ?? customer.totalSpent ?? '0.00';
      const currency = String(amountSpent.currencyCode ?? 'USD').trim() || 'USD';
      const totalSpent = formatExactMoney(rawSpentAmount, currency);
      const consentObj = isObject(customer.emailMarketingConsent) ? customer.emailMarketingConsent : undefined;
      const emailMarketingConsent = consentObj && typeof consentObj.marketingState === 'string' && consentObj.marketingState.trim()
        ? consentObj.marketingState.trim().toLowerCase()
        : null;
      return {
        customer_id: verifiedCustomerId,
        email: typeof customer.email === 'string' && customer.email.trim() ? customer.email.trim() : null,
        first_name: typeof customer.firstName === 'string' && customer.firstName.trim() ? customer.firstName.trim() : null,
        last_name: typeof customer.lastName === 'string' && customer.lastName.trim() ? customer.lastName.trim() : null,
        state: String(customer.state ?? 'ENABLED').trim().toLowerCase() || 'enabled',
        tags: normalizeTagsArray(customer.tags),
        orders_count: Number.isFinite(ordersCount) ? Math.max(0, Math.trunc(ordersCount)) : 0,
        total_spent: totalSpent,
        currency,
        email_marketing_consent: emailMarketingConsent,
      };
    },

    async shopify_add_customer_tags(args, ctx) {
      const customerId = String(args.customer_id);
      const tags = stringList(args.tags);
      const data = await runGraphql(
        `mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Customer', customerId), tags },
        ctx,
        'shopify_add_customer_tags',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'tagsAdd', 'shopify_add_customer_tags');
      checkUserErrors(payload.userErrors, 'shopify_add_customer_tags');
      requireMutationEntity(payload, 'node', 'shopify_add_customer_tags');
      return { customer_id: stripGid(customerId), tags, applied: true };
    },

    async shopify_remove_customer_tags(args, ctx) {
      const customerId = String(args.customer_id);
      const tags = stringList(args.tags);
      const data = await runGraphql(
        `mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Customer', customerId), tags },
        ctx,
        'shopify_remove_customer_tags',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'tagsRemove', 'shopify_remove_customer_tags');
      checkUserErrors(payload.userErrors, 'shopify_remove_customer_tags');
      requireMutationEntity(payload, 'node', 'shopify_remove_customer_tags');
      return { customer_id: stripGid(customerId), tags, removed: true };
    },

    async shopify_get_product(args, ctx) {
      const gid = toShopifyGid('Product', String(args.product_id));
      const data = await runGraphql(
        `query GetProduct($id: ID!) {
          product(id: $id) { id title handle status tags }
        }`,
        { id: gid },
        ctx,
        'shopify_get_product',
        'read',
      );
      const product = data.product;
      if (!isObject(product)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify product not found', { provider: 'shopify', status: 404 });
      }
      const verifiedProductId = assertMatchingShopifyResourceId(
        String(args.product_id),
        product.id,
        'Product',
        'shopify_get_product',
      );
      const tags = normalizeTagsCsv(product.tags);
      return {
        product_id: verifiedProductId,
        title: String(product.title ?? ''),
        ...(typeof product.handle === 'string' && product.handle ? { handle: product.handle } : {}),
        status: String(product.status ?? 'ACTIVE').toLowerCase(),
        ...(tags ? { tags } : {}),
      };
    },

    async shopify_add_product_tags(args, ctx) {
      const productId = String(args.product_id);
      const tags = stringList(args.tags);
      const data = await runGraphql(
        `mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Product', productId), tags },
        ctx,
        'shopify_add_product_tags',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'tagsAdd', 'shopify_add_product_tags');
      checkUserErrors(payload.userErrors, 'shopify_add_product_tags');
      requireMutationEntity(payload, 'node', 'shopify_add_product_tags');
      return { product_id: stripGid(productId), tags, applied: true };
    },

    async shopify_remove_product_tags(args, ctx) {
      const productId = String(args.product_id);
      const tags = stringList(args.tags);
      const data = await runGraphql(
        `mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Product', productId), tags },
        ctx,
        'shopify_remove_product_tags',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'tagsRemove', 'shopify_remove_product_tags');
      checkUserErrors(payload.userErrors, 'shopify_remove_product_tags');
      requireMutationEntity(payload, 'node', 'shopify_remove_product_tags');
      return { product_id: stripGid(productId), tags, removed: true };
    },

    async shopify_set_metafield(args, ctx) {
      const ownerId = resolveMetafieldOwnerId(String(args.owner_id), args.owner_type);
      const namespace = String(args.namespace);
      const key = String(args.key);
      const type = String(args.type);
      const value = String(args.value);
      const data = await runGraphql(
        `mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { id namespace key }
            userErrors { field message code }
          }
        }`,
        { metafields: [{ ownerId, namespace, key, type, value }] },
        ctx,
        'shopify_set_metafield',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'metafieldsSet', 'shopify_set_metafield');
      checkUserErrors(payload.userErrors, 'shopify_set_metafield');
      const metafields = Array.isArray(payload.metafields) ? payload.metafields : [];
      const first = metafields.find(isObject);
      if (!first) {
        throw new CommerceMcpError(
          'SHOPIFY_MUTATION_EMPTY_PAYLOAD',
          'shopify shopify_set_metafield: metafieldsSet returned no metafields',
          { provider: 'shopify' },
        );
      }
      return {
        ...(typeof first.id === 'string' && first.id.trim() ? { metafield_id: stripGid(first.id) } : {}),
        owner_id: ownerId,
        namespace,
        key,
        updated: true,
      };
    },

    async shopify_graphql_request(args, ctx) {
      const query = String(args.query);
      const variables = isObject(args.variables) ? args.variables : {};
      const data = await runGraphql(query, variables, ctx, 'shopify_graphql_request', 'mutation');
      const userErrors = collectShopifyUserErrors(data);
      if (userErrors.length > 0) {
        throw new CommerceMcpError(
          'SHOPIFY_USER_ERRORS',
          `shopify shopify_graphql_request userErrors: ${userErrors.join('; ')}`,
          { provider: 'shopify' },
        );
      }
      return { data, ok: true };
    },

    async shopify_get_order_data(args, ctx) {
      const first = parseBoundedIntArg(args.max_items, 'max_items', 50, 1, 250);
      const after = typeof args.after === 'string' && args.after.length > 0
        ? assertOpaqueCursorInputLength('shopify', 'after', args.after)
        : undefined;
      const queryFilter = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const sortKey = typeof args.sort_by === 'string' && args.sort_by.trim() ? args.sort_by.trim().toUpperCase() : undefined;
      const reverse = typeof args.reverse === 'boolean' ? args.reverse : undefined;

      const data = await runGraphql(
        `query GetOrderData($first: Int!, $after: String, $query: String, $sortKey: OrderSortKeys, $reverse: Boolean) {
          orders(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
            edges {
              node {
                id name email tags createdAt displayFulfillmentStatus displayFinancialStatus
                currentTotalPriceSet { shopMoney { amount currencyCode } }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          first,
          ...(after !== undefined ? { after } : {}),
          ...(queryFilter !== undefined ? { query: queryFilter } : {}),
          ...(sortKey !== undefined ? { sortKey } : {}),
          ...(reverse !== undefined ? { reverse } : {}),
        },
        ctx,
        'shopify_get_order_data',
        'read',
      );
      const conn = isObject(data.orders) ? data.orders : {};
      const nodes = extractConnectionNodes(conn);
      const orders = nodes
        .filter(node => typeof node.id === 'string' && node.id.trim().length > 0)
        .map(node => {
          const shopMoney = isObject(node.currentTotalPriceSet) && isObject(node.currentTotalPriceSet.shopMoney)
            ? node.currentTotalPriceSet.shopMoney
            : {};
          const currency = String(shopMoney.currencyCode ?? 'USD').trim().toUpperCase() || 'USD';
          const totalCents = moneyAmountToCents(shopMoney.amount);
          return {
            order_id: stripGid(String(node.id).trim()),
            order_number: String(node.name ?? stripGid(String(node.id).trim())),
            total_cents: totalCents,
            total_price: formatExactMoney(shopMoney.amount, currency),
            currency,
            fulfillment_status: normalizeFulfillmentStatus(node.displayFulfillmentStatus),
            financial_status: String(node.displayFinancialStatus ?? 'PENDING').trim().toLowerCase() || 'pending',
            tags: normalizeTagsArray(node.tags),
            email: typeof node.email === 'string' && node.email.trim() ? node.email.trim() : null,
            created_at: typeof node.createdAt === 'string' && node.createdAt.trim() ? node.createdAt.trim() : null,
          };
        });
      const pageInfo = isObject(conn.pageInfo) ? conn.pageInfo : {};
      const hasNextPage = pageInfo.hasNextPage === true;
      const rawEndCursor = typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.length > 0
        ? pageInfo.endCursor
        : undefined;
      const endCursor = assertOpaqueCursorLength('shopify', 'end_cursor', rawEndCursor) ?? null;
      return {
        orders,
        count: orders.length,
        has_next_page: hasNextPage,
        end_cursor: endCursor,
      };
    },

    async shopify_capture_payment(args, ctx) {
      const orderGid = toShopifyGid('Order', String(args.order_id));
      let parentTransactionId = typeof args.parent_transaction_id === 'string' && args.parent_transaction_id.trim()
        ? toShopifyGid('OrderTransaction', args.parent_transaction_id)
        : undefined;
      const rawCurrency = args.currency;
      if (rawCurrency !== undefined && rawCurrency !== null && (typeof rawCurrency !== 'string' || !rawCurrency.trim())) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          'shopify currency must be a recognized ISO-4217 3-letter currency code',
          { provider: 'shopify' },
        );
      }
      const explicitCurrency = typeof rawCurrency === 'string' ? rawCurrency.trim().toUpperCase() : undefined;
      if (explicitCurrency !== undefined) {
        getIsoCurrencyDecimals(explicitCurrency);
      }
      const hasExplicitAmount = args.amount !== undefined && args.amount !== null;
      if (hasExplicitAmount) {
        // Fail fast on invalid amounts before querying upstream
        parsePositiveAmountString(args.amount, 'amount', explicitCurrency);
      }

      const txData = await runGraphql(
        `query GetOrderTransactions($id: ID!) {
          order(id: $id) {
            id
            currencyCode
            presentmentCurrencyCode
            totalCapturableSet {
              presentmentMoney { amount currencyCode }
              shopMoney { amount currencyCode }
            }
            totalOutstandingSet {
              presentmentMoney { amount currencyCode }
              shopMoney { amount currencyCode }
            }
            transactionsCount { count precision }
            transactions(first: 250) {
              id kind status
              amountSet {
                presentmentMoney { amount currencyCode }
                shopMoney { amount currencyCode }
              }
              totalUnsettledSet {
                presentmentMoney { amount currencyCode }
                shopMoney { amount currencyCode }
              }
            }
          }
        }`,
        { id: orderGid },
        ctx,
        'shopify_capture_payment_lookup',
        'read',
      );
      const order = txData.order;
      if (!isObject(order)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify order not found', { provider: 'shopify', status: 404 });
      }
      assertMatchingShopifyResourceId(
        String(args.order_id),
        order.id,
        'Order',
        'shopify_capture_payment',
      );
      const rawTxs = Array.isArray(order.transactions)
        ? order.transactions.filter(isObject)
        : extractConnectionNodes(order.transactions);

      if (isTransactionHistoryIncomplete(order, rawTxs)) {
        throw new CommerceMcpError(
          'CAPTURE_INCOMPLETE_HISTORY',
          'shopify shopify_capture_payment: order transaction history may be incomplete or truncated; refusing capture',
          { provider: 'shopify' },
        );
      }

      if (rawTxs.some(isPendingCapture)) {
        throw new CommerceMcpError(
          'CAPTURE_PENDING_EXISTS',
          'shopify shopify_capture_payment: order already has a pending capture transaction awaiting settlement',
          { provider: 'shopify' },
        );
      }

      const successfulAuths = rawTxs.filter(isSuccessfulAuthorization);
      const priorCapturesOrVoids = rawTxs.filter(isPriorCaptureOrVoid);

      let selectedTx: Record<string, unknown>;
      if (parentTransactionId) {
        const requestedNumeric = stripGid(parentTransactionId);
        const matched = rawTxs.find(tx => {
          if (typeof tx.id !== 'string' || !tx.id.trim()) return false;
          const txId = tx.id.trim();
          return (
            toShopifyGid('OrderTransaction', txId) === parentTransactionId ||
            stripGid(txId) === requestedNumeric
          );
        });
        if (!matched || !isSuccessfulAuthorization(matched)) {
          throw new CommerceMcpError(
            'SHOPIFY_AUTHORIZATION_NOT_FOUND',
            `shopify shopify_capture_payment: successful authorization transaction "${requestedNumeric}" not found for order`,
            { provider: 'shopify' },
          );
        }
        selectedTx = matched;
        parentTransactionId = toShopifyGid('OrderTransaction', String(matched.id).trim());
      } else {
        if (successfulAuths.length === 0) {
          throw new CommerceMcpError(
            'SHOPIFY_AUTHORIZATION_NOT_FOUND',
            'shopify shopify_capture_payment: no successful authorization transaction found for order',
            { provider: 'shopify' },
          );
        }
        if (successfulAuths.length > 1) {
          throw new CommerceMcpError(
            'SHOPIFY_AMBIGUOUS_AUTHORIZATION',
            'Multiple successful authorizations exist; specify parent_transaction_id explicitly',
            { provider: 'shopify' },
          );
        }
        selectedTx = successfulAuths[0]!;
        parentTransactionId = toShopifyGid('OrderTransaction', String(selectedTx.id).trim());
      }

      const authTxMoney = selectMoneyFromBag(selectedTx.totalUnsettledSet) ?? selectMoneyFromBag(selectedTx.amountSet);
      const orderCapturableMoney =
        selectPresentmentMoneyFromBag(order.totalCapturableSet) ??
        selectMoneyFromBag(order.totalCapturableSet);
      const txPresentmentCurrency =
        selectPresentmentMoneyFromBag(selectedTx.totalUnsettledSet)?.currencyCode ??
        selectPresentmentMoneyFromBag(selectedTx.amountSet)?.currencyCode;
      const orderPresentmentCurrency =
        (typeof order.presentmentCurrencyCode === 'string' && order.presentmentCurrencyCode.trim()
          ? order.presentmentCurrencyCode.trim().toUpperCase()
          : undefined) ??
        orderCapturableMoney?.currencyCode;
      const knownCurrency =
        txPresentmentCurrency ??
        orderPresentmentCurrency ??
        authTxMoney?.currencyCode ??
        (typeof order.currencyCode === 'string' && order.currencyCode.trim()
          ? order.currencyCode.trim().toUpperCase()
          : undefined);

      if (explicitCurrency && knownCurrency && explicitCurrency !== knownCurrency) {
        throw new CommerceMcpError(
          'CAPTURE_CURRENCY_MISMATCH',
          `shopify shopify_capture_payment: requested currency "${explicitCurrency}" conflicts with authorization currency "${knownCurrency}"`,
          { provider: 'shopify' },
        );
      }

      const captureCurrency = explicitCurrency ?? knownCurrency;
      const authUnsettledMoney = selectMoneyMatchingCurrency(selectedTx.totalUnsettledSet, captureCurrency);
      const canFallbackToOriginalAuthAmount =
        selectedTx.totalUnsettledSet === undefined &&
        priorCapturesOrVoids.length === 0 &&
        successfulAuths.length === 1;
      const authRemainingMoney =
        authUnsettledMoney ??
        (canFallbackToOriginalAuthAmount
          ? selectMoneyMatchingCurrency(selectedTx.amountSet, captureCurrency)
          : undefined);
      const orderCapturableMatchingMoney =
        selectMoneyMatchingCurrency(order.totalCapturableSet, captureCurrency) ??
        orderCapturableMoney;

      if (
        order.totalCapturableSet === null ||
        order.totalCapturableSet === undefined ||
        orderCapturableMatchingMoney === undefined ||
        orderCapturableMatchingMoney.amount === undefined ||
        orderCapturableMatchingMoney.amount === null
      ) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          'shopify shopify_capture_payment: order totalCapturableSet is null or missing; refusing capture',
          { provider: 'shopify' },
        );
      }

      if (
        orderCapturableMatchingMoney.currencyCode &&
        captureCurrency &&
        orderCapturableMatchingMoney.currencyCode !== captureCurrency
      ) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          `shopify shopify_capture_payment: order capturable currency "${orderCapturableMatchingMoney.currencyCode}" does not match capture currency "${captureCurrency}"`,
          { provider: 'shopify' },
        );
      }

      if ((compareDecimalAmounts(orderCapturableMatchingMoney.amount, '0') ?? 0) <= 0) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          'shopify shopify_capture_payment: order has no remaining capturable balance',
          { provider: 'shopify' },
        );
      }

      const orderOutstandingMatchingMoney = selectMoneyMatchingCurrency(
        order.totalOutstandingSet,
        captureCurrency,
        { requireCurrencyCode: Boolean(captureCurrency) },
      );
      if (
        order.totalOutstandingSet === null ||
        order.totalOutstandingSet === undefined ||
        orderOutstandingMatchingMoney === undefined ||
        orderOutstandingMatchingMoney.amount === undefined ||
        orderOutstandingMatchingMoney.amount === null
      ) {
        const fallbackOutstanding =
          selectPresentmentMoneyFromBag(order.totalOutstandingSet) ??
          selectMoneyFromBag(order.totalOutstandingSet);
        const detail =
          fallbackOutstanding?.currencyCode &&
          captureCurrency &&
          fallbackOutstanding.currencyCode !== captureCurrency
            ? `order outstanding currency "${fallbackOutstanding.currencyCode}" does not match capture currency "${captureCurrency}"`
            : 'order totalOutstandingSet is null, missing, or currency-incompatible; refusing capture';
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          `shopify shopify_capture_payment: ${detail}`,
          { provider: 'shopify' },
        );
      }

      if (
        orderOutstandingMatchingMoney.currencyCode &&
        captureCurrency &&
        orderOutstandingMatchingMoney.currencyCode !== captureCurrency
      ) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          `shopify shopify_capture_payment: order outstanding currency "${orderOutstandingMatchingMoney.currencyCode}" does not match capture currency "${captureCurrency}"`,
          { provider: 'shopify' },
        );
      }

      const outstandingVsZero = compareDecimalAmounts(orderOutstandingMatchingMoney.amount, '0');
      if (outstandingVsZero === undefined || outstandingVsZero <= 0) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          'shopify shopify_capture_payment: order has no remaining outstanding balance',
          { provider: 'shopify' },
        );
      }

      if (!authRemainingMoney || authRemainingMoney.amount === undefined || authRemainingMoney.amount === null) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          'shopify shopify_capture_payment: cannot verify remaining unsettled balance for selected parent authorization',
          { provider: 'shopify' },
        );
      }

      if ((compareDecimalAmounts(authRemainingMoney.amount, '0') ?? 0) <= 0) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          'shopify shopify_capture_payment: selected parent authorization has no remaining unsettled balance to capture',
          { provider: 'shopify' },
        );
      }

      let captureAmount: string;
      if (hasExplicitAmount) {
        captureAmount = parsePositiveAmountString(args.amount, 'amount', captureCurrency ?? 'USD');
      } else {
        captureAmount = parsePositiveAmountString(authRemainingMoney.amount, 'amount', captureCurrency ?? 'USD', {
          allowTrailingZeroTrim: true,
        });
      }

      if (
        (!authRemainingMoney.currencyCode || !captureCurrency || authRemainingMoney.currencyCode === captureCurrency) &&
        (compareDecimalAmounts(captureAmount, authRemainingMoney.amount) ?? 0) > 0
      ) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          `shopify shopify_capture_payment: requested capture amount ${captureAmount} ${captureCurrency ?? ''} exceeds selected parent authorization remaining balance ${authRemainingMoney.amount} ${authRemainingMoney.currencyCode ?? ''}`.trim(),
          { provider: 'shopify' },
        );
      }

      if ((compareDecimalAmounts(captureAmount, orderCapturableMatchingMoney.amount) ?? 0) > 0) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          `shopify shopify_capture_payment: requested capture amount ${captureAmount} ${captureCurrency ?? ''} exceeds order capturable balance ${orderCapturableMatchingMoney.amount} ${orderCapturableMatchingMoney.currencyCode ?? ''}`.trim(),
          { provider: 'shopify' },
        );
      }

      const captureVsOutstanding = compareDecimalAmounts(captureAmount, orderOutstandingMatchingMoney.amount);
      if (captureVsOutstanding === undefined || captureVsOutstanding > 0) {
        throw new CommerceMcpError(
          'CAPTURE_EXCEEDS_CAPTURABLE',
          `shopify shopify_capture_payment: requested capture amount ${captureAmount} ${captureCurrency ?? ''} exceeds order outstanding balance ${orderOutstandingMatchingMoney.amount} ${orderOutstandingMatchingMoney.currencyCode ?? ''}`.trim(),
          { provider: 'shopify' },
        );
      }

      const captureData = await runGraphql(
        `mutation OrderCapture($input: OrderCaptureInput!) {
          orderCapture(input: $input) {
            transaction {
              id status errorCode
              amountSet {
                presentmentMoney { amount currencyCode }
                shopMoney { amount currencyCode }
              }
            }
            userErrors { field message }
          }
        }`,
        {
          input: {
            id: orderGid,
            parentTransactionId,
            amount: captureAmount,
            ...(captureCurrency ? { currency: captureCurrency } : {}),
          },
        },
        ctx,
        'shopify_capture_payment',
        'mutation',
      );
      const payload = requireMutationPayload(captureData, 'orderCapture', 'shopify_capture_payment');
      checkUserErrors(payload.userErrors, 'shopify_capture_payment');
      const tx = payload.transaction;
      if (!isObject(tx) || typeof tx.id !== 'string' || !tx.id.trim()) {
        throw new CommerceMcpError(
          'SHOPIFY_PAYMENT_FAILED',
          'shopify shopify_capture_payment: orderCapture returned no transaction',
          { provider: 'shopify' },
        );
      }
      const rawStatus = typeof tx.status === 'string' ? tx.status.trim().toUpperCase() : '';
      const errorCodeSuffix = typeof tx.errorCode === 'string' && tx.errorCode.trim()
        ? ` (${tx.errorCode.trim()})`
        : '';
      if (rawStatus === 'FAILURE' || rawStatus === 'ERROR' || !rawStatus) {
        throw new CommerceMcpError(
          'SHOPIFY_PAYMENT_FAILED',
          `shopify shopify_capture_payment: transaction status was ${rawStatus || 'MISSING'}${errorCodeSuffix}`,
          { provider: 'shopify' },
        );
      }
      if (rawStatus !== 'SUCCESS' && rawStatus !== 'PENDING' && rawStatus !== 'AWAITING_RESPONSE') {
        throw new CommerceMcpError(
          'SHOPIFY_PAYMENT_FAILED',
          `shopify shopify_capture_payment: unexpected transaction status ${rawStatus}${errorCodeSuffix}`,
          { provider: 'shopify' },
        );
      }
      const txMoney = selectMoneyFromBag(tx.amountSet);
      const recordedCurrency = String(txMoney?.currencyCode ?? captureCurrency ?? 'USD').trim().toUpperCase() || 'USD';
      const recordedAmountRaw = txMoney?.amount;
      const formattedRecordedAmount = (() => {
        try {
          return formatExactMoney(recordedAmountRaw ?? captureAmount, recordedCurrency);
        } catch {
          return normalizeDecimalToExactString(recordedAmountRaw ?? captureAmount, true) ?? String(recordedAmountRaw ?? captureAmount);
        }
      })();
      const isPending = rawStatus === 'PENDING' || rawStatus === 'AWAITING_RESPONSE';
      if (!isPending) {
        const amountMatched =
          recordedAmountRaw !== undefined &&
          recordedAmountRaw !== null &&
          compareDecimalAmounts(recordedAmountRaw, captureAmount) === 0;
        const currencyMatched =
          !captureCurrency ||
          (txMoney?.currencyCode !== undefined && recordedCurrency === captureCurrency);
        if (!amountMatched || !currencyMatched) {
          return {
            order_id: stripGid(orderGid),
            transaction_id: stripGid(tx.id.trim()),
            status: 'reconciliation_required',
            captured: false,
            pending: false,
            amount: formattedRecordedAmount,
            currency: recordedCurrency,
          };
        }
      }
      return {
        order_id: stripGid(orderGid),
        transaction_id: stripGid(tx.id.trim()),
        status: isPending ? 'pending' : 'success',
        captured: !isPending,
        pending: isPending,
        amount: formattedRecordedAmount,
        currency: recordedCurrency,
      };
    },

    async shopify_add_order_line_item(args, ctx) {
      const orderGid = toShopifyGid('Order', String(args.order_id));
      const variantGid = toShopifyGid('ProductVariant', String(args.variant_id));
      const quantity = parseBoundedIntArg(args.quantity, 'quantity', 1, 1, 10_000);
      const allowDuplicates = typeof args.allow_duplicates === 'boolean' ? args.allow_duplicates : undefined;
      const notifyCustomer = args.notify_customer === true;
      const staffNote = typeof args.staff_note === 'string' && args.staff_note.trim() ? args.staff_note.trim() : undefined;

      const beginData = await runGraphql(
        `mutation OrderEditBegin($id: ID!) {
          orderEditBegin(id: $id) {
            calculatedOrder { id }
            userErrors { field message }
          }
        }`,
        { id: orderGid },
        ctx,
        'shopify_add_order_line_item_begin',
        'mutation',
      );
      const beginPayload = requireMutationPayload(beginData, 'orderEditBegin', 'shopify_add_order_line_item');
      checkUserErrors(beginPayload.userErrors, 'shopify_add_order_line_item');
      const calcOrder = requireMutationEntity(beginPayload, 'calculatedOrder', 'shopify_add_order_line_item');
      const calculatedOrderId = String(calcOrder.id).trim();

      const addData = await runGraphql(
        `mutation OrderEditAddVariant($id: ID!, $variantId: ID!, $quantity: Int!, $allowDuplicates: Boolean) {
          orderEditAddVariant(id: $id, variantId: $variantId, quantity: $quantity, allowDuplicates: $allowDuplicates) {
            calculatedLineItem { id quantity }
            calculatedOrder { id }
            userErrors { field message }
          }
        }`,
        {
          id: calculatedOrderId,
          variantId: variantGid,
          quantity,
          ...(allowDuplicates !== undefined ? { allowDuplicates } : {}),
        },
        ctx,
        'shopify_add_order_line_item_add_variant',
        'mutation',
      );
      const addPayload = requireMutationPayload(addData, 'orderEditAddVariant', 'shopify_add_order_line_item');
      checkUserErrors(addPayload.userErrors, 'shopify_add_order_line_item');
      requireMutationEntity(addPayload, 'calculatedOrder', 'shopify_add_order_line_item');

      const commitData = await runGraphql(
        `mutation OrderEditCommit($id: ID!, $notifyCustomer: Boolean, $staffNote: String) {
          orderEditCommit(id: $id, notifyCustomer: $notifyCustomer, staffNote: $staffNote) {
            order { id }
            userErrors { field message }
          }
        }`,
        {
          id: calculatedOrderId,
          notifyCustomer,
          ...(staffNote !== undefined ? { staffNote } : {}),
        },
        ctx,
        'shopify_add_order_line_item_commit',
        'mutation',
      );
      const commitPayload = requireMutationPayload(commitData, 'orderEditCommit', 'shopify_add_order_line_item');
      checkUserErrors(commitPayload.userErrors, 'shopify_add_order_line_item');
      const committedOrder = requireMutationEntity(commitPayload, 'order', 'shopify_add_order_line_item');

      return {
        order_id: stripGid(String(committedOrder.id).trim()),
        calculated_order_id: stripGid(calculatedOrderId),
        variant_id: stripGid(variantGid),
        quantity,
        committed: true,
      };
    },

    async shopify_archive_order(args, ctx) {
      const orderGid = toShopifyGid('Order', String(args.order_id));
      const data = await runGraphql(
        `mutation OrderClose($input: OrderCloseInput!) {
          orderClose(input: $input) {
            order { id closed closedAt }
            userErrors { field message }
          }
        }`,
        { input: { id: orderGid } },
        ctx,
        'shopify_archive_order',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'orderClose', 'shopify_archive_order');
      checkUserErrors(payload.userErrors, 'shopify_archive_order');
      const order = requireMutationEntity(payload, 'order', 'shopify_archive_order');
      return {
        order_id: stripGid(String(order.id).trim()),
        archived: true,
        closed_at: typeof order.closedAt === 'string' && order.closedAt.trim() ? order.closedAt.trim() : null,
      };
    },

    async shopify_get_product_data(args, ctx) {
      const first = parseBoundedIntArg(args.max_items, 'max_items', 50, 1, 250);
      const after = typeof args.after === 'string' && args.after.length > 0
        ? assertOpaqueCursorInputLength('shopify', 'after', args.after)
        : undefined;
      const queryFilter = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const sortKey = typeof args.sort_by === 'string' && args.sort_by.trim() ? args.sort_by.trim().toUpperCase() : undefined;
      const reverse = typeof args.reverse === 'boolean' ? args.reverse : undefined;

      const data = await runGraphql(
        `query GetProductData($first: Int!, $after: String, $query: String, $sortKey: ProductSortKeys, $reverse: Boolean) {
          products(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
            edges {
              node {
                id title handle status totalInventory tags vendor productType
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          first,
          ...(after !== undefined ? { after } : {}),
          ...(queryFilter !== undefined ? { query: queryFilter } : {}),
          ...(sortKey !== undefined ? { sortKey } : {}),
          ...(reverse !== undefined ? { reverse } : {}),
        },
        ctx,
        'shopify_get_product_data',
        'read',
      );
      const conn = isObject(data.products) ? data.products : {};
      const nodes = extractConnectionNodes(conn);
      const products = nodes
        .filter(node => typeof node.id === 'string' && node.id.trim().length > 0)
        .map(node => ({
          product_id: stripGid(String(node.id).trim()),
          title: String(node.title ?? ''),
          ...(typeof node.handle === 'string' && node.handle.trim() ? { handle: node.handle.trim() } : {}),
          status: String(node.status ?? 'ACTIVE').trim().toLowerCase() || 'active',
          total_inventory: typeof node.totalInventory === 'number' && Number.isFinite(node.totalInventory)
            ? Math.trunc(node.totalInventory)
            : 0,
          tags: normalizeTagsArray(node.tags),
          vendor: typeof node.vendor === 'string' && node.vendor.trim() ? node.vendor.trim() : null,
          product_type: typeof node.productType === 'string' && node.productType.trim() ? node.productType.trim() : null,
        }));
      const pageInfo = isObject(conn.pageInfo) ? conn.pageInfo : {};
      const hasNextPage = pageInfo.hasNextPage === true;
      const rawEndCursor = typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.length > 0
        ? pageInfo.endCursor
        : undefined;
      const endCursor = assertOpaqueCursorLength('shopify', 'end_cursor', rawEndCursor) ?? null;
      return {
        products,
        count: products.length,
        has_next_page: hasNextPage,
        end_cursor: endCursor,
      };
    },

    async shopify_get_inventory_data(args, ctx) {
      const INVENTORY_LEVELS_PAGE_SIZE = 100;
      const MAX_INVENTORY_LEVEL_PAGES = 20;
      const first = parseBoundedIntArg(args.max_items, 'max_items', 50, 1, 250);
      const after = typeof args.after === 'string' && args.after.length > 0
        ? assertOpaqueCursorInputLength('shopify', 'after', args.after)
        : undefined;
      const queryFilter = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const reverse = typeof args.reverse === 'boolean' ? args.reverse : undefined;

      const mapInventoryLevels = (rawConnection: unknown) =>
        extractConnectionNodes(rawConnection)
          .map(level => {
            const loc = isObject(level.location) ? level.location : {};
            const rawLocId = typeof loc.id === 'string' && loc.id.trim()
              ? loc.id.trim()
              : typeof level.id === 'string' && level.id.trim()
                ? level.id.trim()
                : '';
            if (!rawLocId) return null;
            return {
              location_id: stripGid(rawLocId),
              location_name: typeof loc.name === 'string' && loc.name.trim() ? loc.name.trim() : null,
              available: extractAvailableQuantity(level),
            };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      const data = await runGraphql(
        `query GetInventoryData($first: Int!, $after: String, $query: String, $reverse: Boolean) {
          inventoryItems(first: $first, after: $after, query: $query, reverse: $reverse) {
            edges {
              node {
                id sku tracked
                inventoryLevels(first: ${INVENTORY_LEVELS_PAGE_SIZE}) {
                  edges {
                    node {
                      id
                      location { id name }
                      quantities(names: ["available"]) { name quantity }
                    }
                  }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          first,
          ...(after !== undefined ? { after } : {}),
          ...(queryFilter !== undefined ? { query: queryFilter } : {}),
          ...(reverse !== undefined ? { reverse } : {}),
        },
        ctx,
        'shopify_get_inventory_data',
        'read',
      );
      const conn = isObject(data.inventoryItems) ? data.inventoryItems : {};
      const nodes = extractConnectionNodes(conn).filter(
        node => typeof node.id === 'string' && node.id.trim().length > 0,
      );

      let allLocationsComplete = true;
      const inventoryItems = [];
      for (const node of nodes) {
        const itemGid = String(node.id).trim();
        const inventoryLevels = mapInventoryLevels(node.inventoryLevels);
        const initialLevelPageInfo =
          isObject(node.inventoryLevels) && isObject(node.inventoryLevels.pageInfo)
            ? node.inventoryLevels.pageInfo
            : {};
        let itemHasNextPage = initialLevelPageInfo.hasNextPage === true;
        const rawInitialLevelCursor =
          typeof initialLevelPageInfo.endCursor === 'string' && initialLevelPageInfo.endCursor.length > 0
            ? initialLevelPageInfo.endCursor
            : undefined;
        let levelCursor = assertOpaqueCursorLength(
          'shopify',
          'inventory_levels.endCursor',
          rawInitialLevelCursor,
        );
        let pagesFetched = 1;
        let itemLocationsComplete = true;

        while (itemHasNextPage) {
          if (pagesFetched >= MAX_INVENTORY_LEVEL_PAGES || !levelCursor) {
            itemLocationsComplete = false;
            break;
          }
          const pageData = await runGraphql(
            `query GetInventoryItemLevels($id: ID!, $after: String) {
              inventoryItem(id: $id) {
                id
                inventoryLevels(first: ${INVENTORY_LEVELS_PAGE_SIZE}, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    id
                    location { id name }
                    quantities(names: ["available"]) { name quantity }
                  }
                }
              }
            }`,
            { id: itemGid, after: levelCursor },
            ctx,
            'shopify_get_inventory_data_levels',
            'read',
          );
          pagesFetched += 1;
          const nextItem = isObject(pageData.inventoryItem) ? pageData.inventoryItem : undefined;
          if (!nextItem || !isObject(nextItem.inventoryLevels)) {
            itemLocationsComplete = false;
            break;
          }
          inventoryLevels.push(...mapInventoryLevels(nextItem.inventoryLevels));
          const nextPageInfo = isObject(nextItem.inventoryLevels.pageInfo) ? nextItem.inventoryLevels.pageInfo : {};
          itemHasNextPage = nextPageInfo.hasNextPage === true;
          const rawNextCursor =
            typeof nextPageInfo.endCursor === 'string' && nextPageInfo.endCursor.length > 0
              ? nextPageInfo.endCursor
              : undefined;
          const nextCursor = assertOpaqueCursorLength(
            'shopify',
            'inventory_levels.endCursor',
            rawNextCursor,
          );
          if (itemHasNextPage && (!nextCursor || nextCursor === levelCursor)) {
            itemLocationsComplete = false;
            break;
          }
          levelCursor = nextCursor;
        }

        if (!itemLocationsComplete) {
          allLocationsComplete = false;
        }

        const totalAvailable = inventoryLevels.reduce((sum, entry) => sum + entry.available, 0);
        inventoryItems.push({
          inventory_item_id: stripGid(itemGid),
          sku: typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : null,
          tracked: node.tracked === true,
          total_available: totalAvailable,
          inventory_levels: inventoryLevels,
        });
      }
      const pageInfo = isObject(conn.pageInfo) ? conn.pageInfo : {};
      const hasNextPage = pageInfo.hasNextPage === true;
      const rawEndCursor = typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.length > 0
        ? pageInfo.endCursor
        : undefined;
      const endCursor = assertOpaqueCursorLength('shopify', 'end_cursor', rawEndCursor) ?? null;
      return {
        inventory_items: inventoryItems,
        count: inventoryItems.length,
        has_next_page: hasNextPage,
        end_cursor: endCursor,
        locations_complete: allLocationsComplete,
        truncated: !allLocationsComplete,
      };
    },

    async shopify_hide_product(args, ctx) {
      const productGid = toShopifyGid('Product', String(args.product_id));
      const rawPublicationId = typeof args.publication_id === 'string' && args.publication_id.trim()
        ? args.publication_id.trim()
        : undefined;

      if (rawPublicationId) {
        const publicationGid = toShopifyGid('Publication', rawPublicationId);
        const data = await runGraphql(
          `mutation PublishableUnpublish($id: ID!, $input: [PublicationInput!]!) {
            publishableUnpublish(id: $id, input: $input) {
              publishable {
                ... on Product { id status }
              }
              userErrors { field message }
            }
          }`,
          { id: productGid, input: [{ publicationId: publicationGid }] },
          ctx,
          'shopify_hide_product',
          'mutation',
        );
        const payload = requireMutationPayload(data, 'publishableUnpublish', 'shopify_hide_product');
        checkUserErrors(payload.userErrors, 'shopify_hide_product');
        const publishable = requireMutationEntity(payload, 'publishable', 'shopify_hide_product');
        return {
          product_id: stripGid(String(publishable.id).trim()),
          published: false,
          status: typeof publishable.status === 'string' && publishable.status.trim()
            ? publishable.status.trim().toLowerCase()
            : 'unpublished',
        };
      }

      const data = await runGraphql(
        `mutation ProductUpdateStatus($product: ProductUpdateInput!) {
          productUpdate(product: $product) {
            product { id status }
            userErrors { field message }
          }
        }`,
        { product: { id: productGid, status: 'DRAFT' } },
        ctx,
        'shopify_hide_product',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'productUpdate', 'shopify_hide_product');
      checkUserErrors(payload.userErrors, 'shopify_hide_product');
      const product = requireMutationEntity(payload, 'product', 'shopify_hide_product');
      return {
        product_id: stripGid(String(product.id).trim()),
        published: false,
        status: String(product.status ?? 'DRAFT').trim().toLowerCase() || 'draft',
      };
    },

    async shopify_publish_product(args, ctx) {
      const productGid = toShopifyGid('Product', String(args.product_id));
      const rawPublicationId = typeof args.publication_id === 'string' && args.publication_id.trim()
        ? args.publication_id.trim()
        : undefined;

      if (rawPublicationId) {
        const publicationGid = toShopifyGid('Publication', rawPublicationId);
        const data = await runGraphql(
          `mutation PublishablePublish($id: ID!, $input: [PublicationInput!]!) {
            publishablePublish(id: $id, input: $input) {
              publishable {
                ... on Product { id status }
              }
              userErrors { field message }
            }
          }`,
          { id: productGid, input: [{ publicationId: publicationGid }] },
          ctx,
          'shopify_publish_product',
          'mutation',
        );
        const payload = requireMutationPayload(data, 'publishablePublish', 'shopify_publish_product');
        checkUserErrors(payload.userErrors, 'shopify_publish_product');
        const publishable = requireMutationEntity(payload, 'publishable', 'shopify_publish_product');
        return {
          product_id: stripGid(String(publishable.id).trim()),
          published: true,
          status: typeof publishable.status === 'string' && publishable.status.trim()
            ? publishable.status.trim().toLowerCase()
            : 'active',
        };
      }

      const data = await runGraphql(
        `mutation ProductUpdateStatus($product: ProductUpdateInput!) {
          productUpdate(product: $product) {
            product { id status }
            userErrors { field message }
          }
        }`,
        { product: { id: productGid, status: 'ACTIVE' } },
        ctx,
        'shopify_publish_product',
        'mutation',
      );
      const payload = requireMutationPayload(data, 'productUpdate', 'shopify_publish_product');
      checkUserErrors(payload.userErrors, 'shopify_publish_product');
      const product = requireMutationEntity(payload, 'product', 'shopify_publish_product');
      return {
        product_id: stripGid(String(product.id).trim()),
        published: true,
        status: String(product.status ?? 'ACTIVE').trim().toLowerCase() || 'active',
      };
    },
  };

  const deadlineWrapped: Record<string, ToolHandler> = {};
  for (const [toolName, handler] of Object.entries(handlers)) {
    deadlineWrapped[toolName] = (args, ctx) => handler(args, withShopifyToolDeadline(ctx, monotonicNowMs));
  }
  return deadlineWrapped;
}
