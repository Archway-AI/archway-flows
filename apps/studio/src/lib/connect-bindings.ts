import { scanRawSecrets } from '@archwayai/flows-config';

export type BindingAuthKind = 'console_oauth' | 'connect_managed' | 'header_ref';
export type BindingStatus = 'connected' | 'degraded' | 'unreachable' | 'unauthorized';

export const BINDING_AUTH_KINDS: ReadonlyArray<{ id: BindingAuthKind; label: string }> = [
  { id: 'console_oauth', label: 'Console OAuth' },
  { id: 'connect_managed', label: 'Connect managed' },
  { id: 'header_ref', label: 'Header reference' },
];

export const BINDING_STATUS_LABELS: Record<BindingStatus, string> = {
  connected: 'Connected',
  degraded: 'Degraded',
  unreachable: 'Unreachable',
  unauthorized: 'Unauthorized',
};

export interface BindingDraft {
  profileSlug: string;
  displayName: string;
  url: string;
  authKind: BindingAuthKind;
  credentialRef: string;
}

export interface BindingTestResult {
  status: BindingStatus;
  toolCount?: number;
  latencyMs?: number;
  testedAt?: string;
  message?: string;
}

export interface ConnectBinding {
  profileSlug: string;
  displayName: string;
  url: string;
  authKind: BindingAuthKind;
  credentialRef?: string;
  enabled: boolean;
  lastTest?: BindingTestResult;
}

export const emptyBindingDraft = (): BindingDraft => ({ profileSlug: '', displayName: '', url: '', authKind: 'console_oauth', credentialRef: '' });

export const draftFromBinding = (binding: ConnectBinding): BindingDraft => ({
  profileSlug: binding.profileSlug,
  displayName: binding.displayName,
  url: binding.url,
  authKind: binding.authKind,
  credentialRef: binding.credentialRef ?? '',
});

const PROFILE_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CREDENTIAL_REF = /^connect:([a-z0-9][a-z0-9_-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;

export function validateBindingDraft(draft: BindingDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!PROFILE_SLUG.test(draft.profileSlug)) errors.profileSlug = 'Use lowercase letters, numbers, dashes or underscores';
  const name = draft.displayName.trim();
  if (!name) errors.displayName = 'Display name is required';
  else if (name.length > 120) errors.displayName = 'Display name is too long';
  try {
    const url = new URL(draft.url.trim());
    if (url.protocol !== 'https:') errors.url = 'URL must use HTTPS';
    else if (url.username || url.password || url.search || url.hash) errors.url = 'URL must not contain credentials, query or fragment';
  } catch {
    errors.url = 'Enter a valid HTTPS URL';
  }
  if (!BINDING_AUTH_KINDS.some(kind => kind.id === draft.authKind)) errors.authKind = 'Choose an auth kind';
  const ref = draft.credentialRef.trim();
  if (draft.authKind === 'header_ref' && !ref) errors.credentialRef = 'Credential reference is required for header references';
  if (ref) {
    const match = CREDENTIAL_REF.exec(ref);
    if (!match) errors.credentialRef = 'Use the form connect:<profile>/<key>; raw secrets are not allowed';
    else if (match[1] !== draft.profileSlug) errors.credentialRef = 'Credential reference profile must match the profile slug';
  }
  if (!errors.credentialRef && scanRawSecrets({ displayName: draft.displayName, url: draft.url, credentialRef: ref }).length > 0) {
    errors.credentialRef = 'Raw secrets are not allowed; reference a Connect credential instead';
  }
  return errors;
}

export function sanitizeBindingMessage(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const cleaned = message
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]*@/gi, 'https://')
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|ghp|xox[a-z]|tok|key)[-_][A-Za-z0-9_-]{8,}/gi, '[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return cleaned || undefined;
}

export function setBindingEnabled(bindings: readonly ConnectBinding[], profileSlug: string, enabled: boolean): ConnectBinding[] {
  return bindings.map(b => (b.profileSlug === profileSlug ? { ...b, enabled } : b));
}

export function removeBinding(bindings: readonly ConnectBinding[], profileSlug: string): ConnectBinding[] {
  return bindings.filter(b => b.profileSlug !== profileSlug);
}

export function upsertBinding(bindings: readonly ConnectBinding[], next: ConnectBinding): ConnectBinding[] {
  return bindings.some(b => b.profileSlug === next.profileSlug)
    ? bindings.map(b => (b.profileSlug === next.profileSlug ? next : b))
    : [...bindings, next];
}
