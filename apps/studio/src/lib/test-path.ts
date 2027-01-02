import { canonicalizeJson } from '@archwayai/flows-config';
import type { StudioDataSource, StudioFlow, StudioNode, StudioObservedNodeMetadata, StudioRunStep, StudioSingleStepSimulationResult } from './types';
import { captureNodeObservationIdentity, nodeIdentityMatches } from './upstream-schema';

export type NodePathState = 'on-path' | 'failed' | 'cancelled' | 'not-reached';

const ON_PATH_STATUSES = new Set(['succeeded', 'skipped', 'running', 'waiting', 'waiting_approval']);
const IN_PROGRESS_STATUSES = new Set(['running', 'waiting', 'waiting_approval']);
const SUCCESSFUL_RUN_STATUSES = new Set(['succeeded', 'completed']);

export function latestStepByNode(steps: readonly StudioRunStep[]): Map<string, StudioRunStep> {
  const map = new Map<string, StudioRunStep>();
  for (const step of steps) {
    const existing = map.get(step.nodeId);
    if (!existing || (step.attempt ?? 1) >= (existing.attempt ?? 1)) {
      map.set(step.nodeId, step);
    }
  }
  return map;
}

export function resolveNodePathState(
  step: StudioRunStep | undefined,
  options: { isTrigger?: boolean; hasRun?: boolean } = {},
): NodePathState {
  if (options.isTrigger && options.hasRun) return 'on-path';
  if (!step) return 'not-reached';
  if (step.status === 'failed') return 'failed';
  if (step.status === 'cancelled') return 'cancelled';
  return ON_PATH_STATUSES.has(step.status) ? 'on-path' : 'not-reached';
}

export interface TestPathContext {
  stepsByNode: ReadonlyMap<string, StudioRunStep>;
  triggerId: string;
  hasRun: boolean;
  failedBeforeExecution?: boolean;
  nodesById?: ReadonlyMap<string, StudioNode>;
  takenPortsByNode?: ReadonlyMap<string, ReadonlySet<TakenPort>>;
}

