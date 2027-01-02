import type { FlowDefinition } from '@archwayai/flows-config';
import type { JsonSchema } from '../json-schema.js';
import { computeToolDigest, type PinnedConnectToolDescriptor, type ToolAnnotations } from '../mcp-bridge.js';

export type ConnectorCategory =
  | 'commerce'
  | 'payments'
  | 'messaging'
  | 'support'
  | 'marketing'
  | 'engineering'
  | 'crm'
  | 'data'
  | 'operations';

export type ConnectorAuthKind = 'oauth2' | 'api_key' | 'connection_string' | 'signed_webhook';

export interface CuratedConnectorTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly kind: 'query' | 'action';
  readonly sideEffects: 'none' | 'idempotent' | 'non_idempotent';
  readonly defaultRisk: 'low' | 'standard' | 'high';
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly annotations: ToolAnnotations;
  readonly schemaHash: string;
}

export interface CuratedConnectorPackEntry {
  readonly slug: string;
  readonly name: string;
  readonly category: ConnectorCategory;
  readonly authKind: ConnectorAuthKind;
  readonly description: string;
  readonly supportsPolling: boolean;
  readonly tools: readonly CuratedConnectorTool[];
}

export interface ConnectorStarterTemplate {
  readonly slug: string;
  readonly title: string;
  readonly category: ConnectorCategory;
  readonly description: string;
  readonly connectors: readonly string[];
  readonly definition: FlowDefinition;
}

interface RawToolSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly kind: 'query' | 'action';
  readonly sideEffects: 'none' | 'idempotent' | 'non_idempotent';
  readonly defaultRisk: 'low' | 'standard' | 'high';
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
}

export const MAX_OPAQUE_CURSOR_BYTES = 4096;

const str = (maxLength = 256): JsonSchema => ({ type: 'string', minLength: 1, maxLength });
const nullableStr = (maxLength = 256): JsonSchema => ({ type: ['string', 'null'], maxLength });
const int = (minimum = 0): JsonSchema => ({ type: 'integer', minimum });
const bool = (): JsonSchema => ({ type: 'boolean' });
const obj = (properties: Record<string, JsonSchema>, required: readonly string[]): JsonSchema => ({
  type: 'object',
  properties,
  required: [...required],
  additionalProperties: false,
});
const arr = (items: JsonSchema, maxItems = 100): JsonSchema => ({
  type: 'array',
  items,
  maxItems,
});

function buildTool(spec: RawToolSpec): CuratedConnectorTool {
  const annotations: ToolAnnotations = {
    readOnlyHint: spec.sideEffects === 'none',
    destructiveHint: spec.defaultRisk === 'high' && spec.sideEffects !== 'none',
    idempotentHint: spec.sideEffects !== 'non_idempotent',
    openWorldHint: true,
  };
  const schemaHash = computeToolDigest({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    annotations,
  });
  return {
    ...spec,
    annotations,
    schemaHash,
  };
}

function connector(
  slug: string,
  name: string,
  category: ConnectorCategory,
  authKind: ConnectorAuthKind,
  description: string,
  supportsPolling: boolean,
  specs: readonly RawToolSpec[],
): CuratedConnectorPackEntry {
  return {
    slug,
    name,
    category,
    authKind,
    description,
    supportsPolling,
    tools: specs.map(buildTool),
  };
}

