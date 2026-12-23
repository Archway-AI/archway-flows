import type { StudioFlow, StudioNode } from './types';

export type HttpAuthKind = 'none' | 'connect' | 'env';

export interface HttpAuthConfig {
  kind: HttpAuthKind;
  headerName: string;
  prefix: string;
  key: string;
  configuredProfile?: string;
  profileMismatch?: boolean;
}

export function isReadOnlyHttpMethod(method: unknown): boolean {
  return typeof method === 'string' && /^(?:GET|HEAD|OPTIONS)$/i.test(method);
}

export function isDynamicHttpMethod(method: unknown): boolean {
  return isPlainObject(method) && typeof method.$expr === 'string';
}

export function computeLoopDepth(flow: StudioFlow, nodeId: string): number {
  const nodesById = new Map<string, StudioNode>();
  for (const node of flow.nodes) {
    if (typeof node?.id === 'string') nodesById.set(node.id, node);
  }

  const edgeLoopDepth = (targetId: string): number => {
    const incoming = new Map<string, Array<{ from: string; port: string }>>();
    for (const edge of flow.edges ?? []) {
      if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
      const list = incoming.get(edge.to) ?? [];
      list.push({ from: edge.from, port: edge.port });
      incoming.set(edge.to, list);
    }
    const memo = new Map<string, number>();
    const visiting = new Set<string>();
    const dfs = (id: string): number => {
      if (memo.has(id)) return memo.get(id)!;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      let best = 0;
      for (const edge of incoming.get(id) ?? []) {
        const src = nodesById.get(edge.from);
        if (src?.type === 'for_each') {
          if (edge.port === 'item') {
            best = Math.max(best, 1 + dfs(edge.from));
          } else {
            best = Math.max(best, dfs(edge.from));
          }
        } else {
          best = Math.max(best, dfs(edge.from));
        }
      }
      visiting.delete(id);
      memo.set(id, best);
      return best;
    };
    return dfs(targetId);
  };

  let inlineDepth = 0;
  let enclosingTopId: string | null = null;
  const searchInline = (nodes: readonly unknown[], depth: number, topId: string): boolean => {
    if (depth > 12) return false;
    for (const raw of nodes) {
      if (!isPlainObject(raw)) continue;
      if (raw.id === nodeId && depth > 0) {
        inlineDepth = depth;
        enclosingTopId = topId;
        return true;
      }
      if (raw.type === 'for_each') {
        const children = Array.isArray(raw.body)
          ? raw.body
          : isPlainObject(raw.body) && Array.isArray(raw.body.nodes)
            ? raw.body.nodes
            : [];
        if (searchInline(children, depth + 1, topId)) return true;
      }
    }
    return false;
  };
  for (const node of flow.nodes) {
    if (node?.type === 'for_each' && typeof node.id === 'string') {
      const children = Array.isArray(node.body)
        ? node.body
        : isPlainObject(node.body) && Array.isArray(node.body.nodes)
          ? node.body.nodes
          : [];
      if (searchInline(children, 1, node.id)) break;
    }
  }
  if (enclosingTopId !== null) {
    return inlineDepth + edgeLoopDepth(enclosingTopId);
  }
  return edgeLoopDepth(nodeId);
}

export function defaultHttpIdempotencyKeyForNode(
  flow: StudioFlow,
  nodeId: string,
): { $expr: string } | undefined {
  const depth = computeLoopDepth(flow, nodeId);
  if (depth >= 2) return undefined;
  const prefix = `${flow.slug}:${nodeId}:`;
  const triggerExpr = (() => {
    switch (flow.trigger?.type) {
      case 'connections_event':
        return 'trigger.event_id';
      case 'schedule':
        return 'trigger.executionId';
      case 'form':
        return 'coalesce(trigger.submissionId, trigger.executionId)';
      case 'chat':
        return 'coalesce(trigger.messageId, trigger.executionId)';
      default:
        return undefined;
    }
  })();
  if (!triggerExpr) return undefined;
  return depth === 1
    ? { $expr: `concat('${prefix}', ${triggerExpr}, ':', loop.index)` }
    : { $expr: `concat('${prefix}', ${triggerExpr})` };
}

