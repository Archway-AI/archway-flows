import {
  applyN8nCredentialMappings,
  auditFlowAccountRequirements,
  getWebhookProvider,
  importN8nWorkflow,
  importShopifyFlow,
  isValidSecretRef,
  scanRawSecrets,
  type N8nCredentialMapping,
  type N8nCredentialOverride,
  type N8nImportOptions,
  type ShopifyFlowImportResult,
  type ShopifyToolDescriptorPin,
  type ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import {
  ExtensionRegistry,
  computeToolDigest,
  exportTop25ConnectTools,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import {
  generateConnectPackFromOpenApi,
  type OpenApiAuthKind,
  type OpenApiConnectorPack,
  type OpenApiGenerationReport,
} from '@archwayai/flows-extensions/openapi-pack';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import { DEFAULT_STUDIO_MANIFESTS } from './capabilities';
import { validateStudioUiMetadata } from './graph';
import {
  clearManualReviewAtPath,
  extractManualReviewReasons,
  findManualReviewItems,
  findMigrationPlaceholderNodes,
  isManualReviewRequired,
  isMigrationPlaceholderNode,
  suggestedMigrationConnectTool,
} from './migration-placeholders';
import { stepName } from './run-words';
import { isSlugConflictError } from './overview';
import { hasForbiddenKeys } from './trigger-tester';
import type { StudioDataSource, StudioFlow, StudioNode } from './types';
import type { ConnectedAccount } from './wave5c-api';

export {
  clearManualReviewAtPath,
  extractManualReviewReasons,
  findManualReviewItems,
  findMigrationPlaceholderNodes,
  isManualReviewRequired,
  isMigrationPlaceholderNode,
  suggestedMigrationConnectTool,
};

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

export type MigrationStepStatus = 'translated' | 'placeholder' | 'manual_review';

export interface MigrationStepDiff {
  readonly sourceName: string;
  readonly sourceType: string;
  readonly translatedId: string;
  readonly translatedType: string;
  readonly status: MigrationStepStatus;
  readonly note?: string;
}

export type MigrationAssessmentStatus = 'ready' | 'needs_review' | 'blocked';

export interface MigrationAssessment {
  readonly totalSteps: number;
  readonly translatedSteps: number;
  readonly unresolvedPlaceholderCount: number;
  readonly manualReviewCount: number;
  readonly accountsRequiredCount: number;
  readonly activationBlocked: boolean;
  readonly status: MigrationAssessmentStatus;
  readonly stepDiffs: readonly MigrationStepDiff[];
}

export interface ImportTurnedOffStep {
  readonly nodeId: string;
  readonly title: string;
  readonly reviewReason?: string;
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
  readonly liquidTranslations: readonly LiquidTranslationPreviewRow[];
  readonly placeholderWarnings: readonly ImportPlaceholderWarning[];
  readonly turnedOffSteps: readonly ImportTurnedOffStep[];
  readonly credentialMappings: readonly N8nCredentialMapping[];
  readonly graph: ImportGraphPreview | null;
  readonly migrationAssessment: MigrationAssessment;
}

export interface LiquidTranslationPreviewRow {
  readonly source: string;
  readonly targetKind: string;
  readonly target: string;
  readonly warnings: readonly string[];
  readonly withheld: boolean;
}

export interface ImportPlaceholderWarning {
  readonly nodeId: string;
  readonly title: string;
  readonly message: string;
  readonly suggestedConnectTool?: string;
}

export interface ImportGraphNode {
  readonly stepLabel: string | null;
  readonly id: string;
  readonly label: string;
  readonly type: string;
  readonly role: 'trigger' | 'step' | 'placeholder';
  readonly column: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
}

export interface ImportGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly port: string;
  readonly path: string;
}

export interface ImportGraphPreview {
  readonly nodes: readonly ImportGraphNode[];
  readonly edges: readonly ImportGraphEdge[];
  readonly width: number;
  readonly height: number;
  readonly stepCount: number;
  readonly triggerLabel: string;
  readonly truncated: boolean;
}

export const IMPORT_GRAPH_LIMITS = {
  maxNodes: 60,
  nodeWidth: 132,
  nodeHeight: 36,
  columnGap: 48,
  rowGap: 16,
} as const;

export interface CredentialMappingDraft {
  readonly id: string;
  readonly connectProfile: string;
  readonly credentialRef: string;
}

export interface CredentialMappingRowState {
  readonly mapping: N8nCredentialMapping;
  readonly draft: CredentialMappingDraft;
  readonly error: string;
  readonly ready: boolean;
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
  readonly toolDescriptors?: readonly PinnedConnectToolDescriptor[];
}

const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const FORBIDDEN_TOOL_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const SAFE_TOOL_NAME_RE = /^[a-z][a-z0-9_.:-]{0,127}$/i;

type N8nImportOptionsWithToolDescriptors = N8nImportOptions & {
  readonly toolDescriptors?: Readonly<Record<string, ToolSchemaPinDescriptor>>;
};

let cachedBundledToolPins: Readonly<Record<string, ToolSchemaPinDescriptor>> | null = null;

function normalizeToolInputSchema(raw: unknown): Record<string, unknown> {
  if (raw === true) return {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return { type: 'object', properties: {}, additionalProperties: false };
}

function toImportToolPin(tool: PinnedConnectToolDescriptor): ToolSchemaPinDescriptor {
  const schemaHash =
    typeof tool.schemaHash === 'string' && SHA256_HASH_RE.test(tool.schemaHash)
      ? tool.schemaHash
      : computeToolDigest(tool);
  const readOnly = tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
  const destructive = tool.annotations?.destructiveHint === true;
  const idempotent = !destructive && (tool.annotations?.idempotentHint === true || readOnly);
  const nonIdempotent = destructive || !idempotent;
  const outputSchema =
    tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)
      ? (tool.outputSchema as Record<string, unknown>)
      : undefined;
  return {
    name: tool.name,
    schemaHash,
    inputSchema: normalizeToolInputSchema(tool.inputSchema),
    ...(outputSchema ? { outputSchema } : {}),
    readOnly,
    idempotent,
    nonIdempotent,
  };
}

function getBundledImportToolDescriptors(): Readonly<Record<string, ToolSchemaPinDescriptor>> {
  if (!cachedBundledToolPins) {
    const byName = new Map<string, ToolSchemaPinDescriptor>();
    for (const tool of exportTop25ConnectTools()) {
      if (!tool.name || FORBIDDEN_TOOL_NAMES.has(tool.name)) continue;
      const readOnly = tool.sideEffects === 'none';
      const idempotent = tool.sideEffects === 'idempotent' || readOnly;
      const outputSchema =
        tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)
          ? (tool.outputSchema as Record<string, unknown>)
          : undefined;
      byName.set(tool.name, {
        name: tool.name,
        schemaHash: tool.schemaHash,
        inputSchema: normalizeToolInputSchema(tool.inputSchema),
        ...(outputSchema ? { outputSchema } : {}),
        readOnly,
        idempotent,
        nonIdempotent: tool.sideEffects === 'non_idempotent',
      });
    }
    const registry = new ExtensionRegistry();
    for (const manifest of DEFAULT_STUDIO_MANIFESTS) {
      registry.register(manifest);
    }
    for (const descriptor of Object.values(registry.exportConnectToolDescriptors())) {
      if (!descriptor.name || FORBIDDEN_TOOL_NAMES.has(descriptor.name) || byName.has(descriptor.name)) continue;
      const readOnly = descriptor.sideEffects === 'none';
      const idempotent = descriptor.sideEffects === 'idempotent' || readOnly;
      const outputSchema =
        descriptor.outputSchema && typeof descriptor.outputSchema === 'object' && !Array.isArray(descriptor.outputSchema)
          ? (descriptor.outputSchema as Record<string, unknown>)
          : undefined;
      byName.set(descriptor.name, {
        name: descriptor.name,
        schemaHash: descriptor.schemaHash,
        inputSchema: normalizeToolInputSchema(descriptor.inputSchema),
        ...(outputSchema ? { outputSchema } : {}),
        readOnly,
        idempotent,
        nonIdempotent: descriptor.sideEffects === 'non_idempotent',
      });
    }
    cachedBundledToolPins = Object.fromEntries(byName);
  }
  return cachedBundledToolPins;
}

export function buildImportToolDescriptors(
  discoveredTools?: readonly PinnedConnectToolDescriptor[],
): Record<string, ToolSchemaPinDescriptor> {
  const bundled = getBundledImportToolDescriptors();
  if (!discoveredTools || discoveredTools.length === 0) {
    return { ...bundled };
  }
  const merged = new Map<string, ToolSchemaPinDescriptor>(Object.entries(bundled));
  for (const tool of discoveredTools) {
    if (!tool?.name || FORBIDDEN_TOOL_NAMES.has(tool.name)) continue;
    try {
      merged.set(tool.name, toImportToolPin(tool));
    } catch {
      continue;
    }
  }
  return Object.fromEntries(merged);
}

