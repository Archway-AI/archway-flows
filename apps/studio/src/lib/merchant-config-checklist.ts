import {
  exportTop25ConnectTools,
  type ExtensionManifest,
  type FlowTemplateDescriptor,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import { appName } from './app-names';
import {
  classifyTemplateReadiness,
  DEFAULT_STUDIO_MANIFESTS,
  normalizeConnectDiscovery,
  type ConnectToolsDiscoveryInput,
  type LiveConnectDiscoveryInfo,
  type ProviderCapabilityState,
  type TemplateReadinessAccount,
  type TemplateReadinessState,
} from './capabilities';
import { readRunMode } from './run-mode';
import { stepName } from './run-words';
import type { StudioFlow, StudioNode } from './types';

export type MerchantPlaceholderCategory = 'slack_channel' | 'email_address';

export interface MerchantPlaceholderDefault {
  readonly nodeId: string;
  readonly ownerId: string;
  readonly nodeLabel: string;
  readonly parentNodeLabel?: string;
  readonly fieldPath: string;
  readonly fieldLabel: string;
  readonly currentValue: string;
  readonly category: MerchantPlaceholderCategory;
  readonly suggestion: string;
}

export interface PreActivationStepItem {
  readonly nodeId: string;
  readonly ownerId: string;
  readonly nodeLabel: string;
  readonly parentNodeLabel?: string;
  readonly type: string;
  readonly tool?: string;
  readonly sideEffects?: string;
  readonly method?: string;
}

export interface PreActivationProviderSummary {
  readonly state: ProviderCapabilityState;
  readonly label: string;
  readonly capabilityLabel: string;
  readonly readinessState: TemplateReadinessState;
  readonly readinessLabel: string;
  readonly reason: string;
  readonly requiredTools: readonly string[];
  readonly missingTools: readonly string[];
  readonly unsupportedTools: readonly string[];
  readonly missingAccounts: readonly string[];
}

export interface PreActivationSummary {
  readonly externalWriteSteps: readonly PreActivationStepItem[];
  readonly approvalGates: readonly PreActivationStepItem[];
  readonly placeholderDefaults: readonly MerchantPlaceholderDefault[];
  readonly providerState: PreActivationProviderSummary;
  readonly requiredAccounts: readonly string[];
}

export interface PreActivationDiscoveryOptions {
  readonly liveDiscovery?: LiveConnectDiscoveryInfo | null;
  readonly discovery?: ConnectToolsDiscoveryInput | null;
  readonly liveConnectTools?: readonly PinnedConnectToolDescriptor[];
  readonly availableManifests?: readonly ExtensionManifest[];
  readonly connectedAccounts?: readonly TemplateReadinessAccount[] | null;
  readonly standaloneMode?: boolean;
  readonly demoMode?: boolean;
  readonly runtimeMode?: 'live' | 'demo' | 'catalog' | string;
}

export type PreActivationDiscoveryInput =
  | LiveConnectDiscoveryInfo
  | ConnectToolsDiscoveryInput
  | PreActivationDiscoveryOptions
  | null
  | undefined;

export const SAMPLE_SLACK_CHANNELS: ReadonlySet<string> = new Set([
  '#ops-orders',
  '#ops-fulfillment',
  '#ops-inventory',
  '#ops-billing',
  '#ops-experiments',
  '#ops-support',
  '#ops-returns',
  '#ops-vip',
  '#ops-alerts',
  '#ops-escalations',
  '#ops-triage',
  '#ops-disputes',
  '#alerts',
  '#ops',
]);

export const PRE_ACTIVATION_PROVIDER_LABELS: Readonly<Record<ProviderCapabilityState, string>> = {
  connected: 'Connected',
  demo: 'Demo mode',
  configuration_required: 'Configuration required',
  unsupported: 'External integration required',
};

const SKIPPED_NODE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'type',
  'tool',
  'schemaHash',
  'title',
  'name',
  'description',
  'notes',
  'position',
  'ui',
  'sideEffects',
  'runMode',
  'risk',
  'onError',
  'retry',
  'timeoutMs',
  'maxTokens',
  'temperature',
  'maxCostUsd',
  'inputSchema',
  'outputSchema',
  'migrationPlaceholder',
  'placeholder',
  'suggestedConnectTool',
  'manualReviewRequired',
  'manualReviewReasons',
  'manualReviewReason',
  'migrationNote',
  'approximatedFrom',
  'sourceTrigger',
  'code',
  'condition',
  'cases',
  'filter',
  'warrantRef',
  'idempotencyKey',
  'governedTool',
  'governedSchemaHash',
  'ledgerAction',
  'eventName',
  'provider',
  'cron',
  'timezone',
  'webhookSecretRef',
  'nodes',
  'definition',
  'branches',
]);

