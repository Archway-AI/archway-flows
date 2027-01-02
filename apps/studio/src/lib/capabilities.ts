import {
  BUILTIN_ESTATE_MANIFESTS,
  PROVIDER_MANIFESTS,
  createEstateExtensionRegistry,
  exportTop25ConnectTools,
  type ExtensionManifest,
  type FlowTemplateDescriptor,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import { appName } from './app-names';
import { PLAIN_STEPS } from './plain-steps';
import type {
  StudioConnectToolsDiscovery,
  StudioConnectToolsDiscoveryMeta,
  StudioFlow,
  StudioNode,
} from './types';

export type CapabilityStepKind = 'event' | 'lookup' | 'action';

export type ProviderCapabilityState =
  | 'connected'
  | 'demo'
  | 'configuration_required'
  | 'unsupported';

export const PROVIDER_CAPABILITY_LABELS: Readonly<Record<ProviderCapabilityState, string>> = {
  connected: 'Connected',
  demo: 'Demo mode',
  configuration_required: 'Configuration required',
  unsupported: 'Requires paired Connect / external service',
};

export interface LiveConnectDiscoveryInfo {
  readonly status: 'unknown' | 'live' | 'demo' | 'empty' | 'failed';
  readonly tools: readonly PinnedConnectToolDescriptor[];
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'live' | 'demo' | 'catalog' | string;
  readonly reason?: string;
}

export interface ProviderCapabilityAssessment {
  readonly state: ProviderCapabilityState;
  readonly label: string;
  readonly reason: string;
  readonly liveToolCount: number;
  readonly catalogToolCount: number;
  readonly executableToolCount: number;
  readonly catalogOnlyToolCount: number;
  readonly missingLiveTools: readonly string[];
  readonly unsupportedTools: readonly string[];
}

export interface ClassifyProviderCapabilityOptions {
  readonly requiredTools?: readonly string[];
  readonly requiredEvents?: readonly string[];
  readonly secretRefs?: readonly string[];
  readonly availableManifests?: readonly ExtensionManifest[];
  readonly liveConnectTools?: readonly PinnedConnectToolDescriptor[];
  readonly liveDiscovery?: LiveConnectDiscoveryInfo | null;
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'live' | 'demo' | 'catalog' | string;
  readonly connectedAccounts?: readonly TemplateReadinessAccount[] | null;
  readonly standaloneMode?: boolean;
  readonly unavailableOptionalSteps?: readonly UnavailableOptionalStepUsage[];
}

export interface OptionalCapabilityStep {
  readonly id: string;
  readonly kind: CapabilityStepKind;
  readonly appSlug: string;
  readonly appName: string;
  readonly name: string;
  readonly text: string;
  readonly operation: string;
  readonly schemaHash?: string;
}

export interface UnavailableOptionalStepUsage {
  readonly id: string;
  readonly kind: CapabilityStepKind;
  readonly appSlug: string;
  readonly appName: string;
  readonly name: string;
  readonly operation: string;
  readonly nodeIds: readonly string[];
  readonly ownerNodeIds: readonly string[];
}

export interface TemplateCapabilitySummary {
  readonly unavailableOptionalSteps: readonly UnavailableOptionalStepUsage[];
  readonly hasUnavailableOptionalSteps: boolean;
}

export type TemplateReadinessState =
  | 'ready'
  | 'ready_to_simulate'
  | 'needs_account'
  | 'needs_integration';

export interface TemplateReadinessAccount {
  readonly profileSlug: string;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly status: string;
  readonly credentialRef?: string;
}

export interface ClassifyTemplateReadinessOptions {
  readonly availableManifests?: readonly ExtensionManifest[];
  readonly liveConnectTools?: readonly PinnedConnectToolDescriptor[];
  readonly liveDiscovery?: LiveConnectDiscoveryInfo | null;
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'live' | 'demo' | 'catalog' | string;
  readonly connectedAccounts?: readonly TemplateReadinessAccount[] | null;
  readonly standaloneMode?: boolean;
}

export interface TemplateReadinessAssessment {
  readonly state: TemplateReadinessState;
  readonly label: string;
  readonly reason: string;
  readonly providerCapability: ProviderCapabilityAssessment;
  readonly requiredTools: readonly string[];
  readonly missingTools: readonly string[];
  readonly missingEvents: readonly string[];
  readonly requiredIntegrations: readonly string[];
  readonly missingAccounts: readonly string[];
  readonly unavailableOptionalSteps: readonly UnavailableOptionalStepUsage[];
}

export const TEMPLATE_READINESS_LABELS: Readonly<Record<TemplateReadinessState, string>> = {
  ready: 'Ready to activate',
  ready_to_simulate: 'Ready to simulate',
  needs_account: 'Configure accounts',
  needs_integration: 'External integration required',
};

export const TEMPLATE_READINESS_ORDER: Readonly<Record<TemplateReadinessState, number>> = {
  ready: 0,
  ready_to_simulate: 1,
  needs_account: 2,
  needs_integration: 3,
};

/**
 * Exact set of 25 provider slugs that ship built-in executable handlers in the
 * standalone `commerce-mcp` sidecar (derived directly from `exportTop25ConnectTools()`,
 * covering all 88 tools across the Top-25 connector pack). Estate or custom external
 * tools outside this set require a paired Connect or external MCP service.
 */
export const BUILT_IN_EXECUTABLE_PROVIDERS: ReadonlySet<string> = new Set(
  exportTop25ConnectTools().map(tool =>
    typeof tool.connectorSlug === 'string' && tool.connectorSlug.trim()
      ? tool.connectorSlug.trim().toLowerCase()
      : connectorSlugForTool(tool.name),
  ),
);

function partitionTop25CatalogTools(): {
  readonly executable: ReadonlySet<string>;
  readonly catalogOnly: ReadonlySet<string>;
} {
  const executable = new Set<string>();
  const catalogOnly = new Set<string>();
  for (const tool of exportTop25ConnectTools()) {
    const slug =
      typeof tool.connectorSlug === 'string' && tool.connectorSlug.trim()
        ? tool.connectorSlug.trim().toLowerCase()
        : connectorSlugForTool(tool.name);
    if (BUILT_IN_EXECUTABLE_PROVIDERS.has(slug)) {
      executable.add(tool.name);
    } else {
      catalogOnly.add(tool.name);
    }
  }
  return { executable, catalogOnly };
}

const TOP25_TOOL_PARTITIONS = partitionTop25CatalogTools();

/** Built-in executable tool names across all 25 standalone `commerce-mcp` providers (88 tools). */
export const STANDALONE_EXECUTABLE_TOOL_NAMES: ReadonlySet<string> = TOP25_TOOL_PARTITIONS.executable;

/** Catalog-only tool names from `TOP25_CONNECTOR_PACK` with no built-in standalone handler (0). */
export const CATALOG_ONLY_TOOL_NAMES: ReadonlySet<string> = TOP25_TOOL_PARTITIONS.catalogOnly;

export type ConnectToolsDiscoveryInput = Partial<StudioConnectToolsDiscovery> & {
  readonly tools?: readonly PinnedConnectToolDescriptor[];
};

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeModeString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : undefined;
}

