import { canonicalizeJson } from '@archwayai/flows-config';
import type { StudioFlow, StudioNode } from './types';

export interface FlowVersionNodeDiffItem {
  readonly id: string;
  readonly type: string;
  readonly title?: string;
}

export interface FlowVersionDiffSummary {
  readonly hasChanges: boolean;
  readonly triggerChanged: boolean;
  readonly triggerFrom: string;
  readonly triggerTo: string;
  readonly tenantChanged: boolean;
  readonly errorFlowChanged: boolean;
  readonly metadataChanged: boolean;
  readonly pinDataChanged: boolean;
  readonly notesChanged: boolean;
  readonly addedNodes: readonly FlowVersionNodeDiffItem[];
  readonly removedNodes: readonly FlowVersionNodeDiffItem[];
  readonly modifiedNodes: readonly FlowVersionNodeDiffItem[];
  readonly addedEdges: number;
  readonly removedEdges: number;
}

function safeCanonical(value: unknown): string {
  try {
    return canonicalizeJson(value);
  } catch {
    return JSON.stringify(value) ?? '';
  }
}

function describeTrigger(trigger: StudioNode): string {
  if (trigger.type === 'webhook' && typeof trigger.provider === 'string') {
    return `webhook (${trigger.provider})`;
  }
  if (trigger.type === 'connections_event' && typeof trigger.eventName === 'string') {
    return `connections_event (${trigger.eventName})`;
  }
  if (trigger.type === 'schedule' && typeof trigger.cron === 'string') {
    return `schedule (${trigger.cron})`;
  }
  return trigger.type;
}

function toDiffItem(node: StudioNode): FlowVersionNodeDiffItem {
  return {
    id: node.id,
    type: node.type,
    ...(typeof node.title === 'string' && node.title.trim() ? { title: node.title.trim() } : {}),
  };
}

export function changedStepIds(live: StudioFlow | undefined, draft: StudioFlow): Set<string> {
  const ids = new Set<string>();
  if (!live || live.slug !== draft.slug) return ids;
  const diff = diffStudioFlowVersions(live, draft);
  if (diff.triggerChanged) ids.add(draft.trigger.id);
  for (const step of [...diff.addedNodes, ...diff.modifiedNodes]) ids.add(step.id);
  return ids;
}

export function diffStudioFlowVersions(base: StudioFlow, draft: StudioFlow): FlowVersionDiffSummary {
  const triggerChanged = safeCanonical(base.trigger) !== safeCanonical(draft.trigger);
  const tenantChanged = safeCanonical(base.tenant ?? null) !== safeCanonical(draft.tenant ?? null);
  const errorFlowChanged = (base.errorFlowSlug ?? '') !== (draft.errorFlowSlug ?? '');
  const metadataChanged =
    base.title !== draft.title || (base.description ?? '') !== (draft.description ?? '');
  const pinDataChanged = safeCanonical(base.pinData ?? {}) !== safeCanonical(draft.pinData ?? {});
  const notesChanged = safeCanonical(base.ui?.notes ?? []) !== safeCanonical(draft.ui?.notes ?? []);
  const baseNodes = new Map(base.nodes.map(node => [node.id, node]));
  const draftNodes = new Map(draft.nodes.map(node => [node.id, node]));

  const addedNodes: FlowVersionNodeDiffItem[] = [];
  const removedNodes: FlowVersionNodeDiffItem[] = [];
  const modifiedNodes: FlowVersionNodeDiffItem[] = [];

  for (const [id, node] of draftNodes) {
    const prev = baseNodes.get(id);
    if (!prev) {
      addedNodes.push(toDiffItem(node));
    } else if (safeCanonical(prev) !== safeCanonical(node)) {
      modifiedNodes.push(toDiffItem(node));
    }
  }
  for (const [id, node] of baseNodes) {
    if (!draftNodes.has(id)) {
      removedNodes.push(toDiffItem(node));
    }
  }

  const baseEdges = new Set(base.edges.map(e => `${e.from}:${e.port}->${e.to}`));
  const draftEdges = new Set(draft.edges.map(e => `${e.from}:${e.port}->${e.to}`));
  let addedEdges = 0;
  let removedEdges = 0;
  for (const key of draftEdges) {
    if (!baseEdges.has(key)) addedEdges += 1;
  }
  for (const key of baseEdges) {
    if (!draftEdges.has(key)) removedEdges += 1;
  }

  const hasChanges =
    triggerChanged ||
    tenantChanged ||
    errorFlowChanged ||
    metadataChanged ||
    pinDataChanged ||
    notesChanged ||
    addedNodes.length > 0 ||
    removedNodes.length > 0 ||
    modifiedNodes.length > 0 ||
    addedEdges > 0 ||
    removedEdges > 0;

  return {
    hasChanges,
    triggerChanged,
    triggerFrom: describeTrigger(base.trigger),
    triggerTo: describeTrigger(draft.trigger),
    tenantChanged,
    errorFlowChanged,
    metadataChanged,
    pinDataChanged,
    notesChanged,
    addedNodes,
    removedNodes,
    modifiedNodes,
    addedEdges,
    removedEdges,
  };
}
