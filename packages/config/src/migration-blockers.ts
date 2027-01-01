type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type MigrationBlockerScope = 'trigger' | 'node';
export type MigrationBlockerKind = 'placeholder' | 'manual_review';

export interface MigrationBlocker {
  readonly scope: MigrationBlockerScope;
  readonly nodeId: string;
  readonly kind: MigrationBlockerKind;
  readonly reasons: string[];
}

const MAX_WALK_DEPTH = 16;

function pushUniqueReason(target: string[], raw: unknown): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || target.includes(trimmed)) return;
  target.push(trimmed);
}

function collectReasonArray(target: string[], raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;
  let added = false;
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (!target.includes(trimmed)) target.push(trimmed);
    added = true;
  }
  return added;
}

function extractPlaceholderReasons(node: RecordValue): string[] {
  const reasons: string[] = [];
  const cfg = isRecord(node.config) ? node.config : null;
  if (cfg) {
    pushUniqueReason(reasons, cfg.placeholderReason);
    pushUniqueReason(reasons, cfg.migrationPlaceholderReason);
    collectReasonArray(reasons, cfg.manualReviewReasons);
  }
  pushUniqueReason(reasons, node.placeholderReason);
  pushUniqueReason(reasons, node.migrationPlaceholderReason);
  collectReasonArray(reasons, node.manualReviewReasons);
  if (reasons.length === 0) {
    pushUniqueReason(reasons, cfg?.manualReviewReason);
    pushUniqueReason(reasons, node.manualReviewReason);
    pushUniqueReason(reasons, cfg?.reason);
    pushUniqueReason(reasons, node.reason);
  }
  if (reasons.length === 0) {
    reasons.push('Unresolved migration placeholder must be replaced before activation.');
  }
  return reasons;
}

function extractManualReviewReasons(target: RecordValue, scope: MigrationBlockerScope): string[] {
  const reasons: string[] = [];
  const cfg = isRecord(target.config) ? target.config : null;
  const hadCfgArray = cfg ? collectReasonArray(reasons, cfg.manualReviewReasons) : false;
  const hadTopArray = collectReasonArray(reasons, target.manualReviewReasons);
  if (!hadCfgArray && !hadTopArray) {
    pushUniqueReason(reasons, cfg?.manualReviewReason);
    pushUniqueReason(reasons, target.manualReviewReason);
    pushUniqueReason(reasons, cfg?.reason);
    pushUniqueReason(reasons, target.reason);
  }
  if (reasons.length === 0) {
    reasons.push(
      scope === 'trigger'
        ? 'Trigger requires manual review before activation.'
        : 'Step requires manual review before activation.',
    );
  }
  return reasons;
}

function inspectNodeList(
  nodes: unknown,
  blockers: MigrationBlocker[],
  visited: WeakSet<object>,
  depth: number,
): void {
  if (!Array.isArray(nodes) || depth > MAX_WALK_DEPTH) return;
  for (const rawNode of nodes) {
    if (!isRecord(rawNode)) continue;
    if (visited.has(rawNode)) continue;
    visited.add(rawNode);

    const nodeId = typeof rawNode.id === 'string' && rawNode.id.trim().length > 0 ? rawNode.id : 'unknown';
    const cfg = isRecord(rawNode.config) ? rawNode.config : null;
    const isPlaceholder =
      rawNode.migrationPlaceholder === true || (cfg !== null && cfg.migrationPlaceholder === true);
    const isManualReview =
      rawNode.manualReviewRequired === true || (cfg !== null && cfg.manualReviewRequired === true);

    if (isPlaceholder) {
      blockers.push({
        scope: 'node',
        nodeId,
        kind: 'placeholder',
        reasons: extractPlaceholderReasons(rawNode),
      });
    } else if (isManualReview) {
      blockers.push({
        scope: 'node',
        nodeId,
        kind: 'manual_review',
        reasons: extractManualReviewReasons(rawNode, 'node'),
      });
    }

    if (rawNode.type === 'for_each' && rawNode.body !== undefined) {
      if (Array.isArray(rawNode.body)) {
        inspectNodeList(rawNode.body, blockers, visited, depth + 1);
      } else if (isRecord(rawNode.body) && Array.isArray(rawNode.body.nodes)) {
        inspectNodeList(rawNode.body.nodes, blockers, visited, depth + 1);
      }
    }

    if (rawNode.type === 'subflow' && isRecord(rawNode.definition)) {
      inspectDefinition(rawNode.definition, blockers, visited, depth + 1);
    }
  }
}

function inspectDefinition(
  definition: unknown,
  blockers: MigrationBlocker[],
  visited: WeakSet<object>,
  depth: number,
): void {
  if (!isRecord(definition) || depth > MAX_WALK_DEPTH) return;
  if (visited.has(definition)) return;
  visited.add(definition);

  if (isRecord(definition.trigger)) {
    const trigger = definition.trigger;
    const triggerCfg = isRecord(trigger.config) ? trigger.config : null;
    const triggerNeedsReview =
      trigger.manualReviewRequired === true || (triggerCfg !== null && triggerCfg.manualReviewRequired === true);
    if (triggerNeedsReview) {
      const triggerId =
        typeof trigger.id === 'string' && trigger.id.trim().length > 0 ? trigger.id : 'trigger';
      blockers.push({
        scope: 'trigger',
        nodeId: triggerId,
        kind: 'manual_review',
        reasons: extractManualReviewReasons(trigger, 'trigger'),
      });
    }
  }

  inspectNodeList(definition.nodes, blockers, visited, depth);
}

export function findUnresolvedMigrationBlockers(definition: unknown): MigrationBlocker[] {
  const blockers: MigrationBlocker[] = [];
  inspectDefinition(definition, blockers, new WeakSet<object>(), 0);
  return blockers;
}
