import { isObject } from '@archwayai/flows-extensions';
import { assertUpstreamOk, boundedHttpFetch } from '../http-client.js';
import { CommerceMcpError, type ShopifyProviderConfig, type ToolCallContext } from '../types.js';

export type ToolHandler = (args: Record<string, unknown>, ctx: ToolCallContext) => Promise<Record<string, unknown>>;

function toShopifyGid(
  resource: 'Order' | 'Customer' | 'Product' | 'ProductVariant' | 'FulfillmentOrder',
  rawId: string,
): string {
  const trimmed = rawId.trim();
  if (trimmed.startsWith('gid://shopify/')) return trimmed;
  return `gid://shopify/${resource}/${trimmed}`;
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

function moneyAmountToCents(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw * 100);
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) {
    return Math.round(Number(raw.trim()) * 100);
  }
  return 0;
}

function formatDecimalMoney(raw: unknown, fallbackCents: number): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw.toFixed(2);
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) {
    return Number(raw.trim()).toFixed(2);
  }
  return (fallbackCents / 100).toFixed(2);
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

async function shopifyGraphql(
  cfg: ShopifyProviderConfig,
  query: string,
  variables: Record<string, unknown>,
  ctx: ToolCallContext,
  action: string,
): Promise<Record<string, unknown>> {
  const base = cfg.baseUrl ?? `https://${cfg.shopDomain}`;
  const url = `${base}/admin/api/${encodeURIComponent(cfg.apiVersion)}/graphql.json`;
  const response = await boundedHttpFetch(
    'shopify',
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-shopify-access-token': cfg.accessToken,
      },
      body: JSON.stringify({ query, variables }),
    },
    ctx,
  );
  assertUpstreamOk('shopify', response, action);
  if (!isObject(response.json)) {
    throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', `shopify ${action} returned non-JSON body`, {
      provider: 'shopify',
      status: response.status,
    });
  }
  const gqlErrors = response.json.errors;
  if (Array.isArray(gqlErrors) && gqlErrors.length > 0) {
    const first = gqlErrors[0];
    const msg = isObject(first) && typeof first.message === 'string' ? first.message : 'GraphQL error';
    throw new CommerceMcpError('UPSTREAM_GRAPHQL_ERROR', `shopify ${action}: ${msg}`, { provider: 'shopify' });
  }
  return isObject(response.json.data) ? response.json.data : {};
}