const URL_KEY_RE = /(?:^|[_-])(?:url|uri|endpoint|webhook|href)(?:$|[_-])|Url$|Uri$/i;
const CHANNEL_KEY_RE = /(?:^|[_-])channel(?:$|[_-]|id$|name$)|Channel(?:Id|Name)?$/i;
const SAMPLE_OPS_SLACK_CHANNEL_RE = /^#ops-[a-z0-9][a-z0-9_-]*$/i;
const EMAIL_CANDIDATE_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const HTTP_URL_PREFIX_RE = /^https?:\/\//i;
const READ_ONLY_TOOL_VERB_RE =
  /(?:^|[._-])(?:get|list|search|find|read|fetch|query|count|lookup|retrieve|describe|check|stats|verify|validate|inspect)(?:[_-]|$)/i;
const SAFE_HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

let cachedTop25Tools: ReadonlyMap<string, { readonly sideEffects: string; readonly readOnlyHint?: boolean }> | null = null;

function knownTop25Tools(): ReadonlyMap<string, { readonly sideEffects: string; readonly readOnlyHint?: boolean }> {
  if (!cachedTop25Tools) {
    cachedTop25Tools = new Map(
      exportTop25ConnectTools().map(tool => [
        tool.name,
        { sideEffects: tool.sideEffects, readOnlyHint: tool.annotations?.readOnlyHint },
      ]),
    );
  }
  return cachedTop25Tools;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSpecialRefObject(value: Record<string, unknown>): boolean {
  return (
    typeof value.$expr === 'string' ||
    typeof value.$secretRef === 'string' ||
    isRecord(value.$blobRef)
  );
}

function isNodeArray(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.type === 'string')
  );
}

function isStructuralBody(node: Record<string, unknown>): boolean {
  if (node.type === 'for_each') return true;
  if (node.type === 'http_request' || node.type === 'respond_to_webhook') return false;
  if (isRecord(node.body) && Array.isArray(node.body.nodes)) return true;
  if (isNodeArray(node.body)) return true;
  return false;
}

function resolveNodeLabel(node: Record<string, unknown>, fallbackId: string): string {
  if (typeof node.title === 'string' && node.title.trim()) return node.title.trim();
  if (typeof node.name === 'string' && node.name.trim()) return node.name.trim();
  return stepName(fallbackId);
}

function formatFieldLabel(leafKey: string, category: MerchantPlaceholderCategory): string {
  const normalized = leafKey.replace(/\[\d+\]$/, '').trim();
  const lower = normalized.toLowerCase();
  if (
    lower === 'channel' ||
    lower === 'channel_id' ||
    lower === 'channelid' ||
    lower === 'slack_channel' ||
    lower === 'slackchannel'
  ) {
    return 'Slack channel';
  }
  if (
    lower === 'from' ||
    lower === 'from_email' ||
    lower === 'fromemail' ||
    lower === 'sender' ||
    lower === 'sender_email' ||
    lower === 'senderemail'
  ) {
    return 'Sender email';
  }
  if (
    lower === 'to' ||
    lower === 'to_email' ||
    lower === 'toemail' ||
    lower === 'recipient' ||
    lower === 'recipients' ||
    lower === 'recipient_email' ||
    lower === 'recipientemail'
  ) {
    return 'Recipient email';
  }
  if (lower === 'reply_to' || lower === 'replyto') return 'Reply-to email';
  if (lower === 'cc') return 'CC email';
  if (lower === 'bcc') return 'BCC email';
  if (lower === 'toaddresspattern' || lower === 'to_address_pattern') return 'Inbound email address';
  if (!normalized) return category === 'slack_channel' ? 'Slack channel' : 'Email address';
  const spaced = normalized
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .trim()
    .toLowerCase();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : 'Configuration value';
}

function isPlaceholderEmailDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  if (lower === 'example' || lower.endsWith('.example')) return true;
  if (
    lower === 'example.com' ||
    lower.endsWith('.example.com') ||
    lower === 'example.org' ||
    lower.endsWith('.example.org') ||
    lower === 'example.net' ||
    lower.endsWith('.example.net')
  ) {
    return true;
  }
  return false;
}

function isSampleSlackChannelName(normalizedWithHash: string): boolean {
  return SAMPLE_SLACK_CHANNELS.has(normalizedWithHash) || SAMPLE_OPS_SLACK_CHANNEL_RE.test(normalizedWithHash);
}

function detectSampleSlackChannel(raw: string, leafKey: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (isSampleSlackChannelName(lower)) return trimmed;
  if (CHANNEL_KEY_RE.test(leafKey) && !lower.startsWith('#') && isSampleSlackChannelName(`#${lower}`)) {
    return trimmed;
  }
  return null;
}

function detectPlaceholderEmails(raw: string, leafKey: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || URL_KEY_RE.test(leafKey) || HTTP_URL_PREFIX_RE.test(trimmed)) return [];
  const matches = trimmed.match(EMAIL_CANDIDATE_RE);
  if (!matches) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const candidate of matches) {
    const at = candidate.lastIndexOf('@');
    if (at <= 0) continue;
    const domain = candidate.slice(at + 1);
    if (!isPlaceholderEmailDomain(domain)) continue;
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(candidate);
  }
  return found;
}

interface WalkedNode {
  readonly node: Record<string, unknown>;
  readonly nodeId: string;
  readonly ownerId: string;
  readonly nodeLabel: string;
  readonly parentNodeLabel?: string;
  readonly isTrigger: boolean;
  readonly parentSkipped: boolean;
}

function walkFlowNodes(
  flow: Pick<StudioFlow, 'trigger' | 'nodes'> | { readonly trigger?: unknown; readonly nodes?: unknown } | null | undefined,
): WalkedNode[] {
  const visited: WalkedNode[] = [];
  if (!flow || typeof flow !== 'object') return visited;

  const visitTrigger = (
    trigger: unknown,
    ownerId: string | undefined,
    parentNodeLabel: string | undefined,
    parentSkipped: boolean,
  ): void => {
    if (!isRecord(trigger)) return;
    const triggerId = typeof trigger.id === 'string' && trigger.id.trim() ? trigger.id.trim() : 'start';
    const label =
      typeof trigger.title === 'string' && trigger.title.trim()
        ? trigger.title.trim()
        : typeof trigger.name === 'string' && trigger.name.trim()
          ? trigger.name.trim()
          : ownerId
            ? `${stepName(triggerId)} trigger`
            : 'Start';
    visited.push({
      node: trigger,
      nodeId: triggerId,
      ownerId: ownerId ?? triggerId,
      nodeLabel: label,
      ...(parentNodeLabel ? { parentNodeLabel } : {}),
      isTrigger: true,
      parentSkipped,
    });
  };

  visitTrigger(flow.trigger, undefined, undefined, false);

  const visitList = (
    list: readonly unknown[],
    ownerId: string | undefined,
    parentNodeLabel: string | undefined,
    parentSkipped: boolean,
    depth: number,
  ): void => {
    if (depth > 8) return;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!isRecord(entry)) continue;
      const nodeId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `step_${index + 1}`;
      const currentOwner = ownerId ?? nodeId;
      const nodeLabel = resolveNodeLabel(entry, nodeId);
      const nextParentLabel = parentNodeLabel ?? nodeLabel;
      const skipped = parentSkipped || readRunMode(entry) === 'draft';

      visited.push({
        node: entry,
        nodeId,
        ownerId: currentOwner,
        nodeLabel,
        ...(parentNodeLabel ? { parentNodeLabel } : {}),
        isTrigger: false,
        parentSkipped: skipped,
      });

      if (isStructuralBody(entry)) {
        if (Array.isArray(entry.body)) {
          visitList(entry.body, currentOwner, nextParentLabel, skipped, depth + 1);
        } else if (isRecord(entry.body) && Array.isArray(entry.body.nodes)) {
          visitList(entry.body.nodes, currentOwner, nextParentLabel, skipped, depth + 1);
        }
      }
      if (isRecord(entry.definition)) {
        visitTrigger(entry.definition.trigger, currentOwner, nextParentLabel, skipped);
        if (Array.isArray(entry.definition.nodes)) {
          visitList(entry.definition.nodes, currentOwner, nextParentLabel, skipped, depth + 1);
        }
      }
      if (Array.isArray(entry.nodes)) {
        visitList(entry.nodes, currentOwner, nextParentLabel, skipped, depth + 1);
      }
      if (Array.isArray(entry.branches)) {
        for (const branch of entry.branches) {
          if (Array.isArray(branch)) {
            visitList(branch, currentOwner, nextParentLabel, skipped, depth + 1);
          } else if (isRecord(branch) && Array.isArray(branch.nodes)) {
            visitList(branch.nodes, currentOwner, nextParentLabel, skipped, depth + 1);
          }
        }
      }
    }
  };

  if (Array.isArray(flow.nodes)) {
    visitList(flow.nodes, undefined, undefined, false, 0);
  }
  return visited;
}