export function buildShopifyImportToolDescriptors(
  discoveredTools?: readonly PinnedConnectToolDescriptor[],
): ShopifyToolDescriptorPin[] {
  return Object.values(buildImportToolDescriptors(discoveredTools));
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
    liquidTranslations: [],
    placeholderWarnings: [],
    turnedOffSteps: [],
    credentialMappings: [],
    graph: null,
    migrationAssessment: {
      totalSteps: 0,
      translatedSteps: 0,
      unresolvedPlaceholderCount: 0,
      manualReviewCount: 0,
      accountsRequiredCount: 0,
      activationBlocked: true,
      status: 'blocked',
      stepDiffs: [],
    },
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

interface SourceStepHint {
  readonly sourceName: string;
  readonly sourceType: string;
}

const NON_ADAPTATION_WARNING_CODES = new Set([
  'N8N_CREDENTIALS_STRIPPED',
]);

function normalizeHintKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function addSourceHint(map: Map<string, SourceStepHint>, keys: readonly string[], hint: SourceStepHint): void {
  if (scanRawSecrets(hint).length > 0) return;
  for (const rawKey of keys) {
    const trimmed = rawKey.trim();
    if (!trimmed) continue;
    if (!map.has(trimmed)) map.set(trimmed, hint);
    const normalized = normalizeHintKey(trimmed);
    if (normalized && !map.has(normalized)) map.set(normalized, hint);
  }
}

function extractN8nSourceHints(parsed: unknown): ReadonlyMap<string, SourceStepHint> {
  const hints = new Map<string, SourceStepHint>();
  if (!isRecordValue(parsed) || !Array.isArray(parsed.nodes)) return hints;
  for (const rawNode of parsed.nodes) {
    if (!isRecordValue(rawNode)) continue;
    const sourceType = typeof rawNode.type === 'string' ? rawNode.type.trim() : '';
    if (sourceType.toLowerCase().includes('stickynote')) continue;
    const sourceName =
      typeof rawNode.name === 'string' && rawNode.name.trim()
        ? rawNode.name.trim()
        : typeof rawNode.id === 'string'
          ? rawNode.id.trim()
          : '';
    if (!sourceName && !sourceType) continue;
    const id = typeof rawNode.id === 'string' ? rawNode.id : '';
    addSourceHint(hints, [id, sourceName], {
      sourceName: sourceName || sourceType,
      sourceType: sourceType || 'n8n:step',
    });
  }
  return hints;
}

function extractShopifySourceHints(rawText: string): ReadonlyMap<string, SourceStepHint> {
  const hints = new Map<string, SourceStepHint>();
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return hints;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return hints;
  }
  if (!isRecordValue(parsed)) return hints;
  const rawSteps = Array.isArray(parsed.steps)
    ? parsed.steps
    : Array.isArray(parsed.nodes)
      ? parsed.nodes
      : [];
  const visit = (list: readonly unknown[], depth: number): void => {
    if (depth > 8) return;
    for (const rawStep of list) {
      if (!isRecordValue(rawStep)) continue;
      const id = typeof rawStep.id === 'string' ? rawStep.id : '';
      const rawTitle =
        typeof rawStep.title === 'string' && rawStep.title.trim()
          ? rawStep.title.trim()
          : typeof rawStep.name === 'string' && rawStep.name.trim()
            ? rawStep.name.trim()
            : '';
      const actionOrTrigger =
        typeof rawStep.action === 'string' && rawStep.action.trim()
          ? rawStep.action.trim()
          : typeof rawStep.trigger === 'string' && rawStep.trigger.trim()
            ? rawStep.trigger.trim()
            : typeof rawStep.type === 'string' && rawStep.type.trim()
              ? rawStep.type.trim()
              : 'shopify:step';
      addSourceHint(hints, [id, rawTitle, actionOrTrigger], {
        sourceName: rawTitle || stepName(actionOrTrigger) || id || 'Step',
        sourceType: actionOrTrigger,
      });
      if (Array.isArray(rawStep.then)) visit(rawStep.then, depth + 1);
      if (Array.isArray(rawStep.else)) visit(rawStep.else, depth + 1);
      if (Array.isArray(rawStep.body)) visit(rawStep.body, depth + 1);
      if (Array.isArray(rawStep.steps)) visit(rawStep.steps, depth + 1);
    }
  };
  visit(rawSteps, 0);
  return hints;
}