const RAW_CONNECTOR_PACK: readonly CuratedConnectorPackEntry[] = [
  connector('shopify', 'Shopify', 'commerce', 'oauth2', 'Read orders, customers, and products, manage tags and notes, hold or cancel fulfillment, and call the Shopify Admin API via Connect.', true, [
    {
      name: 'shopify_get_order',
      title: 'Get Shopify order',
      description: 'Fetch a single Shopify order by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(64) }, ['order_id']),
      outputSchema: obj(
        {
          order_id: str(64),
          order_number: str(64),
          name: str(64),
          total_cents: int(0),
          total_price: str(32),
          currency: str(8),
          presentment_total_price: nullableStr(32),
          presentment_currency: nullableStr(8),
          capturable_amount: nullableStr(32),
          capturable_currency: nullableStr(8),
          authorization_transaction_id: nullableStr(128),
          fulfillment_status: str(32),
          display_fulfillment_status: str(64),
          financial_status: str(64),
          tags: arr(str(128), 100),
          note: nullableStr(4000),
          email: nullableStr(254),
          customer_email: str(254),
          customer_id: nullableStr(128),
          fulfillment_orders: arr(obj({ id: str(128), status: str(64) }, ['id', 'status']), 250),
          holdable_fulfillment_orders: arr(obj({ id: str(128), status: str(64) }, ['id', 'status']), 250),
          fulfillment_orders_truncated: bool(),
        },
        [
          'order_id',
          'order_number',
          'name',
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
          'holdable_fulfillment_orders',
        ],
      ),
    },
    {
      name: 'shopify_list_orders',
      title: 'List Shopify orders',
      description: 'List Shopify orders filtered by status, financial status, fulfillment status, or query string with cursor pagination.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj(
        {
          cursor: str(MAX_OPAQUE_CURSOR_BYTES),
          limit: { type: 'integer', minimum: 1, maximum: 250 },
          status: str(32),
          financial_status: str(32),
          fulfillment_status: str(32),
          query: str(1000),
        },
        [],
      ),
      outputSchema: obj(
        {
          orders: arr(
            obj(
              { order_id: str(64), order_number: str(64), total_cents: int(0), fulfillment_status: str(32) },
              ['order_id', 'total_cents'],
            ),
            250,
          ),
          next_cursor: str(MAX_OPAQUE_CURSOR_BYTES),
        },
        ['orders'],
      ),
    },
    {
      name: 'shopify_add_order_tag',
      title: 'Add Shopify order tag',
      description: 'Attach a tag to a Shopify order idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(64), tag: str(64) }, ['order_id', 'tag']),
      outputSchema: obj({ order_id: str(64), tag: str(64), applied: bool() }, ['order_id', 'tag', 'applied']),
    },
    {
      name: 'shopify_remove_order_tags',
      title: 'Remove Shopify order tags',
      description: 'Remove one or more tags from a Shopify order idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(64), tags: arr(str(64), 50) }, ['order_id', 'tags']),
      outputSchema: obj({ order_id: str(64), tags: arr(str(64), 50), removed: bool() }, ['order_id', 'tags', 'removed']),
    },
    {
      name: 'shopify_update_order_note',
      title: 'Update Shopify order note',
      description: 'Set or replace the internal note on a Shopify order idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(64), note: str(4000) }, ['order_id', 'note']),
      outputSchema: obj({ order_id: str(64), note: str(4000), updated: bool() }, ['order_id', 'updated']),
    },
    {
      name: 'shopify_hold_fulfillment_order',
      title: 'Hold Shopify fulfillment order',
      description: 'Place a fulfillment hold on a Shopify fulfillment order.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ fulfillment_order_id: str(128), reason: str(64), reason_notes: str(1000) }, ['fulfillment_order_id', 'reason']),
      outputSchema: obj({ fulfillment_order_id: str(128), hold_id: str(128), status: str(32) }, ['fulfillment_order_id', 'hold_id', 'status']),
    },
    {
      name: 'shopify_release_fulfillment_order_hold',
      title: 'Release Shopify fulfillment order hold',
      description: 'Release specific fulfillment hold(s) by hold_id/hold_ids, or all holds when release_all is true, on a Shopify fulfillment order.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj(
        {
          fulfillment_order_id: str(128),
          hold_id: str(128),
          hold_ids: { type: 'array', items: str(128), minItems: 1, maxItems: 50 },
          release_all: { type: 'boolean', default: false },
        },
        ['fulfillment_order_id'],
      ),
      outputSchema: obj(
        {
          fulfillment_order_id: str(128),
          released: bool(),
          released_hold_ids: arr(str(128), 50),
          released_all: bool(),
        },
        ['fulfillment_order_id', 'released'],
      ),
    },
    {
      name: 'shopify_cancel_order',
      title: 'Cancel Shopify order',
      description: 'Cancel a Shopify order with optional restock and customer notification.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'high',
      inputSchema: obj({ order_id: str(64), reason: str(64), restock: bool(), notify_customer: bool() }, ['order_id']),
      outputSchema: obj({ order_id: str(64), cancelled: bool(), status: str(32), job_id: nullableStr(128) }, ['order_id', 'cancelled', 'status']),
    },
    {
      name: 'shopify_create_draft_order',
      title: 'Create Shopify draft order',
      description: 'Create a Shopify draft order with customer email or ID, line items, shipping address, applied discount, custom attributes, note, and tags.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj(
        {
          email: str(254),
          customer_id: str(128),
          note: str(4000),
          tags: arr(str(64), 50),
          line_items: arr(
            {
              type: 'object',
              properties: {
                variant_id: str(128),
                title: str(256),
                quantity: int(1),
                original_unit_price: { type: ['string', 'number'] },
                sku: str(128),
                taxable: bool(),
                requires_shipping: bool(),
              },
              additionalProperties: true,
            },
            250,
          ),
          shipping_address: {
            type: 'object',
            properties: {
              first_name: str(128),
              last_name: str(128),
              company: str(256),
              address1: str(256),
              address2: str(256),
              city: str(128),
              province: str(128),
              province_code: str(32),
              country: str(128),
              country_code: str(8),
              zip: str(32),
              phone: str(64),
            },
            additionalProperties: true,
          },
          applied_discount: {
            type: 'object',
            properties: {
              title: str(128),
              description: str(512),
              value: { type: ['number', 'string'] },
              value_type: str(32),
            },
            additionalProperties: true,
          },
          custom_attributes: arr(
            obj({ key: str(128), value: { type: 'string', maxLength: 2000 } }, ['key', 'value']),
            100,
          ),
        },
        [],
      ),
      outputSchema: obj({ draft_order_id: str(128), name: str(64), invoice_url: str(512), status: str(32) }, ['draft_order_id', 'status']),
    },
    {
      name: 'shopify_send_order_invoice',
      title: 'Send Shopify order invoice',
      description: 'Send an invoice email for a Shopify order.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ order_id: str(64), to: str(254), subject: str(200), message: str(4000) }, ['order_id']),
      outputSchema: obj({ order_id: str(64), sent: bool() }, ['order_id', 'sent']),
    },
    {
      name: 'shopify_get_customer',
      title: 'Get Shopify customer',
      description: 'Fetch a Shopify customer profile by customer ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ customer_id: str(128) }, ['customer_id']),
      outputSchema: obj(
        {
          customer_id: str(128),
          email: nullableStr(254),
          first_name: nullableStr(128),
          last_name: nullableStr(128),
          state: str(64),
          tags: arr(str(128), 100),
          orders_count: int(0),
          total_spent: str(32),
          currency: str(8),
          email_marketing_consent: nullableStr(64),
        },
        [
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
        ],
      ),
    },
    {
      name: 'shopify_add_customer_tags',
      title: 'Add Shopify customer tags',
      description: 'Attach one or more tags to a Shopify customer idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ customer_id: str(128), tags: arr(str(64), 50) }, ['customer_id', 'tags']),
      outputSchema: obj({ customer_id: str(128), tags: arr(str(64), 50), applied: bool() }, ['customer_id', 'tags', 'applied']),
    },
    {
      name: 'shopify_remove_customer_tags',
      title: 'Remove Shopify customer tags',
      description: 'Remove one or more tags from a Shopify customer idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ customer_id: str(128), tags: arr(str(64), 50) }, ['customer_id', 'tags']),
      outputSchema: obj({ customer_id: str(128), tags: arr(str(64), 50), removed: bool() }, ['customer_id', 'tags', 'removed']),
    },
    {
      name: 'shopify_get_product',
      title: 'Get Shopify product',
      description: 'Fetch a Shopify product record by product ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ product_id: str(128) }, ['product_id']),
      outputSchema: obj({ product_id: str(128), title: str(256), handle: str(256), status: str(32), tags: str(2000) }, ['product_id', 'title', 'status']),
    },
    {
      name: 'shopify_add_product_tags',
      title: 'Add Shopify product tags',
      description: 'Attach one or more tags to a Shopify product idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ product_id: str(128), tags: arr(str(64), 50) }, ['product_id', 'tags']),
      outputSchema: obj({ product_id: str(128), tags: arr(str(64), 50), applied: bool() }, ['product_id', 'tags', 'applied']),
    },
    {
      name: 'shopify_remove_product_tags',
      title: 'Remove Shopify product tags',
      description: 'Remove one or more tags from a Shopify product idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ product_id: str(128), tags: arr(str(64), 50) }, ['product_id', 'tags']),
      outputSchema: obj({ product_id: str(128), tags: arr(str(64), 50), removed: bool() }, ['product_id', 'tags', 'removed']),
    },
    {
      name: 'shopify_set_metafield',
      title: 'Set Shopify metafield',
      description: 'Create or update a Shopify metafield on an order, customer, or product idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj(
        {
          owner_id: str(128),
          owner_type: str(64),
          namespace: str(64),
          key: str(64),
          type: str(64),
          value: str(8000),
        },
        ['owner_id', 'namespace', 'key', 'type', 'value'],
      ),
      outputSchema: obj({ metafield_id: str(128), owner_id: str(128), namespace: str(64), key: str(64), updated: bool() }, ['owner_id', 'namespace', 'key', 'updated']),
    },
    {
      name: 'shopify_graphql_request',
      title: 'Run Shopify Admin GraphQL request',
      description: 'Execute a Shopify Admin GraphQL query or mutation against the configured store.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ query: str(16000), variables: { type: 'object', additionalProperties: true } }, ['query']),
      outputSchema: obj({ data: { type: 'object', additionalProperties: true }, ok: bool() }, ['ok']),
    },
    {
      name: 'shopify_get_order_data',
      title: 'Query Shopify order data',
      description: 'Query Shopify orders by search filter, sort key, and limit.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj(
        {
          query: str(1000),
          max_items: { type: ['integer', 'string'], minimum: 1, maximum: 250, minLength: 1, maxLength: 16 },
          sort_by: str(64),
          reverse: bool(),
          after: str(MAX_OPAQUE_CURSOR_BYTES),
        },
        [],
      ),
      outputSchema: obj(
        {
          orders: arr(
            obj(
              {
                order_id: str(64),
                order_number: str(64),
                total_cents: int(0),
                total_price: str(32),
                currency: str(8),
                fulfillment_status: str(32),
                financial_status: str(64),
                tags: arr(str(128), 100),
                email: nullableStr(254),
                created_at: nullableStr(64),
              },
              ['order_id', 'order_number', 'total_cents', 'total_price', 'currency', 'fulfillment_status', 'financial_status', 'tags'],
            ),
            250,
          ),
          count: int(0),
          has_next_page: bool(),
          end_cursor: nullableStr(MAX_OPAQUE_CURSOR_BYTES),
        },
        ['orders', 'count', 'has_next_page', 'end_cursor'],
      ),
    },
    {
      name: 'shopify_capture_payment',
      title: 'Capture Shopify order payment',
      description: 'Capture an authorized payment transaction on a Shopify order.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'high',
      inputSchema: obj(
        {
          order_id: str(128),
          amount: { type: ['string', 'number'], minLength: 1, maxLength: 32 },
          currency: str(8),
          parent_transaction_id: str(128),
        },
        ['order_id'],
      ),
      outputSchema: obj(
        {
          order_id: str(128),
          transaction_id: str(128),
          status: str(32),
          captured: bool(),
          pending: bool(),
          amount: str(32),
          currency: str(8),
        },
        ['order_id', 'transaction_id', 'status', 'captured', 'pending', 'amount', 'currency'],
      ),
    },
    {
      name: 'shopify_add_order_line_item',
      title: 'Add Shopify order line item',
      description: 'Begin an order edit, add a variant line item, and commit the edit on a Shopify order.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj(
        {
          order_id: str(128),
          variant_id: str(128),
          quantity: { type: ['integer', 'string'], minimum: 1, maximum: 10000, minLength: 1, maxLength: 16 },
          allow_duplicates: bool(),
          notify_customer: bool(),
          staff_note: str(1000),
        },
        ['order_id', 'variant_id'],
      ),
      outputSchema: obj(
        {
          order_id: str(128),
          calculated_order_id: str(128),
          variant_id: str(128),
          quantity: int(1),
          committed: bool(),
        },
        ['order_id', 'calculated_order_id', 'variant_id', 'quantity', 'committed'],
      ),
    },
    {
      name: 'shopify_archive_order',
      title: 'Archive Shopify order',
      description: 'Close and archive a Shopify order idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(128) }, ['order_id']),
      outputSchema: obj(
        {
          order_id: str(128),
          archived: bool(),
          closed_at: nullableStr(64),
        },
        ['order_id', 'archived', 'closed_at'],
      ),
    },
    {
      name: 'shopify_get_product_data',
      title: 'Query Shopify product data',
      description: 'Query Shopify products by search filter, sort key, and limit.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj(
        {
          query: str(1000),
          max_items: { type: ['integer', 'string'], minimum: 1, maximum: 250, minLength: 1, maxLength: 16 },
          sort_by: str(64),
          reverse: bool(),
          after: str(MAX_OPAQUE_CURSOR_BYTES),
        },
        [],
      ),
      outputSchema: obj(
        {
          products: arr(
            obj(
              {
                product_id: str(128),
                title: str(256),
                handle: str(256),
                status: str(32),
                total_inventory: { type: 'integer' },
                tags: arr(str(128), 100),
                vendor: nullableStr(256),
                product_type: nullableStr(256),
              },
              ['product_id', 'title', 'status', 'total_inventory', 'tags'],
            ),
            250,
          ),
          count: int(0),
          has_next_page: bool(),
          end_cursor: nullableStr(MAX_OPAQUE_CURSOR_BYTES),
        },
        ['products', 'count', 'has_next_page', 'end_cursor'],
      ),
    },
    {
      name: 'shopify_get_inventory_data',
      title: 'Query Shopify inventory data',
      description: 'Query Shopify inventory items and available inventory levels across locations.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj(
        {
          query: str(1000),
          max_items: { type: ['integer', 'string'], minimum: 1, maximum: 250, minLength: 1, maxLength: 16 },
          sort_by: str(64),
          reverse: bool(),
          after: str(MAX_OPAQUE_CURSOR_BYTES),
        },
        [],
      ),
      outputSchema: obj(
        {
          inventory_items: arr(
            obj(
              {
                inventory_item_id: str(128),
                sku: nullableStr(128),
                tracked: bool(),
                total_available: { type: 'integer' },
                inventory_levels: arr(
                  obj(
                    {
                      location_id: str(128),
                      location_name: nullableStr(256),
                      available: { type: 'integer' },
                    },
                    ['location_id', 'available'],
                  ),
                  2000,
                ),
              },
              ['inventory_item_id', 'sku', 'tracked', 'total_available', 'inventory_levels'],
            ),
            250,
          ),
          count: int(0),
          has_next_page: bool(),
          end_cursor: nullableStr(MAX_OPAQUE_CURSOR_BYTES),
          locations_complete: bool(),
          truncated: bool(),
        },
        ['inventory_items', 'count', 'has_next_page', 'end_cursor'],
      ),
    },
    {
      name: 'shopify_hide_product',
      title: 'Hide Shopify product',
      description: 'Unpublish a Shopify product from a publication or set its status to draft idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ product_id: str(128), publication_id: str(128) }, ['product_id']),
      outputSchema: obj(
        {
          product_id: str(128),
          published: bool(),
          status: str(32),
        },
        ['product_id', 'published', 'status'],
      ),
    },
    {
      name: 'shopify_publish_product',
      title: 'Publish Shopify product',
      description: 'Publish a Shopify product to a publication or set its status to active idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ product_id: str(128), publication_id: str(128) }, ['product_id']),
      outputSchema: obj(
        {
          product_id: str(128),
          published: bool(),
          status: str(32),
        },
        ['product_id', 'published', 'status'],
      ),
    },
  ]),
  connector('stripe', 'Stripe', 'payments', 'api_key', 'Inspect payment intents and customers, poll disputes, and issue governed refunds.', true, [
    {
      name: 'stripe_get_payment_intent',
      title: 'Get payment intent',
      description: 'Fetch a Stripe PaymentIntent by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ payment_intent_id: str(128) }, ['payment_intent_id']),
      outputSchema: obj({ payment_intent_id: str(128), amount_cents: int(0), currency: str(8), status: str(32) }, ['payment_intent_id', 'amount_cents', 'currency', 'status']),
    },
    {
      name: 'stripe_list_disputes',
      title: 'List Stripe disputes',
      description: 'Poll newly opened Stripe charge disputes using a cursor.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ starting_after: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, []),
      outputSchema: obj({ disputes: arr(obj({ dispute_id: str(128), charge_id: str(128), amount_cents: int(0), reason: str(64), status: str(32) }, ['dispute_id', 'amount_cents', 'reason', 'status'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['disputes']),
    },
    {
      name: 'stripe_create_refund',
      title: 'Create Stripe refund',
      description: 'Issue a monetary refund for a Stripe payment intent.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'high',
      inputSchema: obj({ payment_intent_id: str(128), amount_cents: int(1), reason: str(64) }, ['payment_intent_id', 'amount_cents']),
      outputSchema: obj({ refund_id: str(128), amount_cents: int(1), status: str(32) }, ['refund_id', 'amount_cents', 'status']),
    },
    {
      name: 'stripe_get_customer',
      title: 'Get Stripe customer',
      description: 'Fetch a Stripe Customer record by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ customer_id: str(128) }, ['customer_id']),
      outputSchema: obj({ customer_id: str(128), email: str(254), name: str(256), currency: str(8), delinquent: bool() }, ['customer_id', 'delinquent']),
    },
  ]),
  connector('slack', 'Slack', 'messaging', 'oauth2', 'Post operational alerts and inspect channel history.', true, [
    {
      name: 'slack_post_message',
      title: 'Post Slack message',
      description: 'Send a structured alert message to a Slack channel.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ channel: str(64), text: str(4000), thread_ts: str(64) }, ['channel', 'text']),
      outputSchema: obj({ channel: str(64), ts: str(64), ok: bool() }, ['channel', 'ts', 'ok']),
    },
    {
      name: 'slack_list_channel_messages',
      title: 'List Slack channel messages',
      description: 'Poll recent Slack messages in a channel since a cursor.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ channel: str(64), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, ['channel']),
      outputSchema: obj({ messages: arr(obj({ ts: str(64), user_id: str(64), text: str(4000) }, ['ts', 'text'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['messages']),
    },
  ]),
  connector('gorgias', 'Gorgias', 'support', 'api_key', 'Read support tickets, poll open queues, create tickets, and post internal notes.', true, [
    {
      name: 'gorgias_get_ticket',
      title: 'Get Gorgias ticket',
      description: 'Retrieve a Gorgias support ticket by numeric ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ ticket_id: str(64) }, ['ticket_id']),
      outputSchema: obj({ ticket_id: str(64), subject: str(256), status: str(32), priority: str(32), customer_email: str(254) }, ['ticket_id', 'subject', 'status']),
    },
    {
      name: 'gorgias_list_open_tickets',
      title: 'List open Gorgias tickets',
      description: 'Poll open Gorgias tickets with cursor pagination.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, []),
      outputSchema: obj({ tickets: arr(obj({ ticket_id: str(64), subject: str(256), priority: str(32) }, ['ticket_id', 'subject'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['tickets']),
    },
    {
      name: 'gorgias_add_internal_note',
      title: 'Add Gorgias internal note',
      description: 'Attach an internal operator note to a Gorgias ticket.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ ticket_id: str(64), body: str(4000) }, ['ticket_id', 'body']),
      outputSchema: obj({ message_id: str(64), ticket_id: str(64) }, ['message_id', 'ticket_id']),
    },
    {
      name: 'gorgias_create_ticket',
      title: 'Create Gorgias ticket',
      description: 'Create a new Gorgias support ticket for a customer.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ customer_email: str(254), subject: str(256), body: str(4000), channel: str(32), priority: str(32) }, ['customer_email', 'subject', 'body']),
      outputSchema: obj({ ticket_id: str(64), subject: str(256), status: str(32) }, ['ticket_id', 'subject', 'status']),
    },
  ]),
  connector('zendesk', 'Zendesk', 'support', 'oauth2', 'Read and create Zendesk tickets and update routing tags.', true, [
    {
      name: 'zendesk_list_tickets',
      title: 'List Zendesk tickets',
      description: 'List Zendesk tickets incrementally for polling triggers.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, []),
      outputSchema: obj({
        tickets: arr(obj({ ticket_id: str(64), subject: str(256), status: str(32), priority: str(32) }, ['ticket_id', 'subject', 'status'])),
        next_cursor: str(MAX_OPAQUE_CURSOR_BYTES),
      }, ['tickets']),
    },
    {
      name: 'zendesk_get_ticket',
      title: 'Get Zendesk ticket',
      description: 'Fetch a Zendesk ticket record.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ ticket_id: str(64) }, ['ticket_id']),
      outputSchema: obj({ ticket_id: str(64), subject: str(256), status: str(32), priority: str(32) }, ['ticket_id', 'subject', 'status']),
    },
    {
      name: 'zendesk_update_ticket_tags',
      title: 'Update Zendesk ticket tags',
      description: 'Add tags to a Zendesk ticket idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ ticket_id: str(64), tags: arr(str(64), 25) }, ['ticket_id', 'tags']),
      outputSchema: obj({ ticket_id: str(64), tags: arr(str(64), 50) }, ['ticket_id', 'tags']),
    },
    {
      name: 'zendesk_create_ticket',
      title: 'Create Zendesk ticket',
      description: 'Open a new Zendesk support ticket.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ subject: str(256), comment: str(4000), requester_email: str(254), priority: str(32), tags: arr(str(64), 25) }, ['subject', 'comment']),
      outputSchema: obj({ ticket_id: str(64), subject: str(256), status: str(32) }, ['ticket_id', 'subject', 'status']),
    },
    {
      name: 'zendesk_add_ticket_tag',
      title: 'Add Zendesk ticket tag',
      description: 'Attach a single tag to a Zendesk ticket idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ ticket_id: str(64), tag: str(64) }, ['ticket_id', 'tag']),
      outputSchema: obj({ ticket_id: str(64), tag: str(64), applied: bool() }, ['ticket_id', 'tag', 'applied']),
    },
  ]),
  connector('klaviyo', 'Klaviyo', 'marketing', 'api_key', 'Inspect customer marketing profiles, add profiles to lists, and track lifecycle events.', false, [
    {
      name: 'klaviyo_get_profile',
      title: 'Get Klaviyo profile',
      description: 'Lookup a Klaviyo profile by email or profile ID, including email marketing subscription status when returned.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ profile_id: str(128) }, ['profile_id']),
      outputSchema: obj(
        {
          profile_id: str(128),
          email: str(254),
          subscribed: { type: ['boolean', 'null'] },
          subscription_status: { type: 'string', enum: ['subscribed', 'unsubscribed', 'unknown'] },
        },
        ['profile_id', 'subscribed', 'subscription_status'],
      ),
    },
    {
      name: 'klaviyo_track_event',
      title: 'Track Klaviyo event',
      description: 'Record a customer lifecycle event in Klaviyo.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ profile_id: str(128), metric_name: str(128), event_id: str(128) }, ['profile_id', 'metric_name', 'event_id']),
      outputSchema: obj({ accepted: bool(), event_id: str(128) }, ['accepted', 'event_id']),
    },
    {
      name: 'klaviyo_add_profile_to_list',
      title: 'Add Klaviyo profile to list',
      description: 'Add a Klaviyo profile to a marketing list idempotently.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ list_id: str(128), profile_id: str(128) }, ['list_id', 'profile_id']),
      outputSchema: obj({ list_id: str(128), profile_id: str(128), added: bool() }, ['list_id', 'profile_id', 'added']),
    },
  ]),
  connector('resend', 'Resend', 'messaging', 'api_key', 'Send transactional emails and verify delivery status.', false, [
    {
      name: 'resend_send_email',
      title: 'Send Resend email',
      description: 'Send a transactional email through Resend.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ to: str(254), from: str(254), subject: str(200), text: str(8000) }, ['to', 'from', 'subject', 'text']),
      outputSchema: obj({ email_id: str(128), queued: bool() }, ['email_id', 'queued']),
    },
    {
      name: 'resend_get_email_status',
      title: 'Get Resend email status',
      description: 'Check delivery state for a previously sent email.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ email_id: str(128) }, ['email_id']),
      outputSchema: obj({ email_id: str(128), status: str(32) }, ['email_id', 'status']),
    },
  ]),
  connector('postmark', 'Postmark', 'messaging', 'api_key', 'Send high-deliverability transactional mail and read bounce telemetry.', false, [
    {
      name: 'postmark_send_email',
      title: 'Send Postmark email',
      description: 'Deliver a transactional email through Postmark.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ to: str(254), from: str(254), subject: str(200), text_body: str(8000) }, ['to', 'from', 'subject', 'text_body']),
      outputSchema: obj({ message_id: str(128), error_code: int(0) }, ['message_id', 'error_code']),
    },
    {
      name: 'postmark_get_bounce_stats',
      title: 'Get Postmark bounce stats',
      description: 'Fetch recent bounce counts for deliverability monitoring.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ stream_id: str(64) }, ['stream_id']),
      outputSchema: obj({ stream_id: str(64), hard_bounces: int(0), soft_bounces: int(0) }, ['stream_id', 'hard_bounces', 'soft_bounces']),
    },
  ]),
  connector('linear', 'Linear', 'engineering', 'oauth2', 'Poll triage queues and create structured engineering issues.', true, [
    {
      name: 'linear_create_issue',
      title: 'Create Linear issue',
      description: 'Create an issue in a Linear team.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ team_id: str(64), title: str(200), description: str(4000), priority: int(0) }, ['team_id', 'title']),
      outputSchema: obj({ issue_id: str(64), identifier: str(32), url: str(512) }, ['issue_id', 'identifier']),
    },
    {
      name: 'linear_list_triage_issues',
      title: 'List Linear triage issues',
      description: 'Poll newly created triage issues for a Linear team.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ team_id: str(64), after: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, ['team_id']),
      outputSchema: obj({ issues: arr(obj({ issue_id: str(64), identifier: str(32), title: str(200) }, ['issue_id', 'identifier', 'title'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['issues']),
    },
  ]),
  connector('github', 'GitHub', 'engineering', 'oauth2', 'Poll open pull requests and open tracked issues.', true, [
    {
      name: 'github_create_issue',
      title: 'Create GitHub issue',
      description: 'Create a GitHub issue in a repository.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ repo: str(128), title: str(200), body: str(8000) }, ['repo', 'title']),
      outputSchema: obj({ issue_number: int(1), url: str(512) }, ['issue_number', 'url']),
    },
    {
      name: 'github_list_pull_requests',
      title: 'List GitHub pull requests',
      description: 'Poll open pull requests in a repository.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ repo: str(128), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, ['repo']),
      outputSchema: obj({ pull_requests: arr(obj({ number: int(1), title: str(200), author: str(64) }, ['number', 'title'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['pull_requests']),
    },
  ]),
  connector('hubspot', 'HubSpot', 'crm', 'oauth2', 'Search contacts, list and upsert deals, log notes, and link CRM associations.', true, [
    {
      name: 'hubspot_get_contact',
      title: 'Get HubSpot contact',
      description: 'Fetch a HubSpot CRM contact record.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ contact_id: str(64) }, ['contact_id']),
      outputSchema: obj({ contact_id: str(64), email: str(254), lifecycle_stage: str(64) }, ['contact_id', 'email']),
    },
    {
      name: 'hubspot_search_contacts',
      title: 'Search HubSpot contacts',
      description: 'Search HubSpot contacts by query, email, or lifecycle stage.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ query: str(200), email: str(254), lifecycle_stage: str(64), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ contacts: arr(obj({ contact_id: str(64), email: str(254), first_name: str(128), last_name: str(128), lifecycle_stage: str(64) }, ['contact_id', 'email'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['contacts']),
    },
    {
      name: 'hubspot_list_deals',
      title: 'List HubSpot deals',
      description: 'List HubSpot pipeline deals with cursor pagination.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ pipeline: str(64), stage: str(64), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ deals: arr(obj({ deal_id: str(64), deal_name: str(200), stage: str(64), amount_cents: int(0) }, ['deal_id', 'deal_name', 'stage'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['deals']),
    },
    {
      name: 'hubspot_upsert_deal',
      title: 'Upsert HubSpot deal',
      description: 'Create or update a HubSpot deal by external key.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ external_id: str(128), deal_name: str(200), amount_cents: int(0), stage: str(64) }, ['external_id', 'deal_name', 'stage']),
      outputSchema: obj({ deal_id: str(64), stage: str(64) }, ['deal_id', 'stage']),
    },
    {
      name: 'hubspot_log_note',
      title: 'Log HubSpot note',
      description: 'Idempotently attach a timeline note to a HubSpot contact, company, or deal.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ external_id: str(128), object_type: str(32), record_id: str(64), body: str(4000) }, ['external_id', 'object_type', 'record_id', 'body']),
      outputSchema: obj({ note_id: str(64), recorded_at: str(64) }, ['note_id', 'recorded_at']),
    },
    {
      name: 'hubspot_associate_records',
      title: 'Associate HubSpot records',
      description: 'Idempotently link two HubSpot CRM objects.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ from_type: str(32), from_id: str(64), to_type: str(32), to_id: str(64), association_type: str(64) }, ['from_type', 'from_id', 'to_type', 'to_id', 'association_type']),
      outputSchema: obj({ associated: bool(), association_type: str(64) }, ['associated', 'association_type']),
    },
  ]),
  connector('google_sheets', 'Google Sheets', 'data', 'oauth2', 'Read tabular ranges and append structured audit rows.', true, [
    {
      name: 'google_sheets_read_range',
      title: 'Read Google Sheets range',
      description: 'Read rows from a spreadsheet range.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ spreadsheet_id: str(128), range: str(128) }, ['spreadsheet_id', 'range']),
      outputSchema: obj({ rows: arr(obj({ row_number: int(1), values: arr(str(512), 50) }, ['row_number', 'values'])) }, ['rows']),
    },
    {
      name: 'google_sheets_append_row',
      title: 'Append Google Sheets row',
      description: 'Append a row to a target worksheet.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ spreadsheet_id: str(128), range: str(128), values: arr(str(512), 50) }, ['spreadsheet_id', 'range', 'values']),
      outputSchema: obj({ updated_range: str(128), updated_rows: int(0) }, ['updated_range', 'updated_rows']),
    },
  ]),
  connector('postgres', 'Postgres', 'data', 'connection_string', 'Run parameterized read-only queries and poll recent table rows.', true, [
    {
      name: 'postgres_query_readonly',
      title: 'Run read-only Postgres query',
      description: 'Execute a named read-only view lookup via Connect.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ view_name: str(64), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, ['view_name']),
      outputSchema: obj({ rows: arr(obj({ id: str(MAX_OPAQUE_CURSOR_BYTES), updated_at: str(64) }, ['id'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['rows']),
    },
  ]),
  connector('airtable', 'Airtable', 'data', 'api_key', 'Poll Airtable base views and create structured records.', true, [
    {
      name: 'airtable_list_records',
      title: 'List Airtable records',
      description: 'Poll records from an Airtable base table.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ base_id: str(64), table_name: str(128), offset: str(MAX_OPAQUE_CURSOR_BYTES) }, ['base_id', 'table_name']),
      outputSchema: obj({ records: arr(obj({ record_id: str(64), title: str(256) }, ['record_id'])), next_offset: str(MAX_OPAQUE_CURSOR_BYTES) }, ['records']),
    },
    {
      name: 'airtable_create_record',
      title: 'Create Airtable record',
      description: 'Insert a record into an Airtable table.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ base_id: str(64), table_name: str(128), title: str(256), status: str(64) }, ['base_id', 'table_name', 'title']),
      outputSchema: obj({ record_id: str(64), created: bool() }, ['record_id', 'created']),
    },
  ]),
  connector('twilio', 'Twilio', 'messaging', 'api_key', 'Send SMS alerts and check delivery receipts.', false, [
    {
      name: 'twilio_send_sms',
      title: 'Send Twilio SMS',
      description: 'Send a short operational SMS via Twilio.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ to: str(32), from: str(32), body: str(1600) }, ['to', 'from', 'body']),
      outputSchema: obj({ message_sid: str(64), status: str(32) }, ['message_sid', 'status']),
    },
    {
      name: 'twilio_get_message_status',
      title: 'Get Twilio message status',
      description: 'Fetch status for an outbound SMS SID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ message_sid: str(64) }, ['message_sid']),
      outputSchema: obj({ message_sid: str(64), status: str(32) }, ['message_sid', 'status']),
    },
  ]),
  connector('intercom', 'Intercom', 'support', 'oauth2', 'Read customer conversations and send governed replies.', false, [
    {
      name: 'intercom_get_conversation',
      title: 'Get Intercom conversation',
      description: 'Fetch an Intercom conversation by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ conversation_id: str(64) }, ['conversation_id']),
      outputSchema: obj({ conversation_id: str(64), state: str(32), priority: str(32) }, ['conversation_id', 'state']),
    },
    {
      name: 'intercom_reply_conversation',
      title: 'Reply to Intercom conversation',
      description: 'Post a note or reply on an Intercom conversation.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ conversation_id: str(64), body: str(4000), message_type: str(32) }, ['conversation_id', 'body']),
      outputSchema: obj({ conversation_id: str(64), delivered: bool() }, ['conversation_id', 'delivered']),
    },
  ]),
  connector('notion', 'Notion', 'operations', 'oauth2', 'Query Notion databases and create operational pages.', true, [
    {
      name: 'notion_query_database',
      title: 'Query Notion database',
      description: 'Poll pages in a Notion database with cursor pagination.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ database_id: str(64), start_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['database_id']),
      outputSchema: obj({ pages: arr(obj({ page_id: str(64), title: str(256) }, ['page_id', 'title'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['pages']),
    },
    {
      name: 'notion_create_page',
      title: 'Create Notion page',
      description: 'Create a new page inside a Notion database.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ database_id: str(64), title: str(256), summary: str(2000) }, ['database_id', 'title']),
      outputSchema: obj({ page_id: str(64), url: str(512) }, ['page_id', 'url']),
    },
  ]),
  connector('jira', 'Jira', 'engineering', 'oauth2', 'Search Jira projects and create tracked engineering tickets.', true, [
    {
      name: 'jira_search_issues',
      title: 'Search Jira issues',
      description: 'Poll matching Jira issues in a project.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ project_key: str(32), next_page_token: str(MAX_OPAQUE_CURSOR_BYTES) }, ['project_key']),
      outputSchema: obj({ issues: arr(obj({ key: str(32), summary: str(256), status: str(64) }, ['key', 'summary'])), next_page_token: str(MAX_OPAQUE_CURSOR_BYTES) }, ['issues']),
    },
    {
      name: 'jira_create_issue',
      title: 'Create Jira issue',
      description: 'Open a new Jira issue in a project.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ project_key: str(32), summary: str(256), issue_type: str(32) }, ['project_key', 'summary']),
      outputSchema: obj({ issue_key: str(32), issue_id: str(64) }, ['issue_key', 'issue_id']),
    },
  ]),
  connector('salesforce', 'Salesforce', 'crm', 'oauth2', 'Read accounts, search contacts, manage opportunities, log activities, and upsert cases.', true, [
    {
      name: 'salesforce_get_account',
      title: 'Get Salesforce account',
      description: 'Retrieve a Salesforce Account record by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ account_id: str(64) }, ['account_id']),
      outputSchema: obj({ account_id: str(64), name: str(256), tier: str(32) }, ['account_id', 'name']),
    },
    {
      name: 'salesforce_search_contacts',
      title: 'Search Salesforce contacts',
      description: 'Search Salesforce Contact records by query, account, or email.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ query: str(200), account_id: str(64), email: str(254), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ contacts: arr(obj({ contact_id: str(64), account_id: str(64), email: nullableStr(254), name: str(200) }, ['contact_id', 'email'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['contacts']),
    },
    {
      name: 'salesforce_list_opportunities',
      title: 'List Salesforce opportunities',
      description: 'List Salesforce Opportunity records with optional account and stage filters.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ account_id: str(64), stage_name: str(64), is_closed: bool(), cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ opportunities: arr(obj({ opportunity_id: str(64), account_id: str(64), name: str(200), stage_name: str(64), amount_cents: int(0) }, ['opportunity_id', 'name', 'stage_name'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['opportunities']),
    },
    {
      name: 'salesforce_upsert_case',
      title: 'Upsert Salesforce case',
      description: 'Create or update a Salesforce Case by external ID.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ external_id: str(128), account_id: str(64), subject: str(256), priority: str(32) }, ['external_id', 'subject']),
      outputSchema: obj({ case_id: str(64), case_number: str(32) }, ['case_id']),
    },
    {
      name: 'salesforce_log_activity',
      title: 'Log Salesforce activity',
      description: 'Idempotently record a Task or Event activity on a Salesforce record.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ external_id: str(128), who_id: str(64), what_id: str(64), subject: str(240), description: str(4000), activity_type: str(32) }, ['external_id', 'subject', 'activity_type']),
      outputSchema: obj({ activity_id: str(64), status: str(32) }, ['activity_id', 'status']),
    },
    {
      name: 'salesforce_update_opportunity_stage',
      title: 'Update Salesforce opportunity stage',
      description: 'Idempotently transition a Salesforce Opportunity stage and amount.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ opportunity_id: str(64), stage_name: str(64), amount_cents: int(0), close_date: str(32) }, ['opportunity_id', 'stage_name']),
      outputSchema: obj({ opportunity_id: str(64), stage_name: str(64) }, ['opportunity_id', 'stage_name']),
    },
  ]),
  connector('shipstation', 'ShipStation', 'operations', 'api_key', 'Poll awaiting shipments and inspect fulfillment status.', true, [
    {
      name: 'shipstation_get_shipment',
      title: 'Get ShipStation shipment',
      description: 'Retrieve tracking and carrier details for a shipment.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ shipment_id: str(64) }, ['shipment_id']),
      outputSchema: obj({ shipment_id: str(64), order_number: str(64), carrier: str(64), status: str(32) }, ['shipment_id', 'order_number', 'status']),
    },
    {
      name: 'shipstation_list_awaiting_shipments',
      title: 'List awaiting shipments',
      description: 'Poll ShipStation orders awaiting fulfillment past SLA.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ cursor: str(MAX_OPAQUE_CURSOR_BYTES), limit: int(1) }, []),
      outputSchema: obj({ shipments: arr(obj({ shipment_id: str(64), order_number: str(64), age_hours: int(0), warehouse: str(64) }, ['shipment_id', 'order_number', 'age_hours'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['shipments']),
    },
  ]),
  connector('recharge', 'Recharge', 'commerce', 'api_key', 'Read recurring subscriptions and skip upcoming charges.', false, [
    {
      name: 'recharge_get_subscription',
      title: 'Get Recharge subscription',
      description: 'Fetch a Recharge subscription record.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ subscription_id: str(64) }, ['subscription_id']),
      outputSchema: obj({ subscription_id: str(64), status: str(32), next_charge_at: str(64) }, ['subscription_id', 'status']),
    },
    {
      name: 'recharge_skip_charge',
      title: 'Skip Recharge charge',
      description: 'Skip the next scheduled billing cycle for a subscription.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ subscription_id: str(64), charge_id: str(64) }, ['subscription_id', 'charge_id']),
      outputSchema: obj({ charge_id: str(64), skipped: bool() }, ['charge_id', 'skipped']),
    },
  ]),
  connector('loop_returns', 'Loop Returns', 'commerce', 'api_key', 'Inspect return requests and execute governed return approvals.', false, [
    {
      name: 'loop_returns_get_return',
      title: 'Get Loop return',
      description: 'Retrieve a Loop Returns request by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ return_id: str(64) }, ['return_id']),
      outputSchema: obj(
        {
          return_id: str(64),
          order_id: nullableStr(64),
          provider_order_id: nullableStr(64),
          loop_order_id: nullableStr(64),
          refund_cents: int(0),
          state: str(32),
        },
        ['return_id', 'order_id', 'state'],
      ),
    },
    {
      name: 'loop_returns_approve_return',
      title: 'Approve Loop return',
      description: 'Submit a flagged return to Loop Returns POST /warehouse/return/{id}/process. Loop queues processing asynchronously and returns approved: false, approval_requested: true, status: "requested" on bare true acknowledgements, or approved: true only when Loop explicitly confirms completed approval.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'high',
      inputSchema: obj({ return_id: str(64), reason: str(256) }, ['return_id']),
      outputSchema: obj(
        { return_id: str(64), approved: bool(), approval_requested: bool(), status: str(32) },
        ['return_id', 'approved'],
      ),
    },
  ]),
  connector('attentive', 'Attentive', 'marketing', 'api_key', 'Check SMS subscriber opt-in status and trigger compliant events.', false, [
    {
      name: 'attentive_get_subscriber',
      title: 'Get Attentive subscriber',
      description: 'Check SMS marketing subscription state for a customer.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ subscriber_id: str(64) }, ['subscriber_id']),
      outputSchema: obj({ subscriber_id: str(64), opted_in: bool() }, ['subscriber_id', 'opted_in']),
    },
    {
      name: 'attentive_send_event',
      title: 'Send Attentive custom event',
      description: 'Emit a custom journey event to Attentive.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ subscriber_id: str(64), event_type: str(128), event_id: str(128) }, ['subscriber_id', 'event_type', 'event_id']),
      outputSchema: obj({ accepted: bool(), event_id: str(128) }, ['accepted', 'event_id']),
    },
  ]),
  connector('segment', 'Segment', 'data', 'api_key', 'Emit analytics track and identify events via Connect.', false, [
    {
      name: 'segment_track_event',
      title: 'Track Segment event',
      description: 'Send a structured analytics track event to Segment.',
      kind: 'action',
      sideEffects: 'idempotent',
      defaultRisk: 'low',
      inputSchema: obj({ user_id: str(128), event: str(128), message_id: str(128) }, ['user_id', 'event', 'message_id']),
      outputSchema: obj({ accepted: bool(), message_id: str(128) }, ['accepted', 'message_id']),
    },
  ]),
  connector('http_webhook', 'HTTP & Webhooks', 'operations', 'signed_webhook', 'Poll JSON feeds and dispatch signed outbound webhook deliveries.', true, [
    {
      name: 'http_webhook_fetch_feed',
      title: 'Fetch JSON feed',
      description: 'Fetch a paginated JSON feed via SSRF-guarded Connect transport.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ feed_id: str(64), cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['feed_id']),
      outputSchema: obj({ items: arr(obj({ id: str(128), summary: str(512) }, ['id'])), next_cursor: str(MAX_OPAQUE_CURSOR_BYTES) }, ['items']),
    },
    {
      name: 'http_webhook_post_signed',
      title: 'Post signed webhook',
      description: 'Send an HMAC-signed JSON payload to a registered destination.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'standard',
      inputSchema: obj({ destination_id: str(64), event_type: str(128), event_id: str(128) }, ['destination_id', 'event_type', 'event_id']),
      outputSchema: obj({ delivered: bool(), status_code: int(100) }, ['delivered', 'status_code']),
    },
  ]),
];

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export const TOP25_CONNECTOR_PACK: readonly CuratedConnectorPackEntry[] = deepFreeze(
  structuredClone(RAW_CONNECTOR_PACK),
);

const toolHashByName = new Map<string, string>();
for (const entry of TOP25_CONNECTOR_PACK) {
  for (const tool of entry.tools) {
    toolHashByName.set(tool.name, tool.schemaHash);
  }
}

function pinFor(name: string): string {
  const hash = toolHashByName.get(name);
  if (!hash) throw new Error(`Unknown Top-25 tool: ${name}`);
  return hash;
}

const RAW_STARTER_TEMPLATES: readonly ConnectorStarterTemplate[] = [
  {
    slug: 'stripe-dispute-poll-triage',
    title: 'Review large Stripe disputes',
    category: 'payments',
    description: 'When Stripe reports a dispute of $100 or more, ask for approval and then post it in Slack.',
    connectors: ['stripe', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-dispute-poll-triage',
      title: 'Review large Stripe disputes',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'poll_stripe_disputes',
        type: 'poll',
        intervalSec: 300,
        source: {
          kind: 'connect_tool',
          tool: 'stripe_list_disputes',
          schemaHash: pinFor('stripe_list_disputes'),
          args: { limit: 25 },
          cursorParam: 'starting_after',
          sideEffects: 'none',
        },
        itemsPath: 'disputes',
        cursorPath: 'next_cursor',
        dedupeKeyPath: 'dispute_id',
        maxItemsPerPoll: 25,
      },
      nodes: [
        {
          id: 'check_high_amount',
          type: 'branch',
          condition: { op: 'gte', path: 'trigger.amount_cents', value: 10000 },
        },
        {
          id: 'prepare_alert',
          type: 'transform',
          output: {
            text: { $expr: 'concat("High-value dispute ", trigger.dispute_id, " (", trigger.reason, ")")' },
          },
        },
        {
          id: 'approve_triage',
          type: 'approval',
          ledgerAction: 'payments.dispute.triage',
          risk: 'high',
          target: { $expr: 'trigger.dispute_id' },
          amountCents: { $expr: 'trigger.amount_cents' },
          expiresInSec: 86400,
          governedTool: 'slack_post_message',
          governedSchemaHash: pinFor('slack_post_message'),
          governedArgs: {
            channel: '#payments-disputes',
            text: { $expr: 'steps.prepare_alert.output.text' },
          },
          input: {
            channel: '#payments-disputes',
            text: { $expr: 'steps.prepare_alert.output.text' },
          },
        },
        {
          id: 'alert_slack',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'steps.approve_triage.output.warrant.actionId' },
          warrantRef: { $expr: 'steps.approve_triage.output.warrant' },
          args: {
            channel: '#payments-disputes',
            text: { $expr: 'steps.prepare_alert.output.text' },
          },
        },
        {
          id: 'skip_low_dispute',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'poll_stripe_disputes', port: 'out', to: 'check_high_amount' },
        { from: 'check_high_amount', port: 'true', to: 'prepare_alert' },
        { from: 'prepare_alert', port: 'out', to: 'approve_triage' },
        { from: 'approve_triage', port: 'approved', to: 'alert_slack' },
        { from: 'approve_triage', port: 'rejected', to: 'skip_low_dispute' },
        { from: 'approve_triage', port: 'expired', to: 'skip_low_dispute' },
        { from: 'check_high_amount', port: 'false', to: 'skip_low_dispute' },
      ],
      pinData: {
        poll_stripe_disputes: {
          dispute_id: 'dp_1001',
          charge_id: 'ch_1001',
          amount_cents: 25000,
          reason: 'fraudulent',
          status: 'needs_response',
        },
      },
    },
  },
  {
    slug: 'support-intake-form-routing',
    title: 'Send urgent requests from a form to Linear',
    category: 'support',
    description: 'When someone marks a request in the form as urgent, open an issue in Linear. Every sender gets a reply right away.',
    connectors: ['linear'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'support-intake-form-routing',
      title: 'Send urgent requests from a form to Linear',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'intake_form',
        type: 'form',
        authMode: 'public_signed',
        title: 'Operations Intake Form',
        submitLabel: 'Submit Request',
        fields: [
          { name: 'summary', label: 'Issue summary', type: 'string', required: true },
          { name: 'priority', label: 'Priority', type: 'select', required: true, options: ['low', 'normal', 'urgent'] },
          { name: 'details', label: 'Details', type: 'textarea', required: false },
        ],
      },
      nodes: [
        {
          id: 'is_urgent',
          type: 'branch',
          condition: { op: 'eq', path: 'trigger.fields.priority', value: 'urgent' },
        },
        {
          id: 'open_linear',
          type: 'connect_tool',
          tool: 'linear_create_issue',
          schemaHash: pinFor('linear_create_issue'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("form:", trigger.submissionId)' },
          args: {
            team_id: 'OPS',
            title: { $expr: 'trigger.fields.summary' },
            priority: 1,
          },
        },
        {
          id: 'reply_ok',
          type: 'respond_to_webhook',
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: {
            received: true,
            submission_id: { $expr: 'trigger.submissionId' },
          },
        },
      ],
      edges: [
        { from: 'intake_form', port: 'out', to: 'is_urgent' },
        { from: 'is_urgent', port: 'true', to: 'open_linear' },
        { from: 'open_linear', port: 'out', to: 'reply_ok' },
        { from: 'is_urgent', port: 'false', to: 'reply_ok' },
      ],
      pinData: {
        intake_form: {
          type: 'form',
          submissionId: 'sub_001',
          submittedAt: '2026-12-21T00:00:00Z',
          fields: { summary: 'Checkout latency spike', priority: 'urgent', details: 'US-East p95 > 4s' },
        },
      },
    },
  },
  {
    slug: 'ops-assistant-chat-triage',
    title: 'Look up an order from a chat message',
    category: 'commerce',
    description: 'When a chat message comes with an order ID from your site, look up that order in Shopify and reply with its shipping status. It does not read an ID typed into the message.',
    connectors: ['shopify'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'ops-assistant-chat-triage',
      title: 'Look up an order from a chat message',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'ops_chat',
        type: 'chat',
        authMode: 'public_signed',
        welcomeMessage: 'I can tell you the shipping status of the order this chat was opened for.',
        maxMessageBytes: 4096,
      },
      nodes: [
        {
          id: 'lookup_order',
          type: 'query',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'coalesce(trigger.metadata.order_id, "ord_unknown")' } },
        },
        {
          id: 'chat_reply',
          type: 'respond_to_webhook',
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: {
            sessionId: { $expr: 'trigger.sessionId' },
            reply: { $expr: 'concat("Order ", steps.lookup_order.output.order_number, " status: ", steps.lookup_order.output.fulfillment_status)' },
          },
        },
      ],
      edges: [
        { from: 'ops_chat', port: 'out', to: 'lookup_order' },
        { from: 'lookup_order', port: 'out', to: 'chat_reply' },
      ],
      pinData: {
        ops_chat: {
          type: 'chat',
          messageId: 'msg_001',
          sessionId: 'sess_ops_01',
          message: 'Check status of order ord_501',
          metadata: { order_id: 'ord_501' },
        },
        lookup_order: {
          order_id: 'ord_501',
          order_number: '#501',
          name: '#501',
          total_cents: 12900,
          total_price: '129.00',
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: [],
          note: null,
          email: 'buyer@example.com',
          customer_email: 'buyer@example.com',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '9900501', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '9900501', status: 'open' }],
        },
      },
    },
  },
  {
    slug: 'shipstation-delay-human-resume',
    title: 'Follow up on shipments nobody has confirmed',
    category: 'operations',
    description: 'Check ShipStation every 15 minutes for waiting shipments. If nobody confirms one within four hours, post it in Slack.',
    connectors: ['shipstation', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shipstation-delay-human-resume',
      title: 'Follow up on shipments nobody has confirmed',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'poll_shipments',
        type: 'poll',
        cron: '*/15 * * * *',
        timezone: 'UTC',
        source: {
          kind: 'connect_tool',
          tool: 'shipstation_list_awaiting_shipments',
          schemaHash: pinFor('shipstation_list_awaiting_shipments'),
          args: { limit: 50 },
          cursorParam: 'cursor',
          sideEffects: 'none',
        },
        itemsPath: 'shipments',
        cursorPath: 'next_cursor',
        dedupeKeyPath: 'shipment_id',
        maxItemsPerPoll: 50,
      },
      nodes: [
        {
          id: 'prepare_escalation',
          type: 'transform',
          output: {
            shipmentId: { $expr: 'trigger.shipment_id' },
            text: { $expr: 'concat("Shipment ", trigger.shipment_id, " (", trigger.order_number, ") exceeded SLA without acknowledgment.")' },
          },
        },
        {
          id: 'wait_warehouse_ack',
          type: 'hold_until',
          eventName: 'warehouse_ack',
          timeoutSec: 14400,
          filter: { op: 'eq', path: 'status', value: 'acknowledged' },
        },
        {
          id: 'ack_done',
          type: 'noop',
        },
        {
          id: 'escalate_slack',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("sla:", steps.prepare_escalation.output.shipmentId)' },
          args: {
            channel: '#warehouse-sla',
            text: { $expr: 'steps.prepare_escalation.output.text' },
          },
        },
      ],
      edges: [
        { from: 'poll_shipments', port: 'out', to: 'prepare_escalation' },
        { from: 'prepare_escalation', port: 'out', to: 'wait_warehouse_ack' },
        { from: 'wait_warehouse_ack', port: 'matched', to: 'ack_done' },
        { from: 'wait_warehouse_ack', port: 'timeout', to: 'escalate_slack' },
      ],
      pinData: {
        poll_shipments: {
          shipment_id: 'shp_901',
          order_number: '#901',
          age_hours: 36,
          warehouse: 'east-1',
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-vip-order-tag',
    title: 'Tag paid Shopify orders by spend tier',
    category: 'commerce',
    description: 'When a Shopify order is paid, fetches the order total and tags it as platinum ($500+), gold ($200+), or standard so fulfillment and VIP teams can prioritize.',
    connectors: ['shopify'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-vip-order-tag',
      title: 'Tag paid Shopify orders by spend tier',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [
        {
          id: 'extract_order',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          },
        },
        {
          id: 'has_order_id',
          type: 'branch',
          condition: { op: 'neq', path: 'steps.extract_order.output.order_id', value: '' },
        },
        {
          id: 'missing_order_id',
          type: 'stop_and_error',
          message: 'Shopify orders/paid webhook payload is missing an order ID.',
        },
        {
          id: 'get_order',
          type: 'query',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'steps.extract_order.output.order_id' } },
        },
        {
          id: 'spend_tier',
          type: 'switch',
          cases: [
            { port: 'platinum', condition: { op: 'gte', path: 'steps.get_order.output.total_cents', value: 50000 } },
            { port: 'gold', condition: { op: 'gte', path: 'steps.get_order.output.total_cents', value: 20000 } },
          ],
        },
        {
          id: 'tag_platinum',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'spend-platinum' },
        },
        {
          id: 'tag_gold',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'spend-gold' },
        },
        {
          id: 'tag_standard',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'spend-standard' },
        },
      ],
      edges: [
        { from: 'on_shopify_order_paid', port: 'out', to: 'extract_order' },
        { from: 'extract_order', port: 'out', to: 'has_order_id' },
        { from: 'has_order_id', port: 'true', to: 'get_order' },
        { from: 'has_order_id', port: 'false', to: 'missing_order_id' },
        { from: 'get_order', port: 'out', to: 'spend_tier' },
        { from: 'spend_tier', port: 'platinum', to: 'tag_platinum' },
        { from: 'spend_tier', port: 'gold', to: 'tag_gold' },
        { from: 'spend_tier', port: 'default', to: 'tag_standard' },
      ],
      pinData: {
        on_shopify_order_paid: {
          provider: 'shopify',
          eventType: 'orders/paid',
          deliveryId: 'del_4821',
          verified: true,
          receivedAt: '2026-01-01T00:00:00.000Z',
          payload: {
            id: 5678901234,
            admin_graphql_api_id: 'gid://shopify/Order/5678901234',
            name: '#4821',
            order_number: 4821,
            total_price: '610.00',
            currency: 'USD',
            email: 'buyer@shop.test',
            financial_status: 'paid',
            line_items: [{ sku: 'JACKET-BLK-L', quantity: 2, price: '305.00' }],
          },
        },
        get_order: {
          order_id: '5678901234',
          order_number: '#4821',
          name: '#4821',
          total_cents: 61000,
          total_price: '610.00',
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: [],
          note: null,
          email: 'buyer@shop.test',
          customer_email: 'buyer@shop.test',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '99004821', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '99004821', status: 'open' }],
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-high-value-hold-slack',
    title: 'Hold high-value Shopify orders and notify Slack',
    category: 'commerce',
    description: 'When a Shopify order is $500 or more, fetches the live order and its holdable fulfillment orders (waiting 60s and rechecking if Shopify fulfillment routing is delayed, or tagging the order high-value-routing-manual-review in Shopify before alerting Slack if still unrouted), notifies Slack, asks for approval to hold each eligible fulfillment order, or tags the order if declined.',
    connectors: ['shopify', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-high-value-hold-slack',
      title: 'Hold high-value Shopify orders and notify Slack',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_created',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/create'],
      },
      nodes: [
        {
          id: 'extract_order',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          },
        },
        {
          id: 'has_order_id',
          type: 'branch',
          condition: { op: 'neq', path: 'steps.extract_order.output.order_id', value: '' },
        },
        {
          id: 'missing_order_id',
          type: 'stop_and_error',
          message: 'Shopify orders/create webhook payload is missing an order ID.',
        },
        {
          id: 'get_order',
          type: 'query',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'steps.extract_order.output.order_id' } },
        },
        {
          id: 'is_high_value',
          type: 'branch',
          condition: { op: 'gte', path: 'steps.get_order.output.total_cents', value: 50000 },
        },
        {
          id: 'count_holdable_fulfillment_orders',
          type: 'transform',
          output: {
            count: { $expr: 'len(steps.get_order.output.holdable_fulfillment_orders)' },
          },
        },
        {
          id: 'has_fulfillment_order',
          type: 'branch',
          condition: { op: 'gt', path: 'steps.count_holdable_fulfillment_orders.output.count', value: 0 },
        },
        {
          id: 'wait_for_fulfillment_routing',
          type: 'wait',
          durationSec: 60,
        },
        {
          id: 'refresh_order_routing',
          type: 'refresh_entity',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'steps.extract_order.output.order_id' } },
        },
        {
          id: 'count_refreshed_holdable_fulfillment_orders',
          type: 'transform',
          output: {
            count: { $expr: 'len(steps.refresh_order_routing.output.holdable_fulfillment_orders)' },
          },
        },
        {
          id: 'has_refreshed_fulfillment_order',
          type: 'branch',
          condition: { op: 'gt', path: 'steps.count_refreshed_holdable_fulfillment_orders.output.count', value: 0 },
        },
        {
          id: 'tag_unrouted_high_value_review',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: {
            order_id: { $expr: 'steps.refresh_order_routing.output.order_id' },
            tag: 'high-value-routing-manual-review',
          },
        },
        {
          id: 'alert_unrouted_high_value_order',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("shopify-unrouted-high-value:", steps.refresh_order_routing.output.order_id)' },
          args: {
            channel: '#ops-orders',
            text: { $expr: 'concat("Manual review required: high-value Shopify order ", steps.refresh_order_routing.output.order_number, " ($", steps.refresh_order_routing.output.total_price, " ", steps.refresh_order_routing.output.currency, ") still has 0 holdable fulfillment orders after recheck (tagged high-value-routing-manual-review).")' },
          },
        },
        {
          id: 'check_fulfillment_truncation',
          type: 'transform',
          output: {
            truncated: {
              $expr: 'coalesce(steps.refresh_order_routing.output.fulfillment_orders_truncated, steps.get_order.output.fulfillment_orders_truncated, false)',
            },
          },
        },
        {
          id: 'is_fulfillment_orders_truncated',
          type: 'branch',
          condition: { op: 'eq', path: 'steps.check_fulfillment_truncation.output.truncated', value: true },
        },
        {
          id: 'tag_truncated_high_value_review',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          onError: { strategy: 'route' },
          args: {
            order_id: { $expr: 'steps.get_order.output.order_id' },
            tag: 'high-value-routing-manual-review',
          },
        },
        {
          id: 'notify_slack',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          onError: { strategy: 'route' },
          idempotencyKey: { $expr: 'concat("shopify-hold-review:", steps.get_order.output.order_id)' },
          args: {
            channel: '#ops-orders',
            text: { $expr: 'concat("High-value Shopify order ", steps.get_order.output.order_number, " ($", steps.get_order.output.total_price, " ", steps.get_order.output.currency, ") queued for fulfillment hold approval across ", str(coalesce(steps.count_refreshed_holdable_fulfillment_orders.output.count, steps.count_holdable_fulfillment_orders.output.count)), " eligible fulfillment order(s) (fulfillment_orders_truncated=", str(steps.check_fulfillment_truncation.output.truncated), ", truncation_review_tag_applied=", str(coalesce(steps.tag_truncated_high_value_review.output.applied, false)), ").")' },
          },
        },
        {
          id: 'hold_each_fulfillment_order',
          type: 'for_each',
          items: { $expr: 'coalesce(steps.refresh_order_routing.output.holdable_fulfillment_orders, steps.get_order.output.holdable_fulfillment_orders)' },
          maxItems: 250,
          body: {
            entry: 'approve_hold',
            nodes: [
              {
                id: 'approve_hold',
                type: 'approval',
                ledgerAction: 'shopify.fulfillment_order.hold',
                governedTool: 'shopify_hold_fulfillment_order',
                governedSchemaHash: pinFor('shopify_hold_fulfillment_order'),
                governedArgs: {
                  fulfillment_order_id: { $expr: 'loop.item.id' },
                  reason: 'HIGH_RISK_OF_FRAUD',
                  reason_notes: 'Order exceeded $500 review threshold.',
                },
                risk: 'standard',
                target: { $expr: 'concat(steps.get_order.output.order_id, ":", loop.item.id)' },
                amountCents: { $expr: 'steps.get_order.output.total_cents' },
                currency: { $expr: 'steps.get_order.output.currency' },
                expiresInSec: 3600,
                input: {
                  order_id: { $expr: 'steps.get_order.output.order_id' },
                  order_number: { $expr: 'steps.get_order.output.order_number' },
                  fulfillment_order_id: { $expr: 'loop.item.id' },
                  fulfillment_order_status: { $expr: 'loop.item.status' },
                  total_cents: { $expr: 'steps.get_order.output.total_cents' },
                },
              },
              {
                id: 'hold_fulfillment',
                type: 'connect_tool',
                tool: 'shopify_hold_fulfillment_order',
                schemaHash: pinFor('shopify_hold_fulfillment_order'),
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'concat(steps.approve_hold.output.warrant.actionId, ":", loop.item.id)' },
                warrantRef: { $expr: 'steps.approve_hold.output.warrant' },
                args: {
                  fulfillment_order_id: { $expr: 'loop.item.id' },
                  reason: 'HIGH_RISK_OF_FRAUD',
                  reason_notes: 'Order exceeded $500 review threshold.',
                },
              },
              {
                id: 'tag_declined',
                type: 'connect_tool',
                tool: 'shopify_add_order_tag',
                schemaHash: pinFor('shopify_add_order_tag'),
                sideEffects: 'idempotent',
                args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'hold-not-approved' },
              },
            ],
            edges: [
              { from: 'approve_hold', port: 'approved', to: 'hold_fulfillment' },
              { from: 'approve_hold', port: 'rejected', to: 'tag_declined' },
              { from: 'approve_hold', port: 'expired', to: 'tag_declined' },
            ],
          },
        },
        {
          id: 'skip_standard_order',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_shopify_order_created', port: 'out', to: 'extract_order' },
        { from: 'extract_order', port: 'out', to: 'has_order_id' },
        { from: 'has_order_id', port: 'true', to: 'get_order' },
        { from: 'has_order_id', port: 'false', to: 'missing_order_id' },
        { from: 'get_order', port: 'out', to: 'is_high_value' },
        { from: 'is_high_value', port: 'true', to: 'count_holdable_fulfillment_orders' },
        { from: 'is_high_value', port: 'false', to: 'skip_standard_order' },
        { from: 'count_holdable_fulfillment_orders', port: 'out', to: 'has_fulfillment_order' },
        { from: 'has_fulfillment_order', port: 'true', to: 'check_fulfillment_truncation' },
        { from: 'has_fulfillment_order', port: 'false', to: 'wait_for_fulfillment_routing' },
        { from: 'wait_for_fulfillment_routing', port: 'out', to: 'refresh_order_routing' },
        { from: 'refresh_order_routing', port: 'out', to: 'count_refreshed_holdable_fulfillment_orders' },
        { from: 'count_refreshed_holdable_fulfillment_orders', port: 'out', to: 'has_refreshed_fulfillment_order' },
        { from: 'has_refreshed_fulfillment_order', port: 'true', to: 'check_fulfillment_truncation' },
        { from: 'has_refreshed_fulfillment_order', port: 'false', to: 'tag_unrouted_high_value_review' },
        { from: 'tag_unrouted_high_value_review', port: 'out', to: 'alert_unrouted_high_value_order' },
        { from: 'check_fulfillment_truncation', port: 'out', to: 'is_fulfillment_orders_truncated' },
        { from: 'is_fulfillment_orders_truncated', port: 'true', to: 'tag_truncated_high_value_review' },
        { from: 'tag_truncated_high_value_review', port: 'out', to: 'notify_slack' },
        { from: 'tag_truncated_high_value_review', port: 'error', to: 'notify_slack' },
        { from: 'is_fulfillment_orders_truncated', port: 'false', to: 'notify_slack' },
        { from: 'notify_slack', port: 'out', to: 'hold_each_fulfillment_order' },
        { from: 'notify_slack', port: 'error', to: 'hold_each_fulfillment_order' },
      ],
      pinData: {
        on_shopify_order_created: {
          provider: 'shopify',
          eventType: 'orders/create',
          deliveryId: 'del_4821_create',
          verified: true,
          receivedAt: '2026-01-01T00:00:00.000Z',
          payload: {
            id: 5678904821,
            admin_graphql_api_id: 'gid://shopify/Order/5678904821',
            name: '#4821',
            order_number: 4821,
            total_price: '785.00',
            currency: 'USD',
            email: 'buyer@shop.test',
            line_items: [{ sku: 'ESPRESSO-PRO', quantity: 1, price: '785.00' }],
          },
        },
        get_order: {
          order_id: '5678904821',
          order_number: '#4821',
          name: '#4821',
          total_cents: 78500,
          total_price: '785.00',
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: [],
          note: null,
          email: 'buyer@shop.test',
          customer_email: 'buyer@shop.test',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '99004821', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '99004821', status: 'open' }],
          fulfillment_orders_truncated: false,
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-customer-vip-klaviyo',
    title: 'Tag repeat VIP customers and sync to Klaviyo',
    category: 'commerce',
    description: 'On a paid Shopify order, checks the customer order history, tags repeat buyers (3+ orders) as VIP in Shopify, records a Klaviyo lifecycle event, and notifies Slack.',
    connectors: ['shopify', 'klaviyo', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-customer-vip-klaviyo',
      title: 'Tag repeat VIP customers and sync to Klaviyo',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [
        {
          id: 'extract_customer',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
            customer_id: { $expr: 'str(coalesce(trigger.payload.customer.admin_graphql_api_id, trigger.payload.customer.id))' },
            email: { $expr: 'str(coalesce(trigger.payload.email, trigger.payload.customer.email))' },
          },
        },
        {
          id: 'has_required_ids',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'neq', path: 'steps.extract_customer.output.order_id', value: '' },
              { op: 'neq', path: 'steps.extract_customer.output.customer_id', value: '' },
            ],
          },
        },
        {
          id: 'get_customer',
          type: 'query',
          tool: 'shopify_get_customer',
          schemaHash: pinFor('shopify_get_customer'),
          sideEffects: 'none',
          args: { customer_id: { $expr: 'steps.extract_customer.output.customer_id' } },
        },
        {
          id: 'is_repeat_vip',
          type: 'branch',
          condition: { op: 'gte', path: 'steps.get_customer.output.orders_count', value: 3 },
        },
        {
          id: 'tag_vip_customer',
          type: 'connect_tool',
          tool: 'shopify_add_customer_tags',
          schemaHash: pinFor('shopify_add_customer_tags'),
          sideEffects: 'idempotent',
          args: { customer_id: { $expr: 'steps.get_customer.output.customer_id' }, tags: ['vip', 'repeat-buyer'] },
        },
        {
          id: 'resolve_vip_email',
          type: 'transform',
          output: {
            resolved_email: {
              $expr: 'trim(str(coalesce(steps.get_customer.output.email, steps.extract_customer.output.email)))',
            },
            at_parts_count: {
              $expr: 'len(split(trim(str(coalesce(steps.get_customer.output.email, steps.extract_customer.output.email))), "@"))',
            },
            local_part: {
              $expr: 'str(at(split(trim(str(coalesce(steps.get_customer.output.email, steps.extract_customer.output.email))), "@"), 0))',
            },
            local_len: {
              $expr: 'len(str(at(split(trim(str(coalesce(steps.get_customer.output.email, steps.extract_customer.output.email))), "@"), 0)))',
            },
            domain_part: {
              $expr: 'str(at(split(trim(str(coalesce(steps.get_customer.output.email, steps.extract_customer.output.email))), "@"), 1))',
            },
            tld_len: {
              $expr: 'len(str(at(split(str(at(split(trim(str(coalesce(steps.get_customer.output.email, steps.extract_customer.output.email))), "@"), 1)), "."), -1)))',
            },
          },
        },
        {
          id: 'has_valid_email_format',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'neq', path: 'steps.resolve_vip_email.output.resolved_email', value: '' },
              { op: 'not', child: { op: 'contains', path: 'steps.resolve_vip_email.output.resolved_email', value: ' ' } },
              { op: 'not', child: { op: 'contains', path: 'steps.resolve_vip_email.output.resolved_email', value: '\t' } },
              { op: 'not', child: { op: 'contains', path: 'steps.resolve_vip_email.output.resolved_email', value: '\n' } },
              { op: 'not', child: { op: 'contains', path: 'steps.resolve_vip_email.output.resolved_email', value: '\r' } },
              { op: 'eq', path: 'steps.resolve_vip_email.output.at_parts_count', value: 2 },
              { op: 'gte', path: 'steps.resolve_vip_email.output.local_len', value: 1 },
              { op: 'not', child: { op: 'starts_with', path: 'steps.resolve_vip_email.output.local_part', value: '.' } },
              { op: 'not', child: { op: 'ends_with', path: 'steps.resolve_vip_email.output.local_part', value: '.' } },
              { op: 'not', child: { op: 'contains', path: 'steps.resolve_vip_email.output.local_part', value: '..' } },
              { op: 'contains', path: 'steps.resolve_vip_email.output.domain_part', value: '.' },
              { op: 'not', child: { op: 'starts_with', path: 'steps.resolve_vip_email.output.domain_part', value: '.' } },
              { op: 'not', child: { op: 'ends_with', path: 'steps.resolve_vip_email.output.domain_part', value: '.' } },
              { op: 'not', child: { op: 'contains', path: 'steps.resolve_vip_email.output.domain_part', value: '..' } },
              { op: 'gte', path: 'steps.resolve_vip_email.output.tld_len', value: 2 },
            ],
          },
        },
        {
          id: 'track_klaviyo',
          type: 'connect_tool',
          tool: 'klaviyo_track_event',
          schemaHash: pinFor('klaviyo_track_event'),
          sideEffects: 'idempotent',
          args: {
            profile_id: { $expr: 'steps.resolve_vip_email.output.resolved_email' },
            metric_name: 'VIP Order Placed',
            event_id: { $expr: 'concat("vip-order:", steps.extract_customer.output.order_id)' },
          },
        },
        {
          id: 'tag_vip_missing_email_review',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: {
            order_id: { $expr: 'steps.extract_customer.output.order_id' },
            tag: 'vip-klaviyo-email-missing-review',
          },
        },
        {
          id: 'notify_vip_slack',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("vip-slack:", steps.extract_customer.output.order_id)' },
          args: {
            channel: '#vip-concierge',
            text: { $expr: 'concat("VIP customer ", steps.get_customer.output.customer_id, " placed order ", steps.extract_customer.output.order_id, ".")' },
          },
        },
        {
          id: 'skip_non_vip',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_shopify_order_paid', port: 'out', to: 'extract_customer' },
        { from: 'extract_customer', port: 'out', to: 'has_required_ids' },
        { from: 'has_required_ids', port: 'true', to: 'get_customer' },
        { from: 'has_required_ids', port: 'false', to: 'skip_non_vip' },
        { from: 'get_customer', port: 'out', to: 'is_repeat_vip' },
        { from: 'is_repeat_vip', port: 'true', to: 'tag_vip_customer' },
        { from: 'tag_vip_customer', port: 'out', to: 'resolve_vip_email' },
        { from: 'resolve_vip_email', port: 'out', to: 'has_valid_email_format' },
        { from: 'has_valid_email_format', port: 'true', to: 'track_klaviyo' },
        { from: 'track_klaviyo', port: 'out', to: 'notify_vip_slack' },
        { from: 'has_valid_email_format', port: 'false', to: 'tag_vip_missing_email_review' },
        { from: 'tag_vip_missing_email_review', port: 'out', to: 'notify_vip_slack' },
        { from: 'is_repeat_vip', port: 'false', to: 'skip_non_vip' },
      ],
      pinData: {
        on_shopify_order_paid: {
          provider: 'shopify',
          eventType: 'orders/paid',
          deliveryId: 'del_5510',
          verified: true,
          receivedAt: '2026-01-01T00:00:00.000Z',
          payload: {
            id: 5678905510,
            admin_graphql_api_id: 'gid://shopify/Order/5678905510',
            name: '#5510',
            total_price: '240.00',
            currency: 'USD',
            email: 'vip@example.com',
            customer: {
              id: 88001234,
              admin_graphql_api_id: 'gid://shopify/Customer/88001234',
              email: 'vip@example.com',
              orders_count: 5,
              total_spent: '1450.00',
            },
            line_items: [{ sku: 'ROAST-SUB-1', quantity: 1 }],
          },
        },
        get_customer: {
          customer_id: '88001234',
          email: 'vip@example.com',
          first_name: 'Maya',
          last_name: 'Chen',
          state: 'enabled',
          tags: ['repeat'],
          orders_count: 5,
          total_spent: '1450.00',
          currency: 'USD',
          email_marketing_consent: 'subscribed',
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-order-cancel-triage',
    title: 'Open a Gorgias ticket and alert Slack when an order cancels',
    category: 'support',
    description: 'When a Shopify order cancels, opens a Gorgias support ticket with order details and alerts the support channel in Slack.',
    connectors: ['shopify', 'gorgias', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-order-cancel-triage',
      title: 'Open a Gorgias ticket and alert Slack when an order cancels',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_cancelled',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/cancelled'],
      },
      nodes: [
        {
          id: 'normalize_cancellation',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
            order_number: { $expr: 'str(coalesce(trigger.payload.name, trigger.payload.order_number, trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
            customer_email: { $expr: 'str(coalesce(trigger.payload.email, trigger.payload.customer.email))' },
            cancel_reason: { $expr: 'coalesce(trigger.payload.cancel_reason, "unspecified")' },
            total_price: { $expr: 'str(coalesce(trigger.payload.total_price, trigger.payload.current_total_price))' },
          },
        },
        {
          id: 'has_required_fields',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'neq', path: 'steps.normalize_cancellation.output.order_id', value: '' },
              { op: 'neq', path: 'steps.normalize_cancellation.output.customer_email', value: '' },
            ],
          },
        },
        {
          id: 'missing_required_fields',
          type: 'stop_and_error',
          message: 'Shopify orders/cancelled webhook payload is missing required order ID or customer email.',
        },
        {
          id: 'open_gorgias_ticket',
          type: 'connect_tool',
          tool: 'gorgias_create_ticket',
          schemaHash: pinFor('gorgias_create_ticket'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("cancel-ticket:", steps.normalize_cancellation.output.order_id)' },
          args: {
            customer_email: { $expr: 'steps.normalize_cancellation.output.customer_email' },
            subject: { $expr: 'concat("Cancelled Shopify order ", steps.normalize_cancellation.output.order_number)' },
            body: { $expr: 'concat("Order ", steps.normalize_cancellation.output.order_id, " ($", steps.normalize_cancellation.output.total_price, ") cancelled with reason: ", steps.normalize_cancellation.output.cancel_reason)' },
            channel: 'api',
            priority: 'high',
          },
        },
        {
          id: 'notify_support_slack',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("cancel-slack:", steps.normalize_cancellation.output.order_id)' },
          args: {
            channel: '#support-escalations',
            text: { $expr: 'concat("Cancelled order ", steps.normalize_cancellation.output.order_number, " (", steps.normalize_cancellation.output.cancel_reason, ") opened Gorgias ticket.")' },
          },
        },
      ],
      edges: [
        { from: 'on_shopify_order_cancelled', port: 'out', to: 'normalize_cancellation' },
        { from: 'normalize_cancellation', port: 'out', to: 'has_required_fields' },
        { from: 'has_required_fields', port: 'true', to: 'open_gorgias_ticket' },
        { from: 'has_required_fields', port: 'false', to: 'missing_required_fields' },
        { from: 'open_gorgias_ticket', port: 'out', to: 'notify_support_slack' },
      ],
      pinData: {
        on_shopify_order_cancelled: {
          provider: 'shopify',
          eventType: 'orders/cancelled',
          deliveryId: 'del_7741',
          verified: true,
          receivedAt: '2026-01-01T00:00:00.000Z',
          payload: {
            id: 5678907741,
            admin_graphql_api_id: 'gid://shopify/Order/5678907741',
            name: '#7741',
            order_number: 7741,
            total_price: '189.00',
            currency: 'USD',
            email: 'customer@example.com',
            cancel_reason: 'inventory',
            line_items: [{ sku: 'BOOT-TAN-10', quantity: 1 }],
          },
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-48h-unfulfilled-alert',
    title: 'Alert Slack and tag metafield when a Shopify order stays unfulfilled for 48 hours',
    category: 'operations',
    description: 'Waits 48 hours after an order is created, checks current fulfillment status in Shopify, alerts Slack if it is still unfulfilled, and records an operations metafield.',
    connectors: ['shopify', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-48h-unfulfilled-alert',
      title: 'Alert Slack and tag metafield when a Shopify order stays unfulfilled for 48 hours',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_created',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/create'],
      },
      nodes: [
        {
          id: 'extract_order',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          },
        },
        {
          id: 'has_order_id',
          type: 'branch',
          condition: { op: 'neq', path: 'steps.extract_order.output.order_id', value: '' },
        },
        {
          id: 'missing_order_id',
          type: 'stop_and_error',
          message: 'Shopify orders/create webhook payload is missing an order ID.',
        },
        {
          id: 'wait_48h',
          type: 'wait',
          durationSec: 172800,
        },
        {
          id: 'refresh_order',
          type: 'refresh_entity',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'steps.extract_order.output.order_id' } },
        },
        {
          id: 'is_still_unfulfilled',
          type: 'branch',
          condition: { op: 'eq', path: 'steps.refresh_order.output.fulfillment_status', value: 'unfulfilled' },
        },
        {
          id: 'alert_unfulfilled_slack',
          type: 'connect_tool',
          tool: 'slack_post_message',
          schemaHash: pinFor('slack_post_message'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("unfulfilled-48h:", steps.refresh_order.output.order_id)' },
          args: {
            channel: '#ops-fulfillment',
            text: { $expr: 'concat("SLA breach: Shopify order ", steps.refresh_order.output.order_number, " ($", steps.refresh_order.output.total_price, " ", steps.refresh_order.output.currency, ") is still unfulfilled 48 hours after creation.")' },
          },
        },
        {
          id: 'mark_sla_metafield',
          type: 'connect_tool',
          tool: 'shopify_set_metafield',
          schemaHash: pinFor('shopify_set_metafield'),
          sideEffects: 'idempotent',
          args: {
            owner_id: { $expr: 'steps.refresh_order.output.order_id' },
            owner_type: 'order',
            namespace: 'archway_ops',
            key: 'sla_48h_alerted',
            type: 'single_line_text_field',
            value: 'alerted',
          },
        },
        {
          id: 'skip_already_fulfilled',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_shopify_order_created', port: 'out', to: 'extract_order' },
        { from: 'extract_order', port: 'out', to: 'has_order_id' },
        { from: 'has_order_id', port: 'true', to: 'wait_48h' },
        { from: 'has_order_id', port: 'false', to: 'missing_order_id' },
        { from: 'wait_48h', port: 'out', to: 'refresh_order' },
        { from: 'refresh_order', port: 'out', to: 'is_still_unfulfilled' },
        { from: 'is_still_unfulfilled', port: 'true', to: 'alert_unfulfilled_slack' },
        { from: 'is_still_unfulfilled', port: 'false', to: 'skip_already_fulfilled' },
        { from: 'alert_unfulfilled_slack', port: 'out', to: 'mark_sla_metafield' },
      ],
      pinData: {
        on_shopify_order_created: {
          provider: 'shopify',
          eventType: 'orders/create',
          deliveryId: 'del_48h_5001',
          verified: true,
          receivedAt: '2026-01-01T08:00:00.000Z',
          payload: {
            id: 5678905001,
            admin_graphql_api_id: 'gid://shopify/Order/5678905001',
            name: '#5001',
            order_number: 5001,
            total_price: '320.00',
            currency: 'USD',
            email: 'buyer@shop.test',
            fulfillment_status: null,
          },
        },
        refresh_order: {
          order_id: '5678905001',
          order_number: '#5001',
          name: '#5001',
          total_cents: 32000,
          total_price: '320.00',
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: [],
          note: null,
          email: 'buyer@shop.test',
          customer_email: 'buyer@shop.test',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '99005001', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '99005001', status: 'open' }],
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-low-inventory-restock',
    title: 'Alert Slack when total Shopify inventory across all locations drops below 10',
    category: 'operations',
    description: 'Checks combined available inventory across all Shopify locations after an inventory update and alerts Slack when total stock falls below 10 units.',
    connectors: ['shopify', 'slack'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-low-inventory-restock',
      title: 'Alert Slack when total Shopify inventory across all locations drops below 10',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_inventory_updated',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['inventory_levels/update'],
      },
      nodes: [
        {
          id: 'extract_inventory',
          type: 'transform',
          output: {
            inventory_item_id: { $expr: 'str(coalesce(trigger.payload.inventory_item_id, trigger.payload.id))' },
            event_entity_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id, trigger.payload.inventory_item_id))' },
            delivery_id: { $expr: 'str(coalesce(trigger.deliveryId, trigger.payload.admin_graphql_api_id, trigger.payload.inventory_item_id, trigger.payload.id))' },
          },
        },
        {
          id: 'has_inventory_item',
          type: 'branch',
          condition: { op: 'neq', path: 'steps.extract_inventory.output.inventory_item_id', value: '' },
        },
        {
          id: 'missing_inventory_item',
          type: 'stop_and_error',
          message: 'Shopify inventory_levels/update webhook payload is missing inventory_item_id.',
        },
        {
          id: 'get_inventory',
          type: 'query',
          tool: 'shopify_get_inventory_data',
          schemaHash: pinFor('shopify_get_inventory_data'),
          sideEffects: 'none',
          args: {
            query: { $expr: 'concat("id:", steps.extract_inventory.output.inventory_item_id)' },
            max_items: 10,
          },
        },
        {
          id: 'has_complete_low_stock',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'neq', path: 'steps.get_inventory.output.truncated', value: true },
              {
                op: 'any',
                path: 'steps.get_inventory.output.inventory_items',
                where: { op: 'lt', path: 'total_available', value: 10 },
              },
            ],
          },
        },
        {
          id: 'alert_low_stock_items',
          type: 'for_each',
          items: { $expr: 'steps.get_inventory.output.inventory_items' },
          maxItems: 50,
          body: {
            entry: 'is_item_low',
            nodes: [
              {
                id: 'is_item_low',
                type: 'branch',
                condition: { op: 'lt', path: 'loop.item.total_available', value: 10 },
              },
              {
                id: 'notify_restock_slack',
                type: 'connect_tool',
                tool: 'slack_post_message',
                schemaHash: pinFor('slack_post_message'),
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'concat("low-inventory:", steps.extract_inventory.output.delivery_id, ":", loop.item.inventory_item_id)' },
                args: {
                  channel: '#ops-inventory',
                  text: { $expr: 'concat("Low inventory alert: SKU ", coalesce(loop.item.sku, loop.item.inventory_item_id), " has only ", str(loop.item.total_available), " total unit(s) available across all locations. Trigger restock.")' },
                },
              },
              {
                id: 'skip_healthy_item',
                type: 'noop',
              },
            ],
            edges: [
              { from: 'is_item_low', port: 'true', to: 'notify_restock_slack' },
              { from: 'is_item_low', port: 'false', to: 'skip_healthy_item' },
            ],
          },
        },
        {
          id: 'skip_sufficient_stock',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_shopify_inventory_updated', port: 'out', to: 'extract_inventory' },
        { from: 'extract_inventory', port: 'out', to: 'has_inventory_item' },
        { from: 'has_inventory_item', port: 'true', to: 'get_inventory' },
        { from: 'has_inventory_item', port: 'false', to: 'missing_inventory_item' },
        { from: 'get_inventory', port: 'out', to: 'has_complete_low_stock' },
        { from: 'has_complete_low_stock', port: 'true', to: 'alert_low_stock_items' },
        { from: 'has_complete_low_stock', port: 'false', to: 'skip_sufficient_stock' },
      ],
      pinData: {
        on_shopify_inventory_updated: {
          provider: 'shopify',
          eventType: 'inventory_levels/update',
          deliveryId: 'del_inv_6101',
          verified: true,
          receivedAt: '2026-01-01T09:00:00.000Z',
          payload: {
            inventory_item_id: 6101,
            location_id: 101,
            available: 3,
            updated_at: '2026-01-01T09:00:00Z',
            admin_graphql_api_id: 'gid://shopify/InventoryLevel/6101?inventory_item_id=6101',
          },
        },
        get_inventory: {
          inventory_items: [
            {
              inventory_item_id: '6101',
              sku: 'ESPRESSO-PRO',
              tracked: true,
              total_available: 3,
              inventory_levels: [
                { location_id: '101', location_name: 'PDX-01', available: 3 },
                { location_id: '102', location_name: 'NYC-02', available: 0 },
              ],
            },
          ],
          count: 1,
          has_next_page: false,
          end_cursor: null,
          locations_complete: true,
          truncated: false,
        },
      },
    },
  },
  {
    slug: 'shopify-webhook-high-risk-approval-capture',
    title: 'Require approval before capturing payment on high-risk or high-value Shopify orders',
    category: 'payments',
    description: 'Checks authorized high-risk or high-value Shopify orders for a single unambiguous authorization, requires approval before capturing customer presentment currency, and tags confirmed, pending, or declined outcomes.',
    connectors: ['shopify'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-webhook-high-risk-approval-capture',
      title: 'Require approval before capturing payment on high-risk or high-value Shopify orders',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_created',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/create'],
      },
      nodes: [
        {
          id: 'extract_order',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
            risk_level: { $expr: 'lower(coalesce(trigger.payload.risk_level, "normal"))' },
          },
        },
        {
          id: 'has_order_id',
          type: 'branch',
          condition: { op: 'neq', path: 'steps.extract_order.output.order_id', value: '' },
        },
        {
          id: 'missing_order_id',
          type: 'stop_and_error',
          message: 'Shopify orders/create webhook payload is missing an order ID.',
        },
        {
          id: 'get_order',
          type: 'query',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'steps.extract_order.output.order_id' } },
        },
        {
          id: 'needs_capture_review',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'eq', path: 'steps.get_order.output.financial_status', value: 'authorized' },
              {
                op: 'or',
                children: [
                  { op: 'gte', path: 'steps.get_order.output.total_cents', value: 50000 },
                  { op: 'eq', path: 'steps.extract_order.output.risk_level', value: 'high' },
                  { op: 'contains', path: 'steps.get_order.output.tags', value: 'high-risk' },
                ],
              },
            ],
          },
        },
        {
          id: 'has_unambiguous_authorization',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'exists', path: 'steps.get_order.output.authorization_transaction_id', value: true },
              { op: 'neq', path: 'steps.get_order.output.authorization_transaction_id', value: '' },
              { op: 'exists', path: 'steps.get_order.output.capturable_amount', value: true },
              { op: 'neq', path: 'steps.get_order.output.capturable_amount', value: '' },
              { op: 'exists', path: 'steps.get_order.output.capturable_currency', value: true },
              { op: 'neq', path: 'steps.get_order.output.capturable_currency', value: '' },
            ],
          },
        },
        {
          id: 'approve_capture',
          type: 'approval',
          ledgerAction: 'shopify.order.capture_payment',
          governedTool: 'shopify_capture_payment',
          governedSchemaHash: pinFor('shopify_capture_payment'),
          governedArgs: {
            order_id: { $expr: 'steps.get_order.output.order_id' },
            parent_transaction_id: { $expr: 'steps.get_order.output.authorization_transaction_id' },
            amount: { $expr: 'steps.get_order.output.capturable_amount' },
            currency: { $expr: 'steps.get_order.output.capturable_currency' },
          },
          risk: 'high',
          target: { $expr: 'steps.get_order.output.order_id' },
          subject: {
            $expr: 'concat("Capture ", steps.get_order.output.capturable_amount, " ", steps.get_order.output.capturable_currency, " for Shopify order ", steps.get_order.output.order_number)',
          },
          currency: { $expr: 'steps.get_order.output.capturable_currency' },
          expiresInSec: 3600,
          input: {
            order_id: { $expr: 'steps.get_order.output.order_id' },
            order_number: { $expr: 'steps.get_order.output.order_number' },
            authorization_transaction_id: { $expr: 'steps.get_order.output.authorization_transaction_id' },
            amount: { $expr: 'steps.get_order.output.capturable_amount' },
            currency: { $expr: 'steps.get_order.output.capturable_currency' },
            capturable_amount: { $expr: 'steps.get_order.output.capturable_amount' },
            capturable_currency: { $expr: 'steps.get_order.output.capturable_currency' },
            presentment_total_price: { $expr: 'steps.get_order.output.presentment_total_price' },
            presentment_currency: { $expr: 'steps.get_order.output.presentment_currency' },
            shop_total_price: { $expr: 'steps.get_order.output.total_price' },
            shop_total_cents: { $expr: 'steps.get_order.output.total_cents' },
            shop_currency: { $expr: 'steps.get_order.output.currency' },
            risk_level: { $expr: 'steps.extract_order.output.risk_level' },
          },
        },
        {
          id: 'capture_payment',
          type: 'connect_tool',
          tool: 'shopify_capture_payment',
          schemaHash: pinFor('shopify_capture_payment'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("shopify-capture:", steps.approve_capture.output.warrant.actionId)' },
          warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
          args: {
            order_id: { $expr: 'steps.get_order.output.order_id' },
            parent_transaction_id: { $expr: 'steps.get_order.output.authorization_transaction_id' },
            amount: { $expr: 'steps.get_order.output.capturable_amount' },
            currency: { $expr: 'steps.get_order.output.capturable_currency' },
          },
        },
        {
          id: 'capture_confirmed',
          type: 'branch',
          condition: { op: 'eq', path: 'steps.capture_payment.output.captured', value: true },
        },
        {
          id: 'tag_captured',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'payment-captured-approved' },
        },
        {
          id: 'tag_capture_pending',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'payment-capture-pending-reconciliation' },
        },
        {
          id: 'tag_capture_declined',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_order.output.order_id' }, tag: 'capture-review-declined' },
        },
        {
          id: 'skip_manual_capture_review',
          type: 'noop',
        },
        {
          id: 'skip_standard_order',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_shopify_order_created', port: 'out', to: 'extract_order' },
        { from: 'extract_order', port: 'out', to: 'has_order_id' },
        { from: 'has_order_id', port: 'true', to: 'get_order' },
        { from: 'has_order_id', port: 'false', to: 'missing_order_id' },
        { from: 'get_order', port: 'out', to: 'needs_capture_review' },
        { from: 'needs_capture_review', port: 'true', to: 'has_unambiguous_authorization' },
        { from: 'needs_capture_review', port: 'false', to: 'skip_standard_order' },
        { from: 'has_unambiguous_authorization', port: 'true', to: 'approve_capture' },
        { from: 'has_unambiguous_authorization', port: 'false', to: 'skip_manual_capture_review' },
        { from: 'approve_capture', port: 'approved', to: 'capture_payment' },
        { from: 'capture_payment', port: 'out', to: 'capture_confirmed' },
        { from: 'capture_confirmed', port: 'true', to: 'tag_captured' },
        { from: 'capture_confirmed', port: 'false', to: 'tag_capture_pending' },
        { from: 'approve_capture', port: 'rejected', to: 'tag_capture_declined' },
        { from: 'approve_capture', port: 'expired', to: 'tag_capture_declined' },
      ],
      pinData: {
        on_shopify_order_created: {
          provider: 'shopify',
          eventType: 'orders/create',
          deliveryId: 'del_cap_5099',
          verified: true,
          receivedAt: '2026-01-01T10:00:00.000Z',
          payload: {
            id: 5678905099,
            admin_graphql_api_id: 'gid://shopify/Order/5678905099',
            name: '#5099',
            order_number: 5099,
            total_price: '920.00',
            currency: 'USD',
            email: 'risk@shop.test',
            financial_status: 'authorized',
            risk_level: 'high',
          },
        },
        get_order: {
          order_id: '5678905099',
          order_number: '#5099',
          name: '#5099',
          total_cents: 92000,
          total_price: '920.00',
          currency: 'USD',
          presentment_total_price: '920.00',
          presentment_currency: 'USD',
          capturable_amount: '920.00',
          capturable_currency: 'USD',
          authorization_transaction_id: 'auth_5099',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'authorized',
          tags: ['high-risk'],
          note: null,
          email: 'risk@shop.test',
          customer_email: 'risk@shop.test',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '99005099', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '99005099', status: 'open' }],
        },
        capture_payment: {
          order_id: '5678905099',
          transaction_id: 'cap_5099',
          status: 'success',
          captured: true,
          pending: false,
          amount: '920.00',
          currency: 'USD',
        },
      },
    },
  },
  {
    slug: 'shopify-loop-return-triage',
    title: 'Verify Loop return order linkage, tag Shopify order, and open Gorgias triage ticket',
    category: 'support',
    description: 'Checks that a Loop return is linked to a real Shopify order, tags the Shopify order for warehouse review, and opens a Gorgias support ticket.',
    connectors: ['loop_returns', 'shopify', 'gorgias'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-loop-return-triage',
      title: 'Verify Loop return order linkage, tag Shopify order, and open Gorgias triage ticket',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_loop_return_webhook',
        type: 'webhook',
        provider: 'loop_returns',
        eventTypes: ['return.created', 'return.updated'],
      },
      nodes: [
        {
          id: 'extract_return',
          type: 'transform',
          output: {
            return_id: {
              $expr: 'str(coalesce(trigger.return_id, trigger.payload.return_id, trigger.admin_graphql_api_id, trigger.payload.admin_graphql_api_id, trigger.id, trigger.payload.id))',
            },
            explicit_email: {
              $expr: 'str(coalesce(trigger.customer_detail.email, trigger.payload.customer_detail.email, trigger.customer.email, trigger.payload.customer.email, trigger.customer_email, trigger.payload.customer_email, trigger.email, trigger.payload.email))',
            },
          },
        },
        {
          id: 'has_return_id',
          type: 'branch',
          condition: { op: 'neq', path: 'steps.extract_return.output.return_id', value: '' },
        },
        {
          id: 'resolve_customer_email',
          type: 'switch',
          cases: [
            {
              port: 'explicit',
              condition: { op: 'neq', path: 'steps.extract_return.output.explicit_email', value: '' },
            },
            {
              port: 'top_level_customer_str',
              condition: {
                op: 'and',
                children: [
                  { op: 'starts_with', path: 'trigger.customer', value: '' },
                  { op: 'contains', path: 'trigger.customer', value: '@' },
                ],
              },
            },
            {
              port: 'wrapped_customer_str',
              condition: {
                op: 'and',
                children: [
                  { op: 'starts_with', path: 'trigger.payload.customer', value: '' },
                  { op: 'contains', path: 'trigger.payload.customer', value: '@' },
                ],
              },
            },
          ],
        },
        {
          id: 'use_explicit_email',
          type: 'transform',
          output: {
            customer_email: { $expr: 'steps.extract_return.output.explicit_email' },
          },
        },
        {
          id: 'use_top_level_customer',
          type: 'transform',
          output: {
            customer_email: { $expr: 'trigger.customer' },
          },
        },
        {
          id: 'use_wrapped_customer',
          type: 'transform',
          output: {
            customer_email: { $expr: 'trigger.payload.customer' },
          },
        },
        {
          id: 'missing_return_inputs',
          type: 'stop_and_error',
          message: 'Loop Returns webhook payload is missing required return ID or customer email.',
        },
        {
          id: 'get_return',
          type: 'query',
          tool: 'loop_returns_get_return',
          schemaHash: pinFor('loop_returns_get_return'),
          sideEffects: 'none',
          args: { return_id: { $expr: 'steps.extract_return.output.return_id' } },
        },
        {
          id: 'has_linked_order',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'exists', path: 'steps.get_return.output.provider_order_id', value: true },
              { op: 'neq', path: 'steps.get_return.output.provider_order_id', value: '' },
            ],
          },
        },
        {
          id: 'missing_linked_order',
          type: 'stop_and_error',
          message: 'Loop Returns record has no linked Shopify provider_order_id; refusing to mutate Shopify without a verified Shopify order ID.',
        },
        {
          id: 'tag_shopify_order',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: pinFor('shopify_add_order_tag'),
          sideEffects: 'idempotent',
          args: { order_id: { $expr: 'steps.get_return.output.provider_order_id' }, tag: 'loop-return-triage' },
        },
        {
          id: 'open_return_ticket',
          type: 'connect_tool',
          tool: 'gorgias_create_ticket',
          schemaHash: pinFor('gorgias_create_ticket'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("loop-return-ticket:", steps.get_return.output.return_id)' },
          args: {
            customer_email: {
              $expr: 'str(coalesce(steps.use_explicit_email.output.customer_email, steps.use_top_level_customer.output.customer_email, steps.use_wrapped_customer.output.customer_email))',
            },
            subject: { $expr: 'concat("Loop Return triage for return ", steps.get_return.output.return_id)' },
            body: { $expr: 'concat("Loop Return ", steps.get_return.output.return_id, " (state: ", steps.get_return.output.state, ") linked to Shopify order ", steps.get_return.output.provider_order_id, " was tagged for warehouse triage.")' },
            channel: 'api',
            priority: 'normal',
          },
        },
      ],
      edges: [
        { from: 'on_loop_return_webhook', port: 'out', to: 'extract_return' },
        { from: 'extract_return', port: 'out', to: 'has_return_id' },
        { from: 'has_return_id', port: 'true', to: 'resolve_customer_email' },
        { from: 'has_return_id', port: 'false', to: 'missing_return_inputs' },
        { from: 'resolve_customer_email', port: 'explicit', to: 'use_explicit_email' },
        { from: 'resolve_customer_email', port: 'top_level_customer_str', to: 'use_top_level_customer' },
        { from: 'resolve_customer_email', port: 'wrapped_customer_str', to: 'use_wrapped_customer' },
        { from: 'resolve_customer_email', port: 'default', to: 'missing_return_inputs' },
        { from: 'use_explicit_email', port: 'out', to: 'get_return' },
        { from: 'use_top_level_customer', port: 'out', to: 'get_return' },
        { from: 'use_wrapped_customer', port: 'out', to: 'get_return' },
        { from: 'get_return', port: 'out', to: 'has_linked_order' },
        { from: 'has_linked_order', port: 'true', to: 'tag_shopify_order' },
        { from: 'has_linked_order', port: 'false', to: 'missing_linked_order' },
        { from: 'tag_shopify_order', port: 'out', to: 'open_return_ticket' },
      ],
      pinData: {
        on_loop_return_webhook: {
          provider: 'loop_returns',
          eventType: 'return.created',
          deliveryId: 'del_loop_1001',
          verified: true,
          receivedAt: '2026-01-01T13:00:00.000Z',
          payload: {
            id: 'lr_1001',
            trigger: 'return.created',
            topic: 'return',
            customer: 'returner@merchant.test',
            customer_detail: {
              email: 'returner@merchant.test',
            },
            order_id: 3838173,
            provider_order_id: '10001',
          },
        },
        get_return: {
          return_id: 'lr_1001',
          order_id: '10001',
          provider_order_id: '10001',
          loop_order_id: '3838173',
          refund_cents: 14900,
          state: 'flagged',
        },
      },
    },
  },
  {
    slug: 'shopify-recharge-failed-charge-recovery',
    title: 'Recover failed Recharge subscription charges via Klaviyo and Resend',
    category: 'payments',
    description: 'Confirms a Recharge charge failed on a single active subscription, logs a recovery event in Klaviyo, and sends a payment update email through Resend.',
    connectors: ['recharge', 'klaviyo', 'resend'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-recharge-failed-charge-recovery',
      title: 'Recover failed Recharge subscription charges via Klaviyo and Resend',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_recharge_charge_failed',
        type: 'webhook',
        provider: 'recharge',
        eventTypes: ['charge/failed'],
      },
      nodes: [
        {
          id: 'extract_charge',
          type: 'transform',
          output: {
            charge_id: {
              $expr: 'str(coalesce(trigger.charge.id, trigger.payload.charge.id, trigger.charge_id, trigger.payload.charge_id))',
            },
            direct_subscription_id: {
              $expr: 'str(coalesce(trigger.charge.subscription_id, trigger.payload.charge.subscription_id, trigger.subscription_id, trigger.payload.subscription_id))',
            },
            customer_email: {
              $expr: 'str(coalesce(trigger.charge.customer.email, trigger.payload.charge.customer.email, trigger.customer.email, trigger.payload.customer.email, trigger.charge.email, trigger.payload.charge.email, trigger.customer_email, trigger.payload.customer_email, trigger.email, trigger.payload.email))',
            },
            charge_status: {
              $expr: 'lower(str(coalesce(trigger.charge.status, trigger.payload.charge.status, trigger.status, trigger.payload.status)))',
            },
            event_topic: {
              $expr: 'lower(str(coalesce(trigger.eventType, trigger.topic, trigger.event_type, trigger.payload.eventType, trigger.payload.topic, trigger.payload.event_type)))',
            },
            line_items: {
              $expr: 'coalesce(trigger.charge.line_items, trigger.payload.charge.line_items, trigger.line_items, trigger.payload.line_items)',
            },
          },
        },
        {
          id: 'is_failed_charge',
          type: 'branch',
          condition: {
            op: 'or',
            children: [
              {
                op: 'in',
                path: 'steps.extract_charge.output.charge_status',
                values: ['error', 'failed', 'declined'],
              },
              {
                op: 'and',
                children: [
                  {
                    op: 'eq',
                    path: 'steps.extract_charge.output.charge_status',
                    value: '',
                  },
                  {
                    op: 'in',
                    path: 'steps.extract_charge.output.event_topic',
                    values: ['charge/failed', 'charge/max_retries_reached'],
                  },
                ],
              },
            ],
          },
        },
        {
          id: 'skip_non_failed_charge',
          type: 'noop',
        },
        {
          id: 'has_line_items',
          type: 'branch',
          condition: {
            op: 'any',
            path: 'steps.extract_charge.output.line_items',
            where: {
              op: 'or',
              children: [
                { op: 'exists', path: 'purchase_item_type', value: true },
                { op: 'exists', path: 'purchase_item_id', value: true },
                { op: 'exists', path: 'subscription_id', value: true },
              ],
            },
          },
        },
        {
          id: 'extract_line_item_subscriptions',
          type: 'for_each',
          items: { $expr: 'steps.extract_charge.output.line_items' },
          maxItems: 100,
          body: {
            entry: 'normalize_line_item',
            nodes: [
              {
                id: 'normalize_line_item',
                type: 'transform',
                output: {
                  item_type: { $expr: 'lower(str(coalesce(loop.item.purchase_item_type, "")))' },
                  subscription_id: { $expr: 'str(coalesce(loop.item.purchase_item_id, loop.item.subscription_id))' },
                },
              },
              {
                id: 'is_subscription_line_item',
                type: 'branch',
                condition: {
                  op: 'and',
                  children: [
                    { op: 'eq', path: 'steps.normalize_line_item.output.item_type', value: 'subscription' },
                    { op: 'neq', path: 'steps.normalize_line_item.output.subscription_id', value: '' },
                  ],
                },
              },
              {
                id: 'keep_subscription_id',
                type: 'transform',
                output: {
                  subscription_id: { $expr: 'steps.normalize_line_item.output.subscription_id' },
                },
              },
              {
                id: 'skip_non_subscription_item',
                type: 'transform',
                output: {
                  subscription_id: null,
                },
              },
            ],
            edges: [
              { from: 'normalize_line_item', port: 'out', to: 'is_subscription_line_item' },
              { from: 'is_subscription_line_item', port: 'true', to: 'keep_subscription_id' },
              { from: 'is_subscription_line_item', port: 'false', to: 'skip_non_subscription_item' },
            ],
          },
        },
        {
          id: 'collect_subscription_ids',
          type: 'aggregate',
          input: { $expr: 'steps.extract_line_item_subscriptions.output.results' },
          op: 'collect',
          field: 'subscription_id',
          skipNulls: true,
        },
        {
          id: 'dedupe_subscription_ids',
          type: 'dedupe',
          items: { $expr: 'steps.collect_subscription_ids.output' },
          keyExpr: 'loop.item',
        },
        {
          id: 'count_line_item_subscriptions',
          type: 'transform',
          output: {
            subscription_count: { $expr: 'len(steps.dedupe_subscription_ids.output)' },
          },
        },
        {
          id: 'has_multiple_subscriptions',
          type: 'branch',
          condition: {
            op: 'gt',
            path: 'steps.count_line_item_subscriptions.output.subscription_count',
            value: 1,
          },
        },
        {
          id: 'flag_multiple_subscriptions',
          type: 'transform',
          output: {
            multiple_subscriptions: true,
            subscription_count: { $expr: 'steps.count_line_item_subscriptions.output.subscription_count' },
            subscription_ids: { $expr: 'steps.dedupe_subscription_ids.output' },
            charge_id: { $expr: 'steps.extract_charge.output.charge_id' },
          },
        },
        {
          id: 'ambiguous_multiple_subscriptions',
          type: 'stop_and_error',
          message: 'Recharge failed charge spans multiple distinct subscription line items; refusing to guess which subscription to recover.',
        },
        {
          id: 'pick_single_subscription',
          type: 'aggregate',
          input: { $expr: 'steps.dedupe_subscription_ids.output' },
          op: 'min',
        },
        {
          id: 'use_line_item_subscription',
          type: 'transform',
          output: {
            subscription_id: {
              $expr: 'str(coalesce(steps.pick_single_subscription.output, steps.extract_charge.output.direct_subscription_id))',
            },
            multiple_subscriptions: false,
          },
        },
        {
          id: 'use_direct_subscription',
          type: 'transform',
          output: {
            subscription_id: { $expr: 'steps.extract_charge.output.direct_subscription_id' },
            multiple_subscriptions: false,
          },
        },
        {
          id: 'resolve_charge_fields',
          type: 'transform',
          output: {
            subscription_id: {
              $expr: 'str(coalesce(steps.use_line_item_subscription.output.subscription_id, steps.use_direct_subscription.output.subscription_id))',
            },
            charge_id: { $expr: 'steps.extract_charge.output.charge_id' },
            customer_email: { $expr: 'steps.extract_charge.output.customer_email' },
            multiple_subscriptions: false,
          },
        },
        {
          id: 'has_required_fields',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'neq', path: 'steps.resolve_charge_fields.output.subscription_id', value: '' },
              { op: 'neq', path: 'steps.resolve_charge_fields.output.charge_id', value: '' },
              { op: 'neq', path: 'steps.resolve_charge_fields.output.customer_email', value: '' },
            ],
          },
        },
        {
          id: 'missing_required_fields',
          type: 'stop_and_error',
          message: 'Recharge failed-charge webhook payload is missing subscription_id, charge_id, or customer email.',
        },
        {
          id: 'get_subscription',
          type: 'query',
          tool: 'recharge_get_subscription',
          schemaHash: pinFor('recharge_get_subscription'),
          sideEffects: 'none',
          args: { subscription_id: { $expr: 'steps.resolve_charge_fields.output.subscription_id' } },
        },
        {
          id: 'is_active_subscription',
          type: 'branch',
          condition: { op: 'eq', path: 'steps.get_subscription.output.status', value: 'active' },
        },
        {
          id: 'track_dunning_klaviyo',
          type: 'connect_tool',
          tool: 'klaviyo_track_event',
          schemaHash: pinFor('klaviyo_track_event'),
          sideEffects: 'idempotent',
          args: {
            profile_id: { $expr: 'steps.resolve_charge_fields.output.customer_email' },
            metric_name: 'Subscription Charge Failed',
            event_id: { $expr: 'concat("recharge-failed-charge:", steps.resolve_charge_fields.output.charge_id)' },
          },
        },
        {
          id: 'send_recovery_email',
          type: 'connect_tool',
          tool: 'resend_send_email',
          schemaHash: pinFor('resend_send_email'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("recharge-recovery-email:", steps.resolve_charge_fields.output.charge_id)' },
          args: {
            to: { $expr: 'steps.resolve_charge_fields.output.customer_email' },
            from: 'billing@store.example',
            subject: 'Action needed: update your subscription payment method',
            text: { $expr: 'concat("We could not process charge ", steps.resolve_charge_fields.output.charge_id, " for subscription ", steps.get_subscription.output.subscription_id, ". Please update your payment method so your next shipment stays on schedule.")' },
          },
        },
        {
          id: 'skip_inactive_subscription',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_recharge_charge_failed', port: 'out', to: 'extract_charge' },
        { from: 'extract_charge', port: 'out', to: 'is_failed_charge' },
        { from: 'is_failed_charge', port: 'true', to: 'has_line_items' },
        { from: 'is_failed_charge', port: 'false', to: 'skip_non_failed_charge' },
        { from: 'has_line_items', port: 'true', to: 'extract_line_item_subscriptions' },
        { from: 'has_line_items', port: 'false', to: 'use_direct_subscription' },
        { from: 'extract_line_item_subscriptions', port: 'after_loop', to: 'collect_subscription_ids' },
        { from: 'collect_subscription_ids', port: 'out', to: 'dedupe_subscription_ids' },
        { from: 'dedupe_subscription_ids', port: 'out', to: 'count_line_item_subscriptions' },
        { from: 'count_line_item_subscriptions', port: 'out', to: 'has_multiple_subscriptions' },
        { from: 'has_multiple_subscriptions', port: 'true', to: 'flag_multiple_subscriptions' },
        { from: 'flag_multiple_subscriptions', port: 'out', to: 'ambiguous_multiple_subscriptions' },
        { from: 'has_multiple_subscriptions', port: 'false', to: 'pick_single_subscription' },
        { from: 'pick_single_subscription', port: 'out', to: 'use_line_item_subscription' },
        { from: 'use_line_item_subscription', port: 'out', to: 'resolve_charge_fields' },
        { from: 'use_direct_subscription', port: 'out', to: 'resolve_charge_fields' },
        { from: 'resolve_charge_fields', port: 'out', to: 'has_required_fields' },
        { from: 'has_required_fields', port: 'true', to: 'get_subscription' },
        { from: 'has_required_fields', port: 'false', to: 'missing_required_fields' },
        { from: 'get_subscription', port: 'out', to: 'is_active_subscription' },
        { from: 'is_active_subscription', port: 'true', to: 'track_dunning_klaviyo' },
        { from: 'is_active_subscription', port: 'false', to: 'skip_inactive_subscription' },
        { from: 'track_dunning_klaviyo', port: 'out', to: 'send_recovery_email' },
      ],
      pinData: {
        on_recharge_charge_failed: {
          provider: 'recharge',
          eventType: 'charge/failed',
          deliveryId: 'del_rc_801',
          verified: true,
          receivedAt: '2026-01-01T14:00:00.000Z',
          payload: {
            charge: {
              id: 'rc_chg_801',
              status: 'error',
              customer: {
                email: 'vip-repeat@merchant.test',
              },
              line_items: [
                {
                  purchase_item_type: 'subscription',
                  purchase_item_id: 'rc_sub_801',
                },
              ],
            },
          },
        },
        get_subscription: {
          subscription_id: 'rc_sub_801',
          status: 'active',
          next_charge_at: '2026-02-01T00:00:00Z',
        },
      },
    },
  },
  {
    slug: 'shopify-vip-order-thank-you-email',
    title: 'Tag VIP Shopify customers and send a personal thank-you email via Resend',
    category: 'commerce',
    description: 'Checks paid Shopify orders and customer history, tags qualifying VIP buyers in Shopify, and sends a personal thank-you email via Resend.',
    connectors: ['shopify', 'resend'],
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-vip-order-thank-you-email',
      title: 'Tag VIP Shopify customers and send a personal thank-you email via Resend',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: {
        id: 'on_shopify_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [
        {
          id: 'extract_order_customer',
          type: 'transform',
          output: {
            order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
            customer_id: { $expr: 'str(coalesce(trigger.payload.customer.admin_graphql_api_id, trigger.payload.customer.id))' },
          },
        },
        {
          id: 'has_required_ids',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'neq', path: 'steps.extract_order_customer.output.order_id', value: '' },
              { op: 'neq', path: 'steps.extract_order_customer.output.customer_id', value: '' },
            ],
          },
        },
        {
          id: 'get_order',
          type: 'query',
          tool: 'shopify_get_order',
          schemaHash: pinFor('shopify_get_order'),
          sideEffects: 'none',
          args: { order_id: { $expr: 'steps.extract_order_customer.output.order_id' } },
        },
        {
          id: 'get_customer',
          type: 'query',
          tool: 'shopify_get_customer',
          schemaHash: pinFor('shopify_get_customer'),
          sideEffects: 'none',
          args: { customer_id: { $expr: 'steps.extract_order_customer.output.customer_id' } },
        },
        {
          id: 'is_vip_buyer',
          type: 'branch',
          condition: {
            op: 'and',
            children: [
              { op: 'exists', path: 'steps.get_customer.output.email', value: true },
              { op: 'neq', path: 'steps.get_customer.output.email', value: '' },
              {
                op: 'or',
                children: [
                  { op: 'gte', path: 'steps.get_order.output.total_cents', value: 25000 },
                  { op: 'gte', path: 'steps.get_customer.output.orders_count', value: 3 },
                ],
              },
            ],
          },
        },
        {
          id: 'tag_vip_customer',
          type: 'connect_tool',
          tool: 'shopify_add_customer_tags',
          schemaHash: pinFor('shopify_add_customer_tags'),
          sideEffects: 'idempotent',
          args: { customer_id: { $expr: 'steps.get_customer.output.customer_id' }, tags: ['vip', 'vip-thank-you-sent'] },
        },
        {
          id: 'send_vip_thank_you',
          type: 'connect_tool',
          tool: 'resend_send_email',
          schemaHash: pinFor('resend_send_email'),
          sideEffects: 'non_idempotent',
          idempotencyKey: { $expr: 'concat("vip-thank-you:", steps.get_order.output.order_id)' },
          args: {
            to: { $expr: 'steps.get_customer.output.email' },
            from: 'concierge@store.example',
            subject: { $expr: 'concat("Thank you for your VIP order ", steps.get_order.output.order_number)' },
            text: { $expr: 'concat("Hi ", coalesce(steps.get_customer.output.first_name, "there"), ", thank you for order ", steps.get_order.output.order_number, " ($", steps.get_order.output.total_price, " ", steps.get_order.output.currency, "). As one of our VIP customers (", str(steps.get_customer.output.orders_count), " orders, $", steps.get_customer.output.total_spent, " lifetime spend), your order is prioritized for fulfillment.")' },
          },
        },
        {
          id: 'skip_standard_buyer',
          type: 'noop',
        },
      ],
      edges: [
        { from: 'on_shopify_order_paid', port: 'out', to: 'extract_order_customer' },
        { from: 'extract_order_customer', port: 'out', to: 'has_required_ids' },
        { from: 'has_required_ids', port: 'true', to: 'get_order' },
        { from: 'has_required_ids', port: 'false', to: 'skip_standard_buyer' },
        { from: 'get_order', port: 'out', to: 'get_customer' },
        { from: 'get_customer', port: 'out', to: 'is_vip_buyer' },
        { from: 'is_vip_buyer', port: 'true', to: 'tag_vip_customer' },
        { from: 'is_vip_buyer', port: 'false', to: 'skip_standard_buyer' },
        { from: 'tag_vip_customer', port: 'out', to: 'send_vip_thank_you' },
      ],
      pinData: {
        on_shopify_order_paid: {
          provider: 'shopify',
          eventType: 'orders/paid',
          deliveryId: 'del_vip_thanks_5001',
          verified: true,
          receivedAt: '2026-01-01T15:00:00.000Z',
          payload: {
            id: 5678905001,
            admin_graphql_api_id: 'gid://shopify/Order/5678905001',
            name: '#5001',
            total_price: '650.00',
            currency: 'USD',
            email: 'vip-repeat@merchant.test',
            customer: {
              id: 8001,
              admin_graphql_api_id: 'gid://shopify/Customer/8001',
              email: 'vip-repeat@merchant.test',
            },
          },
        },
        get_order: {
          order_id: '5678905001',
          order_number: '#5001',
          name: '#5001',
          total_cents: 65000,
          total_price: '650.00',
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: [],
          note: null,
          email: 'vip-repeat@merchant.test',
          customer_email: 'vip-repeat@merchant.test',
          customer_id: '8001',
          fulfillment_orders: [{ id: '95001', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '95001', status: 'open' }],
        },
        get_customer: {
          customer_id: '8001',
          email: 'vip-repeat@merchant.test',
          first_name: 'Maya',
          last_name: 'Chen',
          state: 'enabled',
          tags: ['repeat'],
          orders_count: 5,
          total_spent: '1850.00',
          currency: 'USD',
          email_marketing_consent: 'subscribed',
        },
      },
    },
  },
];