export interface TestPathEdge {
  source: string;
  target: string;
  port?: string | null;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function resolveTakenPort(step: StudioRunStep, nodeType: string | undefined): string | undefined {
  if (Boolean(step.outputTruncated)) return undefined;
  const type = nodeType ?? step.type;
  const output = readRecord(step.output);
  if (!output) {
    if (type === 'approval') return 'approved';
    if (type === 'hold_until') return 'matched';
    return undefined;
  }
  if ((type === 'switch' || type === 'branch') && typeof output.port === 'string') return output.port;
  if (type === 'branch') {
    const decision = typeof output.result === 'boolean' ? output.result : typeof output.matched === 'boolean' ? output.matched : undefined;
    if (decision !== undefined) return decision ? 'true' : 'false';
    if (output.branch === 'true' || output.branch === 'false') return output.branch;
    return undefined;
  }
  if (type === 'approval') {
    return output.decision === 'rejected' || output.decision === 'expired' ? output.decision : 'approved';
  }
  if (type === 'hold_until') {
    return output.timeout === true || output.matched === false ? 'timeout' : 'matched';
  }
  return undefined;
}

export const ANY_NON_ERROR_PORT: unique symbol = Symbol('any-non-error-port');
export type TakenPort = string | typeof ANY_NON_ERROR_PORT;
const ROUTING_NODE_TYPES = new Set(['branch', 'switch', 'approval', 'hold_until']);
const STRICT_ROUTING_NODE_TYPES = new Set(['branch', 'switch']);

function continuationPorts(nodeType: string | undefined): string[] {
  return nodeType === 'for_each' ? ['after_loop', 'done', 'out'] : ['out'];
}

export function resolveStepPorts(step: StudioRunStep, node: StudioNode | undefined): TakenPort[] {
  const nodeType = node?.type ?? step.type;
  if (step.status === 'failed') {
    const onError = readRecord(node?.onError);
    return onError?.strategy === 'continue' ? continuationPorts(nodeType) : ['error'];
  }
  if (resolveNodePathState(step) !== 'on-path' || IN_PROGRESS_STATUSES.has(step.status)) return [];
  const routing = nodeType !== undefined && ROUTING_NODE_TYPES.has(nodeType);
  if (routing && Boolean(step.outputTruncated)) return [];
  const taken = resolveTakenPort(step, nodeType);
  if (taken !== undefined) return [taken];
  return nodeType !== undefined && STRICT_ROUTING_NODE_TYPES.has(nodeType) ? [] : [ANY_NON_ERROR_PORT];
}

export function collectTakenPorts(
  steps: Iterable<StudioRunStep>,
  nodesById?: ReadonlyMap<string, StudioNode>,
): Map<string, Set<TakenPort>> {
  const map = new Map<string, Set<TakenPort>>();
  for (const step of steps) {
    const ports = map.get(step.nodeId) ?? new Set<TakenPort>();
    for (const port of resolveStepPorts(step, nodesById?.get(step.nodeId))) ports.add(port);
    map.set(step.nodeId, ports);
  }
  return map;
}

export function isPreExecutionFailure(input: {
  steps: readonly StudioRunStep[];
  runStatus?: string | undefined;
  errorSummary?: string | undefined;
}): boolean {
  return input.steps.length === 0 && (input.runStatus === 'failed' || Boolean(input.errorSummary));
}

export function runReachedTrigger(input: {
  steps: readonly StudioRunStep[];
  runStatus?: string | undefined;
  errorSummary?: string | undefined;
}): boolean {
  if (input.steps.length > 0) return true;
  return input.runStatus !== undefined && SUCCESSFUL_RUN_STATUSES.has(input.runStatus) && !input.errorSummary;
}

export function buildTestPathContext(input: {
  steps: readonly StudioRunStep[];
  triggerId: string;
  nodesById?: ReadonlyMap<string, StudioNode>;
  runStatus?: string | undefined;
  errorSummary?: string | undefined;
}): TestPathContext {
  const stepsByNode = latestStepByNode(input.steps);
  return {
    stepsByNode,
    triggerId: input.triggerId,
    hasRun: runReachedTrigger(input),
    failedBeforeExecution: isPreExecutionFailure(input),
    ...(input.nodesById ? { nodesById: input.nodesById } : {}),
    takenPortsByNode: collectTakenPorts(input.steps, input.nodesById),
  };
}

export function isEdgeOnPath(context: TestPathContext, edge: TestPathEdge): boolean {
  const { stepsByNode, triggerId, hasRun, nodesById } = context;
  const port = edge.port ?? 'out';
  if (resolveNodePathState(stepsByNode.get(edge.target)) === 'not-reached') return false;
  if (edge.source === triggerId) return hasRun && port !== 'error';
  const sourceStep = stepsByNode.get(edge.source);
  if (
    port === 'item' &&
    sourceStep?.status === 'failed' &&
    (nodesById?.get(edge.source)?.type ?? sourceStep.type) === 'for_each' &&
    stepsByNode.has(edge.target)
  ) {
    return true;
  }
  const ports =
    context.takenPortsByNode?.get(edge.source) ??
    (sourceStep ? new Set(resolveStepPorts(sourceStep, nodesById?.get(edge.source))) : undefined);
  if (!ports) return false;
  return ports.has(port) || (port !== 'error' && ports.has(ANY_NON_ERROR_PORT));
}

export function resolveSelectedStep(
  steps: readonly StudioRunStep[],
  nodeId: string,
  index: number | null,
  ownerOf: (nodeId: string) => string = id => id,
): StudioRunStep | undefined {
  if (!nodeId) return undefined;
  const chosen = index === null ? undefined : steps[index];
  if (chosen && (chosen.nodeId === nodeId || ownerOf(chosen.nodeId) === nodeId)) return chosen;
  return latestStepByNode(steps).get(nodeId);
}

export function shouldHighlightRunPath(input: {
  historical: boolean;
  dirty: boolean;
  runStepsSource: string | undefined;
  runVersionId: string | undefined;
  currentVersionId: string | undefined;
  dryRunMatchesDraft: boolean;
}): boolean {
  if (!input.historical) return input.dryRunMatchesDraft;
  return historicalRunMatchesDraft(input);
}

export type TestResultsView =
  | { kind: 'idle'; stale: boolean; pathState: undefined }
  | { kind: 'failed-before-execution'; pathState: 'failed'; errorSummary: string }
  | { kind: 'trigger-start'; pathState: NodePathState }
  | { kind: 'not-reached'; pathState: 'not-reached' }
  | { kind: 'step'; pathState: NodePathState; step: StudioRunStep };

export const PRE_EXECUTION_FAILURE_FALLBACK = 'The test run failed before any step ran.';

export function resolveTestResultsView(input: {
  active: boolean;
  stale: boolean;
  step: StudioRunStep | undefined;
  isTrigger: boolean;
  steps: readonly StudioRunStep[];
  runStatus?: string | undefined;
  errorSummary?: string | undefined;
}): TestResultsView {
  if (!input.active) return { kind: 'idle', stale: input.stale, pathState: undefined };
  if (isPreExecutionFailure(input)) {
    return {
      kind: 'failed-before-execution',
      pathState: 'failed',
      errorSummary: input.errorSummary || PRE_EXECUTION_FAILURE_FALLBACK,
    };
  }
  const hasRun = runReachedTrigger(input);
  if (!input.step && input.isTrigger) {
    return { kind: 'trigger-start', pathState: resolveNodePathState(undefined, { isTrigger: true, hasRun }) };
  }
  if (!input.step) return { kind: 'not-reached', pathState: 'not-reached' };
  return {
    kind: 'step',
    step: input.step,
    pathState: resolveNodePathState(input.step, { isTrigger: input.isTrigger, hasRun }),
  };
}

export type PinSource = 'dryRun' | 'historicalRun';

export function historicalRunMatchesDraft(input: {
  dirty: boolean;
  runStepsSource: string | undefined;
  runVersionId: string | undefined;
  currentVersionId: string | undefined;
}): boolean {
  return !input.dirty && input.runStepsSource === 'recorded' && input.runVersionId !== undefined && input.runVersionId === input.currentVersionId;
}

export function canPinFromSource(
  source: PinSource,
  compatibility: { dryRunMatchesDraft: boolean; historicalRunMatchesDraft: boolean },
): boolean {
  return source === 'dryRun' ? compatibility.dryRunMatchesDraft : compatibility.historicalRunMatchesDraft;
}

export function pinFeedbackKey(input: {
  runKey: string | undefined;
  stepIndex: number | null | undefined;
  nodeId: string;
}): string {
  const index = input.stepIndex === null || input.stepIndex === undefined || input.stepIndex < 0 ? 'latest' : String(input.stepIndex);
  return `${input.runKey ?? 'none'}:${index}:${input.nodeId}`;
}

export function pinRefusalMessage(source: PinSource): string {
  return source === 'dryRun'
    ? 'Automation changed since the last test. Test again before pinning this output.'
    : 'This run used a different version of the automation. Open a run from the current saved version to pin its output.';
}

function stableSerializePins(pins: Readonly<Record<string, unknown>> | undefined): string {
  const value = pins ?? {};
  try {
    return canonicalizeJson(value);
  } catch {
    return JSON.stringify(value, Object.keys(value).sort()) ?? '';
  }
}

export function shouldSyncPinsBeforeDryRun(
  localPins: Readonly<Record<string, unknown>> | undefined,
  persistedPins: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (persistedPins === null) return true;
  return stableSerializePins(localPins) !== stableSerializePins(persistedPins);
}

export function isDryRunStale(hasDryRun: boolean, matchesDraft: boolean): boolean {
  return hasDryRun && !matchesDraft;
}

export type WorkspaceShortcut = 'picker' | 'undo' | 'redo';

export function resolveWorkspaceShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}): WorkspaceShortcut | null {
  if (!event.metaKey && !event.ctrlKey) return null;
  const key = event.key.toLowerCase();
  if (key === 'k') return 'picker';
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y') return 'redo';
  return null;
}

