type ObjectValue = Record<string, unknown>;

function isObjectValue(value: unknown): value is ObjectValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type MigrationBlockerScope = 'trigger' | 'node';
export type MigrationBlockerKind = 'migration_placeholder' | 'manual_review';

export interface MigrationPlaceholderFinding {
  readonly rule: 'UNRESOLVED_MIGRATION_PLACEHOLDER';
  readonly severity: 'error';
  readonly path: string;
  readonly nodeId: string;
  readonly message: string;
}

export interface MigrationBlocker {
  readonly nodeId: string;
  readonly scope: MigrationBlockerScope;
  readonly kind: MigrationBlockerKind;
  readonly path: string;
  readonly reasons: readonly string[];
  readonly message: string;
}

export interface MigrationBlockerFinding {
  readonly rule: 'UNRESOLVED_MIGRATION_PLACEHOLDER' | 'UNRESOLVED_MIGRATION_REVIEW';
  readonly severity: 'error';
  readonly path: string;
  readonly nodeId: string;
  readonly scope: MigrationBlockerScope;
  readonly kind: MigrationBlockerKind;
  readonly reasons: readonly string[];
  readonly message: string;
}

export interface UnresolvedMigrationBlockersResult {
  readonly blockers: MigrationBlocker[];
  readonly nodeIds: string[];
  readonly placeholderNodeIds: string[];
  readonly manualReviewNodeIds: string[];
  readonly findings: MigrationBlockerFinding[];
}

export interface UnresolvedMigrationBlockersResponse {
  readonly ok: false;
  readonly error: 'unresolved_migration_placeholders' | 'unresolved_migration_review';
  readonly node_ids: string[];
  readonly blockers: MigrationBlocker[];
  readonly message: string;
  readonly findings: MigrationBlockerFinding[];
}

function isMigrationPlaceholderTarget(target: ObjectValue): boolean {
  if (target.migrationPlaceholder === true || target.placeholder === true) return true;
  const cfg = target.config;
  return isObjectValue(cfg) && (cfg.migrationPlaceholder === true || cfg.placeholder === true);
}

function isManualReviewTarget(target: ObjectValue): boolean {
  if (target.manualReviewRequired === true) return true;
  const cfg = target.config;
  return isObjectValue(cfg) && cfg.manualReviewRequired === true;
}

function extractBlockerReasons(target: ObjectValue, fallbackReason: string): string[] {
  const reasons: string[] = [];
  const seen = new Set<string>();
  const push = (value: unknown): void => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        reasons.push(trimmed);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed.length > 0 && !seen.has(trimmed)) {
            seen.add(trimmed);
            reasons.push(trimmed);
          }
        }
      }
    }
  };
  push(target.manualReviewReasons);
  push(target.manualReviewReason);
  push(target.approximationReason);
  push(target.placeholderReason);
  const cfg = target.config;
  if (isObjectValue(cfg)) {
    push(cfg.manualReviewReasons);
    push(cfg.manualReviewReason);
    push(cfg.approximationReason);
    push(cfg.placeholderReason);
  }
  return reasons.length > 0 ? reasons : [fallbackReason];
}

