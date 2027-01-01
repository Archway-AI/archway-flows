import { WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import type { StudioDataSource, StudioFlow, StudioFlowSummary, StudioTriggerSummary } from './types';

function triggerOf(flow: StudioFlow): StudioTriggerSummary {
  const { type, eventName, provider } = flow.trigger;
  return {
    type,
    ...(typeof eventName === 'string' ? { eventName } : {}),
    ...(typeof provider === 'string' ? { provider } : {}),
  };
}

/** The organization's automations, each with what starts it where that is known. */
export async function loadAutomations(source: StudioDataSource): Promise<StudioFlowSummary[]> {
  const summaries = await source.listFlowSummaries();
  // A server that says when an automation last ran also says what starts it.
  if (summaries.every(summary => summary.trigger || summary.lastRun !== undefined)) return summaries;
  // Without the definitions the list is still worth showing.
  const missing = summaries.filter(summary => !summary.trigger);
  const flows = await source.listFlows(missing).catch(() => []);
  const definitions = new Map(flows.map(flow => [flow.slug, flow]));
  return summaries.map(summary => {
    const flow = definitions.get(summary.slug);
    return summary.trigger || !flow ? summary : { ...summary, trigger: triggerOf(flow) };
  });
}

/** What went wrong, as a sentence. A bare code from the server is not one. */
export function problemText(reason: unknown, fallback: string): string {
  const message = reason instanceof Error ? reason.message : '';
  return /\s/.test(message) ? message : fallback;
}

export interface Word {
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'neutral';
}

/** The three states the server writes, in the order the filters show them. */
export const FLOW_STATES: readonly (Word & { value: string })[] = [
  { value: 'active', label: 'On', tone: 'ok' },
  { value: 'inactive', label: 'Paused', tone: 'neutral' },
  { value: 'draft', label: 'Draft', tone: 'warn' },
];

export function isPausedFlowStatus(status: string | undefined): boolean {
  return status === 'inactive' || status === 'paused';
}

export function normalizeFlowStatusFilter(status: string): string {
  return isPausedFlowStatus(status) ? 'inactive' : status;
}

export function matchesFlowStatus(rowStatus: string, filterStatus: string): boolean {
  if (!filterStatus) return true;
  if (isPausedFlowStatus(filterStatus)) return isPausedFlowStatus(rowStatus);
  return rowStatus === filterStatus;
}

export function flowState(status: string): Word {
  if (isPausedFlowStatus(status)) return FLOW_STATES[1]!;
  return FLOW_STATES.find(state => state.value === status) ?? { label: 'Unknown', tone: 'neutral' };
}

const EVENTS: Readonly<Record<string, readonly [app: string, words: string]>> = {
  order_created: ['commerce', 'When an order is placed'],
  order_paid: ['commerce', 'When an order is paid'],
  order_fulfilled: ['commerce', 'When an order is shipped'],
  order_cancelled: ['commerce', 'When an order is cancelled'],
  fulfillment_delayed: ['commerce', 'When an order is late'],
  customer_tier_changed: ['commerce', 'When a customer reaches another level'],
  inventory_low: ['commerce', 'When stock runs low'],
  campaign_sent: ['campaigns', 'When a campaign is sent'],
  deliverability_alert: ['campaigns', 'When a campaign has delivery trouble'],
  segment_threshold_crossed: ['campaigns', 'When an audience reaches a set size'],
  campaign_paused: ['campaigns', 'When a campaign is paused'],
  profile_suppressed: ['campaigns', 'When a person is excluded from promotions'],
  experiment_significant: ['convert', 'When a test has a clear result'],
  guardrail_breached: ['convert', 'When a test crosses a safety limit'],
  rollout_completed: ['convert', 'When a rollout finishes'],
  high_intent_abandoned: ['convert', 'When a likely buyer leaves without buying'],
  experiment_paused: ['convert', 'When a test is paused'],
  crm_deal_stage_changed: ['crm', 'When a deal moves to a new stage'],
  crm_deal_won: ['crm', 'When a deal is won'],
  crm_quote_issued: ['crm', 'When a quote is sent'],
  crm_lead_routed: ['crm', 'When a new lead is assigned'],
  crm_account_health_changed: ['crm', 'When a company’s account health changes'],
  crm_deal_lost: ['crm', 'When a deal is lost'],
  crm_contact_lifecycle_changed: ['crm', 'When a contact moves to a new stage'],
  ticket_created: ['helpdesk', 'When a ticket is opened'],
  sla_breach_imminent: ['helpdesk', 'When a reply is nearly overdue'],
  vip_escalation: ['helpdesk', 'When a VIP ticket is escalated'],
  sla_breached: ['helpdesk', 'When a reply is overdue'],
  ticket_resolved: ['helpdesk', 'When a ticket is solved'],
  moderation_sla_breached: ['reviews', 'When a review check is overdue'],
  moderation_flagged_day_3: ['reviews', 'When a review is still flagged on day 3'],
  review_published: ['reviews', 'When a review is published'],
  negative_review_received: ['reviews', 'When a review with one or two stars arrives'],
  review_moderated: ['reviews', 'When a review is published or hidden by a person'],
  billing_attempt_failed: ['subscriptions', 'When a payment fails'],
  subscription_paused: ['subscriptions', 'When a subscription is paused'],
  subscription_cancelled: ['subscriptions', 'When a subscription is cancelled'],
  cancellation_requested: ['subscriptions', 'When a subscriber asks to cancel'],
  dunning_exhausted: ['subscriptions', 'When every payment retry has failed'],
  billing_recovered: ['subscriptions', 'When a failed payment is recovered'],
};

const OTHER_STARTS: Readonly<Record<string, string>> = {
  manual: 'When someone starts it',
  schedule: 'On a schedule',
  poll: 'When a regular check finds something new',
  form: 'When someone sends the form',
  chat: 'When someone sends a chat message',
  email: 'When an email arrives',
  subflow: 'When another automation runs it',
  mcp_tool: 'When an AI assistant asks for it',
};

function sender(provider: string | undefined): string | undefined {
  if (!provider || provider === 'archway' || provider === 'standard_webhooks') return undefined;
  return WEBHOOK_PROVIDERS.find(entry => entry.id === provider)?.name.replace(/ (\(.*\)|Events API)$/, '');
}

/** What starts an automation in words, and the app whose icon stands beside them. */
export function startsWhen(trigger: StudioTriggerSummary): { words: string; app?: string } {
  if (trigger.type === 'connections_event') {
    const known = EVENTS[trigger.eventName ?? ''];
    return known ? { app: known[0], words: known[1] } : { words: 'When an app reports something' };
  }
  if (trigger.type === 'webhook') {
    const name = sender(trigger.provider);
    return name
      ? { app: trigger.provider, words: `When ${name} sends an update` }
      : { words: 'When another system sends data' };
  }
  return { words: OTHER_STARTS[trigger.type] ?? 'Starts another way' };
}

/** Only labels the start filter can display belong in a return link. */
export function isStartFilter(value: string): boolean {
  return Object.values(EVENTS).some(([, words]) => words === value)
    || Object.values(OTHER_STARTS).includes(value)
    || ['webhook', 'connections_event', 'unknown'].some(type => startsWhen({ type }).words === value)
    || WEBHOOK_PROVIDERS.some(({ id }) => startsWhen({ type: 'webhook', provider: id }).words === value);
}
