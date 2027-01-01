import type { StudioFlow } from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns true when a flow node is stamped as an unresolved migration placeholder
 * (either top-level or inside `node.config`) and must be replaced or removed before publishing.
 */
export function isMigrationPlaceholderNode(node: unknown): boolean {
  if (!isRecord(node)) return false;
  if (node.migrationPlaceholder === true || node.placeholder === true) return true;
  if (isRecord(node.config)) {
    return node.config.migrationPlaceholder === true || node.config.placeholder === true;
  }
  return false;
}

export function suggestedMigrationConnectTool(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (typeof node.suggestedConnectTool === 'string' && node.suggestedConnectTool.trim()) {
    return node.suggestedConnectTool.trim();
  }
  if (
    isRecord(node.config) &&
    typeof node.config.suggestedConnectTool === 'string' &&
    node.config.suggestedConnectTool.trim()
  ) {
    return node.config.suggestedConnectTool.trim();
  }
  return undefined;
}

export interface MigrationPlaceholderLocation {
  readonly node: Record<string, unknown>;
  readonly nodeId: string;
  readonly ownerId: string;
  readonly path: string;
  readonly title: string;
  readonly suggestedConnectTool?: string;
}

/**
 * Recursively locates every unresolved migration placeholder node in a flow
 * (including nodes nested inside `for_each` bodies, `parallel` branches, and inline `subflow` definitions).
 */
export function findMigrationPlaceholderNodes(
  definition: Pick<StudioFlow, 'nodes'> | { readonly nodes?: unknown } | null | undefined,
): MigrationPlaceholderLocation[] {
  const found: MigrationPlaceholderLocation[] = [];
  const rawNodes = definition && Array.isArray(definition.nodes) ? definition.nodes : [];

  const visitList = (list: readonly unknown[], basePath: string, ownerId: string | undefined, depth: number): void => {
    if (depth > 8) return;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!isRecord(entry)) continue;
      const nodeId = typeof entry.id === 'string' ? entry.id : '';
      const currentOwner = ownerId ?? nodeId;
      const currentPath = `${basePath}.${index}`;

      if (isMigrationPlaceholderNode(entry)) {
        const title =
          typeof entry.title === 'string' && entry.title.trim()
            ? entry.title.trim()
            : typeof entry.name === 'string' && entry.name.trim()
              ? entry.name.trim()
              : nodeId || `Step ${index + 1}`;
        const suggested = suggestedMigrationConnectTool(entry);
        found.push({
          node: entry,
          nodeId: nodeId || currentOwner,
          ownerId: currentOwner || nodeId,
          path: currentPath,
          title,
          ...(suggested ? { suggestedConnectTool: suggested } : {}),
        });
      }

      if (Array.isArray(entry.body)) {
        visitList(entry.body, `${currentPath}.body`, currentOwner, depth + 1);
      } else if (isRecord(entry.body) && Array.isArray(entry.body.nodes)) {
        visitList(entry.body.nodes, `${currentPath}.body.nodes`, currentOwner, depth + 1);
      }
      if (isRecord(entry.definition) && Array.isArray(entry.definition.nodes)) {
        visitList(entry.definition.nodes, `${currentPath}.definition.nodes`, currentOwner, depth + 1);
      }
      if (Array.isArray(entry.nodes)) {
        visitList(entry.nodes, `${currentPath}.nodes`, currentOwner, depth + 1);
      }
      if (Array.isArray(entry.branches)) {
        for (let branchIdx = 0; branchIdx < entry.branches.length; branchIdx += 1) {
          const branch = entry.branches[branchIdx];
          if (Array.isArray(branch)) {
            visitList(branch, `${currentPath}.branches.${branchIdx}`, currentOwner, depth + 1);
          } else if (isRecord(branch) && Array.isArray(branch.nodes)) {
            visitList(branch.nodes, `${currentPath}.branches.${branchIdx}.nodes`, currentOwner, depth + 1);
          }
        }
      }
    }
  };

  visitList(rawNodes, '$.nodes', undefined, 0);
  return found;
}

/**
 * Returns true when a trigger or flow node is stamped with an unresolved
 * `manualReviewRequired: true` flag (either top-level or inside `config`).
 */
export function isManualReviewRequired(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry.manualReviewRequired === true) return true;
  if (isRecord(entry.config) && entry.config.manualReviewRequired === true) return true;
  return false;
}

function pushUniqueReason(reasons: string[], seen: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  reasons.push(trimmed);
}

function collectReasonField(reasons: string[], seen: Set<string>, value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) pushUniqueReason(reasons, seen, item);
  } else {
    pushUniqueReason(reasons, seen, value);
  }
}

