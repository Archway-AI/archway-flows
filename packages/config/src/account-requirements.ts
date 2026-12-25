export interface StepNeedingAccount {
  readonly nodeId: string;
  readonly title: string;
  readonly index: number;
}

export type AccountFindingSeverity = 'error' | 'warning';
export type AccountFindingReason = 'import_open' | 'account_blocked' | 'account_unknown' | 'account_degraded';

export interface AccountRequirementFinding {
  readonly nodeId: string;
  readonly title: string;
  readonly index: number;
  readonly path: string;
  readonly severity: AccountFindingSeverity;
  readonly reason: AccountFindingReason;
}

export interface AccountBindingRow {
  readonly profileSlug: string;
  readonly enabled: boolean;
  readonly status: string;
  readonly credentialRef?: string;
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

function collectSecretRefs(value: unknown, found: Set<string>, depth = 0): void {
  if (depth > MAX_SECRET_REF_DEPTH || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectSecretRefs(item, found, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.$secretRef === 'string') found.add(record.$secretRef);
  for (const child of Object.values(record)) collectSecretRefs(child, found, depth + 1);
}

interface FlatEntry {
  node: Record<string, unknown>;
  index: number;
  path: string;
}

function flattenNodesWithPath(nodes: unknown[], basePath: string, depth = 0): FlatEntry[] {
  if (depth > 8) return [];
  const result: FlatEntry[] = [];
  (nodes as unknown[]).forEach((raw, index) => {
    if (!isPlainRecord(raw)) return;
    const path = `${basePath}.${index}`;
    result.push({ node: raw, index, path });
    if (
      raw.type === 'for_each' &&
      isPlainRecord(raw.body) &&
      Array.isArray(raw.body.nodes)
    ) {
      for (const inner of flattenNodesWithPath(raw.body.nodes, `${path}.body.nodes`, depth + 1)) {
        result.push(inner);
      }
    }
  });
  return result;
}

function flattenNodes(nodes: unknown[]): { node: Record<string, unknown>; index: number }[] {
  return flattenNodesWithPath(nodes, '$.nodes').map(entry => ({ node: entry.node, index: entry.index }));
}

function nodeTitle(raw: Record<string, unknown>): string {
  return typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : String(raw.id ?? 'Step');
}

interface OpenMapping {
  open: boolean;
  connectProfile: string;
  credentialRef?: string;
}

function parseCredentialMappings(ui: unknown): Map<string, OpenMapping[]> {
  const result = new Map<string, OpenMapping[]>();
  if (!isPlainRecord(ui)) return result;
  const mappings = ui.credentialMappings;
  if (!isPlainRecord(mappings)) return result;
  for (const entry of Object.values(mappings)) {
    if (!isPlainRecord(entry) || typeof entry.nodeId !== 'string') continue;
    const list = result.get(entry.nodeId) ?? [];
    list.push({
      open: entry.open === true,
      connectProfile: typeof entry.connectProfile === 'string' ? entry.connectProfile : '',
      credentialRef: typeof entry.credentialRef === 'string' ? entry.credentialRef : undefined,
    });
    result.set(entry.nodeId, list);
  }
  return result;
}

function bindingBySlug(bindings: readonly AccountBindingRow[]): Map<string, AccountBindingRow> {
  const map = new Map<string, AccountBindingRow>();
  for (const b of bindings) map.set(b.profileSlug, b);
  return map;
}

export function auditFlowAccountRequirements(
  definition: { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown },
  bindings: readonly AccountBindingRow[] | null,
): AccountRequirementFinding[] {
  const findings: AccountRequirementFinding[] = [];
  const mappingsByNode = parseCredentialMappings(definition.ui);
  const bindingMap = bindings ? bindingBySlug(bindings) : null;
  const connectedRefs = new Set<string>();
  if (bindings) {
    for (const b of bindings) {
      if (b.enabled && b.status === 'connected' && b.credentialRef) connectedRefs.add(b.credentialRef);
    }
  }

  function auditNode(nodeId: string, raw: unknown, title: string, index: number, path: string): void {
    const nodeMappings = mappingsByNode.get(nodeId) ?? [];
    const refProfiles = new Set<string>();
    collectSecretRefProfiles(raw, refProfiles);
    const allRefs = new Set<string>();
    collectSecretRefs(raw, allRefs);

    for (const mapping of nodeMappings) {
      if (mapping.open || mapping.connectProfile === '') {
        if (
          isPlainRecord(raw) && raw.type === 'http_request' &&
          !mapping.open
        ) {
          const hasConnectedRef = [...allRefs].some(ref => connectedRefs.has(ref));
          if (hasConnectedRef) continue;
        }
        findings.push({ nodeId, title, index, path, severity: 'error', reason: 'import_open' });
        return;
      }
    }

    const allProfiles = new Set<string>(refProfiles);
    for (const mapping of nodeMappings) {
      if (mapping.connectProfile) allProfiles.add(mapping.connectProfile);
    }
    if (allProfiles.size === 0) return;

    for (const profile of allProfiles) {
      if (!bindingMap) continue;
      const binding = bindingMap.get(profile);
      if (binding && (!binding.enabled || binding.status === 'unauthorized')) {
        findings.push({ nodeId, title, index, path, severity: 'error', reason: 'account_blocked' });
        return;
      }
    }

    if (!bindingMap) return;

    for (const profile of allProfiles) {
      const binding = bindingMap.get(profile);
      if (!binding) {
        findings.push({ nodeId, title, index, path, severity: 'warning', reason: 'account_unknown' });
        return;
      }
      if (binding.enabled && ['unknown', 'degraded', 'unreachable'].includes(binding.status)) {
        findings.push({ nodeId, title, index, path, severity: 'warning', reason: 'account_degraded' });
        return;
      }
    }
  }

  if (isPlainRecord(definition.trigger) && typeof definition.trigger.id === 'string') {
    auditNode(
      definition.trigger.id,
      definition.trigger,
      nodeTitle(definition.trigger),
      -1,
      '$.trigger',
    );
  }

  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  for (const entry of flattenNodesWithPath(nodes, '$.nodes')) {
    if (typeof entry.node.id !== 'string') continue;
    auditNode(entry.node.id, entry.node, nodeTitle(entry.node), entry.index, entry.path);
  }

  return findings;
}

export function findStepsBlockingPublish(
  definition: { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown },
  blockedProfiles: ReadonlySet<string>,
): StepNeedingAccount[] {
  const mappedProfiles = new Map<string, Set<string>>();
  const choices = isPlainRecord(definition.ui) && isPlainRecord(definition.ui.credentialMappings) ? definition.ui.credentialMappings : {};
  for (const choice of Object.values(choices)) {
    if (!isPlainRecord(choice) || typeof choice.nodeId !== 'string' || typeof choice.connectProfile !== 'string') continue;
    const profiles = mappedProfiles.get(choice.nodeId) ?? new Set<string>();
    profiles.add(choice.connectProfile);
    mappedProfiles.set(choice.nodeId, profiles);
  }

  function blocks(nodeId: string, raw: unknown): boolean {
    const mapped = mappedProfiles.get(nodeId);
    if (mapped) {
      for (const profile of mapped) {
        if (!profile || blockedProfiles.has(profile)) return true;
      }
    }
    const refProfiles = new Set<string>();
    collectSecretRefProfiles(raw, refProfiles);
    for (const profile of refProfiles) {
      if (blockedProfiles.has(profile)) return true;
    }
    return false;
  }

  const waiting: StepNeedingAccount[] = [];
  if (isPlainRecord(definition.trigger) && typeof definition.trigger.id === 'string') {
    if (blocks(definition.trigger.id, definition.trigger)) {
      const title = typeof definition.trigger.title === 'string' && definition.trigger.title.trim() ? definition.trigger.title.trim() : definition.trigger.id as string;
      waiting.push({ nodeId: definition.trigger.id as string, title, index: -1 });
    }
  }
  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  for (const { node, index } of flattenNodes(nodes)) {
    if (typeof node.id !== 'string') continue;
    if (blocks(node.id, node)) {
      waiting.push({ nodeId: node.id, title: typeof node.title === 'string' && node.title.trim() ? node.title.trim() : node.id, index });
    }
  }
  return waiting;
}

export function findStepsNeedingConnectedAccount(
  definition: { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown },
  connectedProfiles: ReadonlySet<string>,
  connectedRefs?: ReadonlySet<string>,
): StepNeedingAccount[] {
  const chosenProfiles = new Map<string, Set<string>>();
  const chosenRefs = new Map<string, Set<string>>();
  const choices = isPlainRecord(definition.ui) && isPlainRecord(definition.ui.credentialMappings) ? definition.ui.credentialMappings : {};
  for (const choice of Object.values(choices)) {
    if (!isPlainRecord(choice) || typeof choice.nodeId !== 'string' || typeof choice.connectProfile !== 'string') continue;
    const profiles = chosenProfiles.get(choice.nodeId) ?? new Set<string>();
    profiles.add(choice.connectProfile);
    chosenProfiles.set(choice.nodeId, profiles);
    if (typeof choice.credentialRef === 'string') {
      const refs = chosenRefs.get(choice.nodeId) ?? new Set<string>();
      refs.add(choice.credentialRef);
      chosenRefs.set(choice.nodeId, refs);
    }
  }

  function needsAccount(nodeId: string, raw: unknown): boolean {
    const profiles = new Set<string>(chosenProfiles.get(nodeId) ?? []);
    collectSecretRefProfiles(raw, profiles);
    if (profiles.size === 0) return false;
    const hasUnconnectedProfile = [...profiles].some(profile => !connectedProfiles.has(profile));
    if (hasUnconnectedProfile) return true;
    if (connectedRefs) {
      const refs = chosenRefs.get(nodeId);
      if (refs && refs.size > 0 && [...refs].some(ref => !connectedRefs.has(ref))) return true;
    }
    return false;
  }

  const waiting: StepNeedingAccount[] = [];
  if (isPlainRecord(definition.trigger) && typeof definition.trigger.id === 'string') {
    if (needsAccount(definition.trigger.id, definition.trigger)) {
      const title = typeof definition.trigger.title === 'string' && definition.trigger.title.trim() ? definition.trigger.title.trim() : definition.trigger.id as string;
      waiting.push({ nodeId: definition.trigger.id as string, title, index: -1 });
    }
  }
  const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  for (const { node, index } of flattenNodes(nodes)) {
    if (typeof node.id !== 'string') continue;
    if (needsAccount(node.id, node)) {
      waiting.push({ nodeId: node.id, title: typeof node.title === 'string' && node.title.trim() ? node.title.trim() : node.id, index });
    }
  }
  return waiting;
}
