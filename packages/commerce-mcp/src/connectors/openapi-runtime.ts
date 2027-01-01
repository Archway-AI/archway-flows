import {
  computeToolDigest,
  isObject,
  type OpenApiConnectorPack,
  type OpenApiConnectorTool,
} from '@archwayai/flows-extensions';
import { assertUpstreamOk, boundedHttpFetch } from '../http-client.js';
import {
  CommerceMcpError,
  type OpenApiPackAuthConfig,
  type RegisteredTool,
  type ToolCallContext,
} from '../types.js';

const MAX_PERCENT_DECODE_PASSES = 8;
const BLOCKED_UNTRUSTED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
]);

function decodePercentBytesOnce(input: string): string {
  return input.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}

function assertSafePathSegment(paramName: string, value: unknown): string {
  if (value === null || typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol') {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `Path parameter "${paramName}" must be a scalar value`, {
      provider: 'openapi',
    });
  }
  const raw = String(value);
  if (raw.length === 0) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', `Path parameter "${paramName}" must not be empty`, {
      provider: 'openapi',
    });
  }
  let candidate = raw;
  for (let pass = 0; pass <= MAX_PERCENT_DECODE_PASSES; pass += 1) {
    const trimmed = candidate.trim();
    if (
      candidate === '.' ||
      candidate === '..' ||
      trimmed === '.' ||
      trimmed === '..' ||
      candidate.includes('/') ||
      candidate.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(candidate)
    ) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `Path parameter "${paramName}" contains forbidden path traversal or control characters`,
        { provider: 'openapi' },
      );
    }
    const decoded = decodePercentBytesOnce(candidate);
    if (decoded === candidate) break;
    if (pass === MAX_PERCENT_DECODE_PASSES) {
      throw new CommerceMcpError(
        'INVALID_ARGUMENTS',
        `Path parameter "${paramName}" contains excessive percent-encoding`,
        { provider: 'openapi' },
      );
    }
    candidate = decoded;
  }
  return encodeURIComponent(raw);
}

function assertPathWithinBase(baseUrl: string, resolvedUrl: URL): void {
  const base = new URL(baseUrl);
  if (resolvedUrl.origin !== base.origin) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'Resolved OpenAPI URL escaped configured origin', {
      provider: 'openapi',
    });
  }
  const basePathNoSlash = base.pathname.replace(/\/+$/, '');
  if (
    basePathNoSlash.length > 0 &&
    resolvedUrl.pathname !== basePathNoSlash &&
    !resolvedUrl.pathname.startsWith(`${basePathNoSlash}/`)
  ) {
    throw new CommerceMcpError('INVALID_ARGUMENTS', 'Resolved OpenAPI URL escaped configured base path', {
      provider: 'openapi',
    });
  }
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower) {
      delete headers[existing];
    }
  }
  headers[name] = value;
}

function buildOpenApiUrl(
  baseUrl: string,
  tool: OpenApiConnectorTool,
  args: Record<string, unknown>,
): string {
  let renderedPath = tool.http.path;
  const pathSet = new Set(tool.http.pathParams);
  for (const paramName of tool.http.pathParams) {
    if (!Object.hasOwn(args, paramName) || args[paramName] === undefined) {
      throw new CommerceMcpError('INVALID_ARGUMENTS', `Missing required path parameter "${paramName}"`, {
        provider: 'openapi',
      });
    }
    renderedPath = renderedPath.replaceAll(`{${paramName}}`, assertSafePathSegment(paramName, args[paramName]));
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = renderedPath.startsWith('/') ? renderedPath : `/${renderedPath}`;
  for (const segment of normalizedPath.split('/')) {
    if (!segment) continue;
    let candidate = segment;
    for (let pass = 0; pass <= MAX_PERCENT_DECODE_PASSES; pass += 1) {
      if (candidate === '.' || candidate === '..') {
        throw new CommerceMcpError('INVALID_ARGUMENTS', 'OpenAPI request path contains forbidden dot-segment traversal', {
          provider: 'openapi',
        });
      }
      const decoded = decodePercentBytesOnce(candidate);
      if (decoded === candidate) break;
      candidate = decoded;
    }
  }
  const url = new URL(`${normalizedBase}${normalizedPath}`);
  assertPathWithinBase(baseUrl, url);

  for (const queryName of tool.http.queryParams) {
    if (pathSet.has(queryName) || !Object.hasOwn(args, queryName) || args[queryName] === undefined) continue;
    const raw = args[queryName];
    if (Array.isArray(raw)) {
      for (const item of raw) url.searchParams.append(queryName, String(item));
    } else if (isObject(raw)) {
      url.searchParams.set(queryName, JSON.stringify(raw));
    } else {
      url.searchParams.set(queryName, String(raw));
    }
  }
  return url.toString();
}

function buildOpenApiBody(tool: OpenApiConnectorTool, args: Record<string, unknown>): string | undefined {
  if (tool.http.body !== 'json') return undefined;
  if (Object.hasOwn(args, 'body') && args.body !== undefined) {
    return JSON.stringify(args.body);
  }
  const excluded = new Set([
    ...tool.http.pathParams,
    ...tool.http.queryParams,
    ...tool.http.headerParams,
  ]);
  const bodyObj: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!excluded.has(key) && value !== undefined) bodyObj[key] = value;
  }
  return Object.keys(bodyObj).length > 0 ? JSON.stringify(bodyObj) : undefined;
}

