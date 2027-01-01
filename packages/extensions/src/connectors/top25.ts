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

const str = (maxLength = 256): JsonSchema => ({ type: 'string', minLength: 1, maxLength });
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
  connector('shopify', 'Shopify', 'commerce', 'oauth2', 'Read orders, poll updates, and apply order tags via Connect.', true, [
    {
      name: 'shopify_get_order',
      title: 'Get Shopify order',
      description: 'Fetch a single Shopify order by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(64) }, ['order_id']),
      outputSchema: obj({ order_id: str(64), order_number: str(64), total_cents: int(0), currency: str(8), fulfillment_status: str(32), customer_email: str(254) }, ['order_id', 'order_number', 'total_cents', 'currency', 'fulfillment_status']),
    },
    {
      name: 'shopify_list_orders',
      title: 'List Shopify orders',
      description: 'List Shopify orders updated since an opaque pagination cursor.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ cursor: str(256), limit: int(1), status: str(32), financial_status: str(32), fulfillment_status: str(32) }, []),
      outputSchema: obj({ orders: arr(obj({ order_id: str(64), order_number: str(64), total_cents: int(0), financial_status: str(32), fulfillment_status: str(32) }, ['order_id', 'total_cents'])), next_cursor: str(256) }, ['orders']),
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
  ]),
  connector('stripe', 'Stripe', 'payments', 'api_key', 'Inspect payment intents, poll disputes, and issue governed refunds.', true, [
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
      inputSchema: obj({ starting_after: str(128), limit: int(1) }, []),
      outputSchema: obj({ disputes: arr(obj({ dispute_id: str(128), charge_id: str(128), amount_cents: int(0), reason: str(64), status: str(32) }, ['dispute_id', 'amount_cents', 'reason', 'status'])), next_cursor: str(128) }, ['disputes']),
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
      inputSchema: obj({ channel: str(64), cursor: str(128), limit: int(1) }, ['channel']),
      outputSchema: obj({ messages: arr(obj({ ts: str(64), user_id: str(64), text: str(4000) }, ['ts', 'text'])), next_cursor: str(128) }, ['messages']),
    },
  ]),
  connector('gorgias', 'Gorgias', 'support', 'api_key', 'Read support tickets, poll open queues, and post internal notes.', true, [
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
      inputSchema: obj({ cursor: str(256), limit: int(1) }, []),
      outputSchema: obj({ tickets: arr(obj({ ticket_id: str(64), subject: str(256), priority: str(32) }, ['ticket_id', 'subject'])), next_cursor: str(256) }, ['tickets']),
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
  ]),
  connector('zendesk', 'Zendesk', 'support', 'oauth2', 'Read Zendesk tickets and update routing tags.', true, [
    {
      name: 'zendesk_list_tickets',
      title: 'List Zendesk tickets',
      description: 'List Zendesk tickets incrementally for polling triggers.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ cursor: str(256), limit: int(1) }, []),
      outputSchema: obj({
        tickets: arr(obj({ ticket_id: str(64), subject: str(256), status: str(32), priority: str(32) }, ['ticket_id', 'subject', 'status'])),
        next_cursor: str(256),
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
  ]),
  connector('klaviyo', 'Klaviyo', 'marketing', 'api_key', 'Inspect customer marketing profiles and track lifecycle events.', false, [
    {
      name: 'klaviyo_get_profile',
      title: 'Get Klaviyo profile',
      description: 'Lookup a Klaviyo profile by email or profile ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ profile_id: str(128) }, ['profile_id']),
      outputSchema: obj({ profile_id: str(128), email: str(254), subscribed: bool() }, ['profile_id', 'subscribed']),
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
      inputSchema: obj({ team_id: str(64), after: str(128), limit: int(1) }, ['team_id']),
      outputSchema: obj({ issues: arr(obj({ issue_id: str(64), identifier: str(32), title: str(200) }, ['issue_id', 'identifier', 'title'])), next_cursor: str(128) }, ['issues']),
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
      inputSchema: obj({ repo: str(128), cursor: str(128), limit: int(1) }, ['repo']),
      outputSchema: obj({ pull_requests: arr(obj({ number: int(1), title: str(200), author: str(64) }, ['number', 'title'])), next_cursor: str(128) }, ['pull_requests']),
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
      inputSchema: obj({ query: str(200), email: str(254), lifecycle_stage: str(64), cursor: str(128), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ contacts: arr(obj({ contact_id: str(64), email: str(254), first_name: str(128), last_name: str(128), lifecycle_stage: str(64) }, ['contact_id', 'email'])), next_cursor: str(128) }, ['contacts']),
    },
    {
      name: 'hubspot_list_deals',
      title: 'List HubSpot deals',
      description: 'List HubSpot pipeline deals with cursor pagination.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ pipeline: str(64), stage: str(64), cursor: str(128), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ deals: arr(obj({ deal_id: str(64), deal_name: str(200), stage: str(64), amount_cents: int(0) }, ['deal_id', 'deal_name', 'stage'])), next_cursor: str(128) }, ['deals']),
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
      inputSchema: obj({ view_name: str(64), cursor: str(128), limit: int(1) }, ['view_name']),
      outputSchema: obj({ rows: arr(obj({ id: str(128), updated_at: str(64) }, ['id'])), next_cursor: str(128) }, ['rows']),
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
      inputSchema: obj({ base_id: str(64), table_name: str(128), offset: str(128) }, ['base_id', 'table_name']),
      outputSchema: obj({ records: arr(obj({ record_id: str(64), title: str(256) }, ['record_id'])), next_offset: str(128) }, ['records']),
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
      inputSchema: obj({ database_id: str(64), start_cursor: str(128) }, ['database_id']),
      outputSchema: obj({ pages: arr(obj({ page_id: str(64), title: str(256) }, ['page_id', 'title'])), next_cursor: str(128) }, ['pages']),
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
      inputSchema: obj({ project_key: str(32), next_page_token: str(128) }, ['project_key']),
      outputSchema: obj({ issues: arr(obj({ key: str(32), summary: str(256), status: str(64) }, ['key', 'summary'])), next_page_token: str(128) }, ['issues']),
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
      inputSchema: obj({ query: str(200), account_id: str(64), email: str(254), cursor: str(128), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ contacts: arr(obj({ contact_id: str(64), account_id: str(64), email: str(254), name: str(200) }, ['contact_id', 'email'])), next_cursor: str(128) }, ['contacts']),
    },
    {
      name: 'salesforce_list_opportunities',
      title: 'List Salesforce opportunities',
      description: 'List Salesforce Opportunity records with optional account and stage filters.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ account_id: str(64), stage_name: str(64), is_closed: bool(), cursor: str(128), limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
      outputSchema: obj({ opportunities: arr(obj({ opportunity_id: str(64), account_id: str(64), name: str(200), stage_name: str(64), amount_cents: int(0) }, ['opportunity_id', 'name', 'stage_name'])), next_cursor: str(128) }, ['opportunities']),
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
      inputSchema: obj({ cursor: str(128), limit: int(1) }, []),
      outputSchema: obj({ shipments: arr(obj({ shipment_id: str(64), order_number: str(64), age_hours: int(0), warehouse: str(64) }, ['shipment_id', 'order_number', 'age_hours'])), next_cursor: str(128) }, ['shipments']),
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
      outputSchema: obj({ return_id: str(64), order_id: str(64), refund_cents: int(0), state: str(32) }, ['return_id', 'order_id', 'state']),
    },
    {
      name: 'loop_returns_approve_return',
      title: 'Approve Loop return',
      description: 'Approve a flagged return request in Loop Returns.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'high',
      inputSchema: obj({ return_id: str(64), reason: str(256) }, ['return_id']),
      outputSchema: obj({ return_id: str(64), approved: bool() }, ['return_id', 'approved']),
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
      inputSchema: obj({ feed_id: str(64), cursor: str(128) }, ['feed_id']),
      outputSchema: obj({ items: arr(obj({ id: str(128), summary: str(512) }, ['id'])), next_cursor: str(128) }, ['items']),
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
          total_cents: 12900,
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          customer_email: 'buyer@example.com',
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
