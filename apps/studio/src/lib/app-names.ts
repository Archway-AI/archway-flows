import { BUILTIN_ESTATE_MANIFESTS, TOP25_CONNECTOR_PACK } from '@archwayai/flows-extensions';

const NAMES = new Map<string, string>([
  ...TOP25_CONNECTOR_PACK.map(connector => [connector.slug, connector.name] as const),
  ...BUILTIN_ESTATE_MANIFESTS.map(manifest => [manifest.appSlug, manifest.title] as const),
  ['helpdesk', 'Help Desk'],
  ['flows', 'Automations'],
]);

/** The name people know an app or a connected service by. */
export function appName(slug: string): string {
  return NAMES.get(slug) ?? slug;
}

const PURPOSES: Readonly<Record<string, string>> = {
  commerce: 'Orders & shipping',
  operations: 'Orders & shipping',
  subscriptions: 'Billing & renewals',
  reviews: 'Support & reviews',
  helpdesk: 'Support & reviews',
  support: 'Support & reviews',
  campaigns: 'Marketing & tests',
  convert: 'Marketing & tests',
  crm: 'Sales & leads',
  payments: 'Billing & renewals',
  estate: 'Several apps',
};

/** What a template is for. The two template sources write their categories differently. */
export function purposeName(category: string): string {
  return PURPOSES[category.toLowerCase()] ?? 'Other';
}
