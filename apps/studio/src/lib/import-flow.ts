import {
  importN8nWorkflow,
  importShopifyFlow,
  scanRawSecrets,
} from '@archwayai/flows-config';
import {
  generateConnectPackFromOpenApi,
  type OpenApiAuthKind,
  type OpenApiConnectorPack,
  type OpenApiGenerationReport,
} from '@archwayai/flows-extensions/openapi-pack';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import { validateStudioUiMetadata } from './graph';
import { isSlugConflictError } from './overview';
import { hasForbiddenKeys } from './trigger-tester';
import type { StudioDataSource, StudioFlow } from './types';

ensureBrowserBuffer();

export const MAX_IMPORT_FILE_BYTES = 1_048_576;

export type StudioImportTab = 'n8n' | 'shopify' | 'openapi';

export interface StudioImportIssue {
  readonly code: string;
  readonly message: string;
}

export interface OpenApiToolPreviewItem {
  readonly name: string;
  readonly title: string;
  readonly method: string;
  readonly path: string;
  readonly access: 'read' | 'write';
  readonly schemaHash: string;
}

export interface StudioFlowImportSuccessOrBlocked {
  readonly kind: 'flow';
  readonly source: 'n8n' | 'shopify';
  readonly ok: boolean;
  readonly sourceName: string;
  readonly definition: StudioFlow | null;
  readonly nodeCount: number;
  readonly mappedNodes: number;
  readonly fallbackNodes: number;
  readonly translatedExpressions: number;
  readonly strippedCredentials: number;
  readonly errors: readonly StudioImportIssue[];
  readonly warnings: readonly StudioImportIssue[];
}

export interface StudioOpenApiImportPreview {
  readonly kind: 'openapi';
  readonly ok: boolean;
  readonly title: string;
  readonly specVersion: string;
  readonly packDigest?: string;
  readonly authKind?: OpenApiAuthKind;
  readonly baseUrl?: string;
  readonly totalOperations: number;
  readonly generatedTools: number;
  readonly readToolCount: number;
  readonly writeToolCount: number;
  readonly skippedCount: number;
  readonly tools: readonly OpenApiToolPreviewItem[];
  readonly pack: OpenApiConnectorPack | null;
  readonly report: OpenApiGenerationReport | null;
  readonly errors: readonly StudioImportIssue[];
  readonly warnings: readonly StudioImportIssue[];
}

export type StudioImportPreview =
  | StudioFlowImportSuccessOrBlocked
  | StudioOpenApiImportPreview;

