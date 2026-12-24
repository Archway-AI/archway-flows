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

/** A template category as a label. The two template sources write it differently. */
export function categoryName(category: string): string {
  const slug = category.toLowerCase();
  if (slug === 'estate') return 'Several apps';
  return slug === 'crm' || slug === 'helpdesk'
    ? appName(slug)
    : category.charAt(0).toUpperCase() + category.slice(1);
}