export function registerOpenApiPackTools(
  pack: OpenApiConnectorPack,
  auth?: OpenApiPackAuthConfig,
): RegisteredTool[] {
  const registered: RegisteredTool[] = [];
  for (const tool of pack.tools) {
    const baseUrl = tool.http.baseUrl ?? pack.baseUrl;
    const descriptor = {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
      outputSchema: structuredClone(tool.outputSchema),
      annotations: { ...tool.annotations },
    };
    const schemaHash = computeToolDigest(descriptor);

    registered.push({
      descriptor,
      connectorSlug: pack.slug,
      provider: 'openapi',
      schemaHash,
      async execute(args: Record<string, unknown>, ctx: ToolCallContext): Promise<Record<string, unknown>> {
        if (!baseUrl) {
          throw new CommerceMcpError(
            'PROVIDER_UNCONFIGURED',
            `OpenAPI pack "${pack.slug}" tool "${tool.name}" has no baseUrl configured`,
            { provider: 'openapi', status: 503 },
          );
        }
        const url = buildOpenApiUrl(baseUrl, tool, args);
        const authHeaderLower = auth?.headerName.trim().toLowerCase();
        const headers: Record<string, string> = {};
        setHeaderCaseInsensitive(headers, 'accept', tool.http.responseContentType ?? 'application/json');
        for (const headerName of tool.http.headerParams) {
          if (!Object.hasOwn(args, headerName) || args[headerName] === undefined) continue;
          const trimmedName = headerName.trim();
          const lowerName = trimmedName.toLowerCase();
          if (!trimmedName || /[\r\n\x00-\x1f\x7f:]/.test(trimmedName)) {
            throw new CommerceMcpError('INVALID_ARGUMENTS', `Invalid header parameter name "${headerName}"`, {
              provider: 'openapi',
            });
          }
          if (
            BLOCKED_UNTRUSTED_HEADERS.has(lowerName) ||
            (authHeaderLower !== undefined && lowerName === authHeaderLower)
          ) {
            throw new CommerceMcpError(
              'INVALID_ARGUMENTS',
              `Header parameter "${headerName}" cannot override protected or configured authentication headers`,
              { provider: 'openapi' },
            );
          }
          const headerValue = String(args[headerName]);
          if (/[\r\n\x00]/.test(headerValue)) {
            throw new CommerceMcpError('INVALID_ARGUMENTS', `Header parameter "${headerName}" contains forbidden control characters`, {
              provider: 'openapi',
            });
          }
          setHeaderCaseInsensitive(headers, trimmedName, headerValue);
        }
        if (auth) {
          setHeaderCaseInsensitive(headers, auth.headerName.trim(), `${auth.prefix ?? ''}${auth.value}`);
        }
        if (ctx.idempotencyKey && tool.sideEffects === 'non_idempotent') {
          setHeaderCaseInsensitive(headers, 'idempotency-key', ctx.idempotencyKey);
        }
        const body = buildOpenApiBody(tool, args);
        if (body !== undefined) {
          setHeaderCaseInsensitive(headers, 'content-type', tool.http.requestContentType ?? 'application/json');
        }
        const response = await boundedHttpFetch(
          'openapi',
          url,
          { method: tool.http.method, headers, ...(body !== undefined ? { body } : {}) },
          ctx,
        );
        assertUpstreamOk('openapi', response, tool.name);

        const wrap = tool.http.responseWrap;
        if (wrap === 'status') {
          return { ok: true, status: response.status };
        }
        if (wrap === 'data') {
          return { data: response.json !== undefined ? response.json : response.text };
        }
        if (isObject(response.json)) {
          return response.json;
        }
        return { ok: true, status: response.status };
      },
    });
  }
  return registered;
}