/**
 * Extracts explicit migration review reasons (from `manualReviewReasons`,
 * `manualReviewReason`, trigger approximation metadata, or `migrationNote`)
 * on a trigger or flow node, returning a clear default reason if none was stored.
 */
export function extractManualReviewReasons(
  entry: unknown,
  kind: 'trigger' | 'node' = 'node',
): string[] {
  const reasons: string[] = [];
  const seen = new Set<string>();
  if (isRecord(entry)) {
    collectReasonField(reasons, seen, entry.manualReviewReasons);
    pushUniqueReason(reasons, seen, entry.manualReviewReason);
    if (isRecord(entry.config)) {
      collectReasonField(reasons, seen, entry.config.manualReviewReasons);
      pushUniqueReason(reasons, seen, entry.config.manualReviewReason);
    }
    const approx =
      typeof entry.approximatedFrom === 'string' && entry.approximatedFrom.trim()
        ? entry.approximatedFrom.trim()
        : isRecord(entry.config) && typeof entry.config.approximatedFrom === 'string' && entry.config.approximatedFrom.trim()
          ? entry.config.approximatedFrom.trim()
          : undefined;
    if (approx) {
      pushUniqueReason(reasons, seen, /^approximated\b/i.test(approx) ? approx : `Approximated from ${approx}.`);
    }
    const sourceTrigger =
      kind === 'trigger'
        ? typeof entry.sourceTrigger === 'string' && entry.sourceTrigger.trim()
          ? entry.sourceTrigger.trim()
          : isRecord(entry.config) && typeof entry.config.sourceTrigger === 'string' && entry.config.sourceTrigger.trim()
            ? entry.config.sourceTrigger.trim()
            : undefined
        : undefined;
    if (sourceTrigger && reasons.length === 0) {
      pushUniqueReason(reasons, seen, `Trigger approximated from ${sourceTrigger}.`);
    }
    const note =
      typeof entry.migrationNote === 'string' && entry.migrationNote.trim()
        ? entry.migrationNote.trim()
        : isRecord(entry.config) && typeof entry.config.migrationNote === 'string' && entry.config.migrationNote.trim()
          ? entry.config.migrationNote.trim()
          : undefined;
    if (note) pushUniqueReason(reasons, seen, note);
  }
  if (reasons.length === 0) {
    reasons.push(
      kind === 'trigger'
        ? 'This trigger was approximated during migration and must be verified before publishing.'
        : 'This step requires manual review after migration before publishing.',
    );
  }
  return reasons;
}

export interface ManualReviewLocation {
  readonly kind: 'trigger' | 'node';
  readonly node: Record<string, unknown>;
  readonly nodeId: string;
  readonly ownerId: string;
  readonly path: string;
  readonly title: string;
  readonly reasons: readonly string[];
}

export function formatManualReviewFindingMessage(entry: ManualReviewLocation): string {
  const detail = entry.reasons.join(' ');
  return `"${entry.title}" requires manual review before publishing: ${detail}`;
}

function resolveReviewTitle(entry: Record<string, unknown>, fallback: string): string {
  if (typeof entry.title === 'string' && entry.title.trim()) return entry.title.trim();
  if (typeof entry.name === 'string' && entry.name.trim()) return entry.name.trim();
  return fallback;
}

/**
 * Recursively locates every unresolved `manualReviewRequired: true` marker
 * across a flow's trigger, top-level nodes, `for_each` bodies, `parallel`
 * branches, and embedded `subflow` definitions (including subflow triggers).
 */