export function shouldHandleWorkspaceShortcut(
  shortcut: WorkspaceShortcut,
  target: { isBody: boolean; insideWorkspace: boolean; editable: boolean },
): boolean {
  if (shortcut === 'picker') return target.insideWorkspace || target.isBody;
  if (target.editable) return false;
  return target.insideWorkspace;
}

export function computeDefinitionSignature(flow: StudioFlow): string {
  const { ui: _ui, pinData: _pinData, ...definition } = flow;
  try {
    return canonicalizeJson(definition);
  } catch {
    return JSON.stringify(definition) ?? '';
  }
}

export function computeStepTestSignature(flow: StudioFlow, nodeId: string): string {
  const upstreamPins = Object.entries(flow.pinData ?? {})
    .filter(([id]) => id !== nodeId)
    .sort(([a], [b]) => a.localeCompare(b));
  return `${computeDefinitionSignature(flow)}|${pinValueKey(upstreamPins)}`;
}

export type StepTestView = 'idle' | 'running' | 'current' | 'stale';

export function resolveStepTestView(
  state: { key: string; signature: string; running: boolean; result: unknown; error: string } | null,
  current: { key: string; signature: string },
): StepTestView {
  if (!state || state.key !== current.key) return 'idle';
  if (state.running) return 'running';
  if (state.result === null && !state.error) return 'idle';
  return state.signature === current.signature ? 'current' : 'stale';
}