export function isAutoDefaultHttpIdempotencyKey(
  flow: StudioFlow,
  nodeId: string,
  val: unknown,
): boolean {
  if (!isPlainObject(val) || typeof val.$expr !== 'string') return false;
  const prefix = `${flow.slug}:${nodeId}:`;
  return [
    'trigger.event_id',
    'trigger.submissionId',
    'trigger.messageId',
    'trigger.executionId',
    `concat('${prefix}', trigger.event_id)`,
    `concat('${prefix}', trigger.executionId)`,
    `concat('${prefix}', trigger.submissionId)`,
    `concat('${prefix}', trigger.messageId)`,
    `concat('${prefix}', coalesce(trigger.submissionId, trigger.executionId))`,
    `concat('${prefix}', coalesce(trigger.messageId, trigger.executionId))`,
    `concat('${prefix}', trigger.event_id, ':', loop.index)`,
    `concat('${prefix}', trigger.executionId, ':', loop.index)`,
    `concat('${prefix}', trigger.submissionId, ':', loop.index)`,
    `concat('${prefix}', trigger.messageId, ':', loop.index)`,
    `concat('${prefix}', coalesce(trigger.submissionId, trigger.executionId), ':', loop.index)`,
    `concat('${prefix}', coalesce(trigger.messageId, trigger.executionId), ':', loop.index)`,
  ].includes(val.$expr);
}

export const HTTP_AUTH_PREFIXES = [
  'Bearer ',
  'ApiKey ',
  'Token ',
  'Basic ',
  'Bot ',
  'SSWS ',
  '',
] as const;

export const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;

export type HttpPaginationModeValue = 'none' | 'link_header' | 'json_cursor' | 'offset';