export function findManualReviewItems(
  definition:
    | Pick<StudioFlow, 'trigger' | 'nodes'>
    | { readonly trigger?: unknown; readonly nodes?: unknown }
    | null
    | undefined,
): ManualReviewLocation[] {
  const found: ManualReviewLocation[] = [];
  if (!definition || typeof definition !== 'object') return found;

  const inspectTrigger = (
    trigger: unknown,
    path: string,
    ownerId?: string,
  ): void => {
    if (!isRecord(trigger) || !isManualReviewRequired(trigger)) return;
    const triggerId = typeof trigger.id === 'string' && trigger.id.trim() ? trigger.id.trim() : 'start';
    found.push({
      kind: 'trigger',
      node: trigger,
      nodeId: triggerId,
      ownerId: ownerId ?? triggerId,
      path,
      title: resolveReviewTitle(trigger, ownerId ? `${triggerId} trigger` : 'Start'),
      reasons: extractManualReviewReasons(trigger, 'trigger'),
    });
  };

  inspectTrigger(definition.trigger, '$.trigger');

  const rawNodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  const visitList = (
    list: readonly unknown[],
    basePath: string,
    ownerId: string | undefined,
    depth: number,
  ): void => {
    if (depth > 8) return;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!isRecord(entry)) continue;
      const nodeId = typeof entry.id === 'string' ? entry.id : '';
      const currentOwner = ownerId ?? nodeId;
      const currentPath = `${basePath}.${index}`;

      if (isManualReviewRequired(entry)) {
        found.push({
          kind: 'node',
          node: entry,
          nodeId: nodeId || currentOwner,
          ownerId: currentOwner || nodeId,
          path: currentPath,
          title: resolveReviewTitle(entry, nodeId || `Step ${index + 1}`),
          reasons: extractManualReviewReasons(entry, 'node'),
        });
      }

      if (Array.isArray(entry.body)) {
        visitList(entry.body, `${currentPath}.body`, currentOwner, depth + 1);
      } else if (isRecord(entry.body) && Array.isArray(entry.body.nodes)) {
        visitList(entry.body.nodes, `${currentPath}.body.nodes`, currentOwner, depth + 1);
      }
      if (isRecord(entry.definition)) {
        inspectTrigger(entry.definition.trigger, `${currentPath}.definition.trigger`, currentOwner);
        if (Array.isArray(entry.definition.nodes)) {
          visitList(entry.definition.nodes, `${currentPath}.definition.nodes`, currentOwner, depth + 1);
        }
      }
      if (Array.isArray(entry.nodes)) {
        visitList(entry.nodes, `${currentPath}.nodes`, currentOwner, depth + 1);
      }
      if (Array.isArray(entry.branches)) {
        for (let branchIdx = 0; branchIdx < entry.branches.length; branchIdx += 1) {
          const branch = entry.branches[branchIdx];
          if (Array.isArray(branch)) {
            visitList(branch, `${currentPath}.branches.${branchIdx}`, currentOwner, depth + 1);
          } else if (isRecord(branch) && Array.isArray(branch.nodes)) {
            visitList(branch.nodes, `${currentPath}.branches.${branchIdx}.nodes`, currentOwner, depth + 1);
          }
        }
      }
    }
  };

  visitList(rawNodes, '$.nodes', undefined, 0);
  return found;
}

function stripManualReviewMarkers(entry: Record<string, unknown>): void {
  delete entry.manualReviewRequired;
  delete entry.manualReviewReasons;
  delete entry.manualReviewReason;
  if (isRecord(entry.config)) {
    delete entry.config.manualReviewRequired;
    delete entry.config.manualReviewReasons;
    delete entry.config.manualReviewReason;
    if (Object.keys(entry.config).length === 0) {
      delete entry.config;
    }
  }
}

/**
 * Returns a new flow definition with the `manualReviewRequired` marker cleared
 * at the exact structural path returned by `findManualReviewItems`, leaving
 * any `migrationPlaceholder` markers intact.
 */
export function clearManualReviewAtPath(flow: StudioFlow, targetPath: string): StudioFlow {
  const next = structuredClone(flow);
  if (targetPath === '$.trigger') {
    if (isRecord(next.trigger)) stripManualReviewMarkers(next.trigger);
    return next;
  }

  const visitList = (list: unknown[], basePath: string, depth: number): boolean => {
    if (depth > 8) return false;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!isRecord(entry)) continue;
      const currentPath = `${basePath}.${index}`;
      if (currentPath === targetPath) {
        stripManualReviewMarkers(entry);
        return true;
      }
      if (Array.isArray(entry.body)) {
        if (visitList(entry.body, `${currentPath}.body`, depth + 1)) return true;
      } else if (isRecord(entry.body) && Array.isArray(entry.body.nodes)) {
        if (visitList(entry.body.nodes, `${currentPath}.body.nodes`, depth + 1)) return true;
      }
      if (isRecord(entry.definition)) {
        if (`${currentPath}.definition.trigger` === targetPath && isRecord(entry.definition.trigger)) {
          stripManualReviewMarkers(entry.definition.trigger);
          return true;
        }
        if (Array.isArray(entry.definition.nodes)) {
          if (visitList(entry.definition.nodes, `${currentPath}.definition.nodes`, depth + 1)) return true;
        }
      }
      if (Array.isArray(entry.nodes)) {
        if (visitList(entry.nodes, `${currentPath}.nodes`, depth + 1)) return true;
      }
      if (Array.isArray(entry.branches)) {
        for (let branchIdx = 0; branchIdx < entry.branches.length; branchIdx += 1) {
          const branch = entry.branches[branchIdx];
          if (Array.isArray(branch)) {
            if (visitList(branch, `${currentPath}.branches.${branchIdx}`, depth + 1)) return true;
          } else if (isRecord(branch) && Array.isArray(branch.nodes)) {
            if (visitList(branch.nodes, `${currentPath}.branches.${branchIdx}.nodes`, depth + 1)) return true;
          }
        }
      }
    }
    return false;
  };

  if (Array.isArray(next.nodes)) {
    visitList(next.nodes, '$.nodes', 0);
  }
  return next;
}