export interface PreviewStudioImportInput {
  readonly tab: StudioImportTab;
  readonly rawText: string;
  readonly rawBytes?: Uint8Array | ArrayBuffer;
  readonly slug?: string;
  readonly prefix?: string;
  readonly authKind?: OpenApiAuthKind;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function blockedFlowPreview(
  source: 'n8n' | 'shopify',
  code: string,
  message: string,
): StudioFlowImportSuccessOrBlocked {
  return {
    kind: 'flow',
    source,
    ok: false,
    sourceName: '',
    definition: null,
    nodeCount: 0,
    mappedNodes: 0,
    fallbackNodes: 0,
    translatedExpressions: 0,
    strippedCredentials: 0,
    errors: [{ code, message }],
    warnings: [],
  };
}

function blockedOpenApiPreview(code: string, message: string): StudioOpenApiImportPreview {
  return {
    kind: 'openapi',
    ok: false,
    title: '',
    specVersion: '',
    totalOperations: 0,
    generatedTools: 0,
    readToolCount: 0,
    writeToolCount: 0,
    skippedCount: 0,
    tools: [],
    pack: null,
    report: null,
    errors: [{ code, message }],
    warnings: [],
  };
}

function finalizeFlowImport(
  source: 'n8n' | 'shopify',
  result: {
    readonly ok: boolean;
    readonly definition: Record<string, unknown>;
    readonly report: {
      readonly sourceName: string;
      readonly mappedNodes: number;
      readonly fallbackNodes: number;
      readonly translatedExpressions: number;
      readonly strippedCredentials: number;
      readonly warnings: readonly { readonly code: string; readonly message: string }[];
      readonly validation: {
        readonly ok: boolean;
        readonly findings: readonly { readonly severity: string; readonly rule: string; readonly message: string }[];
      };
    };
  },
): StudioFlowImportSuccessOrBlocked {
  const errors: StudioImportIssue[] = [];
  const warnings: StudioImportIssue[] = result.report.warnings.map(warning => ({
    code: warning.code,
    message: warning.message,
  }));

  for (const finding of result.report.validation.findings) {
    if (finding.severity === 'error') {
      errors.push({ code: finding.rule, message: finding.message });
    } else if (finding.severity === 'warning') {
      warnings.push({ code: finding.rule, message: finding.message });
    }
  }

  const secretFindings = scanRawSecrets(result.definition);
  if (secretFindings.length > 0) {
    for (const finding of secretFindings.slice(0, 5)) {
      errors.push({
        code: 'RAW_SECRET_FORBIDDEN',
        message: `${finding.message} (${finding.path})`,
      });
    }
  }

  if (hasForbiddenKeys(result.definition)) {
    errors.push({
      code: 'FORBIDDEN_PROPERTY_KEY',
      message: 'Imported flow definition contains a forbidden property key.',
    });
  }

  const uiError = validateStudioUiMetadata(result.definition.ui);
  if (uiError) {
    errors.push({ code: 'INVALID_STUDIO_UI', message: uiError });
  }

  const ok = result.ok && result.report.validation.ok && errors.length === 0;
  if (!ok && errors.length === 0) {
    errors.push({
      code: 'IMPORT_VALIDATION_BLOCKED',
      message: 'Imported definition failed validation and cannot be created.',
    });
  }
  const nodes = Array.isArray(result.definition.nodes) ? result.definition.nodes : [];

  return {
    kind: 'flow',
    source,
    ok,
    sourceName: result.report.sourceName,
    definition: ok ? (structuredClone(result.definition) as unknown as StudioFlow) : null,
    nodeCount: nodes.length,
    mappedNodes: result.report.mappedNodes,
    fallbackNodes: result.report.fallbackNodes,
    translatedExpressions: result.report.translatedExpressions,
    strippedCredentials: result.report.strippedCredentials,
    errors,
    warnings,
  };
}

export function previewStudioImport(input: PreviewStudioImportInput): StudioImportPreview {
  const rawText = input.rawText;
  const rawBytes = input.rawBytes === undefined
    ? undefined
    : input.rawBytes instanceof Uint8Array
      ? input.rawBytes
      : new Uint8Array(input.rawBytes);
  const sourceByteLength = rawBytes !== undefined && input.tab === 'shopify' ? rawBytes.byteLength : utf8ByteLength(rawText);
  if (sourceByteLength > MAX_IMPORT_FILE_BYTES) {
    const message = 'Import input exceeds the 1 MiB size limit.';
    return input.tab === 'openapi'
      ? blockedOpenApiPreview('IMPORT_FILE_TOO_LARGE', message)
      : blockedFlowPreview(input.tab, 'IMPORT_FILE_TOO_LARGE', message);
  }

  if (!rawText.trim() && !(rawBytes !== undefined && rawBytes.byteLength > 0 && input.tab === 'shopify')) {
    const message = 'Paste or choose a file to preview the import.';
    return input.tab === 'openapi'
      ? blockedOpenApiPreview('EMPTY_INPUT', message)
      : blockedFlowPreview(input.tab, 'EMPTY_INPUT', message);
  }

  const slug = input.slug?.trim();
  if (slug && !SLUG_RE.test(slug)) {
    const message = 'Slug must match ^[a-z][a-z0-9-]{1,62}$.';
    return input.tab === 'openapi'
      ? blockedOpenApiPreview('INVALID_SLUG', message)
      : blockedFlowPreview(input.tab, 'INVALID_SLUG', message);
  }

  if (input.tab === 'n8n') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (reason) {
      return blockedFlowPreview(
        'n8n',
        'INVALID_JSON',
        reason instanceof Error ? reason.message : 'Invalid n8n JSON document.',
      );
    }
    if (hasForbiddenKeys(parsed)) {
      return blockedFlowPreview(
        'n8n',
        'FORBIDDEN_PROPERTY_KEY',
        'Import document contains a forbidden property key.',
      );
    }
    try {
      const result = importN8nWorkflow(parsed, { ...(slug ? { slug } : {}) });
      return finalizeFlowImport('n8n', result);
    } catch (reason) {
      return blockedFlowPreview(
        'n8n',
        'N8N_IMPORT_FAILED',
        reason instanceof Error ? reason.message : 'Unable to parse n8n workflow.',
      );
    }
  }

  if (input.tab === 'shopify') {
    try {
      const result = importShopifyFlow(rawBytes ?? rawText, { ...(slug ? { slug } : {}) });
      return finalizeFlowImport('shopify', result);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Unable to parse Shopify Flow export.';
      if (/forbidden key/i.test(message)) {
        return blockedFlowPreview('shopify', 'FORBIDDEN_PROPERTY_KEY', 'Import document contains a forbidden property key.');
      }
      return blockedFlowPreview('shopify', /not valid JSON/i.test(message) ? 'INVALID_JSON' : 'SHOPIFY_IMPORT_FAILED', message);
    }
  }