/**
 * Walks every step in a workflow (including `for_each.body`, `parallel.branches`,
 * and embedded `subflow` definitions) and detects sample merchant configuration
 * defaults such as sample Slack channels (`#ops-*`, `#alerts`, `#ops`) and
 * `.example` / `@example.com` email addresses (`billing@store.example`,
 * `concierge@store.example`, etc.).
 */
export function scanMerchantPlaceholderDefaults(
  flow: Pick<StudioFlow, 'trigger' | 'nodes'> | { readonly trigger?: unknown; readonly nodes?: unknown } | null | undefined,
): MerchantPlaceholderDefault[] {
  const results: MerchantPlaceholderDefault[] = [];
  const seen = new Set<string>();

  const pushFinding = (item: MerchantPlaceholderDefault): void => {
    const key = `${item.ownerId}\u0000${item.nodeId}\u0000${item.fieldPath}\u0000${item.category}\u0000${item.currentValue.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(item);
  };

  const scanValue = (
    value: unknown,
    path: string,
    leafKey: string,
    entry: WalkedNode,
    depth: number,
  ): void => {
    if (depth > 12 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const sampleChannel = detectSampleSlackChannel(value, leafKey);
      if (sampleChannel) {
        pushFinding({
          nodeId: entry.nodeId,
          ownerId: entry.ownerId,
          nodeLabel: entry.nodeLabel,
          ...(entry.parentNodeLabel ? { parentNodeLabel: entry.parentNodeLabel } : {}),
          fieldPath: path,
          fieldLabel: formatFieldLabel(leafKey, 'slack_channel'),
          currentValue: sampleChannel,
          category: 'slack_channel',
          suggestion: `Replace sample channel "${sampleChannel}" with your team's real Slack channel before activating.`,
        });
      }
      for (const sampleEmail of detectPlaceholderEmails(value, leafKey)) {
        pushFinding({
          nodeId: entry.nodeId,
          ownerId: entry.ownerId,
          nodeLabel: entry.nodeLabel,
          ...(entry.parentNodeLabel ? { parentNodeLabel: entry.parentNodeLabel } : {}),
          fieldPath: path,
          fieldLabel: formatFieldLabel(leafKey, 'email_address'),
          currentValue: sampleEmail,
          category: 'email_address',
          suggestion: `Replace sample email "${sampleEmail}" with your store's verified email address before activating.`,
        });
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let idx = 0; idx < value.length; idx += 1) {
        scanValue(value[idx], `${path}[${idx}]`, leafKey, entry, depth + 1);
      }
      return;
    }
    if (isRecord(value)) {
      if (isSpecialRefObject(value)) return;
      for (const [key, child] of Object.entries(value)) {
        if (key === 'schemaHash' || key === 'inputSchema' || key === 'outputSchema') continue;
        const childPath = path ? `${path}.${key}` : key;
        scanValue(child, childPath, key, entry, depth + 1);
      }
    }
  };

  for (const entry of walkFlowNodes(flow)) {
    const bodyIsStructural = isStructuralBody(entry.node);
    for (const [key, child] of Object.entries(entry.node)) {
      if (SKIPPED_NODE_KEYS.has(key)) continue;
      if (key === 'body' && bodyIsStructural) continue;
      scanValue(child, key, key, entry, 0);
    }
  }

  return results;
}