export function findUnresolvedMigrationBlockers(
  definition: unknown,
  externalSubflows?: Readonly<Record<string, ObjectValue>>,
): UnresolvedMigrationBlockersResult {
  const blockers: MigrationBlocker[] = [];
  const findings: MigrationBlockerFinding[] = [];
  const nodeIds: string[] = [];
  const seenNodeIds = new Set<string>();
  const placeholderNodeIds: string[] = [];
  const seenPlaceholderNodeIds = new Set<string>();
  const manualReviewNodeIds: string[] = [];
  const seenManualReviewNodeIds = new Set<string>();

  const recordBlocker = (blocker: MigrationBlocker): void => {
    blockers.push(blocker);
    if (!seenNodeIds.has(blocker.nodeId)) {
      seenNodeIds.add(blocker.nodeId);
      nodeIds.push(blocker.nodeId);
    }
    if (blocker.kind === 'migration_placeholder') {
      if (!seenPlaceholderNodeIds.has(blocker.nodeId)) {
        seenPlaceholderNodeIds.add(blocker.nodeId);
        placeholderNodeIds.push(blocker.nodeId);
      }
    } else if (!seenManualReviewNodeIds.has(blocker.nodeId)) {
      seenManualReviewNodeIds.add(blocker.nodeId);
      manualReviewNodeIds.push(blocker.nodeId);
    }
    findings.push({
      rule:
        blocker.kind === 'migration_placeholder'
          ? 'UNRESOLVED_MIGRATION_PLACEHOLDER'
          : 'UNRESOLVED_MIGRATION_REVIEW',
      severity: 'error',
      path: blocker.path,
      nodeId: blocker.nodeId,
      scope: blocker.scope,
      kind: blocker.kind,
      reasons: blocker.reasons,
      message: blocker.message,
    });
  };

  const visitTrigger = (rawTrigger: unknown, triggerPath: string): void => {
    if (!isObjectValue(rawTrigger)) return;
    const triggerId =
      typeof rawTrigger.id === 'string' && rawTrigger.id.trim().length > 0
        ? rawTrigger.id.trim()
        : 'trigger';
    const sourceLabel =
      typeof rawTrigger.sourceTrigger === 'string' && rawTrigger.sourceTrigger.trim().length > 0
        ? rawTrigger.sourceTrigger.trim()
        : triggerId;
    if (isMigrationPlaceholderTarget(rawTrigger)) {
      const reasons = extractBlockerReasons(rawTrigger, 'UNRESOLVED_MIGRATION_PLACEHOLDER');
      recordBlocker({
        nodeId: triggerId,
        scope: 'trigger',
        kind: 'migration_placeholder',
        path: triggerPath,
        reasons,
        message: `Imported placeholder trigger "${sourceLabel}" (${triggerId}) must be replaced or removed before activating this flow.`,
      });
    }
    if (isManualReviewTarget(rawTrigger)) {
      const reasons = extractBlockerReasons(rawTrigger, 'MANUAL_REVIEW_REQUIRED');
      recordBlocker({
        nodeId: triggerId,
        scope: 'trigger',
        kind: 'manual_review',
        path: triggerPath,
        reasons,
        message: `Imported trigger "${sourceLabel}" (${triggerId}) requires manual review before activating this flow.`,
      });
    }
  };

  const visitNodes = (nodes: unknown, pathPrefix: string, depth: number): void => {
    if (!Array.isArray(nodes) || depth > 16) return;
    nodes.forEach((raw, index) => {
      if (!isObjectValue(raw)) return;
      const nodeId =
        typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : `node_${index}`;
      const nodePath = `${pathPrefix}.${index}`;
      const title =
        typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title.trim() : nodeId;
      if (isMigrationPlaceholderTarget(raw)) {
        const reasons = extractBlockerReasons(raw, 'UNRESOLVED_MIGRATION_PLACEHOLDER');
        recordBlocker({
          nodeId,
          scope: 'node',
          kind: 'migration_placeholder',
          path: nodePath,
          reasons,
          message: `Imported placeholder step "${title}" (${nodeId}) must be replaced or removed before activating this flow.`,
        });
      }
      if (isManualReviewTarget(raw)) {
        const reasons = extractBlockerReasons(raw, 'MANUAL_REVIEW_REQUIRED');
        recordBlocker({
          nodeId,
          scope: 'node',
          kind: 'manual_review',
          path: nodePath,
          reasons,
          message: `Imported step "${title}" (${nodeId}) requires manual review before activating this flow.`,
        });
      }
      if (raw.type === 'for_each') {
        if (Array.isArray(raw.body)) {
          visitNodes(raw.body, `${nodePath}.body`, depth + 1);
        } else if (isObjectValue(raw.body) && Array.isArray(raw.body.nodes)) {
          visitNodes(raw.body.nodes, `${nodePath}.body.nodes`, depth + 1);
        }
      } else if (raw.type === 'subflow' && isObjectValue(raw.definition)) {
        visitDefinition(raw.definition, `${nodePath}.definition`, depth + 1);
      }
    });
  };

  const visitDefinition = (def: unknown, defPrefix: string, depth: number): void => {
    if (!isObjectValue(def) || depth > 16) return;
    visitTrigger(def.trigger, `${defPrefix}.trigger`);
    visitNodes(def.nodes, `${defPrefix}.nodes`, depth);
  };

  visitDefinition(definition, '$', 0);

  if (externalSubflows) {
    for (const [pin, sub] of Object.entries(externalSubflows)) {
      const displaySlug = pin.split(':')[0] ?? pin;
      if (isObjectValue(sub)) {
        visitDefinition(sub, `subflow:${displaySlug}:$`, 0);
      }
    }
  }

  return { blockers, nodeIds, placeholderNodeIds, manualReviewNodeIds, findings };
}

export function findUnresolvedMigrationPlaceholders(
  definition: unknown,
  externalSubflows?: Readonly<Record<string, ObjectValue>>,
): { readonly nodeIds: string[]; readonly findings: MigrationPlaceholderFinding[] } {
  const result = findUnresolvedMigrationBlockers(definition, externalSubflows);
  const findings: MigrationPlaceholderFinding[] = result.findings
    .filter(
      (f): f is MigrationBlockerFinding & { readonly rule: 'UNRESOLVED_MIGRATION_PLACEHOLDER' } =>
        f.rule === 'UNRESOLVED_MIGRATION_PLACEHOLDER',
    )
    .map(f => ({
      rule: f.rule,
      severity: f.severity,
      path: f.path,
      nodeId: f.nodeId,
      message: f.message,
    }));
  return { nodeIds: [...result.placeholderNodeIds], findings };
}

