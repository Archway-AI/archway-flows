import commerce from './commerce.manifest.json' with { type: 'json' };
import subscriptions from './subscriptions.manifest.json' with { type: 'json' };
import reviews from './reviews.manifest.json' with { type: 'json' };
import campaigns from './campaigns.manifest.json' with { type: 'json' };
import convert from './convert.manifest.json' with { type: 'json' };
import helpdeskBase from './helpdesk.manifest.json' with { type: 'json' };
import crmBase from './crm.manifest.json' with { type: 'json' };
import crmOptional from './crm.optional.json' with { type: 'json' };
import helpdeskOptional from './helpdesk.optional.json' with { type: 'json' };
import { ExtensionRegistry } from '../manifest.js';

// The authoring catalog retains schema pins for stored flows. Only a connected
// profile can confirm that an optional operation is actually installed.
const crm = {
  ...crmBase,
  version: crmOptional.version,
  triggers: [
    ...crmBase.triggers.map(t => t.id === 'crm.lead_routed' ? { ...t, refreshQueryId: 'crm.get_company' } : t),
    ...crmOptional.triggers,
  ],
  queries: [...crmBase.queries, ...crmOptional.queries],
  actions: [...crmBase.actions, ...crmOptional.actions],
};
const helpdesk = {
  ...helpdeskBase,
  version: helpdeskOptional.version,
  triggers: [...helpdeskBase.triggers, ...helpdeskOptional.triggers],
  queries: [...helpdeskBase.queries, ...helpdeskOptional.queries],
  actions: [...helpdeskBase.actions, ...helpdeskOptional.actions],
};

export const COMMERCE_EXTENSION_MANIFEST = commerce;
export const SUBSCRIPTIONS_EXTENSION_MANIFEST = subscriptions;
export const REVIEWS_EXTENSION_MANIFEST = reviews;
export const CAMPAIGNS_EXTENSION_MANIFEST = campaigns;
export const CONVERT_EXTENSION_MANIFEST = convert;
export const HELPDESK_EXTENSION_MANIFEST = helpdesk;
export const CRM_EXTENSION_MANIFEST = crm;
export const BUILTIN_ESTATE_MANIFESTS = [commerce, subscriptions, reviews, campaigns, convert, helpdesk, crm] as const;
export const ESTATE_EXTENSION_MANIFESTS = BUILTIN_ESTATE_MANIFESTS;
export const PROVIDER_MANIFESTS = [commerce, subscriptions, reviews, campaigns, convert, helpdeskBase, crmBase] as const;

export function createEstateExtensionRegistry(scope: 'catalog' | 'providers' = 'catalog'): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  for (const manifest of scope === 'providers' ? PROVIDER_MANIFESTS : BUILTIN_ESTATE_MANIFESTS) {
    const result = registry.register(manifest);
    if (!result.ok) throw new Error(`Invalid built-in manifest: ${JSON.stringify(result.findings)}`);
  }
  return registry;
}
