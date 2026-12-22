export interface InferredJsonSchema {
  type?: string | string[];
  properties?: Record<string, InferredJsonSchema>;
  required?: string[];
  items?: InferredJsonSchema;
  additionalProperties?: boolean;
}

export interface ObservedSchemaEntry {
  readonly schema: InferredJsonSchema;
  readonly sampleCount: number;
  readonly sources: readonly ('pinned' | 'recorded')[];
}

export interface InferSchemaOptions {
  readonly maxDepth?: number;
  readonly maxProperties?: number;
  readonly maxArraySampleItems?: number;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_PROPERTIES = 200;
const DEFAULT_MAX_ARRAY_ITEMS = 25;

interface Budget {
  seenPaths: Set<string>;
  maxProperties: number;
}

function childPath(prefix: string, key: string): string {
  const encoded = encodeURIComponent(key);
  return prefix ? `${prefix}/${encoded}` : encoded;
}

function claimPath(budget: Budget, path: string): boolean {
  if (budget.seenPaths.has(path)) return true;
  if (budget.seenPaths.size >= budget.maxProperties) return false;
  budget.seenPaths.add(path);
  return true;
}

function registerExistingPaths(schema: InferredJsonSchema, pathPrefix: string, seen: Set<string>): void {
  if (schema.properties) {
    for (const [key, child] of Object.entries(schema.properties)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const nextPath = childPath(pathPrefix, key);
      seen.add(nextPath);
      registerExistingPaths(child, nextPath, seen);
    }
  }
  if (schema.items) {
    registerExistingPaths(schema.items, `${pathPrefix}[]`, seen);
  }
}

function cloneWithBudget(
  schema: InferredJsonSchema,
  budget: Budget,
  pathPrefix: string,
): InferredJsonSchema {
  const out: InferredJsonSchema = {};
  if (schema.type !== undefined) out.type = Array.isArray(schema.type) ? [...schema.type] : schema.type;
  if (schema.properties) {
    const props: Record<string, InferredJsonSchema> = {};
    const keys = Object.keys(schema.properties)
      .filter(key => !FORBIDDEN_KEYS.has(key))
      .sort();
    for (const key of keys) {
      const propPath = childPath(pathPrefix, key);
      if (!claimPath(budget, propPath)) continue;
      Object.defineProperty(props, key, {
        value: cloneWithBudget(schema.properties[key]!, budget, propPath),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    out.properties = props;
    if (schema.required?.length) {
      const req = schema.required.filter(key => Object.hasOwn(props, key)).sort();
      if (req.length > 0) out.required = req;
    }
  }
  if (schema.items) {
    out.items = cloneWithBudget(schema.items, budget, `${pathPrefix}[]`);
  }
  return out;
}

function normalizeTypes(type: string | string[] | undefined): string[] {
  if (!type) return [];
  return Array.isArray(type) ? type : [type];
}

function mergeTypes(a: string | string[] | undefined, b: string | string[] | undefined): string | string[] | undefined {
  const set = new Set<string>([...normalizeTypes(a), ...normalizeTypes(b)]);
  if (set.has('integer') && set.has('number')) {
    set.delete('integer');
  }
  const sorted = [...set].sort();
  if (sorted.length === 0) return undefined;
  return sorted.length === 1 ? sorted[0] : sorted;
}

function inferSingle(
  value: unknown,
  depth: number,
  maxDepth: number,
  maxArrayItems: number,
  budget: Budget,
  pathPrefix: string,
): InferredJsonSchema {
  if (value === null) return { type: 'null' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'number') {
    return Number.isFinite(value) && Number.isInteger(value) ? { type: 'integer' } : { type: 'number' };
  }
  if (typeof value === 'string') return { type: 'string' };
  if (Array.isArray(value)) {
    if (depth >= maxDepth || value.length === 0) {
      return { type: 'array' };
    }
    const limit = Math.min(value.length, maxArrayItems);
    const itemPrefix = `${pathPrefix}[]`;
    let itemSchema: InferredJsonSchema | undefined;
    for (let i = 0; i < limit; i++) {
      const next = inferSingle(value[i], depth + 1, maxDepth, maxArrayItems, budget, itemPrefix);
      itemSchema = itemSchema ? mergeInferredSchemasWithBudget(itemSchema, next, budget, itemPrefix) : next;
    }
    return itemSchema ? { type: 'array', items: itemSchema } : { type: 'array' };
  }
  if (typeof value === 'object') {
    if (depth >= maxDepth) {
      return { type: 'object' };
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key.length > 0 && key.length <= 128 && !FORBIDDEN_KEYS.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const props = Object.create(null) as Record<string, InferredJsonSchema>;
    const required: string[] = [];
    for (const [key, child] of entries) {
      if (child === undefined) continue;
      const propPath = childPath(pathPrefix, key);
      if (!claimPath(budget, propPath)) continue;
      props[key] = inferSingle(child, depth + 1, maxDepth, maxArrayItems, budget, propPath);
      required.push(key);
    }
    const ordered: Record<string, InferredJsonSchema> = {};
    for (const key of Object.keys(props)) {
      Object.defineProperty(ordered, key, {
        value: props[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return {
      type: 'object',
      properties: ordered,
      ...(required.length ? { required } : {}),
    };
  }
  return {};
}

function mergeInferredSchemasWithBudget(
  left: InferredJsonSchema,
  right: InferredJsonSchema,
  budget: Budget,
  pathPrefix: string,
): InferredJsonSchema {
  const mergedType = mergeTypes(left.type, right.type);
  const result: InferredJsonSchema = {};
  if (mergedType !== undefined) result.type = mergedType;

  if (left.properties || right.properties) {
    const leftProps = left.properties ?? {};
    const rightProps = right.properties ?? {};
    const keys = [...new Set([...Object.keys(leftProps), ...Object.keys(rightProps)])]
      .filter(key => !FORBIDDEN_KEYS.has(key))
      .sort();
    const mergedProps: Record<string, InferredJsonSchema> = {};
    for (const key of keys) {
      const hasL = Object.hasOwn(leftProps, key);
      const hasR = Object.hasOwn(rightProps, key);
      const propPath = childPath(pathPrefix, key);
      let nextProp: InferredJsonSchema;
      if (hasL && hasR) {
        budget.seenPaths.add(propPath);
        nextProp = mergeInferredSchemasWithBudget(leftProps[key]!, rightProps[key]!, budget, propPath);
      } else if (hasL) {
        budget.seenPaths.add(propPath);
        nextProp = leftProps[key]!;
      } else {
        if (!claimPath(budget, propPath)) continue;
        nextProp = cloneWithBudget(rightProps[key]!, budget, propPath);
      }
      Object.defineProperty(mergedProps, key, {
        value: nextProp,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    result.properties = mergedProps;
    const leftReq = new Set(left.required ?? []);
    const rightReq = new Set(right.required ?? []);
    const commonReq = [...leftReq]
      .filter(key => rightReq.has(key) && Object.hasOwn(mergedProps, key))
      .sort();
    if (commonReq.length > 0) {
      result.required = commonReq;
    }
  }

  if (left.items && right.items) {
    result.items = mergeInferredSchemasWithBudget(left.items, right.items, budget, `${pathPrefix}[]`);
  } else if (left.items) {
    result.items = left.items;
  } else if (right.items) {
    result.items = cloneWithBudget(right.items, budget, `${pathPrefix}[]`);
  }

  return result;
}

export function mergeInferredSchemas(
  left: InferredJsonSchema,
  right: InferredJsonSchema,
  maxProperties = DEFAULT_MAX_PROPERTIES,
): InferredJsonSchema {
  const seenPaths = new Set<string>();
  registerExistingPaths(left, '', seenPaths);
  const effectiveMax = Math.max(seenPaths.size, Math.min(Math.max(1, maxProperties), 500));
  return mergeInferredSchemasWithBudget(left, right, { seenPaths, maxProperties: effectiveMax }, '');
}

export function inferJsonSchemaFromSamples(
  samples: readonly unknown[],
  options: InferSchemaOptions = {},
): InferredJsonSchema | null {
  const maxDepth = Math.min(Math.max(1, options.maxDepth ?? DEFAULT_MAX_DEPTH), 12);
  const maxProperties = Math.min(Math.max(1, options.maxProperties ?? DEFAULT_MAX_PROPERTIES), 500);
  const maxArrayItems = Math.min(Math.max(1, options.maxArraySampleItems ?? DEFAULT_MAX_ARRAY_ITEMS), 100);
  const budget: Budget = { seenPaths: new Set<string>(), maxProperties };
  let merged: InferredJsonSchema | null = null;
  for (const sample of samples) {
    if (sample === undefined) continue;
    const inferred = inferSingle(sample, 0, maxDepth, maxArrayItems, budget, '');
    merged = merged ? mergeInferredSchemasWithBudget(merged, inferred, budget, '') : inferred;
  }
  return merged;
}
