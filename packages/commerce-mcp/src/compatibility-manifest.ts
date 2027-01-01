export interface WorkflowTestedEntry {
  readonly number: number;
  readonly title: string;
  readonly tools: readonly string[];
}

export const LIVE_SANDBOX_VERIFICATION_STATUS =
  'Pending live sandbox verification — verified against controlled HTTP/GraphQL mocks';

export const WORKFLOW_TESTED_WORKFLOWS: readonly WorkflowTestedEntry[] = [
  {
    number: 1,
    title: 'Tag paid orders by spend tier (Shopify)',
    tools: ['shopify_add_order_tag', 'shopify_get_order'],
  },
  {
    number: 2,
    title: 'Alert on orders unfulfilled after 48 hours (Shopify + Slack)',
    tools: ['shopify_get_order', 'shopify_get_order_data', 'slack_post_message'],
  },
  {
    number: 3,
    title: 'Hold suspicious high-value orders for review (Shopify + approval + Slack)',
    tools: [
      'shopify_get_order',
      'shopify_hold_fulfillment_order',
      'shopify_update_order_note',
      'slack_post_message',
    ],
  },
  {
    number: 4,
    title: 'Upgrade repeat customers to VIP (Shopify + Klaviyo)',
    tools: [
      'klaviyo_add_profile_to_list',
      'klaviyo_get_profile',
      'klaviyo_track_event',
      'shopify_add_customer_tags',
      'shopify_get_customer',
    ],
  },
  {
    number: 5,
    title: 'Escalate cancelled orders (Shopify + Gorgias)',
    tools: [
      'gorgias_add_internal_note',
      'gorgias_create_ticket',
      'gorgias_list_open_tickets',
      'shopify_add_order_tag',
      'shopify_get_order',
    ],
  },
  {
    number: 6,
    title: 'Alert on low warehouse inventory (Shopify + Slack)',
    tools: [
      'shopify_get_inventory_data',
      'shopify_get_product_data',
      'shopify_hide_product',
      'slack_post_message',
    ],
  },
  {
    number: 7,
    title: 'Detect delayed shipments (ShipStation + Shopify)',
    tools: [
      'shipstation_get_shipment',
      'shipstation_list_awaiting_shipments',
      'shopify_add_order_tag',
      'shopify_get_order_data',
      'shopify_update_order_note',
    ],
  },
  {
    number: 8,
    title: 'Recover failed subscription charges (Recharge + Klaviyo)',
    tools: ['klaviyo_track_event', 'recharge_get_subscription', 'recharge_skip_charge'],
  },
  {
    number: 9,
    title: 'Escalate refund or dispute exceptions (Stripe + Shopify + Slack)',
    tools: [
      'shopify_add_order_tag',
      'shopify_get_order',
      'slack_post_message',
      'stripe_create_refund',
      'stripe_get_payment_intent',
      'stripe_list_disputes',
    ],
  },
  {
    number: 10,
    title: 'Process approved returns (Loop Returns + Shopify)',
    tools: [
      'loop_returns_approve_return',
      'loop_returns_get_return',
      'shopify_add_order_tag',
      'shopify_archive_order',
      'shopify_get_order',
    ],
  },
];

export const WORKFLOW_TESTED_TOOLS: readonly string[] = [
  ...new Set(WORKFLOW_TESTED_WORKFLOWS.flatMap(wf => wf.tools)),
].sort();