function isLiveDiscoveryInfo(value: unknown): value is LiveConnectDiscoveryInfo {
  if (!isRecord(value)) return false;
  return (
    value.status === 'unknown' ||
    value.status === 'live' ||
    value.status === 'demo' ||
    value.status === 'empty' ||
    value.status === 'failed'
  );
}

function isDiscoveryOptionsWrapper(value: unknown): value is PreActivationDiscoveryOptions {
  if (!isRecord(value)) return false;
  return (
    'liveDiscovery' in value ||
    'discovery' in value ||
    'liveConnectTools' in value ||
    'availableManifests' in value ||
    'connectedAccounts' in value ||
    'standaloneMode' in value
  );
}

function resolveDiscoveryOptions(input: PreActivationDiscoveryInput): {
  readonly liveDiscovery: LiveConnectDiscoveryInfo | null;
  readonly liveConnectTools: readonly PinnedConnectToolDescriptor[];
  readonly availableManifests: readonly ExtensionManifest[];
  readonly connectedAccounts?: readonly TemplateReadinessAccount[] | null;
  readonly standaloneMode: boolean;
  readonly demoMode?: boolean;
  readonly runtimeMode?: string;
} {
  if (!input) {
    return {
      liveDiscovery: null,
      liveConnectTools: [],
      availableManifests: DEFAULT_STUDIO_MANIFESTS,
      standaloneMode: true,
    };
  }
  if (isLiveDiscoveryInfo(input)) {
    return {
      liveDiscovery: input,
      liveConnectTools: input.tools,
      availableManifests: DEFAULT_STUDIO_MANIFESTS,
      standaloneMode: true,
      ...(input.demoMode !== undefined ? { demoMode: input.demoMode } : {}),
      ...(input.runtimeMode !== undefined ? { runtimeMode: input.runtimeMode } : {}),
    };
  }
  if (isDiscoveryOptionsWrapper(input)) {
    const liveDiscovery =
      input.liveDiscovery !== undefined
        ? input.liveDiscovery
        : input.discovery !== undefined
          ? normalizeConnectDiscovery(input.discovery)
          : null;
    const liveConnectTools = input.liveConnectTools ?? liveDiscovery?.tools ?? [];
    return {
      liveDiscovery,
      liveConnectTools,
      availableManifests: input.availableManifests ?? DEFAULT_STUDIO_MANIFESTS,
      ...(input.connectedAccounts !== undefined ? { connectedAccounts: input.connectedAccounts } : {}),
      standaloneMode: input.standaloneMode ?? true,
      ...(input.demoMode !== undefined ? { demoMode: input.demoMode } : {}),
      ...(input.runtimeMode !== undefined ? { runtimeMode: input.runtimeMode } : {}),
    };
  }
  const normalized = normalizeConnectDiscovery(input);
  return {
    liveDiscovery: normalized,
    liveConnectTools: normalized.tools,
    availableManifests: DEFAULT_STUDIO_MANIFESTS,
    standaloneMode: true,
    ...(normalized.demoMode !== undefined ? { demoMode: normalized.demoMode } : {}),
    ...(normalized.runtimeMode !== undefined ? { runtimeMode: normalized.runtimeMode } : {}),
  };
}

function connectorSlugForToolName(toolName: string): string {
  const normalized = toolName.trim().toLowerCase();
  if (normalized.startsWith('google_sheets_')) return 'google_sheets';
  if (normalized.startsWith('loop_returns_')) return 'loop_returns';
  if (normalized.startsWith('http_webhook_')) return 'http_webhook';
  return normalized.split(/[._:-]/)[0] ?? normalized;
}