export function findUnresolvedMigrationBlockersInConfigFlows(
  flows: readonly unknown[],
  resolveSubflows: (flow: ObjectValue) => Readonly<Record<string, ObjectValue>>,
): UnresolvedMigrationBlockersResult {
  const blockers: MigrationBlocker[] = [];
  const findings: MigrationBlockerFinding[] = [];
  const nodeIds: string[] = [];
  const seenNodeIds = new Set<string>();
  const placeholderNodeIds: string[] = [];
  const seenPlaceholderNodeIds = new Set<string>();
  const manualReviewNodeIds: string[] = [];
  const seenManualReviewNodeIds = new Set<string>();

  flows.forEach((flow, index) => {
    if (!isObjectValue(flow)) return;
    const res = findUnresolvedMigrationBlockers(flow, resolveSubflows(flow));
    if (res.blockers.length === 0) return;
    const prefix = `$.resources.flows.${index}`;
    const prefixPath = (p: string): string =>
      p.startsWith('$') ? `${prefix}${p.slice(1)}` : `${prefix}.${p}`;
    for (const b of res.blockers) {
      blockers.push({ ...b, path: prefixPath(b.path) });
    }
    for (const f of res.findings) {
      findings.push({ ...f, path: prefixPath(f.path) });
    }
    for (const id of res.nodeIds) {
      if (!seenNodeIds.has(id)) {
        seenNodeIds.add(id);
        nodeIds.push(id);
      }
    }
    for (const id of res.placeholderNodeIds) {
      if (!seenPlaceholderNodeIds.has(id)) {
        seenPlaceholderNodeIds.add(id);
        placeholderNodeIds.push(id);
      }
    }
    for (const id of res.manualReviewNodeIds) {
      if (!seenManualReviewNodeIds.has(id)) {
        seenManualReviewNodeIds.add(id);
        manualReviewNodeIds.push(id);
      }
    }
  });

  return { blockers, nodeIds, placeholderNodeIds, manualReviewNodeIds, findings };
}

export function unresolvedMigrationBlockersResponse(
  result: UnresolvedMigrationBlockersResult,
): UnresolvedMigrationBlockersResponse {
  const hasPlaceholders = result.placeholderNodeIds.length > 0;
  const hasManualReview = result.manualReviewNodeIds.length > 0;
  const error = hasPlaceholders
    ? ('unresolved_migration_placeholders' as const)
    : ('unresolved_migration_review' as const);

  let message: string;
  if (hasPlaceholders && !hasManualReview) {
    const count = result.placeholderNodeIds.length;
    const list = result.placeholderNodeIds.join(', ');
    message =
      count === 1
        ? `Flow contains 1 unresolved migration placeholder step (${list}). Unresolved imported steps must be replaced or removed before activating.`
        : `Flow contains ${count} unresolved migration placeholder steps (${list}). Unresolved imported steps must be replaced or removed before activating.`;
  } else if (hasPlaceholders && hasManualReview) {
    const placeholderCount = result.placeholderNodeIds.length;
    const reviewCount = result.manualReviewNodeIds.length;
    message = `Flow contains ${placeholderCount} unresolved migration placeholder ${placeholderCount === 1 ? 'step' : 'steps'} (${result.placeholderNodeIds.join(', ')}) and ${reviewCount} manual review ${reviewCount === 1 ? 'blocker' : 'blockers'} (${result.manualReviewNodeIds.join(', ')}). Unresolved imported steps must be replaced or removed and manual review markers resolved before activating.`;
  } else {
    const count = result.manualReviewNodeIds.length;
    const list = result.manualReviewNodeIds.join(', ');
    const onlyTrigger =
      result.blockers.length > 0 && result.blockers.every(b => b.scope === 'trigger');
    message = onlyTrigger
      ? `Flow trigger (${list}) requires manual review before activating. Review the imported trigger and resolve manualReviewRequired before activating.`
      : count === 1
        ? `Flow contains 1 unresolved migration manual review blocker (${list}). Review and resolve manualReviewRequired before activating.`
        : `Flow contains ${count} unresolved migration manual review blockers (${list}). Review and resolve all manualReviewRequired markers before activating.`;
  }

  return {
    ok: false as const,
    error,
    node_ids: [...result.nodeIds],
    blockers: [...result.blockers],
    message,
    findings: [...result.findings],
  };
}
