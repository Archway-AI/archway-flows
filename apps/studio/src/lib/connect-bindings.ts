import { scanRawSecrets } from '@archwayai/flows-config';

export type BindingAuthKind = 'console_oauth' | 'connect_managed' | 'header_ref';
export type BindingStatus = 'connected' | 'degraded' | 'unreachable' | 'unauthorized' | 'unknown';

export const BINDING_AUTH_KINDS: ReadonlyArray<{ id: BindingAuthKind; label: string }> = [
  { id: 'console_oauth', label: 'Console sign-in' },
  { id: 'connect_managed', label: 'Managed in Connected accounts' },
  { id: 'header_ref', label: 'Saved credential' },
];

export const BINDING_STATUS_LABELS: Record<BindingStatus, string> = {
  connected: 'Connected',
  degraded: 'Limited access',
  unreachable: 'Server unreachable',
  unauthorized: 'Unauthorized',
  unknown: 'Not tested',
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
  status: BindingStatus;
  lastTestedAt?: string;
  lastError?: string;
  toolCount?: number;
  latencyMs?: number;
}

export function applyTestResult(binding: ConnectBinding, result: BindingTestResult, testedAt: string): ConnectBinding {
  const { lastError: _lastError, toolCount: _toolCount, latencyMs: _latencyMs, ...rest } = binding;
  return {
    ...rest,
    status: result.status,
    lastTestedAt: result.testedAt ?? testedAt,
    ...(result.message ? { lastError: result.message } : {}),
    ...(result.toolCount !== undefined ? { toolCount: result.toolCount } : {}),
    ...(result.latencyMs !== undefined ? { latencyMs: result.latencyMs } : {}),
  };
}

export const emptyBindingDraft = (): BindingDraft => ({ profileSlug: '', displayName: '', url: '', authKind: 'connect_managed', credentialRef: '' });

export const draftFromBinding = (binding: ConnectBinding): BindingDraft => ({
  profileSlug: binding.profileSlug,
  displayName: binding.displayName,
  url: binding.url,
  authKind: binding.authKind,
  credentialRef: binding.credentialRef ?? '',
});

export const PROFILE_SLUG_PATTERN = /^[a-z][a-z0-9_-]{1,62}$/;
export const CREDENTIAL_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9._/-]{0,127}$/;
const DISPLAY_NAME_CONTROL = /[\u0000-\u001f\u007f]/;

export function validateBindingDraft(draft: BindingDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!PROFILE_SLUG_PATTERN.test(draft.profileSlug)) errors.profileSlug = 'Start with a lowercase letter, then use 1 to 62 lowercase letters, numbers, dashes or underscores';
  const name = draft.displayName.trim();
  if (!name) errors.displayName = 'Display name is required';
  else if (name.length > 120 || DISPLAY_NAME_CONTROL.test(draft.displayName)) errors.displayName = 'Display name must be 120 characters or fewer with no control characters';
  try {
    const url = new URL(draft.url.trim());
    if (url.protocol !== 'https:') errors.url = 'URL must use HTTPS';
    else if (url.username || url.password || url.search || url.hash) errors.url = 'URL must not contain credentials, query or fragment';
  } catch {
    errors.url = 'Enter an address starting with https://.';
  }
  if (!BINDING_AUTH_KINDS.some(kind => kind.id === draft.authKind)) errors.authKind = 'Choose an auth kind';
  const ref = draft.credentialRef.trim();
  if (draft.authKind === 'header_ref' && !ref) errors.credentialRef = 'Credential reference is required for header references';
  if (ref) {
    const prefix = `connect:${draft.profileSlug}/`;
    if (!ref.startsWith('connect:')) errors.credentialRef = 'Use the form connect:<profile>/<key>; raw secrets are not allowed';
    else if (!ref.startsWith(prefix)) errors.credentialRef = 'Credential reference profile must match the profile slug';
    else if (!CREDENTIAL_KEY_PATTERN.test(ref.slice(prefix.length))) errors.credentialRef = 'Credential key must start with a letter and use letters, numbers, dots, dashes, underscores or slashes';
  }
  if (!errors.credentialRef && scanRawSecrets({ displayName: draft.displayName, url: draft.url, credentialRef: ref }).length > 0) {
    errors.credentialRef = 'Raw secrets are not allowed; reference a Connect credential instead';
  }
  return errors;
}

export const DUPLICATE_SLUG_MESSAGE = 'A connection with that slug already exists. Edit the existing connection instead.';

export function hasDuplicateSlug(bindings: readonly Pick<ConnectBinding, 'profileSlug'>[], profileSlug: string): boolean {
  const normalized = profileSlug.trim().toLowerCase();
  return normalized !== '' && bindings.some(binding => binding.profileSlug.trim().toLowerCase() === normalized);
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