function isReadOnlyToolName(
  toolName: string,
  liveToolMap: ReadonlyMap<string, PinnedConnectToolDescriptor>,
): boolean {
  const live = liveToolMap.get(toolName);
  if (live) {
    const raw = live as unknown as Record<string, unknown>;
    if (typeof raw.sideEffects === 'string') return raw.sideEffects === 'none';
    if (isRecord(raw.annotations) && typeof raw.annotations.readOnlyHint === 'boolean') {
      return raw.annotations.readOnlyHint;
    }
  }
  const known = knownTop25Tools().get(toolName);
  if (known) {
    if (known.sideEffects === 'none') return true;
    if (known.sideEffects === 'idempotent' || known.sideEffects === 'non_idempotent') return false;
    if (typeof known.readOnlyHint === 'boolean') return known.readOnlyHint;
  }
  const slug = connectorSlugForToolName(toolName);
  const actionPart = toolName.toLowerCase().startsWith(slug)
    ? toolName.slice(slug.length).replace(/^[._:-]+/, '')
    : toolName;
  return READ_ONLY_TOOL_VERB_RE.test(actionPart);
}

function isExternalWriteNode(
  node: Record<string, unknown>,
  liveToolMap: ReadonlyMap<string, PinnedConnectToolDescriptor>,
): boolean {
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'approval') return false;
  if (typeof node.sideEffects === 'string' && node.sideEffects.trim()) {
    return node.sideEffects.trim().toLowerCase() !== 'none';
  }
  if (type === 'connect_tool' || type === 'tool' || type === 'action') {
    const tool = typeof node.tool === 'string' ? node.tool.trim() : '';
    if (!tool) return true;
    return !isReadOnlyToolName(tool, liveToolMap);
  }
  if (type === 'http_request') {
    if (typeof node.method === 'string' && node.method.trim()) {
      return !SAFE_HTTP_METHODS.has(node.method.trim().toUpperCase());
    }
    if (isRecord(node.method)) return true;
    return false;
  }
  if (type === 'agent' || type === 'agent_loop') {
    if (Array.isArray(node.allowedTools)) {
      return node.allowedTools.some(
        tool => typeof tool === 'string' && tool.trim() && !isReadOnlyToolName(tool.trim(), liveToolMap),
      );
    }
    return false;
  }
  return false;
}

function collectRequiredAccounts(
  walked: readonly WalkedNode[],
  requiredTools: readonly string[],
  missingAccounts: readonly string[],
): string[] {
  const accounts = new Set<string>();
  const addApp = (slug: string): void => {
    const clean = slug.trim().toLowerCase();
    if (!clean || clean === 'flows') return;
    const label = appName(clean);
    accounts.add(label === clean ? stepName(clean) : label);
  };

  for (const tool of requiredTools) {
    addApp(connectorSlugForToolName(tool));
  }
  for (const entry of walked) {
    if (entry.isTrigger) {
      if (typeof entry.node.provider === 'string' && entry.node.provider.trim()) {
        addApp(entry.node.provider);
      }
      if (entry.node.type === 'connections_event' && typeof entry.node.eventName === 'string') {
        const prefix = entry.node.eventName.split(/[._:/-]/)[0];
        if (prefix && prefix !== 'order' && prefix !== 'customer') {
          const named = appName(prefix);
          if (named !== prefix) accounts.add(named);
        }
      }
    }
    const scanSecrets = (value: unknown, depth: number): void => {
      if (depth > 12 || !value || typeof value !== 'object') return;
      if (!Array.isArray(value) && typeof (value as Record<string, unknown>).$secretRef === 'string') {
        const ref = (value as Record<string, unknown>).$secretRef as string;
        const match = /^connect:([^/]+)\//.exec(ref);
        if (match?.[1]) addApp(match[1]);
        else accounts.add('Signing or API credentials');
        return;
      }
      for (const child of Object.values(value)) scanSecrets(child, depth + 1);
    };
    const { body: _b, definition: _d, nodes: _n, branches: _br, ...own } = entry.node;
    scanSecrets(own, 0);
  }
  for (const missing of missingAccounts) {
    if (missing.trim()) accounts.add(missing.trim());
  }
  return [...accounts];
}

