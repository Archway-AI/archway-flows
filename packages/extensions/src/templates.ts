import type { FlowDefinition } from '@archwayai/flows-config';
import orderHold from './templates/commerce-high-value-order-hold.flow.json' with { type: 'json' };
import restock from './templates/commerce-inventory-low-restock.flow.json' with { type: 'json' };
import tierTag from './templates/commerce-vip-tier-tag.flow.json' with { type: 'json' };
import fulfillment from './templates/commerce-unfulfilled-sla-escalation.flow.json' with { type: 'json' };
import dunning from './templates/subscriptions-dunning-recovery.flow.json' with { type: 'json' };
import retention from './templates/subscriptions-churn-save.flow.json' with { type: 'json' };
import ratingAlert from './templates/reviews-negative-sla-alert.flow.json' with { type: 'json' };
import moderation from './templates/reviews-moderation-approval.flow.json' with { type: 'json' };
import deliverability from './templates/campaigns-deliverability-circuit-breaker.flow.json' with { type: 'json' };
import guardrail from './templates/convert-guardrail-auto-pause.flow.json' with { type: 'json' };
import triage from './templates/helpdesk-vip-ai-triage.flow.json' with { type: 'json' };
import enrichment from './templates/ops-webhook-sync-enrichment.flow.json' with { type: 'json' };
import crmInboundLeadRouting from './templates/crm-inbound-lead-routing.flow.json' with { type: 'json' };
import crmDealToQuote from './templates/crm-b2b-deal-to-quote.flow.json' with { type: 'json' };
import crmRenewalRiskEscalation from './templates/crm-renewal-risk-escalation.flow.json' with { type: 'json' };
import estateVipChurnRescue from './templates/estate-vip-churn-rescue.flow.json' with { type: 'json' };
import estateNegativeReviewEscalation from './templates/estate-negative-review-escalation.flow.json' with { type: 'json' };
import estateHighIntentHandoff from './templates/estate-convert-high-intent-crm-handoff.flow.json' with { type: 'json' };

export interface FlowTemplateDescriptor {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly category: string;
  readonly apps: readonly string[];
  readonly tags: readonly string[];
  readonly definition: FlowDefinition;
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

interface FlowTemplateSource {
  readonly definition: { readonly slug: string; readonly title: string; readonly description: string };
  readonly category: string;
  readonly apps: readonly string[];
  readonly tags: readonly string[];
}

function describeTemplates(sources: readonly FlowTemplateSource[]): readonly FlowTemplateDescriptor[] {
  const templates = sources.map(({ definition, category, apps, tags }) => ({
    id: definition.slug,
    slug: definition.slug,
    title: definition.title,
    description: definition.description,
    category,
    apps,
    tags,
    definition: definition as FlowDefinition,
  }));
  deepFreeze(templates);
  return templates;
}

export const FLOW_TEMPLATES: readonly FlowTemplateDescriptor[] = describeTemplates([
  { definition: orderHold, category: 'Commerce', apps: ['commerce', 'slack'], tags: ['fulfillment', 'approval'] },
  { definition: restock, category: 'Commerce', apps: ['commerce'], tags: ['inventory', 'webhook'] },
  { definition: tierTag, category: 'Commerce', apps: ['commerce'], tags: ['vip', 'tagging'] },
  { definition: fulfillment, category: 'Commerce', apps: ['commerce', 'helpdesk'], tags: ['fulfillment', 'sla'] },
  { definition: dunning, category: 'Subscriptions', apps: ['subscriptions', 'slack'], tags: ['billing', 'approval'] },
  { definition: retention, category: 'Subscriptions', apps: ['subscriptions', 'helpdesk'], tags: ['retention', 'approval'] },
  { definition: ratingAlert, category: 'Reviews', apps: ['reviews', 'helpdesk', 'slack'], tags: ['ratings', 'sla'] },
  { definition: moderation, category: 'Reviews', apps: ['reviews', 'slack'], tags: ['moderation', 'approval'] },
  { definition: deliverability, category: 'Campaigns', apps: ['campaigns', 'slack'], tags: ['deliverability', 'approval'] },
  { definition: guardrail, category: 'Convert', apps: ['convert', 'slack'], tags: ['experiment', 'approval'] },
  { definition: triage, category: 'Helpdesk', apps: ['helpdesk'], tags: ['vip', 'ai', 'triage'] },
  { definition: enrichment, category: 'Operations', apps: ['flows'], tags: ['webhook', 'http', 'enrichment'] },
  { definition: crmInboundLeadRouting, category: 'CRM', apps: ['crm', 'slack'], tags: ['inbound', 'routing', 'webhook'] },
  { definition: crmDealToQuote, category: 'CRM', apps: ['crm', 'slack'], tags: ['deals', 'quotes', 'approval'] },
  { definition: crmRenewalRiskEscalation, category: 'CRM', apps: ['subscriptions', 'crm', 'slack'], tags: ['renewals', 'billing', 'sla'] },
]);

export const CROSS_ESTATE_FLOW_TEMPLATES: readonly FlowTemplateDescriptor[] = describeTemplates([
  { definition: estateVipChurnRescue, category: 'Estate', apps: ['subscriptions', 'crm', 'helpdesk', 'campaigns'], tags: ['retention', 'vip', 'approval'] },
  { definition: estateNegativeReviewEscalation, category: 'Estate', apps: ['reviews', 'commerce', 'crm', 'helpdesk', 'campaigns'], tags: ['ratings', 'sla', 'suppression'] },
  { definition: estateHighIntentHandoff, category: 'Estate', apps: ['convert', 'crm', 'campaigns'], tags: ['intent', 'deals', 'journey'] },
]);

const ALL_FLOW_TEMPLATES: readonly FlowTemplateDescriptor[] = [...FLOW_TEMPLATES, ...CROSS_ESTATE_FLOW_TEMPLATES];

export function listFlowTemplates(): FlowTemplateDescriptor[] {
  return ALL_FLOW_TEMPLATES.map(template => structuredClone(template));
}

export function getFlowTemplate(slug: string): FlowTemplateDescriptor | undefined {
  const template = ALL_FLOW_TEMPLATES.find(entry => entry.slug === slug);
  return template && structuredClone(template);
}