function countDefinitionAccountNeeds(definition: Record<string, unknown> | null): number {
  if (!definition) return 0;
  const providers = new Set<string>();
  const recordToolProvider = (toolName: string) => {
    const trimmed = toolName.trim();
    if (!trimmed) return;
    const prefix = trimmed.split(/[._:-]/)[0]?.toLowerCase() ?? '';
    if (prefix) providers.add(`tool:${prefix}`);
  };
  const walkSecretRefs = (value: unknown, depth: number): void => {
    if (depth > 20 || !value || typeof value !== 'object') return;
    if (!Array.isArray(value) && typeof (value as Record<string, unknown>).$secretRef === 'string') {
      const ref = (value as Record<string, unknown>).$secretRef as string;
      const connectMatch = /^connect:([^/]+)\//.exec(ref);
      if (connectMatch?.[1]) providers.add(`connect:${connectMatch[1]}`);
      else providers.add(`secret:${ref.split(':')[0] ?? 'vault'}`);
    }
    for (const child of Object.values(value)) walkSecretRefs(child, depth + 1);
  };
  if (isRecordValue(definition.trigger)) {
    const trigger = definition.trigger;
    if (isRecordValue(trigger.source) && trigger.source.kind === 'connect_tool' && typeof trigger.source.tool === 'string') {
      recordToolProvider(trigger.source.tool);
    }
    walkSecretRefs(trigger, 0);
  }
  const nodes = Array.isArray(definition.nodes) ? collectAllNodes(definition.nodes) : [];
  for (const node of nodes) {
    if (isMigrationPlaceholderNode(node)) continue;
    if ((node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') && typeof node.tool === 'string') {
      recordToolProvider(node.tool);
    }
    if (Array.isArray(node.allowedTools)) {
      for (const tool of node.allowedTools) {
        if (typeof tool === 'string') recordToolProvider(tool);
      }
    }
    const { body: _b, definition: _d, nodes: _n, branches: _br, ...own } = node;
    walkSecretRefs(own, 0);
  }
  return providers.size;
}

function normalizeSuppliedStepDiff(raw: unknown): MigrationStepDiff | null {
  if (!isRecordValue(raw) || scanRawSecrets(raw).length > 0) return null;
  const status = raw.status;
  if (status !== 'translated' && status !== 'placeholder' && status !== 'manual_review') return null;
  const sourceName = typeof raw.sourceName === 'string' && raw.sourceName.trim() ? raw.sourceName.trim() : '';
  const sourceType = typeof raw.sourceType === 'string' && raw.sourceType.trim() ? raw.sourceType.trim() : '';
  const translatedId = typeof raw.translatedId === 'string' && raw.translatedId.trim() ? raw.translatedId.trim() : '';
  const translatedType = typeof raw.translatedType === 'string' && raw.translatedType.trim() ? raw.translatedType.trim() : '';
  if (!sourceName || !translatedId || !translatedType) return null;
  const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim() : undefined;
  return {
    sourceName,
    sourceType: sourceType || translatedType,
    translatedId,
    translatedType,
    status,
    ...(note ? { note } : {}),
  };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export interface ComputeMigrationAssessmentInput {
  readonly source: 'n8n' | 'shopify';
  readonly ok: boolean;
  readonly definition: Record<string, unknown> | null;
  readonly report: {
    readonly mappedNodes: number;
    readonly fallbackNodes: number;
    readonly warnings: readonly {
      readonly code: string;
      readonly message: string;
      readonly nodeId?: string;
      readonly nodeName?: string;
      readonly suggestedConnectTool?: string;
    }[];
    readonly migrationAssessment?: unknown;
  };
  readonly placeholderWarnings?: readonly ImportPlaceholderWarning[];
  readonly credentialMappings?: readonly N8nCredentialMapping[];
  readonly sourceHints?: ReadonlyMap<string, SourceStepHint>;
}

export function computeMigrationAssessment(input: ComputeMigrationAssessmentInput): MigrationAssessment {
  const placeholderWarnings = input.placeholderWarnings ?? [];
  const credentialMappings = input.credentialMappings ?? [];
  const placeholderById = new Map(placeholderWarnings.map(item => [item.nodeId, item]));
  const warningsByNodeId = new Map<string, typeof input.report.warnings[number][]>();
  for (const warning of input.report.warnings) {
    if (!warning.nodeId) continue;
    const list = warningsByNodeId.get(warning.nodeId) ?? [];
    list.push(warning);
    warningsByNodeId.set(warning.nodeId, list);
  }
  const credByNodeId = new Map<string, N8nCredentialMapping>();
  for (const mapping of credentialMappings) {
    if (mapping.targetFlowNodeId && !credByNodeId.has(mapping.targetFlowNodeId)) {
      credByNodeId.set(mapping.targetFlowNodeId, mapping);
    }
  }

  const trigger = input.definition && isRecordValue(input.definition.trigger) ? input.definition.trigger : null;
  const triggerId = trigger && typeof trigger.id === 'string' ? trigger.id : undefined;
  const nodeTypes = importNodeTypes(input.definition);
  const unbroughtNodeIds = new Set(
    groupImportAccountNeeds(credentialMappings, triggerId, nodeTypes)
      .filter(need => need.kind === 'unbrought')
      .flatMap(need => need.steps.map(step => step.nodeId)),
  );

  const orderedNodes: Array<{ readonly node: Record<string, unknown>; readonly isTrigger: boolean }> = [];
  if (trigger && typeof trigger.id === 'string') {
    orderedNodes.push({ node: trigger, isTrigger: true });
  }
  if (input.definition && Array.isArray(input.definition.nodes)) {
    const seen = new Set<string>(triggerId ? [triggerId] : []);
    for (const node of collectAllNodes(input.definition.nodes)) {
      if (typeof node.id !== 'string' || seen.has(node.id)) continue;
      seen.add(node.id);
      orderedNodes.push({ node, isTrigger: false });
    }
  }

  const lookupHint = (node: Record<string, unknown>, nodeId: string): SourceStepHint | undefined => {
    const hints = input.sourceHints;
    if (!hints || hints.size === 0) return undefined;
    const rawTitle = typeof node.title === 'string' ? node.title.trim() : '';
    const candidates = [nodeId, rawTitle, normalizeHintKey(nodeId), normalizeHintKey(rawTitle)].filter(Boolean);
    for (const key of candidates) {
      const hit = hints.get(key);
      if (hit) return hit;
    }
    return undefined;
  };

  const computedDiffs: MigrationStepDiff[] = orderedNodes.map(({ node, isTrigger }) => {
    const nodeId = String(node.id);
    const rawType = typeof node.type === 'string' && node.type.trim() ? node.type.trim() : 'unknown';
    const translatedType =
      rawType === 'connect_tool' && typeof node.tool === 'string' && node.tool.trim()
        ? `connect_tool:${node.tool.trim()}`
        : rawType;
    const hint = lookupHint(node, nodeId);
    const cred = credByNodeId.get(nodeId);
    const nodeWarnings = warningsByNodeId.get(nodeId) ?? [];
    const warningNodeName = nodeWarnings.find(w => typeof w.nodeName === 'string' && w.nodeName.trim())?.nodeName?.trim();
    const rawTitle = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : '';
    const sourceName = withoutRawSecrets(
      hint?.sourceName || cred?.n8nNodeName || warningNodeName || rawTitle || stepName(nodeId),
      stepName(nodeId),
    );
    const defaultSourceType = `${input.source === 'n8n' ? 'n8n' : 'shopify'}:${isTrigger ? 'trigger' : rawType}`;
    const sourceType = withoutRawSecrets(
      hint?.sourceType || cred?.n8nNodeType || defaultSourceType,
      defaultSourceType,
    );

    const placeholder = placeholderById.get(nodeId);
    const isPlaceholder = Boolean(placeholder) || isMigrationPlaceholderNode(node);
    const hasExplicitManualReview = isManualReviewRequired(node);
    const adaptationWarnings = nodeWarnings.filter(
      warning => !PLACEHOLDER_WARNING_CODES.has(warning.code) && !NON_ADAPTATION_WARNING_CODES.has(warning.code),
    );
    const needsAdaptation =
      !isPlaceholder &&
      (hasExplicitManualReview || adaptationWarnings.length > 0 || unbroughtNodeIds.has(nodeId));

    const status: MigrationStepStatus = isPlaceholder
      ? 'placeholder'
      : needsAdaptation
        ? 'manual_review'
        : 'translated';

    let note: string | undefined;
    if (status === 'placeholder') {
      const suggested = placeholder?.suggestedConnectTool ?? suggestedMigrationConnectTool(node);
      note = suggested
        ? `Unresolved placeholder — replace with ${suggested} or remove before publishing.`
        : placeholder?.message || PLACEHOLDER_DEFAULT_MESSAGE;
    } else if (status === 'manual_review') {
      if (hasExplicitManualReview) {
        const reviewReasons = extractManualReviewReasons(node, isTrigger ? 'trigger' : 'node');
        note = withoutRawSecrets(reviewReasons.join(' '), 'Review this migrated step before publishing.');
      } else {
        const firstWarning = adaptationWarnings[0];
        note = firstWarning
          ? describeImportIssue({ code: firstWarning.code, message: firstWarning.message }, 'warning')
          : 'Review sign-in and step settings before publishing.';
      }
    } else if (rawType === 'connect_tool' && typeof node.tool === 'string' && node.tool.trim()) {
      note = withoutRawSecrets(`Mapped to ${node.tool.trim()}`, undefined);
    }

    return {
      sourceName,
      sourceType,
      translatedId: nodeId,
      translatedType,
      status,
      ...(note ? { note } : {}),
    };
  });

  const computedPlaceholders =
    computedDiffs.length > 0
      ? computedDiffs.filter(item => item.status === 'placeholder').length
      : placeholderWarnings.length;
  const computedManualReview = computedDiffs.filter(item => item.status === 'manual_review').length;
  const computedTotal =
    computedDiffs.length > 0
      ? computedDiffs.length
      : Math.max(0, input.report.mappedNodes + input.report.fallbackNodes);
  const computedTranslated =
    computedDiffs.length > 0
      ? computedDiffs.filter(item => item.status === 'translated').length
      : Math.max(0, input.report.mappedNodes);
  const requiredAccountGroups = groupImportAccountNeeds(credentialMappings, triggerId, nodeTypes).filter(
    need => need.required && need.kind !== 'unused',
  ).length;
  const computedAccounts =
    credentialMappings.length > 0
      ? requiredAccountGroups
      : countDefinitionAccountNeeds(input.definition);

  const rawSupplied =
    isRecordValue(input.report.migrationAssessment) && scanRawSecrets(input.report.migrationAssessment).length === 0
      ? input.report.migrationAssessment
      : null;

  const suppliedDiffs =
    rawSupplied && Array.isArray(rawSupplied.stepDiffs)
      ? rawSupplied.stepDiffs
          .map(normalizeSuppliedStepDiff)
          .filter((item): item is MigrationStepDiff => item !== null)
      : [];
  const stepDiffs = suppliedDiffs.length > 0 ? suppliedDiffs : computedDiffs;
  const explicitManualReviewCount = input.definition ? findManualReviewItems(input.definition).length : 0;
  const unresolvedPlaceholderCount = Math.max(
    nonNegativeInt(rawSupplied?.unresolvedPlaceholderCount) ?? computedPlaceholders,
    computedPlaceholders,
  );
  const manualReviewCount = Math.max(
    nonNegativeInt(rawSupplied?.manualReviewCount) ?? computedManualReview,
    explicitManualReviewCount,
  );
  const totalSteps = nonNegativeInt(rawSupplied?.totalSteps) ?? computedTotal;
  const translatedSteps = nonNegativeInt(rawSupplied?.translatedSteps) ?? computedTranslated;
  const accountsRequiredCount = nonNegativeInt(rawSupplied?.accountsRequiredCount) ?? computedAccounts;
  const activationBlocked = Boolean(
    !input.ok ||
      unresolvedPlaceholderCount > 0 ||
      explicitManualReviewCount > 0 ||
      rawSupplied?.activationBlocked === true ||
      rawSupplied?.status === 'blocked',
  );
  const status: MigrationAssessmentStatus = activationBlocked
    ? 'blocked'
    : rawSupplied?.status === 'needs_review' ||
        manualReviewCount > 0 ||
        accountsRequiredCount > 0 ||
        input.report.warnings.length > 0
      ? 'needs_review'
      : rawSupplied?.status === 'ready'
        ? 'ready'
        : 'ready';

  return {
    totalSteps,
    translatedSteps,
    unresolvedPlaceholderCount,
    manualReviewCount,
    accountsRequiredCount,
    activationBlocked,
    status,
    stepDiffs,
  };
}

export function formatMigrationAssessmentSummary(
  assessment: MigrationAssessment,
  options?: { readonly accountsNeeded?: number },
): string {
  const accountsNeeded = options?.accountsNeeded ?? assessment.accountsRequiredCount;
  const parts: string[] = [
    `${assessment.translatedSteps} of ${assessment.totalSteps} ${assessment.totalSteps === 1 ? 'step' : 'steps'} translated`,
  ];
  if (accountsNeeded > 0) {
    parts.push(`${accountsNeeded} ${accountsNeeded === 1 ? 'account' : 'accounts'} needed`);
  }
  if (assessment.manualReviewCount > 0) {
    parts.push(
      `${assessment.manualReviewCount} ${assessment.manualReviewCount === 1 ? 'step requires' : 'steps require'} adaptation`,
    );
  }
  if (assessment.activationBlocked) {
    parts.push('Activation blocked until unresolved steps are fixed.');
  }
  return parts.join(' · ');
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
      readonly warnings: readonly {
        readonly code: string;
        readonly message: string;
        readonly nodeId?: string;
        readonly stepId?: string;
        readonly nodeName?: string;
        readonly suggestedConnectTool?: string;
      }[];
      readonly validation: {
        readonly ok: boolean;
        readonly findings: readonly { readonly severity: string; readonly rule: string; readonly message: string }[];
      };
      readonly migrationAssessment?: unknown;
    };
    readonly liquidTranslations?: ShopifyFlowImportResult['liquidTranslations'];
    readonly credentialMappings?: readonly N8nCredentialMapping[];
  },
  sourceHints?: ReadonlyMap<string, SourceStepHint>,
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
      message: 'Imported automation definition contains a forbidden property key.',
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
  const placeholders = withoutRawSecrets(collectPlaceholderWarnings(result.definition, result.report.warnings), []);
  const turnedOffSteps = withoutRawSecrets(collectTurnedOffSteps(result.definition, result.report.warnings), []);
  const clonedDefinition = ok ? (structuredClone(result.definition) as Record<string, unknown>) : null;
  if (clonedDefinition && placeholders.length > 0) {
    stampMigrationPlaceholders(clonedDefinition, new Map(placeholders.map(item => [item.nodeId, item])));
  }
  const safeCredentialMappings = withoutRawSecrets(result.credentialMappings ?? [], []);
  const assessmentDefinition =
    clonedDefinition ?? (secretFindings.length === 0 ? result.definition : null);
  const migrationAssessment = computeMigrationAssessment({
    source,
    ok,
    definition: assessmentDefinition,
    report: result.report,
    placeholderWarnings: placeholders,
    credentialMappings: safeCredentialMappings,
    sourceHints,
  });

  const missingToolSteps = new Set<string>();
  if (ok && source === 'shopify') {
    for (const warning of result.report.warnings) {
      if (warning.code === 'SHOPIFY_CONNECT_TOOL_PIN_REQUIRED' && warning.stepId) {
        missingToolSteps.add(warning.stepId);
      }
    }
  }

  return {
    kind: 'flow',
    source,
    ok,
    sourceName: result.report.sourceName,
    definition: clonedDefinition ? (clonedDefinition as unknown as StudioFlow) : null,
    nodeCount: nodes.length,
    mappedNodes: result.report.mappedNodes - missingToolSteps.size,
    fallbackNodes: result.report.fallbackNodes + missingToolSteps.size,
    translatedExpressions: result.report.translatedExpressions,
    strippedCredentials: result.report.strippedCredentials,
    errors,
    warnings,
    liquidTranslations: (result.liquidTranslations ?? []).map(toLiquidPreviewRow),
    placeholderWarnings: placeholders,
    turnedOffSteps,
    credentialMappings: safeCredentialMappings,
    graph: ok ? withoutRawSecrets(buildImportGraphPreview(clonedDefinition, new Set([...placeholders, ...turnedOffSteps].map(item => item.nodeId))), null) : null,
    migrationAssessment,
  };
}

