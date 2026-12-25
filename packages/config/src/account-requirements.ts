export type AccountFindingReason = 'import_open' | 'import_unbrought' | 'account_blocked' | 'account_unknown' | 'account_degraded';
export interface AccountRequirementFinding {
  readonly nodeId: string;
  readonly title: string;
  readonly index: number;
  readonly path: string;
  readonly severity: 'error' | 'warning';
  readonly reason: AccountFindingReason;
}
export interface AccountBindingRow {
  readonly profileSlug: string;
  readonly enabled: boolean;
  readonly status: string;
  readonly credentialRef?: string;
}
type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === 'object' && !Array.isArray(value);
const APP_STEPS = new Set<unknown>(['connect_tool', 'query', 'refresh_entity']);

function secretRefs(value: unknown, found = new Set<string>(), depth = 0): Set<string> {
  if (depth > 32 || value === null || typeof value !== 'object') return found;
  if (isRec(value) && typeof value.$secretRef === 'string') found.add(value.$secretRef);
  for (const child of Object.values(value)) secretRefs(child, found, depth + 1);
  return found;
}

export function auditFlowAccountRequirements(
  definition: { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown; readonly tenant?: unknown },
  bindings: readonly AccountBindingRow[] | null,
): AccountRequirementFinding[] {
  const findings: AccountRequirementFinding[] = [];
  const rows = bindings && new Map(bindings.map(row => [row.profileSlug, row]));
  const mappings = isRec(definition.ui) && isRec(definition.ui.credentialMappings) ? Object.values(definition.ui.credentialMappings) : [];
  const open = mappings.filter((note): note is Rec => isRec(note) && note.open === true);
  const unbrought = mappings.filter((note): note is Rec => isRec(note) && note.inlineUnbrought === true && note.open !== true);

  const visit = (raw: unknown, index: number, path: string, tenant: unknown, depth: number): void => {
    if (depth > 8 || !isRec(raw) || typeof raw.id !== 'string') return;
    const { body, definition: inner, ...own } = raw;
    const refs = secretRefs(own);
    const profiles = new Set([...refs].flatMap(ref => /^connect:([^/]+)\//.exec(ref)?.[1] ?? []));
    const app = APP_STEPS.has(raw.type) || (isRec(raw.source) && raw.source.kind === 'connect_tool');
    if (app && isRec(tenant) && typeof tenant.connectProfileSlug === 'string') profiles.add(tenant.connectProfileSlug);
    if (app && isRec(raw) && typeof raw.connectProfileSlug === 'string') profiles.add(raw.connectProfileSlug);
    const used = [...profiles].map(profile => rows?.get(profile));
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : raw.id;
    const isImportOpen = open.some(
      note => note.nodeId === raw.id && (refs.has(String(note.credentialRef)) || (raw.type === 'noop' && (!note.nodeType || note.nodeType === 'noop'))),
    );
    const nodeUnbrought = unbrought.filter(
      note => note.nodeId === raw.id && (!note.nodeType || note.nodeType === raw.type),
    );
    const baselineCount = nodeUnbrought.reduce((max, note) => {
      const count = Array.isArray(note.baselineRefs)
        ? new Set(note.baselineRefs.filter((ref): ref is string => typeof ref === 'string')).size
        : 0;
      return Math.max(max, count);
    }, 0);
    const hasUnbrought = nodeUnbrought.length > 0 && refs.size < baselineCount + nodeUnbrought.length;
    const reason: AccountFindingReason | null =
      isImportOpen ? 'import_open'
      : !rows ? null
      : used.some(row => row && (!row.enabled || row.status === 'unauthorized')) ? 'account_blocked'
      : used.some(row => !row) ? 'account_unknown'
      : used.some(row => row!.status !== 'connected') ? 'account_degraded'
      : null;
    if (reason) {
      findings.push({ nodeId: raw.id, title, index, path, reason, severity: reason === 'import_open' || reason === 'account_blocked' ? 'error' : 'warning' });
    }
    if (hasUnbrought) {
      findings.push({ nodeId: raw.id, title, index, path, reason: 'import_unbrought', severity: 'warning' });
    }
    const list = Array.isArray(body) ? body : isRec(body) && Array.isArray(body.nodes) ? body.nodes : [];
    list.forEach((child, i) => visit(child, i, Array.isArray(body) ? `${path}.body.${i}` : `${path}.body.nodes.${i}`, tenant, depth + 1));
    if (isRec(inner) && Array.isArray(inner.nodes)) inner.nodes.forEach((child, i) => visit(child, i, `${path}.definition.nodes.${i}`, isRec(inner.tenant) ? inner.tenant : tenant, depth + 1));
  };
  visit(definition.trigger, -1, '$.trigger', definition.tenant, 0);
  if (Array.isArray(definition.nodes)) definition.nodes.forEach((node, i) => visit(node, i, `$.nodes.${i}`, definition.tenant, 0));
  return findings;
}