/**
 * Builds a pre-activation summary for a merchant reviewing a flow before
 * publishing: external write steps, approval gates (including nested loops and
 * subflows), sample placeholder defaults, required accounts, and provider
 * capability state from live Connect discovery.
 */
export function buildPreActivationSummary(
  flow: StudioFlow,
  discovery?: PreActivationDiscoveryInput,
): PreActivationSummary {
  const resolved = resolveDiscoveryOptions(discovery);
  const liveToolMap = new Map<string, PinnedConnectToolDescriptor>();
  for (const tool of resolved.liveConnectTools) {
    if (typeof tool?.name === 'string' && tool.name.trim()) {
      liveToolMap.set(tool.name.trim(), tool);
    }
  }

  const walked = walkFlowNodes(flow);
  const externalWriteSteps: PreActivationStepItem[] = [];
  const approvalGates: PreActivationStepItem[] = [];

  for (const entry of walked) {
    if (entry.isTrigger || entry.parentSkipped) continue;
    const type = typeof entry.node.type === 'string' ? entry.node.type : '';
    const tool = typeof entry.node.tool === 'string' && entry.node.tool.trim() ? entry.node.tool.trim() : undefined;
    const sideEffects =
      typeof entry.node.sideEffects === 'string' && entry.node.sideEffects.trim()
        ? entry.node.sideEffects.trim()
        : undefined;
    const method =
      typeof entry.node.method === 'string' && entry.node.method.trim()
        ? entry.node.method.trim().toUpperCase()
        : undefined;

    if (type === 'approval') {
      approvalGates.push({
        nodeId: entry.nodeId,
        ownerId: entry.ownerId,
        nodeLabel: entry.nodeLabel,
        ...(entry.parentNodeLabel ? { parentNodeLabel: entry.parentNodeLabel } : {}),
        type,
      });
      continue;
    }

    if (isExternalWriteNode(entry.node, liveToolMap)) {
      externalWriteSteps.push({
        nodeId: entry.nodeId,
        ownerId: entry.ownerId,
        nodeLabel: entry.nodeLabel,
        ...(entry.parentNodeLabel ? { parentNodeLabel: entry.parentNodeLabel } : {}),
        type,
        ...(tool ? { tool } : {}),
        ...(sideEffects ? { sideEffects } : {}),
        ...(method ? { method } : {}),
      });
    }
  }

  const placeholderDefaults = scanMerchantPlaceholderDefaults(flow);

  const readiness = classifyTemplateReadiness(
    { definition: flow as unknown as FlowTemplateDescriptor['definition'] },
    {
      availableManifests: resolved.availableManifests,
      liveConnectTools: resolved.liveConnectTools,
      liveDiscovery: resolved.liveDiscovery,
      ...(resolved.connectedAccounts !== undefined ? { connectedAccounts: resolved.connectedAccounts } : {}),
      standaloneMode: resolved.standaloneMode,
      ...(resolved.demoMode !== undefined ? { demoMode: resolved.demoMode } : {}),
      ...(resolved.runtimeMode !== undefined ? { runtimeMode: resolved.runtimeMode } : {}),
    },
  );
  const capability = readiness.providerCapability;
  const providerReason =
    readiness.requiredTools.length === 0 && readiness.state === 'ready'
      ? readiness.reason
      : capability.reason;

  const providerState: PreActivationProviderSummary = {
    state: capability.state,
    label: PRE_ACTIVATION_PROVIDER_LABELS[capability.state],
    capabilityLabel: capability.label,
    readinessState: readiness.state,
    readinessLabel: readiness.label,
    reason: providerReason,
    requiredTools: readiness.requiredTools,
    missingTools: readiness.missingTools,
    unsupportedTools: capability.unsupportedTools,
    missingAccounts: readiness.missingAccounts,
  };

  const requiredAccounts = collectRequiredAccounts(
    walked,
    readiness.requiredTools,
    readiness.missingAccounts,
  );

  return {
    externalWriteSteps,
    approvalGates,
    placeholderDefaults,
    providerState,
    requiredAccounts,
  };
}