const PLACEHOLDER_DEFAULT_MESSAGE = 'This step could not be brought over and blocks publishing until you replace or remove it.';
const PLACEHOLDER_WARNING_CODES = new Set([
  'N8N_UNSUPPORTED_NODE',
  'N8N_SAAS_DESCRIPTOR_REQUIRED',
  'SHOPIFY_ACTION_UNSUPPORTED',
]);
const GRAPH_LABEL_CHARS = 18;
const CONNECT_PROFILE_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const CONNECT_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function withoutRawSecrets<T>(value: T, fallback: T): T {
  return scanRawSecrets(value).length === 0 ? value : fallback;
}

function toLiquidPreviewRow(
  translation: ShopifyFlowImportResult['liquidTranslations'][number],
): LiquidTranslationPreviewRow {
  const row: LiquidTranslationPreviewRow = {
    source: translation.source,
    targetKind: translation.targetKind,
    target: translation.expression ?? translation.jsCode ?? '',
    warnings: [...translation.warnings],
    withheld: false,
  };
  return withoutRawSecrets(row, {
    source: '',
    targetKind: translation.targetKind,
    target: '',
    warnings: [],
    withheld: true,
  });
}

function stampMigrationPlaceholders(
  definition: Record<string, unknown>,
  placeholderByNodeId: ReadonlyMap<string, ImportPlaceholderWarning>,
): void {
  if (placeholderByNodeId.size === 0) return;
  const visit = (list: unknown, depth: number): void => {
    if (depth > 8 || !Array.isArray(list)) return;
    for (const entry of list) {
      if (!isRecordValue(entry)) continue;
      if (typeof entry.id === 'string') {
        const warning = placeholderByNodeId.get(entry.id);
        if (warning && entry.type === 'noop' && !isMigrationPlaceholderNode(entry)) {
          const existingConfig = isRecordValue(entry.config) ? entry.config : {};
          const safeSuggested =
            warning.suggestedConnectTool && SAFE_TOOL_NAME_RE.test(warning.suggestedConnectTool)
              ? warning.suggestedConnectTool
              : undefined;
          entry.config = {
            ...existingConfig,
            migrationPlaceholder: true,
            ...(safeSuggested && !existingConfig.suggestedConnectTool
              ? { suggestedConnectTool: safeSuggested }
              : {}),
          };
        }
      }
      if (Array.isArray(entry.body)) visit(entry.body, depth + 1);
      else if (isRecordValue(entry.body) && Array.isArray(entry.body.nodes)) visit(entry.body.nodes, depth + 1);
      if (isRecordValue(entry.definition) && Array.isArray(entry.definition.nodes)) visit(entry.definition.nodes, depth + 1);
      if (Array.isArray(entry.nodes)) visit(entry.nodes, depth + 1);
      if (Array.isArray(entry.branches)) {
        for (const branch of entry.branches) {
          if (Array.isArray(branch)) visit(branch, depth + 1);
          else if (isRecordValue(branch) && Array.isArray(branch.nodes)) visit(branch.nodes, depth + 1);
        }
      }
    }
  };
  visit(definition.nodes, 0);
}

function collectPlaceholderWarnings(
  definition: Record<string, unknown>,
  warnings: readonly {
    readonly code: string;
    readonly message: string;
    readonly nodeId?: string;
    readonly suggestedConnectTool?: string;
  }[],
): ImportPlaceholderWarning[] {
  const rawNodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  const seen = new Set<string>();
  return collectAllNodes(rawNodes).flatMap(node => {
    if (typeof node.id !== 'string' || seen.has(node.id)) return [];
    const unsupported = warnings.find(warning => warning.nodeId === node.id && PLACEHOLDER_WARNING_CODES.has(warning.code));
    const isMarked = isMigrationPlaceholderNode(node);
    if (!isMarked && !(node.type === 'noop' && unsupported)) return [];
    seen.add(node.id);
    const title = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : stepName(node.id);
    const reason = unsupported ?? warnings.find(warning => warning.nodeId === node.id);
    const suggested = suggestedMigrationConnectTool(node) ?? reason?.suggestedConnectTool;
    return [
      {
        nodeId: node.id,
        title,
        message: reason ? plainImportText(reason.message, PLACEHOLDER_DEFAULT_MESSAGE) : PLACEHOLDER_DEFAULT_MESSAGE,
        ...(suggested ? { suggestedConnectTool: suggested } : {}),
      },
    ];
  });
}

function collectTurnedOffSteps(
  definition: Record<string, unknown>,
  warnings: readonly { readonly code: string; readonly nodeId?: string }[],
): ImportTurnedOffStep[] {
  const turnedOff = new Set(
    warnings.flatMap(warning => (warning.code === 'N8N_DISABLED_NODE' && warning.nodeId ? [warning.nodeId] : [])),
  );
  const rawNodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  return collectAllNodes(rawNodes).flatMap(node => {
    if (typeof node.id !== 'string' || !turnedOff.delete(node.id) || isMigrationPlaceholderNode(node)) return [];
    const reviewReason = isManualReviewRequired(node)
      ? withoutRawSecrets(extractManualReviewReasons(node, 'node').join(' '), 'Review this migrated step before publishing.')
      : undefined;
    return [{ nodeId: node.id, title: stepTitle(node), ...(reviewReason ? { reviewReason } : {}) }];
  });
}

const JARGON_RE = /\bnoops?\b|\bnodes?\b|\bmapped\b|secretRef|\$[A-Za-z_]+|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bconnect:[a-z]|\bcredentials?\b|\bJSON\b|\bYAML\b|\bAST\b|\bschema\b|\bpayload\b/i;

export function plainImportText(message: string, fallback: string): string {
  const text = message.trim();
  return text === '' || JARGON_RE.test(text) ? fallback : text;
}

const PLAIN_ISSUES: Readonly<Record<string, string>> = {
  N8N_CREDENTIALS_STRIPPED: 'Saved sign-in details were left out. Choose an account before running this step.',
  N8N_HTTP_AUTH_MAPPED: 'This web request needs a sign-in from Connected accounts. Choose one before publishing.',
  N8N_DISABLED_NODE: 'A step was turned off in the file. It stays as a placeholder.',
  N8N_UNSUPPORTED_NODE: 'This step became a placeholder and blocks publishing until you replace or remove it.',
  N8N_SAAS_DESCRIPTOR_REQUIRED: 'This step needs a matching app tool before it can be brought in. Connect the app or replace the step.',
  SHOPIFY_ACTION_UNSUPPORTED: 'This step became a placeholder and blocks publishing until you replace or remove it.',
  MIGRATION_PLACEHOLDER_UNRESOLVED: 'This unresolved migration placeholder blocks publishing until you replace or remove it.',
  MIGRATION_REVIEW_REQUIRED: 'This migrated step requires manual review and blocks publishing until you inspect its reasons and mark it reviewed.',
  N8N_SECRET_REDACTED: 'Content that could not be checked or might contain a password or key was replaced. Review the imported text.',
  N8N_TRIGGER_FALLBACK: 'The original start was replaced by a webhook. Review how this automation starts.',
  IMPORT_FILE_TOO_LARGE: 'This file is larger than 1 MB, which is too big to bring in.',
  EMPTY_INPUT: 'Paste or choose a file to see what it brings in.',
  INVALID_SLUG: 'The short name must start with a letter and use only lowercase letters, numbers and dashes.',
  INVALID_JSON: 'This file could not be read. Check that you copied all of it.',
  FORBIDDEN_PROPERTY_KEY: 'This file contains a field that is not allowed, so nothing was brought in.',
  RAW_SECRET_FORBIDDEN: 'This file contains a password or key. Remove it and try again.',
  N8N_IMPORT_FAILED: 'This n8n file could not be brought in.',
  SHOPIFY_IMPORT_FAILED: 'This Shopify Flow file could not be brought in.',
  OPENAPI_IMPORT_FAILED: 'This API description could not be turned into tools.',
  IMPORT_VALIDATION_BLOCKED: 'This file has problems that must be fixed before it can become a draft.',
  INVALID_STUDIO_UI: 'The layout saved in this file could not be used.',
};

