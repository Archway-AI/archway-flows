export interface StepNeedingAccount {
  readonly nodeId: string;
  readonly title: string;
  readonly index: number;
}

const SECRET_REF_PROFILE_RE = /^connect:([a-z][a-z0-9_-]{1,62})\//;
const MAX_SECRET_REF_DEPTH = 32;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectSecretRefProfiles(value: unknown, found: Set<string>, depth = 0): void {
  if (depth > MAX_SECRET_REF_DEPTH || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectSecretRefProfiles(item, found, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.$secretRef === 'string') {
    const match = SECRET_REF_PROFILE_RE.exec(record.$secretRef);
    if (match) found.add(match[1]!);
  }
  for (const child of Object.values(record)) collectSecretRefProfiles(child, found, depth + 1);
}

export function findStepsNeedingConnectedAccount(
  definition: { readonly nodes?: unknown; readonly ui?: unknown },
  connectedProfiles: ReadonlySet<string>,
): StepNeedingAccount[] {
  const chosen = new Map<string, Set<string>>();
  const choices = isPlainRecord(definition.ui) && isPlainRecord(definition.ui.credentialMappings) ? definition.ui.credentialMappings : {};
  for (const choice of Object.values(choices)) {
    if (!isPlainRecord(choice) || typeof choice.nodeId !== 'string' || typeof choice.connectProfile !== 'string') continue;
    const profiles = chosen.get(choice.nodeId) ?? new Set<string>();
    profiles.add(choice.connectProfile);
    chosen.set(choice.nodeId, profiles);
  }
  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  const waiting: StepNeedingAccount[] = [];
  nodes.forEach((node, index) => {
    if (!isPlainRecord(node) || typeof node.id !== 'string') return;
    const profiles = new Set<string>(chosen.get(node.id) ?? []);
    collectSecretRefProfiles(node, profiles);
    if (![...profiles].some(profile => !connectedProfiles.has(profile))) return;
    waiting.push({ nodeId: node.id, title: typeof node.title === 'string' && node.title.trim() ? node.title.trim() : node.id, index });
  });
  return waiting;
}
