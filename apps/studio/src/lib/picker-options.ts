import type { ExtensionManifest, ExtensionPicker, PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import type { StudioFlow } from './types';

export interface LoadOptionChoice {
  readonly label: string;
  readonly value: string;
}

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_PICKER_OPTIONS = 200;

function readPathValues(root: unknown, rawPath: string): unknown[] {
  const cleaned = rawPath.trim().replace(/^\$\.?/, '');
  if (!cleaned) return root === undefined ? [] : [root];
  const segments = cleaned.split('.').filter(Boolean);
  let current: unknown[] = [root];
  for (const segment of segments) {
    const expandArray = segment.endsWith('[]');
    const key = expandArray ? segment.slice(0, -2) : segment;
    if (key && FORBIDDEN_SEGMENTS.has(key)) return [];
    const next: unknown[] = [];
    for (const item of current) {
      if (Array.isArray(item)) {
        for (const entry of item) {
          if (!key) {
            next.push(entry);
          } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry) && Object.hasOwn(entry, key)) {
            const val = (entry as Record<string, unknown>)[key];
            if (expandArray && Array.isArray(val)) next.push(...val);
            else next.push(val);
          }
        }
      } else if (item !== null && typeof item === 'object') {
        if (!key) {
          next.push(item);
        } else if (Object.hasOwn(item, key)) {
          const val = (item as Record<string, unknown>)[key];
          if (expandArray && Array.isArray(val)) next.push(...val);
          else next.push(val);
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current.flatMap(entry => (Array.isArray(entry) ? entry : [entry]));
}

function findCollectionRoot(output: unknown, labelPath: string, valuePath: string): {
  readonly items: unknown[];
  readonly labelLeaf: string;
  readonly valueLeaf: string;
} | null {
  const cleanLabel = labelPath.trim().replace(/^\$\.?/, '');
  const cleanValue = valuePath.trim().replace(/^\$\.?/, '');
  const labelParts = cleanLabel.split('.').filter(Boolean);
  const valueParts = cleanValue.split('.').filter(Boolean);

  if (Array.isArray(output)) {
    return { items: output, labelLeaf: cleanLabel, valueLeaf: cleanValue };
  }
  if (output === null || typeof output !== 'object') return null;

  let sharedPrefix = 0;
  while (
    sharedPrefix < labelParts.length - 1 &&
    sharedPrefix < valueParts.length - 1 &&
    labelParts[sharedPrefix] === valueParts[sharedPrefix]
  ) {
    sharedPrefix += 1;
  }
  if (sharedPrefix > 0) {
    const prefix = labelParts.slice(0, sharedPrefix).join('.');
    const items = readPathValues(output, prefix);
    if (items.length > 0) {
      return {
        items,
        labelLeaf: labelParts.slice(sharedPrefix).join('.'),
        valueLeaf: valueParts.slice(sharedPrefix).join('.'),
      };
    }
  }

  for (const candidateKey of ['items', 'data', 'results', 'nodes', 'locations', 'pipelines', 'plans', 'sellingPlans', 'records']) {
    if (Object.hasOwn(output, candidateKey)) {
      const value = (output as Record<string, unknown>)[candidateKey];
      if (Array.isArray(value)) {
        return { items: value, labelLeaf: cleanLabel, valueLeaf: cleanValue };
      }
    }
  }
  return null;
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

export function extractPickerOptions(output: unknown, labelPath: string, valuePath: string): LoadOptionChoice[] {
  if (output === null || output === undefined) return [];
  if (typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    if (record.dryRun === true && record.simulated === true) return [];
  }

  const out: LoadOptionChoice[] = [];
  const seen = new Set<string>();
  const add = (label: unknown, value: unknown) => {
    if (out.length >= MAX_PICKER_OPTIONS) return;
    const valText = scalarText(value);
    if (!valText || seen.has(valText)) return;
    seen.add(valText);
    out.push({ label: scalarText(label) ?? valText, value: valText });
  };

  const collection = findCollectionRoot(output, labelPath, valuePath);
  if (collection) {
    for (const item of collection.items) {
      const labels = readPathValues(item, collection.labelLeaf);
      const values = readPathValues(item, collection.valueLeaf);
      if (values.length > 0) {
        add(labels[0], values[0]);
      }
    }
    if (out.length > 0) return out;
  }

  const labels = readPathValues(output, labelPath);
  const values = readPathValues(output, valuePath);
  for (let index = 0; index < values.length && out.length < MAX_PICKER_OPTIONS; index += 1) {
    add(labels[index], values[index]);
  }
  return out;
}

export function buildPickerQueryFlow(
  flow: StudioFlow,
  picker: ExtensionPicker,
  manifests: readonly ExtensionManifest[],
  connectTools: readonly PinnedConnectToolDescriptor[],
): { readonly definition: StudioFlow; readonly nodeId: string; readonly toolName: string } | null {
  for (const manifest of manifests) {
    const query = manifest.queries?.find(entry => entry.id === picker.queryId);
    if (!query) continue;
    const toolName = query.connectToolName ?? query.toolOrOperation;
    if (!toolName) continue;
    const descriptor = connectTools.find(tool => tool.name === toolName);
    const schemaHash = descriptor?.schemaHash;
    if (!schemaHash) continue;
    const nodeId = 'picker_query';
    return {
      nodeId,
      toolName,
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: flow.slug,
        title: flow.title,
        tenant: {
          connectProfileSlug:
            typeof flow.tenant?.connectProfileSlug === 'string' && flow.tenant.connectProfileSlug.trim()
              ? flow.tenant.connectProfileSlug.trim()
              : 'default',
        },
        trigger: { id: 'picker_start', type: 'manual' },
        nodes: [
          {
            id: nodeId,
            type: 'query',
            tool: toolName,
            schemaHash,
            sideEffects: 'none',
            args: {},
          },
        ],
        edges: [{ from: 'picker_start', port: 'out', to: nodeId }],
      },
    };
  }
  return null;
}