export function dryRunMatchesDraft(simulatedSignature: string | undefined, currentSignature: string): boolean {
  return simulatedSignature !== undefined && simulatedSignature === currentSignature;
}

export type DryRunPlan = 'simulate-persisted' | 'save-then-simulate' | 'blocked-unsaved-view';

export function shouldSaveBeforeDryRun(dirty: boolean, editMode: boolean): boolean {
  return dirty && editMode;
}

export function needsSaveBeforeDryRun(input: {
  dirty: boolean;
  definitionSignature: string;
  persistedDefinitionSignature: string | null | undefined;
  versionId?: string | null | undefined;
  persistedVersionId?: string | null | undefined;
}): boolean {
  if (input.dirty) return true;
  if (input.persistedDefinitionSignature === null || input.persistedVersionId === null) return true;
  return (
    input.definitionSignature !== input.persistedDefinitionSignature ||
    (input.versionId ?? undefined) !== (input.persistedVersionId ?? undefined)
  );
}

export interface PersistedSyncRefs {
  definitionSignature: { current: string | null };
  versionId: { current: string | null | undefined };
  serverPins?: { current: Record<string, unknown> | null };
}

export function invalidatePersistedSync(refs: PersistedSyncRefs): void {
  refs.definitionSignature.current = null;
  refs.versionId.current = null;
  if (refs.serverPins) refs.serverPins.current = null;
}

export function capturePinTargetIdentity(flow: Pick<StudioFlow, 'trigger' | 'nodes'>, nodeId: string): string | null {
  const target =
    flow.trigger.id === nodeId
      ? { role: 'trigger', node: flow.trigger }
      : (() => {
          const node = flow.nodes.find(entry => entry.id === nodeId);
          return node ? { role: 'node', node } : null;
        })();
  if (!target) return null;
  const { position: _position, ...structure } = target.node as Record<string, unknown>;
  const value = { role: target.role, structure };
  try {
    return canonicalizeJson(value);
  } catch {
    return JSON.stringify(value) ?? null;
  }
}

export interface PinWriteGuard {
  nodeId: string;
  targetIdentity: string | null;
  workflowSignature: string | null;
  source?: PinSource | undefined;
}

export function capturePinWriteGuard(flow: StudioFlow, nodeId: string, source?: PinSource): PinWriteGuard {
  return {
    nodeId,
    targetIdentity: capturePinTargetIdentity(flow, nodeId),
    workflowSignature: source ? computeDefinitionSignature(flow) : null,
    source,
  };
}

export function pinWriteStillValid(
  guard: PinWriteGuard,
  current: { flow: StudioFlow; startSlug: string },
  compatibility: { dryRunMatchesDraft: boolean; historicalRunMatchesDraft: boolean },
): boolean {
  if (current.flow.slug !== current.startSlug) return false;
  if (guard.targetIdentity === null) return false;
  if (capturePinTargetIdentity(current.flow, guard.nodeId) !== guard.targetIdentity) return false;
  if (guard.source) {
    if (computeDefinitionSignature(current.flow) !== guard.workflowSignature) return false;
    if (!canPinFromSource(guard.source, compatibility)) return false;
  }
  return true;
}

export function withPersistedPins(flow: StudioFlow, serverPins: Readonly<Record<string, unknown>>): StudioFlow {
  const { pinData: _previous, ...rest } = flow;
  const entries = Object.entries(serverPins);
  if (entries.length === 0) return rest;
  const pinData: Record<string, unknown> = {};
  for (const [nodeId, value] of entries) {
    Object.defineProperty(pinData, nodeId, { value: structuredClone(value), enumerable: true, writable: true, configurable: true });
  }
  return { ...rest, pinData };
}

export async function mutateServerThenReload<T>(input: {
  mutate: () => Promise<unknown>;
  invalidate: () => void;
  reload: () => Promise<T>;
}): Promise<T> {
  await input.mutate();
  input.invalidate();
  return input.reload();
}

