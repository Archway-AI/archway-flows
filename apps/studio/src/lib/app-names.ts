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

export { purposeName } from './template-purpose';
