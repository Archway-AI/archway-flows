import commerce from './commerce.manifest.json' with { type: 'json' };
import subscriptions from './subscriptions.manifest.json' with { type: 'json' };
import reviews from './reviews.manifest.json' with { type: 'json' };
import { ExtensionRegistry } from '../manifest.js';

export const COMMERCE_EXTENSION_MANIFEST = commerce;
export const SUBSCRIPTIONS_EXTENSION_MANIFEST = subscriptions;
export const REVIEWS_EXTENSION_MANIFEST = reviews;
export const BUILTIN_ESTATE_MANIFESTS = [commerce, subscriptions, reviews] as const;
export const ESTATE_EXTENSION_MANIFESTS = BUILTIN_ESTATE_MANIFESTS;
export function createEstateExtensionRegistry(): ExtensionRegistry {
  const registry = new ExtensionRegistry();
  for (const manifest of BUILTIN_ESTATE_MANIFESTS) {
    const result = registry.register(manifest);
    if (!result.ok) throw new Error(`Invalid built-in manifest: ${JSON.stringify(result.findings)}`);
  }
  return registry;
}
