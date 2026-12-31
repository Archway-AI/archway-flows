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

function encodeSegment(value: unknown): string {
  return encodeURIComponent(String(value));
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
    renderedPath = renderedPath.replaceAll(`{${paramName}}`, encodeSegment(args[paramName]));
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const normalizedPath = renderedPath.startsWith('/') ? renderedPath : `/${renderedPath}`;
  const url = new URL(`${normalizedBase}${normalizedPath}`);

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
            'PROVIDER_NOT_CONFIGURED',
            `OpenAPI pack "${pack.slug}" tool "${tool.name}" has no baseUrl configured`,
            { provider: 'openapi' },
          );
        }
        const url = buildOpenApiUrl(baseUrl, tool, args);
        const headers: Record<string, string> = {
          accept: tool.http.responseContentType ?? 'application/json',
        };
        for (const headerName of tool.http.headerParams) {
          if (Object.hasOwn(args, headerName) && args[headerName] !== undefined) {
            headers[headerName] = String(args[headerName]);
          }
        }
        if (auth) {
          headers[auth.headerName] = `${auth.prefix ?? ''}${auth.value}`;
        }
        if (ctx.idempotencyKey && tool.sideEffects === 'non_idempotent') {
          headers['idempotency-key'] = ctx.idempotencyKey;
        }
        const body = buildOpenApiBody(tool, args);
        if (body !== undefined) {
          headers['content-type'] = tool.http.requestContentType ?? 'application/json';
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