export function createShopifyHandlers(cfg: ShopifyProviderConfig): Record<string, ToolHandler> {
  return {
    async shopify_get_order(args, ctx) {
      const gid = toShopifyGid('Order', String(args.order_id));
      const data = await shopifyGraphql(
        cfg,
        `query GetOrder($id: ID!) {
          order(id: $id) {
            id name email note tags displayFulfillmentStatus displayFinancialStatus
            currentTotalPriceSet { shopMoney { amount currencyCode } }
            customer { id }
            fulfillmentOrders(first: 10) { nodes { id status } }
          }
        }`,
        { id: gid },
        ctx,
        'shopify_get_order',
      );
      const order = data.order;
      if (!isObject(order)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify order not found', { provider: 'shopify', status: 404 });
      }
      const shopMoney = isObject(order.currentTotalPriceSet) && isObject(order.currentTotalPriceSet.shopMoney)
        ? order.currentTotalPriceSet.shopMoney
        : {};
      const totalCents = moneyAmountToCents(shopMoney.amount);
      const totalPrice = formatDecimalMoney(shopMoney.amount, totalCents);
      const displayFulfillmentStatus = String(order.displayFulfillmentStatus ?? 'UNFULFILLED').trim().toUpperCase() || 'UNFULFILLED';
      const fulfillmentStatus = normalizeFulfillmentStatus(displayFulfillmentStatus);
      const financialStatus = String(order.displayFinancialStatus ?? 'PENDING').trim().toLowerCase() || 'pending';
      const email = typeof order.email === 'string' && order.email.trim() ? order.email.trim() : null;
      const note = typeof order.note === 'string' && order.note.length > 0 ? order.note : null;
      const customerId = isObject(order.customer) && typeof order.customer.id === 'string' && order.customer.id.trim()
        ? stripGid(order.customer.id.trim())
        : null;
      const rawFoConn = isObject(order.fulfillmentOrders) ? order.fulfillmentOrders : {};
      const rawFoNodes = Array.isArray(rawFoConn.nodes)
        ? rawFoConn.nodes
        : Array.isArray(rawFoConn.edges)
          ? rawFoConn.edges.map(edge => (isObject(edge) ? edge.node : null))
          : [];
      const fulfillmentOrders = rawFoNodes
        .filter((node): node is Record<string, unknown> => isObject(node) && typeof node.id === 'string' && node.id.trim().length > 0)
        .map(node => ({
          id: stripGid(String(node.id).trim()),
          status: String(node.status ?? 'OPEN').trim().toLowerCase() || 'open',
        }));

      return {
        order_id: stripGid(String(order.id ?? args.order_id)),
        order_number: String(order.name ?? args.order_id),
        total_cents: totalCents,
        total_price: totalPrice,
        currency: String(shopMoney.currencyCode ?? 'USD'),
        fulfillment_status: fulfillmentStatus,
        display_fulfillment_status: displayFulfillmentStatus,
        financial_status: financialStatus,
        tags: normalizeTagsArray(order.tags),
        note,
        email,
        ...(email ? { customer_email: email } : {}),
        customer_id: customerId,
        fulfillment_orders: fulfillmentOrders,
      };
    },

    async shopify_list_orders(args, ctx) {
      const first = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 100) : 25;
      const after = typeof args.cursor === 'string' && args.cursor ? args.cursor : undefined;
      const queryFilter = typeof args.status === 'string' && args.status ? `status:${args.status}` : undefined;
      const data = await shopifyGraphql(
        cfg,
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
      const nextCursor = pageInfo.hasNextPage === true && typeof pageInfo.endCursor === 'string' && pageInfo.endCursor
        ? pageInfo.endCursor
        : undefined;
      return { orders, ...(nextCursor ? { next_cursor: nextCursor } : {}) };
    },

    async shopify_add_order_tag(args, ctx) {
      const orderId = String(args.order_id);
      const tag = String(args.tag);
      const data = await shopifyGraphql(
        cfg,
        `mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Order', orderId), tags: [tag] },
        ctx,
        'shopify_add_order_tag',
      );
      const payload = isObject(data.tagsAdd) ? data.tagsAdd : {};
      checkUserErrors(payload.userErrors, 'shopify_add_order_tag');
      return { order_id: stripGid(orderId), tag, applied: true };
    },

    async shopify_remove_order_tags(args, ctx) {
      const orderId = String(args.order_id);
      const tags = stringList(args.tags);
      const data = await shopifyGraphql(
        cfg,
        `mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Order', orderId), tags },
        ctx,
        'shopify_remove_order_tags',
      );
      const payload = isObject(data.tagsRemove) ? data.tagsRemove : {};
      checkUserErrors(payload.userErrors, 'shopify_remove_order_tags');
      return { order_id: stripGid(orderId), tags, removed: true };
    },

    async shopify_update_order_note(args, ctx) {
      const orderId = String(args.order_id);
      const note = String(args.note);
      const data = await shopifyGraphql(
        cfg,
        `mutation OrderUpdate($input: OrderInput!) {
          orderUpdate(input: $input) { order { id note } userErrors { field message } }
        }`,
        { input: { id: toShopifyGid('Order', orderId), note } },
        ctx,
        'shopify_update_order_note',
      );
      const payload = isObject(data.orderUpdate) ? data.orderUpdate : {};
      checkUserErrors(payload.userErrors, 'shopify_update_order_note');
      return { order_id: stripGid(orderId), note, updated: true };
    },

    async shopify_hold_fulfillment_order(args, ctx) {
      const foId = String(args.fulfillment_order_id);
      const reason = String(args.reason).trim().toUpperCase();
      const reasonNotes = typeof args.reason_notes === 'string' ? args.reason_notes : undefined;
      const data = await shopifyGraphql(
        cfg,
        `mutation FulfillmentOrderHold($id: ID!, $fulfillmentHold: FulfillmentOrderHoldInput!) {
          fulfillmentOrderHold(id: $id, fulfillmentHold: $fulfillmentHold) {
            fulfillmentOrder { id status fulfillmentHolds { id } }
            userErrors { field message }
          }
        }`,
        {
          id: toShopifyGid('FulfillmentOrder', foId),
          fulfillmentHold: { reason, ...(reasonNotes ? { reasonNotes } : {}) },
        },
        ctx,
        'shopify_hold_fulfillment_order',
      );
      const payload = isObject(data.fulfillmentOrderHold) ? data.fulfillmentOrderHold : {};
      checkUserErrors(payload.userErrors, 'shopify_hold_fulfillment_order');
      const fo = isObject(payload.fulfillmentOrder) ? payload.fulfillmentOrder : {};
      const holds = Array.isArray(fo.fulfillmentHolds) ? fo.fulfillmentHolds : [];
      const firstHold = holds.find(isObject);
      return {
        fulfillment_order_id: stripGid(String(fo.id ?? foId)),
        ...(firstHold && typeof firstHold.id === 'string' ? { hold_id: stripGid(firstHold.id) } : {}),
        status: String(fo.status ?? 'ON_HOLD').toLowerCase(),
      };
    },

    async shopify_release_fulfillment_order_hold(args, ctx) {
      const foId = String(args.fulfillment_order_id);
      const data = await shopifyGraphql(
        cfg,
        `mutation FulfillmentOrderReleaseHold($id: ID!) {
          fulfillmentOrderReleaseHold(id: $id) {
            fulfillmentOrder { id status }
            userErrors { field message }
          }
        }`,
        { id: toShopifyGid('FulfillmentOrder', foId) },
        ctx,
        'shopify_release_fulfillment_order_hold',
      );
      const payload = isObject(data.fulfillmentOrderReleaseHold) ? data.fulfillmentOrderReleaseHold : {};
      checkUserErrors(payload.userErrors, 'shopify_release_fulfillment_order_hold');
      return { fulfillment_order_id: stripGid(foId), released: true };
    },

    async shopify_cancel_order(args, ctx) {
      const orderId = String(args.order_id);
      const reason = typeof args.reason === 'string' ? args.reason.trim().toUpperCase() : 'OTHER';
      const restock = args.restock === true;
      const notifyCustomer = args.notify_customer === true;
      const data = await shopifyGraphql(
        cfg,
        `mutation OrderCancel($orderId: ID!, $reason: OrderCancelReason!, $restock: Boolean!, $notifyCustomer: Boolean) {
          orderCancel(orderId: $orderId, reason: $reason, restock: $restock, notifyCustomer: $notifyCustomer) {
            job { id done }
            orderCancelUserErrors { field message code }
          }
        }`,
        { orderId: toShopifyGid('Order', orderId), reason, restock, notifyCustomer },
        ctx,
        'shopify_cancel_order',
      );
      const payload = isObject(data.orderCancel) ? data.orderCancel : {};
      checkUserErrors(payload.orderCancelUserErrors, 'shopify_cancel_order');
      const job = isObject(payload.job) ? payload.job : {};
      const jobId = typeof job.id === 'string' && job.id.trim() ? job.id.trim() : null;
      let jobDone = job.done === true;

      if (!jobDone && jobId) {
        const pollDelayMs = cfg.jobPollDelayMs ?? 250;
        for (let attempt = 0; attempt < 3 && !jobDone; attempt += 1) {
          await sleepWithSignal(pollDelayMs, ctx.signal);
          const jobData = await shopifyGraphql(
            cfg,
            `query GetCancelJob($id: ID!) {
              job(id: $id) { id done }
            }`,
            { id: jobId },
            ctx,
            'shopify_cancel_order_job',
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
      const data = await shopifyGraphql(
        cfg,
        `mutation DraftOrderCreate($input: DraftOrderInput!) {
          draftOrderCreate(input: $input) {
            draftOrder { id name invoiceUrl status }
            userErrors { field message }
          }
        }`,
        { input },
        ctx,
        'shopify_create_draft_order',
      );
      const payload = isObject(data.draftOrderCreate) ? data.draftOrderCreate : {};
      checkUserErrors(payload.userErrors, 'shopify_create_draft_order');
      const draft = isObject(payload.draftOrder) ? payload.draftOrder : {};
      return {
        draft_order_id: stripGid(String(draft.id ?? 'draft_new')),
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
      const data = await shopifyGraphql(
        cfg,
        `mutation OrderInvoiceSend($id: ID!, $email: EmailInput) {
          orderInvoiceSend(id: $id, email: $email) {
            order { id }
            userErrors { field message }
          }
        }`,
        { id: toShopifyGid('Order', orderId), ...(Object.keys(email).length > 0 ? { email } : {}) },
        ctx,
        'shopify_send_order_invoice',
      );
      const payload = isObject(data.orderInvoiceSend) ? data.orderInvoiceSend : {};
      checkUserErrors(payload.userErrors, 'shopify_send_order_invoice');
      return { order_id: stripGid(orderId), sent: true };
    },

    async shopify_get_customer(args, ctx) {
      const gid = toShopifyGid('Customer', String(args.customer_id));
      const data = await shopifyGraphql(
        cfg,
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
      );
      const customer = data.customer;
      if (!isObject(customer)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify customer not found', { provider: 'shopify', status: 404 });
      }
      const ordersCount = Number(customer.numberOfOrders ?? 0);
      const amountSpent = isObject(customer.amountSpent) ? customer.amountSpent : {};
      const rawSpentAmount = amountSpent.amount ?? customer.totalSpent ?? '0.00';
      const totalSpent = formatDecimalMoney(rawSpentAmount, moneyAmountToCents(rawSpentAmount));
      const currency = String(amountSpent.currencyCode ?? 'USD').trim() || 'USD';
      const consentObj = isObject(customer.emailMarketingConsent) ? customer.emailMarketingConsent : undefined;
      const emailMarketingConsent = consentObj && typeof consentObj.marketingState === 'string' && consentObj.marketingState.trim()
        ? consentObj.marketingState.trim().toLowerCase()
        : null;
      return {
        customer_id: stripGid(String(customer.id ?? args.customer_id)),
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
      const data = await shopifyGraphql(
        cfg,
        `mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Customer', customerId), tags },
        ctx,
        'shopify_add_customer_tags',
      );
      const payload = isObject(data.tagsAdd) ? data.tagsAdd : {};
      checkUserErrors(payload.userErrors, 'shopify_add_customer_tags');
      return { customer_id: stripGid(customerId), tags, applied: true };
    },

    async shopify_remove_customer_tags(args, ctx) {
      const customerId = String(args.customer_id);
      const tags = stringList(args.tags);
      const data = await shopifyGraphql(
        cfg,
        `mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Customer', customerId), tags },
        ctx,
        'shopify_remove_customer_tags',
      );
      const payload = isObject(data.tagsRemove) ? data.tagsRemove : {};
      checkUserErrors(payload.userErrors, 'shopify_remove_customer_tags');
      return { customer_id: stripGid(customerId), tags, removed: true };
    },

    async shopify_get_product(args, ctx) {
      const gid = toShopifyGid('Product', String(args.product_id));
      const data = await shopifyGraphql(
        cfg,
        `query GetProduct($id: ID!) {
          product(id: $id) { id title handle status tags }
        }`,
        { id: gid },
        ctx,
        'shopify_get_product',
      );
      const product = data.product;
      if (!isObject(product)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'Shopify product not found', { provider: 'shopify', status: 404 });
      }
      const tags = normalizeTagsCsv(product.tags);
      return {
        product_id: stripGid(String(product.id ?? args.product_id)),
        title: String(product.title ?? ''),
        ...(typeof product.handle === 'string' && product.handle ? { handle: product.handle } : {}),
        status: String(product.status ?? 'ACTIVE').toLowerCase(),
        ...(tags ? { tags } : {}),
      };
    },

    async shopify_add_product_tags(args, ctx) {
      const productId = String(args.product_id);
      const tags = stringList(args.tags);
      const data = await shopifyGraphql(
        cfg,
        `mutation TagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Product', productId), tags },
        ctx,
        'shopify_add_product_tags',
      );
      const payload = isObject(data.tagsAdd) ? data.tagsAdd : {};
      checkUserErrors(payload.userErrors, 'shopify_add_product_tags');
      return { product_id: stripGid(productId), tags, applied: true };
    },

    async shopify_remove_product_tags(args, ctx) {
      const productId = String(args.product_id);
      const tags = stringList(args.tags);
      const data = await shopifyGraphql(
        cfg,
        `mutation TagsRemove($id: ID!, $tags: [String!]!) {
          tagsRemove(id: $id, tags: $tags) { node { id } userErrors { field message } }
        }`,
        { id: toShopifyGid('Product', productId), tags },
        ctx,
        'shopify_remove_product_tags',
      );
      const payload = isObject(data.tagsRemove) ? data.tagsRemove : {};
      checkUserErrors(payload.userErrors, 'shopify_remove_product_tags');
      return { product_id: stripGid(productId), tags, removed: true };
    },

    async shopify_set_metafield(args, ctx) {
      const ownerId = resolveMetafieldOwnerId(String(args.owner_id), args.owner_type);
      const namespace = String(args.namespace);
      const key = String(args.key);
      const type = String(args.type);
      const value = String(args.value);
      const data = await shopifyGraphql(
        cfg,
        `mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields { id namespace key }
            userErrors { field message code }
          }
        }`,
        { metafields: [{ ownerId, namespace, key, type, value }] },
        ctx,
        'shopify_set_metafield',
      );
      const payload = isObject(data.metafieldsSet) ? data.metafieldsSet : {};
      checkUserErrors(payload.userErrors, 'shopify_set_metafield');
      const metafields = Array.isArray(payload.metafields) ? payload.metafields : [];
      const first = metafields.find(isObject);
      return {
        ...(first && typeof first.id === 'string' ? { metafield_id: stripGid(first.id) } : {}),
        owner_id: ownerId,
        namespace,
        key,
        updated: true,
      };
    },

    async shopify_graphql_request(args, ctx) {
      const query = String(args.query);
      const variables = isObject(args.variables) ? args.variables : {};
      const data = await shopifyGraphql(cfg, query, variables, ctx, 'shopify_graphql_request');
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
  };
}