function isDemoMetaRecord(meta: unknown): boolean {
  if (!isRecordObject(meta)) return false;
  if (meta.demoMode === true || meta.demo_mode === true || meta.simulated === true) return true;
  if (normalizeModeString(meta.mode) === 'demo') return true;
  if (normalizeModeString(meta.runtimeMode) === 'demo') return true;
  if (normalizeModeString(meta.runtime_mode) === 'demo') return true;
  return false;
}

function extractMetaRuntimeMode(meta: unknown): string | undefined {
  if (!isRecordObject(meta)) return undefined;
  return (
    normalizeModeString(meta.runtimeMode) ??
    normalizeModeString(meta.runtime_mode) ??
    normalizeModeString(meta.mode)
  );
}

function isDemoToolDescriptor(tool: PinnedConnectToolDescriptor | undefined): boolean {
  if (!tool || typeof tool !== 'object') return false;
  const raw = tool as unknown as Record<string, unknown>;
  if (
    raw.demoMode === true ||
    raw.demo_mode === true ||
    raw.simulated === true ||
    normalizeModeString(raw.mode) === 'demo' ||
    normalizeModeString(raw.runtimeMode) === 'demo' ||
    normalizeModeString(raw.runtime_mode) === 'demo'
  ) {
    return true;
  }
  if (isDemoMetaRecord(raw._meta)) return true;
  if (isDemoMetaRecord(raw.meta)) return true;
  return false;
}

/**
 * Normalizes a raw `GET /v1/connect/tools` response payload into canonical
 * `StudioConnectToolsDiscovery` shape while faithfully preserving availability
 * (`liveAvailable` / `live_available` / `available`) and every demo/runtime mode
 * signal (`demoMode`, `demo_mode`, `runtimeMode`, `runtime_mode`, `mode`,
 * `simulated`, `_meta.mode`, `_meta.demoMode`, `_meta.simulated`).
 */