export const STEP_TEST_UNSAVED_VIEW_MESSAGE = 'Save or discard your changes in Edit mode before testing this step.';
export const STEP_TEST_UNSYNCED_PINS_MESSAGE = 'Save your automation first so cleared fixtures are removed on the server.';

export type StepTestPlan =
  | { kind: 'run'; pinData: Record<string, unknown> | undefined }
  | { kind: 'blocked'; message: string };

export function planStepTest(input: {
  editMode: boolean;
  dirty: boolean;
  localPins: Readonly<Record<string, unknown>> | undefined;
  serverPins: Readonly<Record<string, unknown>> | null;
}): StepTestPlan {
  const localPins = input.localPins ?? {};
  if (!input.editMode) {
    if (input.dirty || shouldSyncPinsBeforeDryRun(input.localPins, input.serverPins)) {
      return { kind: 'blocked', message: STEP_TEST_UNSAVED_VIEW_MESSAGE };
    }
    return { kind: 'run', pinData: undefined };
  }
  if (input.serverPins === null || Object.keys(input.serverPins).some(nodeId => !Object.hasOwn(localPins, nodeId))) {
    return { kind: 'blocked', message: STEP_TEST_UNSYNCED_PINS_MESSAGE };
  }
  return { kind: 'run', pinData: input.localPins === undefined ? undefined : structuredClone(input.localPins) as Record<string, unknown> };
}

export type StepTestOutcome =
  | { kind: 'blocked'; message: string }
  | { kind: 'result'; result: StudioSingleStepSimulationResult };

export async function runStepTest(input: {
  plan: StepTestPlan;
  editMode: boolean;
  flow: StudioFlow;
  nodeId: string;
  triggerPayload?: Record<string, unknown>;
  testStep: NonNullable<StudioDataSource['testStep']>;
  onStart?: () => void;
}): Promise<StepTestOutcome> {
  if (input.plan.kind === 'blocked') return input.plan;
  input.onStart?.();
  const { pinData: _rawPins, ...flowWithoutPins } = input.flow;
  const sanitizedDefinition: StudioFlow = input.plan.pinData
    ? { ...flowWithoutPins, pinData: input.plan.pinData }
    : flowWithoutPins;
  const result = await input.testStep(input.flow.slug, input.nodeId, {
    ...(input.editMode ? { definition: sanitizedDefinition } : {}),
    ...(input.editMode && input.plan.pinData ? { pinData: input.plan.pinData } : {}),
    ...(input.triggerPayload !== undefined ? { triggerPayload: input.triggerPayload } : {}),
    ignoreTargetPin: true,
  });
  return { kind: 'result', result };
}

export function pinConfirmationVisible(
  state: { status: string; valueKey?: string | undefined } | null,
  currentPinValueKey: string | null,
): boolean {
  return state?.status === 'saved' && state.valueKey !== undefined && state.valueKey === currentPinValueKey;
}

export function planDryRun(dirty: boolean, editMode: boolean, pinsNeedSync = false): DryRunPlan {
  if (!editMode && (dirty || pinsNeedSync)) return 'blocked-unsaved-view';
  return dirty ? 'save-then-simulate' : 'simulate-persisted';
}

export function formatStepDuration(step: Pick<StudioRunStep, 'durationMs'> | undefined): string | null {
  const value = step?.durationMs;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? `${Math.round(value)} ms` : null;
}

export function formatStepOutput(output: unknown): string {
  if (output === undefined) return '';
  try {
    return JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    return String(output);
  }
}

export interface CanvasPathView {
  active: boolean;
  nodeDecoration(nodeId: string): { step: StudioRunStep | undefined; pathState: NodePathState | undefined };
  edgeOnPath(edge: TestPathEdge): boolean | undefined;
}

export function buildCanvasPathView(input: {
  steps: readonly StudioRunStep[];
  flow: Pick<StudioFlow, 'trigger' | 'nodes'>;
  highlightPath: boolean;
  runStatus?: string | undefined;
  errorSummary?: string | undefined;
}): CanvasPathView {
  const context = buildTestPathContext({
    steps: input.steps,
    runStatus: input.runStatus,
    errorSummary: input.errorSummary,
    triggerId: input.flow.trigger.id,
    nodesById: new Map(input.flow.nodes.map(node => [node.id, node])),
  });
  const active = context.hasRun && input.highlightPath;
  return {
    active,
    nodeDecoration(nodeId) {
      if (!active) return { step: undefined, pathState: undefined };
      const step = context.stepsByNode.get(nodeId);
      return {
        step,
        pathState: resolveNodePathState(step, { isTrigger: nodeId === context.triggerId, hasRun: true }),
      };
    },
    edgeOnPath(edge) {
      return active ? isEdgeOnPath(context, edge) : undefined;
    },
  };
}