export interface HttpPaginationFormState {
  mode: HttpPaginationModeValue;
  maxPages?: number;
  cursorPath?: string;
  queryParam?: string;
  offsetParam?: string;
  limitParam?: string;
  limit?: number;
  startOffset?: number;
  itemsPath?: string;
  hasMorePath?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function extractHttpAuthConfig(
  node: StudioNode,
  defaultProfileSlug: unknown = 'primary',
): HttpAuthConfig {
  const headers = isPlainObject(node.headers) ? node.headers : {};
  const expectedProfile = typeof defaultProfileSlug === 'string' ? defaultProfileSlug.trim().toLowerCase() : '';
  for (const [headerName, value] of Object.entries(headers)) {
    if (!isPlainObject(value) || typeof value.$secretRef !== 'string') continue;
    const ref = value.$secretRef;
    const prefix = typeof value.prefix === 'string' ? value.prefix : '';
    if (ref.startsWith('connect:')) {
      const rest = ref.slice('connect:'.length);
      const slash = rest.indexOf('/');
      const configuredProfile = slash > 0 ? rest.slice(0, slash) : '';
      const key = slash >= 0 ? rest.slice(slash + 1) : '';
      const profileMismatch = Boolean(expectedProfile && configuredProfile && configuredProfile !== expectedProfile);
      return {
        kind: 'connect',
        headerName,
        prefix,
        key,
        ...(configuredProfile ? { configuredProfile } : {}),
        ...(profileMismatch ? { profileMismatch: true } : {}),
      };
    }
    if (ref.startsWith('env:')) {
      return { kind: 'env', headerName, prefix, key: ref.slice('env:'.length) };
    }
  }
  return {
    kind: 'none',
    headerName: 'Authorization',
    prefix: 'Bearer ',
    key: '',
  };
}

export function applyHttpAuthConfig(
  node: StudioNode,
  nextAuth: HttpAuthConfig,
  connectProfileSlug?: string,
  previousHeaderName?: string,
): StudioNode {
  const rawHeaders = isPlainObject(node.headers) ? node.headers : {};
  const currentAuth = extractHttpAuthConfig(node, connectProfileSlug);
  const targetToRemove =
    previousHeaderName ?? (currentAuth.kind !== 'none' ? currentAuth.headerName : undefined);
  const headerName = nextAuth.headerName.trim() || 'Authorization';
  const targetLower = targetToRemove?.toLowerCase();
  const headerLower = headerName.toLowerCase();
  if (nextAuth.kind !== 'none') {
    for (const existingKey of Object.keys(rawHeaders)) {
      if (existingKey.toLowerCase() === headerLower && existingKey.toLowerCase() !== targetLower) {
        return node;
      }
    }
  }
  const nextHeaders: Record<string, unknown> = {};
  let inserted = false;

  const buildSpec = (): Record<string, string> => {
    const trimmedKey = nextAuth.key.trim();
    const profile = (typeof connectProfileSlug === 'string' && connectProfileSlug.trim() ? connectProfileSlug.trim() : 'primary').toLowerCase();
    const secretRef =
      nextAuth.kind === 'connect'
        ? `connect:${profile}/${trimmedKey || 'api_key'}`
        : `env:${trimmedKey || 'API_KEY'}`;
    const spec: Record<string, string> = { $secretRef: secretRef };
    if (nextAuth.prefix) spec.prefix = nextAuth.prefix;
    return spec;
  };

  for (const [key, value] of Object.entries(rawHeaders)) {
    if (
      targetToRemove &&
      key.toLowerCase() === targetLower &&
      isPlainObject(value) &&
      typeof value.$secretRef === 'string'
    ) {
      if (nextAuth.kind !== 'none' && !inserted) {
        nextHeaders[headerName] = buildSpec();
        inserted = true;
      }
      continue;
    }
    if (nextAuth.kind !== 'none' && key.toLowerCase() === headerLower) {
      if (!inserted) {
        nextHeaders[headerName] = buildSpec();
        inserted = true;
      }
      continue;
    }
    nextHeaders[key] = value;
  }

  if (nextAuth.kind !== 'none' && !inserted) {
    nextHeaders[headerName] = buildSpec();
  }

  const nextNode: StudioNode = { ...node };
  if (Object.keys(nextHeaders).length > 0) nextNode.headers = nextHeaders;
  else delete nextNode.headers;
  return nextNode;
}

export function extractHttpPaginationConfig(node: StudioNode): HttpPaginationFormState {
  if (node.paginate === true) {
    return { mode: 'link_header' };
  }
  if (!isPlainObject(node.pagination)) {
    return { mode: 'none' };
  }
  const p = node.pagination;
  const mode: HttpPaginationModeValue =
    p.mode === 'link_header' || p.mode === 'json_cursor' || p.mode === 'offset'
      ? p.mode
      : 'none';
  return {
    mode,
    ...(typeof p.maxPages === 'number' ? { maxPages: p.maxPages } : {}),
    ...(typeof p.cursorPath === 'string' ? { cursorPath: p.cursorPath } : {}),
    ...(typeof p.queryParam === 'string' ? { queryParam: p.queryParam } : {}),
    ...(typeof p.offsetParam === 'string' ? { offsetParam: p.offsetParam } : {}),
    ...(typeof p.limitParam === 'string' ? { limitParam: p.limitParam } : {}),
    ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
    ...(typeof p.startOffset === 'number' ? { startOffset: p.startOffset } : {}),
    ...(typeof p.itemsPath === 'string' ? { itemsPath: p.itemsPath } : {}),
    ...(typeof p.hasMorePath === 'string' ? { hasMorePath: p.hasMorePath } : {}),
  };
}

export function applyHttpPaginationConfig(
  node: StudioNode,
  state: HttpPaginationFormState,
): StudioNode {
  const nextNode: StudioNode = { ...node };
  delete nextNode.paginate;
  if (state.mode === 'none') {
    delete nextNode.pagination;
    return nextNode;
  }
  const pagination: Record<string, unknown> = { mode: state.mode };
  if (typeof state.maxPages === 'number' && Number.isInteger(state.maxPages) && state.maxPages >= 1) {
    pagination.maxPages = Math.min(10, state.maxPages);
  }
  if (state.mode === 'json_cursor') {
    pagination.cursorPath = state.cursorPath?.trim() || 'next_cursor';
    pagination.queryParam = state.queryParam?.trim() || 'cursor';
  } else if (state.mode === 'offset') {
    pagination.offsetParam = state.offsetParam?.trim() || 'offset';
    if (state.limitParam?.trim()) pagination.limitParam = state.limitParam.trim();
    pagination.limit =
      typeof state.limit === 'number' && Number.isInteger(state.limit) && state.limit >= 1
        ? Math.min(10_000, state.limit)
        : 50;
    if (typeof state.startOffset === 'number' && Number.isSafeInteger(state.startOffset) && state.startOffset >= 0) {
      pagination.startOffset = state.startOffset;
    }
    const itemsPath = state.itemsPath?.trim();
    const hasMorePath = state.hasMorePath?.trim();
    pagination.itemsPath = itemsPath || 'items';
    if (hasMorePath) pagination.hasMorePath = hasMorePath;
  }
  nextNode.pagination = pagination;
  return nextNode;
}
