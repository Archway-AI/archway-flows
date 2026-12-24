export interface PlainStep {
  readonly name: string;
  readonly text: string;
}

/**
 * The words people read for a built-in step. The manifest titles and descriptions stay as they
 * are: they are part of the manifest and tool hashes, and the Copilot reads them.
 */
export const PLAIN_STEPS: Readonly<Record<string, PlainStep>> = {
  commerce_order_created: { name: 'Order created', text: 'Starts when a new order is created.' },
  commerce_order_paid: { name: 'Order paid', text: 'Starts when payment for an order is captured.' },
  commerce_order_fulfilled: { name: 'Order fulfilled', text: 'Starts when an order is fulfilled.' },
  'commerce.inventory_low': { name: 'Inventory low', text: 'Starts when stock for an item drops below the reorder point at a location.' },
  'commerce.get_order': { name: 'Get order', text: 'Look up one order’s total, payment status, and shipping status.' },
  'commerce.get_orders': { name: 'Get orders', text: 'List recent orders.' },
  'commerce.get_locations': { name: 'Get locations', text: 'List the locations that orders ship from.' },
  'commerce.hold_fulfillment': { name: 'Hold fulfillment', text: 'Put an order’s shipping on hold and record why.' },
  'commerce.add_order_tag': { name: 'Add order tag', text: 'Add a tag to an order.' },

  subscriptions_billing_attempt_failed: { name: 'Payment failed', text: 'Starts when a subscription charge fails.' },
  subscriptions_subscription_paused: { name: 'Subscription paused', text: 'Starts when a subscription is paused.' },
  subscriptions_subscription_cancelled: { name: 'Subscription cancelled', text: 'Starts when a subscription is cancelled.' },
  'subscriptions.get_contract': { name: 'Get subscription', text: 'Look up one subscription’s status, plan, and price.' },
  'subscriptions.get_contracts': { name: 'Get subscriptions', text: 'List subscriptions.' },
  'subscriptions.get_selling_plans': { name: 'Get plans', text: 'List the available subscription plans.' },
  'subscriptions.retry_billing': { name: 'Retry payment', text: 'Try charging a subscription again after a failed payment.' },
  'subscriptions.skip_next_charge': { name: 'Skip next charge', text: 'Skip the next charge on a subscription.' },
  'subscriptions.apply_retention_offer': { name: 'Apply retention offer', text: 'Apply an approved offer to keep a subscriber.' },

  reviews_moderation_sla_breached: { name: 'Review deadline missed', text: 'Starts when a review waits past its moderation deadline.' },
  reviews_moderation_flagged_day_3: { name: 'Review still flagged on day 3', text: 'Starts when a flagged review is still waiting on its third day.' },
  reviews_review_published: { name: 'Review published', text: 'Starts when a review is published.' },
  'reviews.get_pending_alerts': { name: 'Get pending alerts', text: 'List open moderation alerts without customer details.' },
  'reviews.get_product_summary': { name: 'Get product summary', text: 'Look up a product’s average rating and review counts.' },
  'reviews.get_review': { name: 'Get review', text: 'Look up one review’s rating and status, without its text or customer details.' },
  'reviews.publish_review': { name: 'Publish review', text: 'Publish a review and record the reason.' },
  'reviews.hide_review': { name: 'Hide review', text: 'Hide a review and record the reason.' },

  'campaigns.campaign_sent': { name: 'Campaign finished sending', text: 'Starts when a campaign finishes sending.' },
  'campaigns.deliverability_alert': { name: 'Delivery alert', text: 'Starts when bounces or complaints reach a set limit.' },
  'campaigns.segment_threshold_crossed': { name: 'Audience size changed', text: 'Starts when an audience crosses a set size.' },
  'campaigns.get_campaign': { name: 'Get campaign', text: 'Look up the sending status of a campaign.' },
  'campaigns.get_segment_stats': { name: 'Get audience count', text: 'Look up how many people are in an audience.' },
  'campaigns.trigger_transactional': { name: 'Send message', text: 'Send one person a message from a saved template.' },
  'campaigns.pause_campaign': { name: 'Pause campaign', text: 'Pause a campaign and record the reason.' },
  'campaigns.enroll_journey': { name: 'Start a message series', text: 'Ask to add a person to a message series, within their consent and sending limits.' },

  'convert.experiment_significant': { name: 'Test reached significance', text: 'Starts when a test variant’s result is clear enough to trust.' },
  'convert.guardrail_breached': { name: 'Safety limit crossed', text: 'Starts when a running test crosses a safety limit.' },
  'convert.rollout_completed': { name: 'Rollout finished', text: 'Starts when a test variant finishes rolling out.' },
  'convert.get_experiment': { name: 'Get test', text: 'Look up the current status of a test.' },
  'convert.get_metrics': { name: 'Get test results', text: 'Look up the sample size and conversion rate of each variant.' },
  'convert.pause_experiment': { name: 'Pause test', text: 'Pause a running test and record the reason.' },
  'convert.promote_winner': { name: 'Roll out winner', text: 'Start rolling out the winning variant of a test.' },
  'convert.notify_owner': { name: 'Notify owner', text: 'Send a message to the owner of a test.' },

  'helpdesk.ticket_created': { name: 'Ticket opened', text: 'Starts when a customer opens a support ticket.' },
  'helpdesk.sla_breach_imminent': { name: 'Reply due soon', text: 'Starts when a ticket is close to its response deadline.' },
  'helpdesk.vip_escalation': { name: 'VIP ticket escalated', text: 'Starts when a VIP ticket is escalated to a queue.' },
  'helpdesk.get_ticket': { name: 'Get ticket', text: 'Look up a ticket’s status, priority, and queue.' },
  'helpdesk.get_customer_history': { name: 'Get customer history', text: 'Look up a customer’s VIP status and counts of open and resolved tickets.' },
  'helpdesk.add_internal_note': { name: 'Add internal note', text: 'Add a private note to a ticket.' },
  'helpdesk.tag_ticket': { name: 'Tag ticket', text: 'Add a tag to a ticket if it is not already there.' },
  'helpdesk.assign_queue': { name: 'Assign queue', text: 'Move a ticket into a support queue.' },
  'helpdesk.send_reply': { name: 'Send reply', text: 'Send a reply to the customer on a ticket.' },

  'crm.deal_stage_changed': { name: 'Deal stage changed', text: 'Starts when a deal moves to another stage.' },
  'crm.deal_won': { name: 'Deal won', text: 'Starts when a deal closes as won.' },
  'crm.quote_issued': { name: 'Quote sent', text: 'Starts when a quote is sent to a buyer.' },
  'crm.lead_routed': { name: 'Lead assigned', text: 'Starts when a new lead is matched and given an owner.' },
  'crm.get_deal': { name: 'Get deal', text: 'Look up a deal’s stage, status, and value.' },
  'crm.list_pipelines': { name: 'List pipelines', text: 'List your sales and wholesale pipelines.' },
  'crm.search_contacts': { name: 'Search contacts', text: 'Find contacts by name, email, company, or owner.' },
  'crm.list_deals': { name: 'List deals', text: 'List deals by pipeline, stage, status, company, or owner.' },
  'crm.list_activities': { name: 'List activities', text: 'List the notes, calls, emails, and meetings on a contact, company, or deal.' },
  'crm.upsert_company': { name: 'Create or update company', text: 'Add a company, or update the one with the same web address.' },
  'crm.move_deal_stage': { name: 'Move deal stage', text: 'Move a deal to another stage if it meets that stage’s rules.' },
  'crm.issue_quote': { name: 'Send quote', text: 'Email a quote to a buyer.' },
  'crm.route_inbound_lead': { name: 'Route incoming lead', text: 'Match a new lead to a company, pick an owner, and add a follow-up task.' },
  'crm.create_task': { name: 'Create follow-up task', text: 'Add a follow-up task to the Today list.' },
  'crm.upsert_contact': { name: 'Create or update contact', text: 'Add a contact, or update the one with the same email address.' },
  'crm.log_activity': { name: 'Log activity', text: 'Record a note, call, email, or meeting on a contact, company, or deal.' },
  'crm.associate_records': { name: 'Link records', text: 'Connect two records, such as a contact and a company.' },
};