export function importNotices(warnings: readonly StudioImportIssue[], shown: { replacements: boolean; accounts: boolean }) {
  return warnings.filter(issue =>
    !(shown.replacements && (issue.code === 'N8N_UNSUPPORTED_NODE' || issue.code === 'SHOPIFY_ACTION_UNSUPPORTED')) &&
    !(shown.accounts && issue.code === 'N8N_CREDENTIALS_STRIPPED'));
}

export function describeImportIssue(issue: StudioImportIssue, severity: 'error' | 'warning'): string {
  if (issue.code === 'OPENAPI_WARNING' && issue.message === 'no supported security scheme found; authKind defaulted to api_key') {
    return 'The file has no supported sign-in method. The generated tools will use an API key.';
  }
  const known = PLAIN_ISSUES[issue.code];
  if (known) return known;
  return plainImportText(
    issue.message,
    severity === 'error' ? 'Something in this file stops it from being brought in.' : 'Part of this file needs a look before you publish.',
  );
}

const ARCHWAY_HOST_SUFFIXES = ['archwayai.com'] as const;

export interface ImportReachSummary {
  readonly hosts: readonly string[];
  readonly openDestinations: readonly string[];
  readonly codeSteps: readonly string[];
}

function stepTitle(node: Record<string, unknown>): string {
  return typeof node.title === 'string' && node.title.trim() ? node.title.trim() : stepName(String(node.id ?? 'Step'));
}

function isArchwayHost(host: string): boolean {
  return ARCHWAY_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`));
}

function collectAllNodes(nodes: unknown[], depth = 0): Record<string, unknown>[] {
  if (depth > 8) return [];
  const result: Record<string, unknown>[] = [];
  for (const node of nodes) {
    if (!isRecordValue(node)) continue;
    result.push(node);
    if (Array.isArray(node.body)) {
      result.push(...collectAllNodes(node.body, depth + 1));
    } else if (isRecordValue(node.body) && Array.isArray(node.body.nodes)) {
      result.push(...collectAllNodes(node.body.nodes, depth + 1));
    }
    if (isRecordValue(node.definition) && Array.isArray(node.definition.nodes)) {
      result.push(...collectAllNodes(node.definition.nodes, depth + 1));
    }
    if (Array.isArray(node.nodes)) {
      result.push(...collectAllNodes(node.nodes, depth + 1));
    }
    if (Array.isArray(node.branches)) {
      for (const branch of node.branches) {
        if (Array.isArray(branch)) result.push(...collectAllNodes(branch, depth + 1));
        else if (isRecordValue(branch) && Array.isArray(branch.nodes)) result.push(...collectAllNodes(branch.nodes, depth + 1));
      }
    }
  }
  return result;
}

export function summarizeImportReach(definition: { readonly nodes?: unknown; readonly trigger?: unknown } | null): ImportReachSummary {
  const hosts = new Set<string>();
  const open = new Set<string>();
  const code = new Set<string>();
  const rawNodes = definition && Array.isArray(definition.nodes) ? definition.nodes : [];
  for (const node of collectAllNodes(rawNodes)) {
    if (node.type === 'http_request') {
      const host = typeof node.url === 'string' ? hostFromUrl(node.url) : '';
      if (host === '') open.add(stepTitle(node));
      else if (!isArchwayHost(host)) hosts.add(host);
    }
    const holdsCode = node.type === 'cli' || (node.type === 'code' && typeof node.code === 'string');
    if (holdsCode) code.add(stepTitle(node));
  }
  return { hosts: [...hosts], openDestinations: [...open], codeSteps: [...code] };
}

function hostFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

function graphLabel(node: Record<string, unknown>, fallback: string): string {
  const text =
    typeof node.title === 'string' && node.title.trim()
      ? node.title.trim()
      : typeof node.type === 'string' && node.type
        ? node.type
        : fallback;
  const chars = Array.from(text);
  return chars.length > GRAPH_LABEL_CHARS ? `${chars.slice(0, GRAPH_LABEL_CHARS - 1).join('')}…` : text;
}

export function buildImportGraphPreview(
  definition: StudioFlow | Record<string, unknown> | null,
  placeholders?: ReadonlySet<string>,
): ImportGraphPreview | null {
  if (!definition || !isRecordValue(definition.trigger) || typeof definition.trigger.id !== 'string') return null;
  const trigger = definition.trigger;
  const triggerId = definition.trigger.id;
  const { maxNodes, nodeWidth, nodeHeight, columnGap, rowGap } = IMPORT_GRAPH_LIMITS;

  const steps = new Map<string, Record<string, unknown>>();
  for (const node of Array.isArray(definition.nodes) ? definition.nodes : []) {
    if (isRecordValue(node) && typeof node.id === 'string' && node.id !== triggerId && !steps.has(node.id)) {
      steps.set(node.id, node);
    }
  }
  const known = (id: unknown): id is string => typeof id === 'string' && (id === triggerId || steps.has(id));
  const edges = (Array.isArray(definition.edges) ? definition.edges : []).flatMap(edge =>
    isRecordValue(edge) && known(edge.from) && known(edge.to)
      ? [{ from: edge.from, to: edge.to, port: typeof edge.port === 'string' ? edge.port : 'out' }]
      : [],
  );
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    const targets = outgoing.get(edge.from) ?? [];
    targets.push(edge.to);
    outgoing.set(edge.from, targets);
  }

  const preorder = new Map<string, number>([[triggerId, 0]]);
  const onStack = new Set<string>([triggerId]);
  const forward = new Map<string, string[]>();
  const postorder: string[] = [];
  const stack: { id: string; next: number }[] = [{ id: triggerId, next: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const targets = outgoing.get(frame.id) ?? [];
    if (frame.next >= targets.length) {
      stack.pop();
      onStack.delete(frame.id);
      postorder.push(frame.id);
      continue;
    }
    const to = targets[frame.next]!;
    frame.next += 1;
    if (onStack.has(to)) continue;
    const kept = forward.get(frame.id) ?? [];
    kept.push(to);
    forward.set(frame.id, kept);
    if (!preorder.has(to)) {
      preorder.set(to, preorder.size);
      onStack.add(to);
      stack.push({ id: to, next: 0 });
    }
  }

  const layer = new Map<string, number>([[triggerId, 0]]);
  for (const id of postorder.reverse()) {
    const base = layer.get(id) ?? 0;
    for (const to of forward.get(id) ?? []) layer.set(to, Math.max(layer.get(to) ?? 0, base + 1));
  }

  const reachable = [...steps.keys()]
    .filter(id => preorder.has(id))
    .sort((a, b) => layer.get(a)! - layer.get(b)! || preorder.get(a)! - preorder.get(b)!);
  const trailingColumn = reachable.reduce((max, id) => Math.max(max, layer.get(id)!), 0) + 1;
  const ordered = [...reachable, ...[...steps.keys()].filter(id => !preorder.has(id))];
  const placedSteps = ordered.slice(0, maxNodes);

  const rowsByColumn = new Map<number, number>();
  const nodes: ImportGraphNode[] = [];
  const place = (id: string, raw: Record<string, unknown>, role: ImportGraphNode['role'], column: number) => {
    const row = rowsByColumn.get(column) ?? 0;
    rowsByColumn.set(column, row + 1);
    const label = graphLabel(raw, id);
    const provider = role === 'trigger' && raw.type === 'webhook' && typeof raw.provider === 'string'
      ? getWebhookProvider(raw.provider)
      : undefined;
    const stepLabel = typeof raw.title === 'string' && raw.title.trim()
      ? label
      : provider ? `${provider.name} trigger` : null;
    nodes.push({
      id,
      label,
      stepLabel,
      type: typeof raw.type === 'string' ? raw.type : '',
      role,
      column,
      row,
      x: column * (nodeWidth + columnGap),
      y: row * (nodeHeight + rowGap),
    });
  };
  place(triggerId, trigger, 'trigger', 0);
  for (const id of placedSteps) {
    const raw = steps.get(id)!;
    place(id, raw, placeholders?.has(id) || isMigrationPlaceholderNode(raw) ? 'placeholder' : 'step', layer.get(id) ?? trailingColumn);
  }

  const byId = new Map(nodes.map(node => [node.id, node]));
  const graphEdges: ImportGraphEdge[] = edges.flatMap(edge => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) return [];
    const x1 = from.x + nodeWidth;
    const y1 = from.y + nodeHeight / 2;
    const x2 = to.x;
    const y2 = to.y + nodeHeight / 2;
    const bend = Math.max(24, Math.abs(x2 - x1) / 2);
    return [{ ...edge, path: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}` }];
  });

  const columns = nodes.reduce((max, node) => Math.max(max, node.column), 0) + 1;
  const rows = Math.max(...rowsByColumn.values());
  return {
    nodes,
    edges: graphEdges,
    width: columns * nodeWidth + (columns - 1) * columnGap,
    height: rows * nodeHeight + (rows - 1) * rowGap,
    stepCount: steps.size,
    triggerLabel: graphLabel(trigger, triggerId),
    truncated: ordered.length > placedSteps.length,
  };
}

function seedCredentialDraft(mapping: N8nCredentialMapping): CredentialMappingDraft {
  return {
    id: mapping.id,
    connectProfile: mapping.suggestedConnectProfile,
    credentialRef: mapping.suggestedCredentialRef,
  };
}