export type PinIdentityLedger = Map<string, Map<string, StudioObservedNodeMetadata[]>>;

export function pinValueKey(value: unknown): string {
  try {
    return canonicalizeJson(value);
  } catch {
    return JSON.stringify(value) ?? '';
  }
}

export function clonePinIdentityLedger(ledger: PinIdentityLedger | undefined): PinIdentityLedger {
  const copy: PinIdentityLedger = new Map();
  for (const [nodeId, byValue] of ledger ?? []) {
    copy.set(nodeId, new Map([...byValue].map(([key, identities]) => [key, [...identities]])));
  }
  return copy;
}

export function hasRecordedPinIdentity(ledger: PinIdentityLedger, nodeId: string, value: unknown): boolean {
  return (ledger.get(nodeId)?.get(pinValueKey(value))?.length ?? 0) > 0;
}

export function recordPinIdentity(
  ledger: PinIdentityLedger,
  nodeId: string,
  value: unknown,
  identity: StudioObservedNodeMetadata,
): void {
  const byValue = ledger.get(nodeId) ?? new Map<string, StudioObservedNodeMetadata[]>();
  const key = pinValueKey(value);
  const identityKey = pinValueKey(identity);
  const identities = (byValue.get(key) ?? []).filter(entry => pinValueKey(entry) !== identityKey);
  byValue.set(key, [...identities, identity]);
  ledger.set(nodeId, byValue);
}

export function resolvePinnedIdentities(
  ledger: PinIdentityLedger,
  flow: Pick<StudioFlow, 'nodes' | 'pinData'>,
): Map<string, StudioObservedNodeMetadata> {
  const pins = flow.pinData ?? {};
  const resolved = new Map<string, StudioObservedNodeMetadata>();
  for (const node of flow.nodes) {
    if (node.type !== 'http_request' || !Object.hasOwn(pins, node.id)) continue;
    const candidates = ledger.get(node.id)?.get(pinValueKey(pins[node.id]));
    if (!candidates || candidates.length === 0) continue;
    resolved.set(node.id, candidates.find(candidate => nodeIdentityMatches(node, candidate)) ?? candidates[candidates.length - 1]!);
  }
  return resolved;
}

export interface PersistedPinState {
  serverPins: Record<string, unknown>;
  pinnedIdentities: Map<string, StudioObservedNodeMetadata>;
  ledger: PinIdentityLedger;
}

export const FOREIGN_PIN_IDENTITY: StudioObservedNodeMetadata = Object.freeze({ type: 'foreign_fixture' });

export function pinMatchesLoadedVersion(
  embeddedPins: Readonly<Record<string, unknown>> | undefined,
  nodeId: string,
  value: unknown,
): boolean {
  if (embeddedPins === undefined) return true;
  return Object.hasOwn(embeddedPins, nodeId) && pinValueKey(embeddedPins[nodeId]) === pinValueKey(value);
}

export function derivePersistedPinState(
  flow: StudioFlow,
  priorLedger?: PinIdentityLedger,
  embeddedPins?: Readonly<Record<string, unknown>>,
): PersistedPinState {
  const pins = flow.pinData ?? {};
  const ledger = clonePinIdentityLedger(priorLedger);
  for (const node of flow.nodes) {
    if (node.type !== 'http_request' || !Object.hasOwn(pins, node.id)) continue;
    if (hasRecordedPinIdentity(ledger, node.id, pins[node.id])) continue;
    const identity = pinMatchesLoadedVersion(embeddedPins, node.id, pins[node.id])
      ? captureNodeObservationIdentity(node)
      : FOREIGN_PIN_IDENTITY;
    recordPinIdentity(ledger, node.id, pins[node.id], identity);
  }
  return {
    serverPins: structuredClone(pins),
    pinnedIdentities: resolvePinnedIdentities(ledger, flow),
    ledger,
  };
}
