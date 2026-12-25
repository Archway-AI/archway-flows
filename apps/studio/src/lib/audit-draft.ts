import { scanRawSecrets } from '@archwayai/flows-config';
import type { StudioFlow } from './types';

export type AuditDraft =
  | { readonly kind: 'saved' }
  | { readonly kind: 'send'; readonly definition: StudioFlow }
  | { readonly kind: 'blocked'; readonly secretPaths: readonly string[] };

export function prepareAuditDraft(
  flow: StudioFlow,
  access: { readonly canEdit: boolean; readonly editable: boolean; readonly hasUnsavedChanges: boolean },
): AuditDraft {
  if (!access.canEdit || !(access.editable || access.hasUnsavedChanges)) return { kind: 'saved' };
  const { pinData: _pins, ...definition } = flow;
  const found = scanRawSecrets(definition);
  if (found.length > 0) return { kind: 'blocked', secretPaths: found.map(item => item.path) };
  return { kind: 'send', definition: definition as StudioFlow };
}