export function normalizeConnectToolsDiscoveryPayload(
  rawInput: ConnectToolsDiscoveryInput,
): StudioConnectToolsDiscovery {
  const raw = rawInput as Record<string, unknown>;
  const liveAvailable =
    typeof raw.liveAvailable === 'boolean'
      ? raw.liveAvailable
      : typeof raw.live_available === 'boolean'
        ? raw.live_available
        : typeof raw.available === 'boolean'
          ? raw.available
          : false;
  const tools = Array.isArray(rawInput.tools) ? [...rawInput.tools] : [];
  const skippedCount =
    typeof raw.skippedCount === 'number'
      ? raw.skippedCount
      : typeof raw.skipped_count === 'number'
        ? raw.skipped_count
        : 0;
  const truncated = raw.truncated === true;
  const reason = typeof raw.reason === 'string' ? raw.reason : undefined;
  const rawMeta = isRecordObject(raw._meta) ? (raw._meta as StudioConnectToolsDiscoveryMeta) : undefined;
  const altMeta = isRecordObject(raw.meta) ? (raw.meta as StudioConnectToolsDiscoveryMeta) : undefined;

  const explicitRuntimeMode =
    normalizeModeString(raw.runtimeMode) ??
    normalizeModeString(raw.runtime_mode) ??
    normalizeModeString(raw.mode) ??
    extractMetaRuntimeMode(rawMeta) ??
    extractMetaRuntimeMode(altMeta);

  const simulated =
    raw.simulated === true ||
    rawMeta?.simulated === true ||
    altMeta?.simulated === true;

  const isAnyDemoModeField =
    normalizeModeString(raw.runtimeMode) === 'demo' ||
    normalizeModeString(raw.runtime_mode) === 'demo' ||
    normalizeModeString(raw.mode) === 'demo' ||
    isDemoMetaRecord(rawMeta) ||
    isDemoMetaRecord(altMeta);

  const demoMode =
    raw.demoMode === true ||
    raw.demo_mode === true ||
    simulated ||
    isAnyDemoModeField ||
    (typeof reason === 'string' && /\bdemo\b/i.test(reason)) ||
    (tools.length > 0 && tools.every(isDemoToolDescriptor));

  const runtimeMode = demoMode ? 'demo' : explicitRuntimeMode;
  const mode = demoMode ? 'demo' : (normalizeModeString(raw.mode) ?? runtimeMode);

  return {
    liveAvailable,
    tools,
    skippedCount,
    truncated,
    ...(reason !== undefined ? { reason } : {}),
    ...(demoMode ? { demoMode: true } : {}),
    ...(simulated ? { simulated: true } : {}),
    ...(runtimeMode !== undefined ? { runtimeMode } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(rawMeta !== undefined ? { _meta: rawMeta } : {}),
  };
}

function isUnverifiedRuntimeMode(mode: unknown): boolean {
  const normalized = normalizeModeString(mode);
  return normalized !== undefined && normalized !== 'live' && normalized !== 'demo';
}

/**
 * Normalizes a `/v1/connect/tools` discovery payload into an explicit discovery
 * state so empty, failed, or non-live/unrecognized `runtimeMode` (e.g. `"catalog"`)
 * discovery is never confused with a live connected provider or a curated catalog
 * fallback, and demo-mode sidecars always surface `status: 'demo'` rather than `'live'`.
 */
export function normalizeConnectDiscovery(
  discovery?: ConnectToolsDiscoveryInput | null,
  options?: { readonly failed?: boolean },
): LiveConnectDiscoveryInfo {
  if (options?.failed) {
    return {
      status: 'failed',
      tools: [],
      ...(typeof discovery?.reason === 'string' ? { reason: discovery.reason } : {}),
    };
  }
  if (!discovery) {
    return { status: 'unknown', tools: [] };
  }
  const normalized = normalizeConnectToolsDiscoveryPayload(discovery);

  if (!normalized.liveAvailable) {
    return {
      status: 'failed',
      tools: [],
      ...(normalized.runtimeMode !== undefined ? { runtimeMode: normalized.runtimeMode } : {}),
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
  }
  if (normalized.demoMode === true || normalizeModeString(normalized.runtimeMode) === 'demo') {
    return {
      status: 'demo',
      tools: normalized.tools,
      demoMode: true,
      runtimeMode: 'demo',
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
  }
  if (isUnverifiedRuntimeMode(normalized.runtimeMode)) {
    return {
      status: 'unknown',
      tools: [],
      ...(normalized.runtimeMode !== undefined ? { runtimeMode: normalized.runtimeMode } : {}),
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
  }
  if (normalized.tools.length === 0) {
    return {
      status: 'empty',
      tools: [],
      ...(normalized.runtimeMode !== undefined ? { runtimeMode: normalized.runtimeMode } : {}),
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
  }
  return {
    status: 'live',
    tools: normalized.tools,
    ...(normalized.runtimeMode !== undefined ? { runtimeMode: normalized.runtimeMode } : {}),
    ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
  };
}

function collectTemplateRequirements(definition: Pick<StudioFlow, 'trigger' | 'nodes'> | undefined): {
  readonly tools: readonly string[];
  readonly events: readonly string[];
  readonly secretRefs: readonly string[];
} {
  if (!definition) return { tools: [], events: [], secretRefs: [] };
  const tools = new Set<string>();
  const events = new Set<string>();
  const secretRefs = new Set<string>();

  const walkSecretRefs = (value: unknown, depth: number): void => {
    if (depth > 20 || !value || typeof value !== 'object') return;
    if (!Array.isArray(value) && typeof (value as Record<string, unknown>).$secretRef === 'string') {
      secretRefs.add((value as Record<string, unknown>).$secretRef as string);
    }
    for (const child of Object.values(value)) walkSecretRefs(child, depth + 1);
  };

  const trigger = definition.trigger as Record<string, unknown> | undefined;
  if (trigger && typeof trigger === 'object') {
    if (trigger.type === 'connections_event' && typeof trigger.eventName === 'string' && trigger.eventName.trim()) {
      events.add(trigger.eventName.trim());
    }
    const source = trigger.source;
    if (
      source &&
      typeof source === 'object' &&
      !Array.isArray(source) &&
      (source as Record<string, unknown>).kind === 'connect_tool' &&
      typeof (source as Record<string, unknown>).tool === 'string'
    ) {
      tools.add(((source as Record<string, unknown>).tool as string).trim());
    }
    walkSecretRefs(trigger, 0);
  }

  const visit = (nodes: readonly StudioNode[], depth: number): void => {
    if (depth > 8) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (typeof node.tool === 'string' && node.tool.trim()) {
        tools.add(node.tool.trim());
      }
      if (Array.isArray(node.allowedTools)) {
        for (const allowed of node.allowedTools) {
          if (typeof allowed === 'string' && allowed.trim()) tools.add(allowed.trim());
        }
      }
      const { body: _b, definition: _d, nodes: _n, branches: _br, ...own } = node;
      walkSecretRefs(own, 0);
      for (const childList of nestedNodeLists(node)) {
        visit(childList, depth + 1);
      }
    }
  };

  visit(Array.isArray(definition.nodes) ? definition.nodes : [], 0);
  return { tools: [...tools], events: [...events], secretRefs: [...secretRefs] };
}

function connectorSlugForTool(toolName: string): string {
  const normalized = toolName.trim().toLowerCase();
  if (normalized.startsWith('google_sheets_')) return 'google_sheets';
  if (normalized.startsWith('loop_returns_')) return 'loop_returns';
  if (normalized.startsWith('http_webhook_')) return 'http_webhook';
  return normalized.split(/[._:-]/)[0] ?? normalized;
}

function normalizeMatchToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findMissingConnectedAccounts(
  tools: readonly string[],
  secretRefs: readonly string[],
  connectedAccounts: readonly TemplateReadinessAccount[],
): string[] {
  const activeAccounts = connectedAccounts.filter(account => account.enabled && account.status === 'connected');
  const missingAccounts = new Set<string>();
  const hasMatchingAccount = (token: string): boolean => {
    const target = normalizeMatchToken(token);
    if (!target) return activeAccounts.length > 0;
    return activeAccounts.some(account => {
      const slug = normalizeMatchToken(account.profileSlug);
      const name = normalizeMatchToken(account.displayName ?? '');
      return slug === target || name === target || slug.includes(target) || name.includes(target);
    });
  };

  for (const tool of tools) {
    const slug = connectorSlugForTool(tool);
    if (!hasMatchingAccount(slug)) {
      missingAccounts.add(appName(slug));
    }
  }
  for (const ref of secretRefs) {
    const connectMatch = /^connect:([^/]+)\//.exec(ref);
    if (connectMatch?.[1]) {
      if (!hasMatchingAccount(connectMatch[1])) missingAccounts.add(appName(connectMatch[1]));
    } else if (activeAccounts.length === 0) {
      missingAccounts.add('Signing or API credentials');
    }
  }
  return [...missingAccounts];
}

/**
 * Classifies provider or template tool availability into four honest states:
 * - `connected` ("Connected"): live discovery returned every required tool (non-demo).
 * - `demo` ("Demo mode"): sidecar running in simulated demo mode (`demoMode === true`
 *   or `runtimeMode === 'demo'`) returned the tools — NEVER reported as `connected`.
 * - `configuration_required` ("Configuration required"): tools belong to the 25
 *   built-in executable standalone `commerce-mcp` providers (88 tools), but live
 *   discovery returned zero tools, failed, or credentials/scopes are not yet configured.
 * - `unsupported` ("Requires paired Connect / external service"): estate or custom
 *   external tools outside the 25 built-in executable providers with no built-in
 *   standalone handler installed.
 *
 * An unconfigured/unverified curated catalog fallback NEVER reports `connected`,
 * and tools with no standalone handler NEVER report `configuration_required`.
 */
export function classifyProviderCapability(
  options: ClassifyProviderCapabilityOptions = {},
): ProviderCapabilityAssessment {
  const availableManifests = options.availableManifests ?? DEFAULT_STUDIO_MANIFESTS;
  const standaloneMode = options.standaloneMode ?? true;
  const discovery = options.liveDiscovery ?? null;
  const rawLiveTools = discovery
    ? discovery.status === 'live' || discovery.status === 'demo'
      ? discovery.tools
      : []
    : (options.liveConnectTools ?? []);

  const isDemo = Boolean(
    options.demoMode === true ||
      normalizeModeString(options.runtimeMode) === 'demo' ||
      discovery?.demoMode === true ||
      normalizeModeString(discovery?.runtimeMode) === 'demo' ||
      discovery?.status === 'demo' ||
      (rawLiveTools.length > 0 && rawLiveTools.every(isDemoToolDescriptor)),
  );
  const effectiveRuntimeMode =
    normalizeModeString(options.runtimeMode) ?? normalizeModeString(discovery?.runtimeMode);
  const isUnverifiedMode =
    !isDemo &&
    (isUnverifiedRuntimeMode(options.runtimeMode) || isUnverifiedRuntimeMode(discovery?.runtimeMode));
  const effectiveLiveTools = isUnverifiedMode ? [] : rawLiveTools;

  const executableTools = STANDALONE_EXECUTABLE_TOOL_NAMES;
  const catalogOnlyTools = CATALOG_ONLY_TOOL_NAMES;
  const catalogToolCount = executableTools.size + catalogOnlyTools.size;
  const liveToolNames = new Set<string>();
  for (const tool of effectiveLiveTools) {
    if (typeof tool?.name === 'string' && tool.name.trim()) {
      liveToolNames.add(tool.name.trim());
    }
  }

  const requiredTools = options.requiredTools;
  const requiredEvents = options.requiredEvents ?? [];
  const secretRefs = options.secretRefs ?? [];
  const unavailableOptionalSteps = options.unavailableOptionalSteps ?? [];
  const counts = {
    liveToolCount: liveToolNames.size,
    catalogToolCount,
    executableToolCount: executableTools.size,
    catalogOnlyToolCount: catalogOnlyTools.size,
  };

  // Workspace/catalog-level provider status when no specific template tools are supplied.
  if (requiredTools === undefined && requiredEvents.length === 0 && secretRefs.length === 0) {
    if (discovery?.status === 'failed') {
      return {
        state: 'configuration_required',
        label: PROVIDER_CAPABILITY_LABELS.configuration_required,
        reason: 'Live Connect discovery failed or is unavailable. Bundled catalog tools are not connected.',
        ...counts,
        liveToolCount: 0,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    if (discovery?.status === 'empty') {
      return {
        state: 'configuration_required',
        label: PROVIDER_CAPABILITY_LABELS.configuration_required,
        reason: 'Live Connect discovery returned 0 tools. Configure provider credentials and scopes before activating.',
        ...counts,
        liveToolCount: 0,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    if (isUnverifiedMode) {
      return {
        state: 'configuration_required',
        label: PROVIDER_CAPABILITY_LABELS.configuration_required,
        reason: `Connect discovery reported non-live runtime mode ("${effectiveRuntimeMode}"). Configure provider credentials and scopes before activating.`,
        ...counts,
        liveToolCount: 0,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    if (liveToolNames.size > 0) {
      if (isDemo) {
        return {
          state: 'demo',
          label: PROVIDER_CAPABILITY_LABELS.demo,
          reason: `Sidecar is running in simulated demo mode (${liveToolNames.size} ${liveToolNames.size === 1 ? 'tool' : 'tools'}; no live external writes).`,
          ...counts,
          missingLiveTools: [],
          unsupportedTools: [],
        };
      }
      return {
        state: 'connected',
        label: PROVIDER_CAPABILITY_LABELS.connected,
        reason: `Live Connect discovery verified ${liveToolNames.size} ${liveToolNames.size === 1 ? 'tool' : 'tools'}.`,
        ...counts,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    if (executableTools.size > 0) {
      const catalogOnlySuffix =
        catalogOnlyTools.size > 0
          ? ` (${catalogOnlyTools.size} additional catalog-only tools require paired Connect)`
          : '';
      return {
        state: 'configuration_required',
        label: PROVIDER_CAPABILITY_LABELS.configuration_required,
        reason: `Bundled standalone sidecar includes ${executableTools.size} built-in executable tools across ${BUILT_IN_EXECUTABLE_PROVIDERS.size} providers${catalogOnlySuffix}, but no live provider tools are connected yet.`,
        ...counts,
        liveToolCount: 0,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    return {
      state: 'unsupported',
      label: PROVIDER_CAPABILITY_LABELS.unsupported,
      reason: 'Requires paired Connect or external service tools.',
      ...counts,
      liveToolCount: 0,
      catalogToolCount: 0,
      executableToolCount: 0,
      catalogOnlyToolCount: 0,
      missingLiveTools: [],
      unsupportedTools: [],
    };
  }

  const toolsList = requiredTools ?? [];
  const supportedTools = new Set<string>(executableTools);
  const supportedEvents = new Set<string>();
  for (const toolName of liveToolNames) supportedTools.add(toolName);
  if (!standaloneMode) {
    const manifestKeys = collectAvailableKeys(availableManifests, effectiveLiveTools);
    for (const tool of manifestKeys.tools) supportedTools.add(tool);
    for (const event of manifestKeys.events) supportedEvents.add(event);
  }

  const unsupportedTools = toolsList.filter(tool => !supportedTools.has(tool));
  const unsupportedEvents = requiredEvents.filter(event => !supportedEvents.has(event));

  if (unsupportedTools.length > 0 || unsupportedEvents.length > 0 || unavailableOptionalSteps.length > 0) {
    const catalogOnlyUnsupported = unsupportedTools.filter(tool => catalogOnlyTools.has(tool));
    const reason =
      catalogOnlyUnsupported.length > 0
        ? `No built-in standalone handler is installed for catalog-only ${catalogOnlyUnsupported.length === 1 ? 'tool' : 'tools'} (${catalogOnlyUnsupported.join(', ')}) — credentials alone will not enable ${catalogOnlyUnsupported.length === 1 ? 'it' : 'them'}. Pair Connect or an external service.`
        : 'No built-in standalone handler is installed for these estate or external service steps; requires paired Connect or an external service.';
    return {
      state: 'unsupported',
      label: PROVIDER_CAPABILITY_LABELS.unsupported,
      reason,
      ...counts,
      missingLiveTools: unsupportedTools,
      unsupportedTools,
    };
  }

  const missingLiveTools = toolsList.filter(tool => !liveToolNames.has(tool));
  const connectedAccounts = options.connectedAccounts;
  const missingAccounts = Array.isArray(connectedAccounts)
    ? findMissingConnectedAccounts(toolsList, secretRefs, connectedAccounts)
    : secretRefs.length > 0
      ? ['Signing or API credentials']
      : [];

  if (
    missingLiveTools.length > 0 ||
    missingAccounts.length > 0 ||
    isUnverifiedMode ||
    discovery?.status === 'failed' ||
    discovery?.status === 'empty'
  ) {
    const reason =
      discovery?.status === 'failed'
        ? 'Live Connect discovery failed; built-in standalone tools require provider configuration.'
        : discovery?.status === 'empty'
          ? 'Live Connect discovery returned 0 tools; configure provider credentials and scopes.'
          : isUnverifiedMode
            ? `Connect discovery reported non-live runtime mode ("${effectiveRuntimeMode}"); configure provider credentials and scopes before activating.`
            : missingAccounts.length > 0
              ? `Configure ${missingAccounts.join(', ')} credentials and scopes before activating.`
              : 'Built-in standalone provider tool available; configure provider credentials and scopes to connect.';
    return {
      state: 'configuration_required',
      label: PROVIDER_CAPABILITY_LABELS.configuration_required,
      reason,
      ...counts,
      missingLiveTools,
      unsupportedTools: [],
    };
  }

  if (toolsList.length === 0) {
    if (isDemo && liveToolNames.size > 0) {
      return {
        state: 'demo',
        label: PROVIDER_CAPABILITY_LABELS.demo,
        reason: 'Sidecar is running in simulated demo mode (no live external writes).',
        ...counts,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    if (liveToolNames.size > 0) {
      return {
        state: 'connected',
        label: PROVIDER_CAPABILITY_LABELS.connected,
        reason: 'Live provider discovery is connected.',
        ...counts,
        missingLiveTools: [],
        unsupportedTools: [],
      };
    }
    return {
      state: 'configuration_required',
      label: PROVIDER_CAPABILITY_LABELS.configuration_required,
      reason: 'Configure provider credentials and scopes to connect.',
      ...counts,
      liveToolCount: 0,
      missingLiveTools: [],
      unsupportedTools: [],
    };
  }

  if (isDemo) {
    return {
      state: 'demo',
      label: PROVIDER_CAPABILITY_LABELS.demo,
      reason: 'Required tools are served by the sidecar in simulated demo mode (no live external writes).',
      ...counts,
      missingLiveTools: [],
      unsupportedTools: [],
    };
  }

  return {
    state: 'connected',
    label: PROVIDER_CAPABILITY_LABELS.connected,
    reason: 'Live provider discovery verified all required tools.',
    ...counts,
    missingLiveTools: [],
    unsupportedTools: [],
  };
}

export function classifyTemplateReadiness(
  template: Pick<FlowTemplateDescriptor, 'definition'> & { readonly apps?: readonly string[] },
  options: ClassifyTemplateReadinessOptions = {},
): TemplateReadinessAssessment {
  const availableManifests = options.availableManifests ?? DEFAULT_STUDIO_MANIFESTS;
  const discovery = options.liveDiscovery ?? null;
  const rawLiveTools = discovery
    ? discovery.status === 'live' || discovery.status === 'demo'
      ? discovery.tools
      : []
    : (options.liveConnectTools ?? []);
  const isExplicitDemoOption =
    options.demoMode === true || normalizeModeString(options.runtimeMode) === 'demo';
  const isDemoDiscovery =
    discovery?.status === 'demo' ||
    discovery?.demoMode === true ||
    normalizeModeString(discovery?.runtimeMode) === 'demo' ||
    (rawLiveTools.length > 0 && rawLiveTools.every(isDemoToolDescriptor));
  const effectiveRuntimeMode =
    normalizeModeString(options.runtimeMode) ?? normalizeModeString(discovery?.runtimeMode);
  const isUnverifiedMode =
    !isExplicitDemoOption &&
    !isDemoDiscovery &&
    (isUnverifiedRuntimeMode(options.runtimeMode) || isUnverifiedRuntimeMode(discovery?.runtimeMode));
  const effectiveLiveTools = isUnverifiedMode ? [] : rawLiveTools;
  const standaloneMode = options.standaloneMode ?? true;
  const definition = template.definition as unknown as Pick<StudioFlow, 'trigger' | 'nodes'> | undefined;

  const { unavailableOptionalSteps } = inspectTemplateCapabilities(template, availableManifests, effectiveLiveTools);
  const requirements = collectTemplateRequirements(definition);

  const liveToolNames = new Set<string>();
  for (const tool of effectiveLiveTools) {
    if (typeof tool?.name === 'string' && tool.name.trim()) {
      liveToolNames.add(tool.name.trim());
    }
  }

  const availableTools = new Set<string>(STANDALONE_EXECUTABLE_TOOL_NAMES);
  const availableEvents = new Set<string>();
  for (const tool of liveToolNames) availableTools.add(tool);
  if (!standaloneMode) {
    const manifestKeys = collectAvailableKeys(availableManifests, effectiveLiveTools);
    for (const tool of manifestKeys.tools) availableTools.add(tool);
    for (const event of manifestKeys.events) availableEvents.add(event);
  }

  const missingTools = requirements.tools.filter(tool => !availableTools.has(tool));
  const missingEvents = requirements.events.filter(event => !availableEvents.has(event));

  const providerCapability = classifyProviderCapability({
    requiredTools: requirements.tools,
    requiredEvents: requirements.events,
    secretRefs: requirements.secretRefs,
    availableManifests,
    liveConnectTools: effectiveLiveTools,
    liveDiscovery: discovery,
    demoMode: options.demoMode,
    runtimeMode: options.runtimeMode,
    connectedAccounts: options.connectedAccounts,
    standaloneMode,
    unavailableOptionalSteps,
  });

  if (missingTools.length > 0 || missingEvents.length > 0 || unavailableOptionalSteps.length > 0) {
    const integrations = new Set<string>();
    for (const step of unavailableOptionalSteps) integrations.add(step.appName);
    for (const tool of missingTools) {
      const slug = connectorSlugForTool(tool);
      const label = appName(slug);
      integrations.add(label === slug ? slug : label);
    }
    if (missingEvents.length > 0) {
      for (const slug of template.apps ?? []) {
        if (slug && slug !== 'flows') integrations.add(appName(slug));
      }
    }
    const integrationList = [...integrations];
    const reason = integrationList.length > 0
      ? `Requires ${integrationList.join(', ')} integration.`
      : 'Requires additional paired services or tools.';
    return {
      state: 'needs_integration',
      label: TEMPLATE_READINESS_LABELS.needs_integration,
      reason,
      providerCapability,
      requiredTools: requirements.tools,
      missingTools,
      missingEvents,
      requiredIntegrations: integrationList,
      missingAccounts: [],
      unavailableOptionalSteps,
    };
  }

  const isDemoMode =
    providerCapability.state === 'demo' ||
    isExplicitDemoOption ||
    isDemoDiscovery;

  // Never classify a template requiring external connector tools as "Ready to activate"
  // unless live discovery (or explicit liveConnectTools) verified every required tool.
  // When discovery is absent, failed, empty, partial, or reported a non-live runtimeMode
  // (e.g. "catalog"), classify as "Configure accounts" so readiness never contradicts
  // "Configuration required".
  if (requirements.tools.length > 0) {
    const missingLiveTools = requirements.tools.filter(tool => !liveToolNames.has(tool));
    const allowUnverifiedDemo = isExplicitDemoOption && discovery === null && !isUnverifiedMode;
    if (missingLiveTools.length > 0 && !allowUnverifiedDemo) {
      const missingAccountNames = new Set<string>();
      for (const tool of missingLiveTools) {
        missingAccountNames.add(appName(connectorSlugForTool(tool)));
      }
      if (requirements.secretRefs.length > 0) {
        missingAccountNames.add('Signing or API credentials');
      }
      const accountList = [...missingAccountNames];
      const reason =
        discovery?.status === 'failed'
          ? 'Live Connect discovery failed. Configure provider credentials and scopes before activating.'
          : discovery?.status === 'empty'
            ? 'Live Connect discovery returned 0 tools. Configure provider credentials and scopes before activating.'
            : isUnverifiedMode
              ? `Connect discovery reported non-live runtime mode ("${effectiveRuntimeMode}"). Configure ${accountList.join(', ')} credentials and scopes before activating.`
              : discovery === null || discovery.status === 'unknown'
                ? `Configure ${accountList.join(', ')} credentials and verify live Connect discovery before activating.`
                : `Configure ${accountList.join(', ')} in Connect before activating.`;
      return {
        state: 'needs_account',
        label: TEMPLATE_READINESS_LABELS.needs_account,
        reason,
        providerCapability,
        requiredTools: requirements.tools,
        missingTools: [],
        missingEvents: [],
        requiredIntegrations: [],
        missingAccounts: accountList,
        unavailableOptionalSteps: [],
      };
    }
  }

  const connectedAccounts = options.connectedAccounts;
  if (Array.isArray(connectedAccounts)) {
    const accountList = findMissingConnectedAccounts(requirements.tools, requirements.secretRefs, connectedAccounts);
    if (accountList.length > 0) {
      return {
        state: 'needs_account',
        label: TEMPLATE_READINESS_LABELS.needs_account,
        reason: `Connect ${accountList.join(', ')} before activating.`,
        providerCapability,
        requiredTools: requirements.tools,
        missingTools: [],
        missingEvents: [],
        requiredIntegrations: [],
        missingAccounts: accountList,
        unavailableOptionalSteps: [],
      };
    }
  } else if (requirements.secretRefs.length > 0) {
    return {
      state: 'needs_account',
      label: TEMPLATE_READINESS_LABELS.needs_account,
      reason: 'Configure signing or API credentials before activating.',
      providerCapability,
      requiredTools: requirements.tools,
      missingTools: [],
      missingEvents: [],
      requiredIntegrations: [],
      missingAccounts: ['Signing or API credentials'],
      unavailableOptionalSteps: [],
    };
  }

  if (isDemoMode) {
    return {
      state: 'ready_to_simulate',
      label: TEMPLATE_READINESS_LABELS.ready_to_simulate,
      reason:
        'All required tools are available in simulated demo mode (simulated fixtures only — no live external writes).',
      providerCapability,
      requiredTools: requirements.tools,
      missingTools: [],
      missingEvents: [],
      requiredIntegrations: [],
      missingAccounts: [],
      unavailableOptionalSteps: [],
    };
  }

  const readyReason =
    requirements.tools.length === 0
      ? 'Uses only built-in workflow steps; no external connector tools required.'
      : 'All required tools are verified by live Connect discovery.';

  return {
    state: 'ready',
    label: TEMPLATE_READINESS_LABELS.ready,
    reason: readyReason,
    providerCapability,
    requiredTools: requirements.tools,
    missingTools: [],
    missingEvents: [],
    requiredIntegrations: [],
    missingAccounts: [],
    unavailableOptionalSteps: [],
  };
}

export function sortTemplatesByReadiness<T extends { readonly slug: string }>(
  templates: readonly T[],
  readinessBySlug: ReadonlyMap<string, TemplateReadinessAssessment>,
): T[] {
  return [...templates].sort((a, b) => {
    const orderA = TEMPLATE_READINESS_ORDER[readinessBySlug.get(a.slug)?.state ?? 'ready'];
    const orderB = TEMPLATE_READINESS_ORDER[readinessBySlug.get(b.slug)?.state ?? 'ready'];
    return orderA - orderB;
  });
}

export const DEFAULT_STUDIO_MANIFESTS: readonly ExtensionManifest[] =
  PROVIDER_MANIFESTS as unknown as readonly ExtensionManifest[];

const CATALOG_MANIFESTS: readonly ExtensionManifest[] =
  BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[];

let cachedCatalogToolHashes: ReadonlyMap<string, string> | null = null;

function catalogToolHashes(): ReadonlyMap<string, string> {
  if (!cachedCatalogToolHashes) {
    const descriptors = createEstateExtensionRegistry('catalog').exportConnectToolDescriptors();
    cachedCatalogToolHashes = new Map(
      Object.entries(descriptors).map(([name, descriptor]) => [name, descriptor.schemaHash]),
    );
  }
  return cachedCatalogToolHashes;
}

function buildCapabilityStep(
  manifest: ExtensionManifest,
  kind: CapabilityStepKind,
  item: { readonly id: string; readonly title: string; readonly description?: string },
  operation: string,
): OptionalCapabilityStep {
  const plain = Object.hasOwn(PLAIN_STEPS, item.id) ? PLAIN_STEPS[item.id] : undefined;
  const known = appName(manifest.appSlug);
  const label = known === manifest.appSlug ? manifest.title : known;
  return {
    id: item.id,
    kind,
    appSlug: manifest.appSlug,
    appName: label,
    name: plain?.name ?? item.title,
    text: plain?.text ?? item.description ?? '',
    operation,
    schemaHash: kind === 'event' ? undefined : catalogToolHashes().get(operation),
  };
}

function collectAvailableKeys(
  manifests: readonly ExtensionManifest[],
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): { readonly events: ReadonlySet<string>; readonly tools: ReadonlySet<string> } {
  const events = new Set<string>();
  const tools = new Set<string>();
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== 'object') continue;
    for (const trigger of Array.isArray(manifest.triggers) ? manifest.triggers : []) {
      if (typeof trigger?.eventName === 'string') events.add(trigger.eventName);
    }
    for (const query of Array.isArray(manifest.queries) ? manifest.queries : []) {
      const op = query?.connectToolName ?? query?.toolOrOperation;
      if (typeof op === 'string') tools.add(op);
    }
    for (const action of Array.isArray(manifest.actions) ? manifest.actions : []) {
      const op = action?.connectToolName ?? action?.toolOrOperation;
      if (typeof op === 'string') tools.add(op);
    }
  }
  for (const tool of liveConnectTools) {
    if (typeof tool?.name === 'string' && tool.name.trim()) tools.add(tool.name.trim());
  }
  return { events, tools };
}

export function listUnavailableOptionalStepsForManifest(
  manifest: ExtensionManifest,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): readonly OptionalCapabilityStep[] {
  const catalog = CATALOG_MANIFESTS.find(entry => entry.appSlug === manifest.appSlug);
  if (!catalog) return [];
  const available = collectAvailableKeys([manifest], liveConnectTools);
  const missing: OptionalCapabilityStep[] = [];
  for (const trigger of catalog.triggers) {
    if (!available.events.has(trigger.eventName)) {
      missing.push(buildCapabilityStep(catalog, 'event', trigger, trigger.eventName));
    }
  }
  for (const query of catalog.queries) {
    const op = query.connectToolName ?? query.toolOrOperation;
    if (!available.tools.has(op)) {
      missing.push(buildCapabilityStep(catalog, 'lookup', query, op));
    }
  }
  for (const action of catalog.actions) {
    const op = action.connectToolName ?? action.toolOrOperation;
    if (!available.tools.has(op)) {
      missing.push(buildCapabilityStep(catalog, 'action', action, op));
    }
  }
  return missing;
}

export function listUnavailableOptionalSteps(
  availableManifests: readonly ExtensionManifest[] = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): readonly OptionalCapabilityStep[] {
  const available = collectAvailableKeys(availableManifests, liveConnectTools);
  const missing: OptionalCapabilityStep[] = [];
  for (const catalog of CATALOG_MANIFESTS) {
    for (const trigger of catalog.triggers) {
      if (!available.events.has(trigger.eventName)) {
        missing.push(buildCapabilityStep(catalog, 'event', trigger, trigger.eventName));
      }
    }
    for (const query of catalog.queries) {
      const op = query.connectToolName ?? query.toolOrOperation;
      if (!available.tools.has(op)) {
        missing.push(buildCapabilityStep(catalog, 'lookup', query, op));
      }
    }
    for (const action of catalog.actions) {
      const op = action.connectToolName ?? action.toolOrOperation;
      if (!available.tools.has(op)) {
        missing.push(buildCapabilityStep(catalog, 'action', action, op));
      }
    }
  }
  return missing;
}

function asNodeList(value: unknown): StudioNode[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is StudioNode => Boolean(entry) && typeof entry === 'object');
  }
  if (value && typeof value === 'object' && Array.isArray((value as { nodes?: unknown }).nodes)) {
    return asNodeList((value as { nodes: unknown }).nodes);
  }
  return [];
}

function nestedNodeLists(node: StudioNode): StudioNode[][] {
  const lists: StudioNode[][] = [asNodeList(node.body), asNodeList(node.definition), asNodeList(node.nodes)];
  if (Array.isArray(node.branches)) {
    for (const branch of node.branches) lists.push(asNodeList(branch));
  }
  return lists;
}

export function inspectFlowUnavailableOptionalSteps(
  flow: Pick<StudioFlow, 'trigger' | 'nodes'>,
  availableManifests: readonly ExtensionManifest[] = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): readonly UnavailableOptionalStepUsage[] {
  const unavailable = listUnavailableOptionalSteps(availableManifests, liveConnectTools);
  if (unavailable.length === 0) return [];
  const byEvent = new Map<string, OptionalCapabilityStep>();
  const byTool = new Map<string, OptionalCapabilityStep>();
  for (const step of unavailable) {
    if (step.kind === 'event') byEvent.set(step.operation, step);
    else byTool.set(step.operation, step);
  }

  const hits = new Map<
    string,
    { readonly step: OptionalCapabilityStep; readonly nodeIds: Set<string>; readonly ownerNodeIds: Set<string> }
  >();
  const record = (step: OptionalCapabilityStep, nodeId: string, ownerNodeId: string) => {
    const existing = hits.get(step.id);
    if (existing) {
      existing.nodeIds.add(nodeId);
      existing.ownerNodeIds.add(ownerNodeId);
    } else {
      hits.set(step.id, { step, nodeIds: new Set([nodeId]), ownerNodeIds: new Set([ownerNodeId]) });
    }
  };

  if (flow.trigger && flow.trigger.type === 'connections_event' && typeof flow.trigger.eventName === 'string') {
    const missingEvent = byEvent.get(flow.trigger.eventName);
    if (missingEvent) {
      const triggerId = typeof flow.trigger.id === 'string' && flow.trigger.id ? flow.trigger.id : 'start';
      record(missingEvent, triggerId, triggerId);
    }
  }

  const visit = (nodes: readonly StudioNode[], ownerNodeId: string | undefined, depth: number) => {
    if (depth > 8) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const nodeId = typeof node.id === 'string' && node.id ? node.id : 'step';
      const owner = ownerNodeId ?? nodeId;
      if (typeof node.tool === 'string') {
        const missingTool = byTool.get(node.tool);
        if (missingTool) record(missingTool, nodeId, owner);
      }
      if (Array.isArray(node.allowedTools)) {
        for (const allowed of node.allowedTools) {
          if (typeof allowed === 'string') {
            const missingTool = byTool.get(allowed);
            if (missingTool) record(missingTool, nodeId, owner);
          }
        }
      }
      for (const childList of nestedNodeLists(node)) {
        visit(childList, owner, depth + 1);
      }
    }
  };

  visit(Array.isArray(flow.nodes) ? flow.nodes : [], undefined, 0);

  return [...hits.values()].map(({ step, nodeIds, ownerNodeIds }) => ({
    id: step.id,
    kind: step.kind,
    appSlug: step.appSlug,
    appName: step.appName,
    name: step.name,
    operation: step.operation,
    nodeIds: [...nodeIds],
    ownerNodeIds: [...ownerNodeIds],
  }));
}

export function inspectTemplateCapabilities(
  template: Pick<FlowTemplateDescriptor, 'definition'>,
  availableManifests: readonly ExtensionManifest[] = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): TemplateCapabilitySummary {
  const definition = template.definition as unknown as Pick<StudioFlow, 'trigger' | 'nodes'> | undefined;
  const unavailableOptionalSteps = definition
    ? inspectFlowUnavailableOptionalSteps(definition, availableManifests, liveConnectTools)
    : [];
  return {
    unavailableOptionalSteps,
    hasUnavailableOptionalSteps: unavailableOptionalSteps.length > 0,
  };
}