export function createCredentialMappingDrafts(
  mappings: readonly N8nCredentialMapping[],
): Record<string, CredentialMappingDraft> {
  return Object.fromEntries(mappings.map(mapping => [mapping.id, seedCredentialDraft(mapping)]));
}

export function syncCredentialRefProfile(
  draft: CredentialMappingDraft,
  nextProfile: string,
): CredentialMappingDraft {
  const prefix = `connect:${draft.connectProfile}/`;
  return {
    ...draft,
    connectProfile: nextProfile,
    credentialRef: draft.credentialRef.startsWith(prefix)
      ? `connect:${nextProfile}/${draft.credentialRef.slice(prefix.length)}`
      : draft.credentialRef,
  };
}

export function validateCredentialMappingDraft(draft: CredentialMappingDraft): string {
  if (scanRawSecrets(draft).length > 0) return 'Paste a Connect reference, never a raw credential.';
  const { connectProfile: profile, credentialRef: ref } = draft;
  if (!CONNECT_PROFILE_RE.test(profile)) {
    return 'Connect profile must be 2 to 63 lowercase letters, digits, "-" or "_", starting with a letter.';
  }
  if (!ref.startsWith('connect:')) return `Use a Connect reference like connect:${profile}/<key>.`;
  const prefix = `connect:${profile}/`;
  if (!ref.startsWith(prefix)) return `The reference must start with ${prefix} to match the Connect profile.`;
  if (!CONNECT_KEY_RE.test(ref.slice(prefix.length)) || !isValidSecretRef(ref)) {
    return 'The credential key must start with a letter and use only letters, digits, ".", "_" or "-".';
  }
  return '';
}

export function resolveCredentialMappingRows(
  mappings: readonly N8nCredentialMapping[],
  drafts: Readonly<Record<string, CredentialMappingDraft>>,
): { rows: CredentialMappingRowState[]; ok: boolean; profileConflict: string } {
  const rows = mappings.map(mapping => {
    const draft = Object.hasOwn(drafts, mapping.id) ? drafts[mapping.id]! : seedCredentialDraft(mapping);
    const error = validateCredentialMappingDraft(draft);
    return { mapping, draft, error, ready: error === '' };
  });
  const stepProfiles = new Set(
    rows
      .filter(row => row.ready && row.mapping.resolved && row.mapping.targetFlowNodeId !== '')
      .map(row => row.draft.connectProfile),
  );
  const profileConflict =
    stepProfiles.size > 1
      ? `An automation uses one Connect profile, but its steps would use ${[...stepProfiles].sort().join(', ')}. Choose the same profile for these credentials.`
      : '';
  return { rows, ok: profileConflict === '' && rows.every(row => row.ready), profileConflict };
}

export function applyCredentialMappingDrafts(
  definition: StudioFlow,
  mappings: readonly N8nCredentialMapping[],
  drafts: Readonly<Record<string, CredentialMappingDraft>>,
): { ok: true; definition: StudioFlow } | { ok: false; error: string } {
  const resolved = resolveCredentialMappingRows(mappings, drafts);
  if (!resolved.ok) {
    const invalid = resolved.rows.find(row => !row.ready);
    return {
      ok: false,
      error: invalid ? `${invalid.mapping.n8nNodeName}: ${invalid.error}` : resolved.profileConflict,
    };
  }
  const overrides: N8nCredentialOverride[] = resolved.rows.map(({ mapping, draft }) => ({
    id: mapping.id,
    suggestedCredentialRef: mapping.suggestedCredentialRef,
    targetFlowNodeId: mapping.targetFlowNodeId,
    resolved: mapping.resolved,
    connectProfile: draft.connectProfile,
    credentialKey: draft.credentialRef.slice(draft.credentialRef.indexOf('/') + 1),
  }));
  let mapped: Record<string, unknown>;
  try {
    mapped = applyN8nCredentialMappings(definition, overrides);
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : '';
    return {
      ok: false,
      error: message && scanRawSecrets(message).length === 0 ? message : 'Unable to apply the Connect credential mappings.',
    };
  }
  if (scanRawSecrets(mapped).length > 0 || hasForbiddenKeys(mapped)) {
    return { ok: false, error: 'The mapped automation would contain a raw credential, so it was not created.' };
  }
  return { ok: true, definition: mapped as unknown as StudioFlow };
}

export type ImportAccountNeedKind = 'account' | 'unused' | 'ai' | 'unbrought';

export interface ImportAccountNeed {
  readonly key: string;
  readonly kind: ImportAccountNeedKind;
  readonly serviceLabel: string;
  readonly matchKeys: readonly string[];
  readonly suggestedProfile: string;
  readonly mappingIds: readonly string[];
  readonly steps: readonly ImportAccountStep[];
  readonly required: boolean;
}

export interface ImportAccountStep {
  readonly nodeId: string;
  readonly title: string;
}

export interface ImportAccountRow {
  readonly need: ImportAccountNeed;
  readonly fits: readonly ConnectedAccount[];
  readonly others: readonly ConnectedAccount[];
  readonly chosen: string;
  readonly connected: boolean;
  readonly needsSignIn: boolean;
}

export interface ImportAccountState {
  readonly rows: readonly ImportAccountRow[];
  readonly otherNeeds: readonly ImportAccountNeed[];
  readonly developerRows: readonly CredentialMappingRowState[];
  readonly stepsNeedingAccount: readonly ImportAccountStep[];
  readonly blockingError: string;
  readonly triggerSignInExcluded: boolean;
}

const GENERIC_CREDENTIAL_RE = /^(http|oauth|oAuth)/;
const SERVICE_WORD_OVERRIDES: Readonly<Record<string, string>> = { api: 'API', crm: 'CRM', sms: 'SMS', ai: 'AI', openai: 'OpenAI', github: 'GitHub', hubspot: 'HubSpot', mailchimp: 'Mailchimp' };

const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

