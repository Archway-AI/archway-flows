import { KERNEL_EXPR_FUNCTIONS, parseKernelExpr, readPath } from '@archwayai/flows-config';
import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import type { ExtensionManifest, StudioFlow, StudioRunStep } from './types';

export interface UpstreamPath {
  path: string;
  type?: string;
  description?: string;
  group: 'typed' | 'recorded' | 'functions';
  sourceId?: string;
  sourceLabel?: string;
  fieldLabel?: string;
  sampleValue?: unknown;
  sampleSource?: 'pinned' | 'recorded' | 'schema';
}

const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const safeFieldKey = (key: string) => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) && !forbidden.has(key);
const safeStepKey = (key: string) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(key) && !forbidden.has(key);

export function upstreamIds(flow: StudioFlow, nodeId: string): Set<string> {
  const seen = new Set<string>([nodeId]);
  const queue = [nodeId];
  while (queue.length) {
    const id = queue.shift()!;
    for (const edge of flow.edges) {
      if (edge.to === id && !seen.has(edge.from)) {
        seen.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  seen.delete(nodeId);
  return seen;
}

export function computeUpstreamPaths(
  flow: StudioFlow,
  nodeId: string,
  manifests: readonly ExtensionManifest[],
  runSteps: readonly StudioRunStep[] = [],
  connectTools: readonly PinnedConnectToolDescriptor[] = [],
): UpstreamPath[] {
  const ancestors = upstreamIds(flow, nodeId);
  const result: UpstreamPath[] = [];
  const keys = new Set<string>();
  const connectOutputByName = new Map<string, unknown>();
  for (const tool of connectTools) {
    if (tool?.name && tool.outputSchema) connectOutputByName.set(tool.name, tool.outputSchema);
  }

  const add = (
    path: string,
    group: UpstreamPath['group'],
    type?: string,
    description?: string,
    meta?: {
      sourceId?: string;
      sourceLabel?: string;
      fieldLabel?: string;
      sampleValue?: unknown;
      sampleSource?: 'pinned' | 'recorded' | 'schema';
    },
  ) => {
    const dedupeKey = `${group}:${path}`;
    if (!keys.has(dedupeKey)) {
      keys.add(dedupeKey);
      result.push({
        path,
        group,
        ...(type ? { type } : {}),
        ...(description ? { description } : {}),
        ...(meta?.sourceId ? { sourceId: meta.sourceId } : {}),
        ...(meta?.sourceLabel ? { sourceLabel: meta.sourceLabel } : {}),
        ...(meta?.fieldLabel ? { fieldLabel: meta.fieldLabel } : {}),
        ...(meta?.sampleValue !== undefined ? { sampleValue: meta.sampleValue } : {}),
        ...(meta?.sampleSource ? { sampleSource: meta.sampleSource } : {}),
      });
    }
  };

  const schema = (
    value: unknown,
    prefix: string,
    sourceMeta: { sourceId: string; sourceLabel: string; sampleRoot?: unknown; sampleSource?: 'pinned' | 'recorded' | 'schema' },
    relPrefix = '',
    depth = 0,
  ) => {
    if (!value || typeof value !== 'object' || depth > 16) return;
    const obj = value as { properties?: Record<string, unknown> };
    for (const [key, child] of Object.entries(obj.properties ?? {})) {
      if (!safeFieldKey(key) || !child || typeof child !== 'object') continue;
      const part = child as { type?: string; description?: string };
      const rel = relPrefix ? `${relPrefix}.${key}` : key;
      const sampleValue = sourceMeta.sampleRoot !== undefined ? readPath(sourceMeta.sampleRoot, rel) : undefined;
      add(`${prefix}.${key}`, 'typed', part.type, part.description, {
        sourceId: sourceMeta.sourceId,
        sourceLabel: sourceMeta.sourceLabel,
        fieldLabel: rel,
        ...(sampleValue !== undefined ? { sampleValue, sampleSource: sourceMeta.sampleSource ?? 'schema' } : {}),
      });
      schema(child, `${prefix}.${key}`, sourceMeta, rel, depth + 1);
    }
  };

  const json = (
    value: unknown,
    prefix: string,
    sourceMeta: { sourceId: string; sourceLabel: string; sampleSource: 'pinned' | 'recorded' },
    relPrefix = '',
    depth = 0,
  ) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 16) return;
    for (const [key, child] of Object.entries(value)) {
      if (!safeFieldKey(key)) continue;
      const path = `${prefix}.${key}`;
      const rel = relPrefix ? `${relPrefix}.${key}` : key;
      add(path, 'recorded', Array.isArray(child) ? 'array' : child === null ? 'null' : typeof child, undefined, {
        sourceId: sourceMeta.sourceId,
        sourceLabel: sourceMeta.sourceLabel,
        fieldLabel: rel,
        sampleValue: child,
        sampleSource: sourceMeta.sampleSource,
      });
      json(child, path, sourceMeta, rel, depth + 1);
    }
  };

  if (ancestors.has(flow.trigger.id)) {
    const triggerLabel = typeof flow.trigger.title === 'string' && flow.trigger.title.trim()
      ? flow.trigger.title.trim()
      : 'Trigger';
    const hasPinnedTrigger = Object.hasOwn(flow.pinData ?? {}, flow.trigger.id);
    const pinnedTrigger = hasPinnedTrigger ? flow.pinData![flow.trigger.id] : undefined;
    if (flow.trigger.type === 'connections_event') {
      for (const key of ['event_id', 'occurred_at', 'person_id']) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', 'string', undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
      for (const manifest of manifests) {
        for (const trigger of manifest.triggers ?? []) {
          if (trigger.eventName === flow.trigger.eventName) {
            const sampleProps = pinnedTrigger !== undefined ? readPath(pinnedTrigger, 'properties') : trigger.samplePayload;
            schema(
              trigger.propertiesSchema,
              'trigger.properties',
              {
                sourceId: flow.trigger.id,
                sourceLabel: triggerLabel,
                sampleRoot: sampleProps,
                sampleSource: hasPinnedTrigger ? 'pinned' : 'schema',
              },
            );
          }
        }
      }
    } else if (flow.trigger.type === 'webhook') {
      for (const key of ['body', 'headers', 'query']) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', 'object', undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
    } else if (flow.trigger.type === 'form') {
      for (const key of ['submissionId', 'submittedAt']) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', 'string', undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
      if (Array.isArray(flow.trigger.fields)) {
        for (const rawField of flow.trigger.fields) {
          if (!rawField || typeof rawField !== 'object') continue;
          const field = rawField as { name?: unknown; label?: unknown; type?: unknown };
          if (typeof field.name !== 'string' || !safeFieldKey(field.name)) continue;
          const rel = `fields.${field.name}`;
          const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, rel) : undefined;
          add(`trigger.${rel}`, 'typed', typeof field.type === 'string' ? field.type : 'string', typeof field.label === 'string' ? field.label : undefined, {
            sourceId: flow.trigger.id,
            sourceLabel: triggerLabel,
            fieldLabel: rel,
            ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
          });
        }
      }
      if (flow.trigger.inputSchema && typeof flow.trigger.inputSchema === 'object') {
        schema(
          flow.trigger.inputSchema,
          'trigger.fields',
          {
            sourceId: flow.trigger.id,
            sourceLabel: triggerLabel,
            sampleRoot: pinnedTrigger !== undefined ? readPath(pinnedTrigger, 'fields') : undefined,
            sampleSource: hasPinnedTrigger ? 'pinned' : 'schema',
          },
        );
      }
    } else if (flow.trigger.type === 'chat') {
      for (const [key, fieldType] of [
        ['messageId', 'string'],
        ['sessionId', 'string'],
        ['message', 'string'],
        ['metadata', 'object'],
      ] as const) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', fieldType, undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
    } else if (flow.trigger.type === 'poll') {
      const source = flow.trigger.source && typeof flow.trigger.source === 'object' ? (flow.trigger.source as Record<string, unknown>) : null;
      const pollToolName = source?.kind === 'connect_tool' && typeof source.tool === 'string' ? source.tool : undefined;
      const itemsPath = typeof flow.trigger.itemsPath === 'string' ? flow.trigger.itemsPath : undefined;
      if (pollToolName && itemsPath) {
        let outSchema: unknown = connectOutputByName.get(pollToolName);
        if (!outSchema) {
          for (const manifest of manifests) {
            for (const tool of [...(manifest.queries ?? []), ...(manifest.actions ?? [])]) {
              if ((tool.connectToolName ?? tool.toolOrOperation) === pollToolName) {
                outSchema = tool.outputSchema;
                break;
              }
            }
          }
        }
        let cursorSchema: unknown = outSchema;
        if (cursorSchema && itemsPath !== '$') {
          for (const seg of itemsPath.split('.')) {
            if (!cursorSchema || typeof cursorSchema !== 'object') { cursorSchema = undefined; break; }
            const props = (cursorSchema as { properties?: Record<string, unknown> }).properties;
            cursorSchema = props && Object.hasOwn(props, seg) ? props[seg] : undefined;
          }
        }
        const itemSchema = cursorSchema && typeof cursorSchema === 'object'
          ? (cursorSchema as { items?: unknown }).items
          : undefined;
        if (itemSchema && typeof itemSchema === 'object') {
          schema(
            itemSchema,
            'trigger',
            {
              sourceId: flow.trigger.id,
              sourceLabel: triggerLabel,
              sampleRoot: pinnedTrigger,
              sampleSource: hasPinnedTrigger ? 'pinned' : 'schema',
            },
          );
        }
      }
      const dedupePath = typeof flow.trigger.dedupeKeyPath === 'string' ? flow.trigger.dedupeKeyPath : undefined;
      if (dedupePath && dedupePath.split('.').every(safeFieldKey)) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, dedupePath) : undefined;
        add(`trigger.${dedupePath}`, 'typed', 'string', 'Poll item deduplication key', {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: dedupePath,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
    }
    if (hasPinnedTrigger) {
      json(pinnedTrigger, 'trigger', {
        sourceId: flow.trigger.id,
        sourceLabel: triggerLabel,
        sampleSource: 'pinned',
      });
    }
  }

  for (const node of flow.nodes) {
    if (!ancestors.has(node.id) || !safeStepKey(node.id)) continue;
    const prefix = `steps.${node.id}.output`;
    const sourceLabel = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : node.id;
    const pinned = Object.hasOwn(flow.pinData ?? {}, node.id);
    let latestStep: StudioRunStep | undefined;
    for (const step of runSteps) {
      if (step.nodeId !== node.id) continue;
      if (!latestStep || (step.attempt ?? 1) >= (latestStep.attempt ?? 1)) {
        latestStep = step;
      }
    }
    const recorded = pinned
      ? flow.pinData![node.id]
      : latestStep && !latestStep.outputCleared && !latestStep.outputTruncated
        ? latestStep.output
        : undefined;
    const sampleSource: 'pinned' | 'recorded' = pinned ? 'pinned' : 'recorded';

    if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
      let matched = false;
      for (const manifest of manifests) {
        for (const tool of [...(manifest.queries ?? []), ...(manifest.actions ?? [])]) {
          if ((tool.connectToolName ?? tool.toolOrOperation) === node.tool) {
            schema(tool.outputSchema, prefix, {
              sourceId: node.id,
              sourceLabel,
              sampleRoot: recorded,
              sampleSource: recorded !== undefined ? sampleSource : 'schema',
            });
            matched = true;
          }
        }
      }
      if (!matched && typeof node.tool === 'string' && connectOutputByName.has(node.tool)) {
        schema(connectOutputByName.get(node.tool), prefix, {
          sourceId: node.id,
          sourceLabel,
          sampleRoot: recorded,
          sampleSource: recorded !== undefined ? sampleSource : 'schema',
        });
      }
    }
    if (node.type === 'approval') {
      add(`${prefix}.decision`, 'typed', 'string', 'Approval decision (approved, rejected, or expired)', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'decision',
        sampleValue: recorded !== undefined ? readPath(recorded, 'decision') : 'approved',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.actionId`, 'typed', 'string', 'Action Ledger action identifier', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'actionId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'actionId') : 'act_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.receiptId`, 'typed', 'string', 'Action Ledger receipt identifier', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'receiptId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'receiptId') : 'rcpt_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.warrant.actionId`, 'typed', 'string', 'Signed Action Ledger warrant action ID', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'warrant.actionId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'warrant.actionId') : 'act_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.warrant.warrantId`, 'typed', 'string', 'Signed Action Ledger warrant ID', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'warrant.warrantId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'warrant.warrantId') : 'war_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
    }
    if (node.type === 'agent') {
      schema(node.outputSchema, prefix, {
        sourceId: node.id,
        sourceLabel,
        sampleRoot: recorded,
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
    }
    if (recorded !== undefined) {
      json(recorded, prefix, { sourceId: node.id, sourceLabel, sampleSource });
    }
  }

  for (const name of KERNEL_EXPR_FUNCTIONS) {
    add(`${name}()`, 'functions', undefined, undefined, {
      sourceId: '__functions__',
      sourceLabel: 'Functions',
      fieldLabel: `${name}()`,
    });
  }
  return result;
}

export function validateExpressionPreview(
  source: string,
  allowedUpstreamIds: Iterable<string>,
): { ok: boolean; error?: string } {
  try {
    const allowed = new Set(allowedUpstreamIds);
    const parsed = parseKernelExpr(source);
    for (const path of parsed.paths) {
      if (path[0] === 'steps' && (!path[1] || !allowed.has(path[1]))) {
        throw new Error(`Unknown upstream step: ${path[1] ?? ''}`);
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid expression' };
  }
}