export const TOP25_STARTER_TEMPLATES: readonly ConnectorStarterTemplate[] = deepFreeze(
  structuredClone(RAW_STARTER_TEMPLATES),
);

export function listTop25Connectors(options?: { readonly category?: ConnectorCategory; readonly query?: string }): CuratedConnectorPackEntry[] {
  const q = options?.query?.trim().toLowerCase();
  return structuredClone(
    TOP25_CONNECTOR_PACK.filter(entry => {
      if (options?.category && entry.category !== options.category) return false;
      if (!q) return true;
      return (
        entry.slug.includes(q) ||
        entry.name.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        entry.tools.some(t => t.name.toLowerCase().includes(q) || t.title.toLowerCase().includes(q))
      );
    }),
  ) as CuratedConnectorPackEntry[];
}

export function getTop25Connector(slug: string): CuratedConnectorPackEntry | undefined {
  const found = TOP25_CONNECTOR_PACK.find(entry => entry.slug === slug);
  return found ? (structuredClone(found) as CuratedConnectorPackEntry) : undefined;
}

export interface ExportedConnectorToolDescriptor extends PinnedConnectToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly annotations: ToolAnnotations;
  readonly schemaHash: string;
  readonly connectorSlug: string;
  readonly kind: 'query' | 'action';
  readonly sideEffects: 'none' | 'idempotent' | 'non_idempotent';
  readonly defaultRisk: 'low' | 'standard' | 'high';
}

export function exportTop25ConnectTools(): ExportedConnectorToolDescriptor[] {
  const descriptors: ExportedConnectorToolDescriptor[] = [];
  for (const entry of TOP25_CONNECTOR_PACK) {
    for (const tool of entry.tools) {
      descriptors.push({
        name: tool.name,
        description: tool.description,
        inputSchema: structuredClone(tool.inputSchema),
        outputSchema: structuredClone(tool.outputSchema),
        annotations: { ...tool.annotations },
        schemaHash: tool.schemaHash,
        connectorSlug: entry.slug,
        kind: tool.kind,
        sideEffects: tool.sideEffects,
        defaultRisk: tool.defaultRisk,
      });
    }
  }
  return descriptors;
}