export function serviceLabelFor(mapping: Pick<N8nCredentialMapping, 'credentialType' | 'credentialName'>): string {
  if (GENERIC_CREDENTIAL_RE.test(mapping.credentialType)) return mapping.credentialName.trim() || 'Web service';
  const words = mapping.credentialType
    .replace(/(?:OAuth2)?Api$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map(word => SERVICE_WORD_OVERRIDES[word.toLowerCase()] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`);
  return words.join(' ') || mapping.credentialName.trim() || 'Web service';
}

const AI_STEP_TYPES = new Set(['agent', 'agent_loop', 'llm']);

export type ImportNodeTypes = ReadonlyMap<string, string>;

export function importNodeTypes(definition: { readonly nodes?: unknown; readonly trigger?: unknown } | null | undefined): ImportNodeTypes {
  const types = new Map<string, string>();
  const visit = (raw: unknown, depth: number): void => {
    if (depth > 8 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id === 'string' && typeof rec.type === 'string') types.set(rec.id, rec.type);
    const body = rec.body;
    const list = Array.isArray(body) ? body : body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).nodes) ? (body as Record<string, unknown>).nodes as unknown[] : [];
    for (const child of list) visit(child, depth + 1);
  };
  visit(definition?.trigger, 0);
  if (Array.isArray(definition?.nodes)) for (const node of definition.nodes) visit(node, 0);
  return types;
}

function needKindOf(mapping: N8nCredentialMapping, nodeTypes: ImportNodeTypes | undefined): ImportAccountNeedKind {
  if (!mapping.required) return 'unused';
  if (mapping.resolved || !nodeTypes) return 'account';
  const type = nodeTypes.get(mapping.targetFlowNodeId);
  if (type !== undefined && AI_STEP_TYPES.has(type)) return 'ai';
  if (type === 'http_request') return 'unbrought';
  return 'account';
}

export function groupImportAccountNeeds(
  mappings: readonly N8nCredentialMapping[],
  excludeTriggerId?: string,
  nodeTypes?: ImportNodeTypes,
): ImportAccountNeed[] {
  const groups = new Map<string, { kind: ImportAccountNeedKind; items: N8nCredentialMapping[] }>();
  for (const mapping of mappings) {
    if (mapping.targetFlowNodeId === '') continue;
    if (excludeTriggerId && !mapping.resolved && mapping.targetFlowNodeId === excludeTriggerId) continue;
    const kind = needKindOf(mapping, nodeTypes);
    const key = `credential:${mapping.credentialType}:${mapping.credentialName}${kind === 'account' ? '' : `:${kind}`}`;
    const group = groups.get(key) ?? { kind, items: [] };
    group.items.push(mapping);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, { kind, items: group }]) => {
    const first = group[0]!;
    const serviceLabel = serviceLabelFor(first);
    const steps = new Map<string, ImportAccountStep>();
    for (const mapping of group) {
      if (!steps.has(mapping.targetFlowNodeId)) steps.set(mapping.targetFlowNodeId, { nodeId: mapping.targetFlowNodeId, title: mapping.n8nNodeName });
    }
    return {
      key,
      kind,
      serviceLabel,
      matchKeys: [...new Set([squash(serviceLabel), squash(first.suggestedConnectProfile)].filter(item => item !== ''))],
      suggestedProfile: first.suggestedConnectProfile,
      mappingIds: group.map(mapping => mapping.id),
      steps: [...steps.values()],
      required: kind !== 'unused',
    };
  });
}

function isGenericAccountName(name: string): boolean {
  const s = squash(name);
  return s === 'default' || s === '';
}

export function fittingAccounts(need: ImportAccountNeed, accounts: readonly ConnectedAccount[]): ConnectedAccount[] {
  return accounts.filter(account => {
    if (!account.enabled || account.credentialRef === undefined) return false;
    const slugMatch = !isGenericAccountName(account.profileSlug) && need.matchKeys.includes(squash(account.profileSlug));
    const nameMatch = !isGenericAccountName(account.displayName) && need.matchKeys.includes(squash(account.displayName));
    return slugMatch || nameMatch;
  });
}

function needDrafts(
  need: ImportAccountNeed,
  mappings: readonly N8nCredentialMapping[],
  drafts: Readonly<Record<string, CredentialMappingDraft>>,
): CredentialMappingDraft[] {
  return need.mappingIds.flatMap(id => {
    if (Object.hasOwn(drafts, id)) return [drafts[id]!];
    const mapping = mappings.find(item => item.id === id);
    return mapping ? [seedCredentialDraft(mapping)] : [];
  });
}

function chosenAccount(drafts: readonly CredentialMappingDraft[], accounts: readonly ConnectedAccount[] | null): ConnectedAccount | null {
  const first = drafts[0];
  if (!first || !accounts) return null;
  if (drafts.some(draft => draft.connectProfile !== first.connectProfile || draft.credentialRef !== first.credentialRef)) return null;
  return accounts.find(account => account.enabled && account.profileSlug === first.connectProfile && account.credentialRef === first.credentialRef) ?? null;
}

export function chooseImportAccount(
  drafts: Readonly<Record<string, CredentialMappingDraft>>,
  need: ImportAccountNeed,
  mappings: readonly N8nCredentialMapping[],
  account: ConnectedAccount | null,
): Record<string, CredentialMappingDraft> {
  const next: Record<string, CredentialMappingDraft> = { ...drafts };
  for (const id of need.mappingIds) {
    const mapping = mappings.find(item => item.id === id);
    if (!mapping) continue;
    next[id] =
      account && account.credentialRef !== undefined
        ? { id, connectProfile: account.profileSlug, credentialRef: account.credentialRef }
        : seedCredentialDraft(mapping);
  }
  return next;
}

export function seedImportAccountDrafts(
  mappings: readonly N8nCredentialMapping[],
  accounts: readonly ConnectedAccount[] | null,
  current: Readonly<Record<string, CredentialMappingDraft>> = createCredentialMappingDrafts(mappings),
  excludeTriggerId?: string,
  nodeTypes?: ImportNodeTypes,
): Record<string, CredentialMappingDraft> {
  let drafts: Record<string, CredentialMappingDraft> = { ...current };
  if (!accounts) return drafts;
  const needs = groupImportAccountNeeds(mappings, excludeTriggerId, nodeTypes).filter(need => need.kind === 'account');
  const resolvedWebNeeds = needs.filter(
    n => n.steps.length > 0 && n.mappingIds.some(id => {
      const m = mappings.find(item => item.id === id);
      return m && m.resolved && m.targetFlowNodeId !== '';
    }),
  );
  const skipWebPreselect = resolvedWebNeeds.length > 1;
  for (const need of needs) {
    if (chosenAccount(needDrafts(need, mappings, drafts), accounts)) continue;
    const edited = needDrafts(need, mappings, drafts).some((draft, index) => {
      const mapping = mappings.find(item => item.id === need.mappingIds[index]);
      return mapping ? draft.connectProfile !== mapping.suggestedConnectProfile || draft.credentialRef !== mapping.suggestedCredentialRef : false;
    });
    if (edited) continue;
    const isWebNeed = resolvedWebNeeds.includes(need);
    if (skipWebPreselect && isWebNeed) continue;
    const fits = fittingAccounts(need, accounts);
    if (fits.length === 1) drafts = chooseImportAccount(drafts, need, mappings, fits[0]!);
  }
  return drafts;
}

function isEdited(mapping: N8nCredentialMapping, draft: CredentialMappingDraft): boolean {
  return draft.connectProfile !== mapping.suggestedConnectProfile || draft.credentialRef !== mapping.suggestedCredentialRef;
}

export function resolveImportAccounts(
  mappings: readonly N8nCredentialMapping[],
  accounts: readonly ConnectedAccount[] | null,
  drafts: Readonly<Record<string, CredentialMappingDraft>>,
  triggerId?: string,
  nodeTypes?: ImportNodeTypes,
): ImportAccountState {
  const triggerSignInExcluded = triggerId !== undefined && mappings.some(m => !m.resolved && m.targetFlowNodeId === triggerId);
  const enabled = (accounts ?? []).filter(account => account.enabled);
  const allNeeds = groupImportAccountNeeds(mappings, triggerId, nodeTypes);
  const otherNeeds = allNeeds.filter(need => need.kind !== 'account');
  const rows = allNeeds.filter(need => need.kind === 'account').map(need => {
    const fits = fittingAccounts(need, enabled);
    const account = chosenAccount(needDrafts(need, mappings, drafts), accounts);
    return {
      need,
      fits,
      others: enabled.filter(item => item.credentialRef !== undefined && !fits.includes(item)),
      chosen: account ? account.profileSlug : '',
      connected: account !== null && account.status === 'connected',
      needsSignIn: account !== null && account.status === 'unauthorized',
    };
  });
  const visibleMappings = mappings.filter(m => !(triggerId && !m.resolved && m.targetFlowNodeId === triggerId) && needKindOf(m, nodeTypes) === 'account');
  const resolved = resolveCredentialMappingRows(visibleMappings, drafts);
  const connectedIds = new Set(rows.filter(row => row.chosen !== '').flatMap(row => row.need.mappingIds));
  const applied = resolved.rows.filter(row => connectedIds.has(row.mapping.id) || isEdited(row.mapping, row.draft));
  const invalid = applied.find(row => !row.ready);
  const profiles = new Set(
    applied.filter(row => row.ready && row.mapping.resolved && row.mapping.targetFlowNodeId !== '').map(row => row.draft.connectProfile),
  );
  const blockingError = invalid
    ? `${invalid.mapping.n8nNodeName}: ${invalid.error}`
    : profiles.size > 1
      ? 'An automation uses one connection for its web requests. Choose the same account for these steps.'
      : '';
  const stepsNeedingAccount = rows.filter(row => row.chosen === '' || row.needsSignIn).flatMap(row => row.need.steps);
  return { rows, otherNeeds, developerRows: resolved.rows, stepsNeedingAccount, blockingError, triggerSignInExcluded };
}

export function applyImportAccounts(
  definition: StudioFlow,
  mappings: readonly N8nCredentialMapping[],
  accounts: readonly ConnectedAccount[] | null,
  drafts: Readonly<Record<string, CredentialMappingDraft>>,
): { ok: true; definition: StudioFlow; stepsNeedingAccount: readonly ImportAccountStep[] } | { ok: false; error: string } {
  const triggerId = typeof definition.trigger?.id === 'string' ? definition.trigger.id : undefined;
  const nodeTypes = importNodeTypes(definition);
  const state = resolveImportAccounts(mappings, accounts, drafts, triggerId, nodeTypes);
  if (state.blockingError) return { ok: false, error: state.blockingError };
  const chosenRows = new Set(state.rows.filter(row => row.chosen !== '').flatMap(row => row.need.mappingIds));
  const applied = mappings.filter(mapping => {
    if (triggerId && !mapping.resolved && mapping.targetFlowNodeId === triggerId) return false;
    if (needKindOf(mapping, nodeTypes) !== 'account') return false;
    const draft = Object.hasOwn(drafts, mapping.id) ? drafts[mapping.id]! : seedCredentialDraft(mapping);
    return chosenRows.has(mapping.id) || isEdited(mapping, draft) || (!mapping.resolved && mapping.targetFlowNodeId !== '');
  });
  const chosenWebProfiles = new Set<string>();
  for (const mapping of applied) {
    if (!mapping.resolved) continue;
    const draft = Object.hasOwn(drafts, mapping.id) ? drafts[mapping.id]! : seedCredentialDraft(mapping);
    if (draft.connectProfile) chosenWebProfiles.add(draft.connectProfile);
  }
  const singleChosenProfile = chosenWebProfiles.size === 1 ? [...chosenWebProfiles][0] : undefined;
  const effectiveDrafts: Record<string, CredentialMappingDraft> = { ...drafts };
  const effectiveApplied = [...applied];
  if (singleChosenProfile !== undefined) {
    const appliedIds = new Set(effectiveApplied.map(m => m.id));
    for (const row of state.rows) {
      if (row.chosen !== '') continue;
      for (const mappingId of row.need.mappingIds) {
        const mapping = mappings.find(m => m.id === mappingId);
        if (!mapping || !mapping.resolved || appliedIds.has(mapping.id)) continue;
        const slash = mapping.suggestedCredentialRef.indexOf('/');
        const keyPart = slash >= 0 ? mapping.suggestedCredentialRef.slice(slash + 1) : '';
        if (!keyPart) continue;
        effectiveDrafts[mapping.id] = {
          id: mapping.id,
          connectProfile: singleChosenProfile,
          credentialRef: `connect:${singleChosenProfile}/${keyPart}`,
        };
        effectiveApplied.push(mapping);
        appliedIds.add(mapping.id);
      }
    }
  }
  let result: StudioFlow = definition;
  if (effectiveApplied.length > 0) {
    const mapped = applyCredentialMappingDrafts(definition, effectiveApplied, effectiveDrafts);
    if (!mapped.ok) return mapped;
    result = mapped.definition;
  }

  const collectStepRefs = (targetId: string): string[] => collectStepSecretRefs(result, targetId);

  const ui = result.ui ?? ({} as Record<string, unknown>);
  const existing = (ui as Record<string, unknown>).credentialMappings;
  const existingRec: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing as Record<string, unknown> : {};
  const nextMappings: Record<string, unknown> = { ...existingRec };

  for (const row of state.rows) {
    for (const mappingId of row.need.mappingIds) {
      const mapping = mappings.find(m => m.id === mappingId);
      if (!mapping || mapping.targetFlowNodeId === '') continue;
      const draft = Object.hasOwn(effectiveDrafts, mappingId) ? effectiveDrafts[mappingId]! : seedCredentialDraft(mapping);
      if (row.chosen !== '') {
        for (const [key, val] of Object.entries(nextMappings)) {
          if (val && typeof val === 'object' && !Array.isArray(val) && (val as Record<string, unknown>).nodeId === mapping.targetFlowNodeId) {
            const rec = val as Record<string, unknown>;
            if (rec.open === true) {
              const { open: _, ...rest } = rec;
              nextMappings[key] = rest;
            }
          }
        }
      } else {
        const entryKey = `open:${mappingId}`;
        nextMappings[entryKey] = {
          nodeId: mapping.targetFlowNodeId,
          connectProfile: draft.connectProfile,
          credentialRef: draft.credentialRef,
          ...(nodeTypes.has(mapping.targetFlowNodeId) ? { nodeType: nodeTypes.get(mapping.targetFlowNodeId) } : {}),
          open: true,
          resolved: mapping.resolved,
        };
      }
    }
  }
  for (const need of state.otherNeeds) {
    if (need.kind !== 'unbrought') continue;
    for (const mappingId of need.mappingIds) {
      const mapping = mappings.find(m => m.id === mappingId);
      if (!mapping) continue;
      const baselineRefs = collectStepRefs(mapping.targetFlowNodeId);
      nextMappings[`unbrought:${mappingId}`] = {
        nodeId: mapping.targetFlowNodeId,
        nodeType: 'http_request',
        inlineUnbrought: true,
        ...(baselineRefs.length > 0 ? { baselineRefs } : {}),
      };
    }
  }

  result = { ...result, ui: { ...ui, credentialMappings: nextMappings } } as StudioFlow;
  return { ok: true, definition: result, stepsNeedingAccount: state.stepsNeedingAccount };
}

function collectStepSecretRefs(definition: Pick<StudioFlow, 'nodes'>, targetId: string): string[] {
  const refs = new Set<string>();
  const walkRefs = (val: unknown, depth: number): void => {
    if (depth > 24 || !val || typeof val !== 'object') return;
    if (!Array.isArray(val) && typeof (val as Record<string, unknown>).$secretRef === 'string') {
      refs.add((val as Record<string, unknown>).$secretRef as string);
    }
    for (const child of Object.values(val)) walkRefs(child, depth + 1);
  };
  const findNode = (list: unknown[], depth: number): void => {
    if (depth > 8) return;
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec.id === targetId) {
        const { body: _b, definition: _d, ...own } = rec;
        walkRefs(own, 0);
        return;
      }
      const body = rec.body;
      const inner = Array.isArray(body)
        ? body
        : body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).nodes)
          ? ((body as Record<string, unknown>).nodes as unknown[])
          : [];
      findNode(inner, depth + 1);
    }
  };
  if (Array.isArray(definition.nodes)) findNode(definition.nodes, 0);
  return [...refs];
}

export function attachInlineUnbroughtNotes(
  definition: StudioFlow,
  mappings: readonly N8nCredentialMapping[],
): StudioFlow {
  const triggerId = typeof definition.trigger?.id === 'string' ? definition.trigger.id : undefined;
  const nodeTypes = importNodeTypes(definition);
  const unbroughtNeeds = groupImportAccountNeeds(mappings, triggerId, nodeTypes).filter(need => need.kind === 'unbrought');
  if (unbroughtNeeds.length === 0) return definition;
  const ui = definition.ui && typeof definition.ui === 'object' && !Array.isArray(definition.ui)
    ? (definition.ui as Record<string, unknown>)
    : {};
  const existing = ui.credentialMappings && typeof ui.credentialMappings === 'object' && !Array.isArray(ui.credentialMappings)
    ? (ui.credentialMappings as Record<string, unknown>)
    : {};
  const nextMappings: Record<string, unknown> = { ...existing };
  let added = false;
  for (const need of unbroughtNeeds) {
    for (const mappingId of need.mappingIds) {
      const mapping = mappings.find(m => m.id === mappingId);
      if (!mapping) continue;
      const baselineRefs = collectStepSecretRefs(definition, mapping.targetFlowNodeId);
      nextMappings[`unbrought:${mappingId}`] = {
        nodeId: mapping.targetFlowNodeId,
        nodeType: 'http_request',
        inlineUnbrought: true,
        ...(baselineRefs.length > 0 ? { baselineRefs } : {}),
      };
      added = true;
    }
  }
  if (!added) return definition;
  return { ...definition, ui: { ...ui, credentialMappings: nextMappings } } as StudioFlow;
}

export function pruneStaleCredentialMappings<T extends { readonly nodes?: unknown; readonly trigger?: unknown; readonly ui?: unknown }>(flow: T): T {
  const ui = flow.ui;
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return flow;
  const notes = (ui as Record<string, unknown>).credentialMappings;
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return flow;
  const types = importNodeTypes(flow);
  const kept: Record<string, unknown> = {};
  let changed = false;
  for (const [key, note] of Object.entries(notes as Record<string, unknown>)) {
    if (note && typeof note === 'object' && !Array.isArray(note)) {
      const rec = note as Record<string, unknown>;
      const type = typeof rec.nodeId === 'string' ? types.get(rec.nodeId) : undefined;
      if (typeof rec.nodeId === 'string' && (type === undefined || (typeof rec.nodeType === 'string' && rec.nodeType !== type))) {
        changed = true;
        continue;
      }
    }
    kept[key] = note;
  }
  return changed ? { ...flow, ui: { ...(ui as Record<string, unknown>), credentialMappings: kept } } : flow;
}

export function clearInlineUnbroughtForNode(
  flow: StudioFlow,
  nodeId: string,
  updatedNode?: StudioNode,
): StudioFlow {
  const replaceList = (list: readonly StudioNode[], depth: number): StudioNode[] => {
    if (depth > 8) return [...list];
    return list.map(item => {
      if (updatedNode && item.id === nodeId) return updatedNode;
      if (item.type === 'for_each' && item.body && typeof item.body === 'object' && !Array.isArray(item.body) && Array.isArray((item.body as Record<string, unknown>).nodes)) {
        const bodyRec = item.body as Record<string, unknown>;
        return { ...item, body: { ...bodyRec, nodes: replaceList(bodyRec.nodes as StudioNode[], depth + 1) } } as StudioNode;
      }
      return item;
    });
  };
  const nextNodes = updatedNode ? replaceList(flow.nodes, 0) : flow.nodes;
  const ui = flow.ui && typeof flow.ui === 'object' && !Array.isArray(flow.ui) ? (flow.ui as Record<string, unknown>) : null;
  const cm = ui && ui.credentialMappings && typeof ui.credentialMappings === 'object' && !Array.isArray(ui.credentialMappings)
    ? (ui.credentialMappings as Record<string, unknown>)
    : null;
  if (!cm) return updatedNode ? { ...flow, nodes: nextNodes } : flow;
  const nextCm: Record<string, unknown> = {};
  let removed = false;
  for (const [k, v] of Object.entries(cm)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>).nodeId === nodeId && (v as Record<string, unknown>).inlineUnbrought === true) {
      removed = true;
      continue;
    }
    nextCm[k] = v;
  }
  if (!removed) return updatedNode ? { ...flow, nodes: nextNodes } : flow;
  return { ...flow, nodes: nextNodes, ui: { ...ui, credentialMappings: nextCm } } as StudioFlow;
}

export function findStepsNeedingAccount(
  definition: Pick<StudioFlow, 'nodes'> & { readonly trigger?: unknown; readonly ui?: unknown },
  accounts: readonly ConnectedAccount[],
): ImportAccountStep[] {
  const rows = accounts.map(a => ({ profileSlug: a.profileSlug, enabled: a.enabled, status: a.status, credentialRef: a.credentialRef }));
  return auditFlowAccountRequirements(definition, rows)
    .filter(f => f.severity === 'error')
    .map(f => ({ nodeId: f.nodeId, title: f.title }));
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
      const toolDescriptors = buildImportToolDescriptors(input.toolDescriptors);
      const n8nOptions: N8nImportOptionsWithToolDescriptors = {
        ...(slug ? { slug } : {}),
        toolDescriptors,
      };
      const result = importN8nWorkflow(parsed, n8nOptions);
      return finalizeFlowImport('n8n', result, extractN8nSourceHints(parsed));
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
      const toolDescriptors = buildShopifyImportToolDescriptors(input.toolDescriptors);
      const result = importShopifyFlow(rawBytes ?? rawText, {
        ...(slug ? { slug } : {}),
        toolDescriptors,
      });
      return finalizeFlowImport('shopify', result, extractShopifySourceHints(rawText));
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
    throw new Error('Raw secrets are forbidden in imported automation definitions.');
  }
  const baseCandidate = structuredClone(definition);
  const trimmedSlug = explicitSlug?.trim();

  if (!dataSource.createNewFlow) {
    const existing = new Set((await dataSource.listFlowSummaries()).map(summary => summary.slug));
    if (trimmedSlug) {
      if (existing.has(trimmedSlug)) {
        throw new Error(`Automation slug "${trimmedSlug}" already exists.`);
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