  try {
    const prefix = input.prefix?.trim();
    const generated = generateConnectPackFromOpenApi(rawText, {
      ...(slug ? { slug } : {}),
      ...(prefix ? { prefix } : {}),
      ...(input.authKind ? { authKind: input.authKind } : {}),
    });
    const secretFindings = [
      ...scanRawSecrets(generated.pack),
      ...scanRawSecrets(generated.report),
    ];
    const hasEmbeddedServerCredentials =
      typeof generated.report.baseUrl === 'string' &&
      /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(generated.report.baseUrl);
    if (secretFindings.length > 0 || hasEmbeddedServerCredentials) {
      return blockedOpenApiPreview(
        'RAW_SECRET_FORBIDDEN',
        hasEmbeddedServerCredentials
          ? 'OpenAPI server URL must not contain embedded credentials.'
          : `${secretFindings[0]!.message} (${secretFindings[0]!.path})`,
      );
    }
    if (hasForbiddenKeys(generated.pack)) {
      return blockedOpenApiPreview(
        'FORBIDDEN_PROPERTY_KEY',
        'Generated Connect pack contains a forbidden property key.',
      );
    }
    const tools: OpenApiToolPreviewItem[] = generated.pack.tools.map(tool => ({
      name: tool.name,
      title: tool.title,
      method: tool.http.method,
      path: tool.http.path,
      access: tool.annotations.readOnlyHint === true ? 'read' : 'write',
      schemaHash: tool.schemaHash,
    }));
    const readToolCount = tools.filter(tool => tool.access === 'read').length;
    const writeToolCount = tools.length - readToolCount;
    const warnings: StudioImportIssue[] = [
      ...generated.report.warnings.map(message => ({ code: 'OPENAPI_WARNING', message })),
      ...generated.report.skippedOperations.map(skipped => ({
        code: 'OPENAPI_OPERATION_SKIPPED',
        message: `${skipped.method} ${skipped.path}: ${skipped.reason}`,
      })),
    ];

    return {
      kind: 'openapi',
      ok: true,
      title: generated.report.title,
      specVersion: generated.report.specVersion,
      packDigest: generated.report.packDigest,
      authKind: generated.report.authKind,
      ...(generated.report.baseUrl ? { baseUrl: generated.report.baseUrl } : {}),
      totalOperations: generated.report.totalOperations,
      generatedTools: generated.report.generatedTools,
      readToolCount,
      writeToolCount,
      skippedCount: generated.report.skippedOperations.length,
      tools,
      pack: generated.pack,
      report: generated.report,
      errors: [],
      warnings,
    };
  } catch (reason) {
    const rawMessage =
      reason instanceof Error ? reason.message : 'Unable to generate Connect pack from OpenAPI document.';
    if (scanRawSecrets(rawMessage).length > 0) {
      return blockedOpenApiPreview(
        'RAW_SECRET_FORBIDDEN',
        'OpenAPI document contains raw credentials or secrets.',
      );
    }
    return blockedOpenApiPreview('OPENAPI_IMPORT_FAILED', rawMessage);
  }
}

export function allocateUniqueSlug(baseSlug: string, existingSlugs: Iterable<string>): string {
  const existing = new Set(existingSlugs);
  const cleaned = baseSlug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 62);
  const normalized = SLUG_RE.test(cleaned)
    ? cleaned
    : `flow-${cleaned || 'imported'}`.slice(0, 62).replace(/-+$/, '');
  const root = SLUG_RE.test(normalized) ? normalized : 'imported-flow';

  if (!existing.has(root)) return root;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tail = `-${suffix}`;
    const candidate = `${root.slice(0, 62 - tail.length).replace(/-+$/, '')}${tail}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `flow-${Date.now().toString(36)}`;
}

export async function commitImportedStudioFlow(
  dataSource: Pick<StudioDataSource, 'createNewFlow' | 'saveDraft' | 'listFlowSummaries'>,
  definition: StudioFlow,
  explicitSlug?: string,
): Promise<StudioFlow> {
  if (scanRawSecrets(definition).length > 0) {
    throw new Error('Raw secrets are forbidden in imported flow definitions.');
  }
  const baseCandidate = structuredClone(definition);
  const trimmedSlug = explicitSlug?.trim();

  if (!dataSource.createNewFlow) {
    const existing = new Set((await dataSource.listFlowSummaries()).map(summary => summary.slug));
    if (trimmedSlug) {
      if (existing.has(trimmedSlug)) {
        throw new Error(`Flow slug "${trimmedSlug}" already exists.`);
      }
      baseCandidate.slug = trimmedSlug;
    } else {
      baseCandidate.slug = allocateUniqueSlug(baseCandidate.slug, existing);
    }
    return dataSource.saveDraft(baseCandidate);
  }

  if (trimmedSlug) {
    baseCandidate.slug = trimmedSlug;
    return dataSource.createNewFlow(baseCandidate);
  }

  const existing = (await dataSource.listFlowSummaries()).map(summary => summary.slug);
  let candidateSlug = allocateUniqueSlug(baseCandidate.slug, existing);
  const tried = new Set(existing);

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const attemptFlow = structuredClone(baseCandidate);
    attemptFlow.slug = candidateSlug;
    try {
      return await dataSource.createNewFlow(attemptFlow);
    } catch (error) {
      if (!isSlugConflictError(error)) throw error;
      tried.add(candidateSlug);
      candidateSlug = allocateUniqueSlug(baseCandidate.slug, tried);
    }
  }

  throw new Error(`Unable to allocate a unique slug for "${baseCandidate.slug}".`);
}

export function formatConnectPackJson(pack: OpenApiConnectorPack): string {
  return JSON.stringify(pack, null, 2);
}
