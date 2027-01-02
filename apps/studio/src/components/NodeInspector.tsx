'use client';

import { AppIcon } from '@archwayai/ui/frame';
import { friendlyStepText } from '../lib/friendly-text';
import { Badge, Disclosure, Button } from '@archwayai/ui/ui';

import { validateExpressionPreview } from '../lib/upstream-schema';
import { durationText, stepState } from '../lib/run-words';
import { displayField, displayValue, usesInput } from '../lib/display-values';
import { StepIcon, classifyFlowStep, describeFlowStep, isStepDisabled } from './FlowNodeCard';
import { CodeNodeEditor } from './CodeNodeEditor';
import { ControlStepFields } from './ControlStepFields';
import { EditorSelect } from './EditorSelect';
import {
  CodeWasmAndTimeoutFields,
  DataAndCoreNodeFields,
  EmailTriggerFields,
  FormFieldsEditor,
  HttpExtrasFields,
  WebhookSecretRefField,
} from './ExtendedNodeFields';
import { TriggerEndpointShare } from './TriggerEndpointShare';
import { buildPreviewInput } from '../lib/code-editor-utils';

import { clearInlineUnbroughtForNode } from '../lib/import-flow';
import { clearManualReviewAtPath, findManualReviewItems } from '../lib/migration-placeholders';
import { handlePanelEscape } from '../lib/menu-keys';
import { createPortal } from 'react-dom';
import { AlertCircle, AlertTriangle, ExternalLink, RefreshCw, Workflow, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import {
  isValidFiveFieldCron,
  DEFAULT_CHAT_MAX_MESSAGE_BYTES,
  WEBHOOK_PROVIDERS,
  buildWebhookProviderSampleEnvelope,
  getWebhookProvider,
} from '@archwayai/flows-config';
import { type ExtensionPicker, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { buildConnectKeysUrl } from '../lib/api-client';
import { scopedToolObservationKey } from '../lib/upstream-schema';
import { buildConnectPollTriggerNode, buildPollArgsSchema, inferPollToolConfig, isPollableConnectTool, sanitizePollArgs } from '../lib/poll-config';
import {
  applyCodeInputEdit,
  getFilterFieldKey,
  isCodeInputExpr,
  resolveCodeInputView,
  switchCaseDraftKey,
  switchCodeInputMode,
  type CodeInputDraftEntry,
  type CodeInputModeCache,
  type CodeSourceDraft,
} from '../lib/code-input-draft';
import {
  applyHttpAuthConfig,
  applyHttpPaginationConfig,
  computeLoopDepth,
  defaultHttpIdempotencyKeyForNode,
  extractHttpAuthConfig,
  extractHttpPaginationConfig,
  HTTP_AUTH_PREFIXES,
  HTTP_METHODS,
  isAutoDefaultHttpIdempotencyKey,
  isDynamicHttpMethod,
  isReadOnlyHttpMethod,
  type HttpAuthKind,
  type HttpPaginationModeValue,
} from '../lib/http-node-config';
import type {
  FlowValidationFinding,
  PaletteItem,
  SingleStepSimulationResult,
  StudioNode,
  StudioFlow,
  StudioDataSource,
  StudioObservedSchemas,
  StudioRunStep,
  ExtensionManifest,
} from '../lib/types';
import { computeUpstreamPaths, upstreamIds } from '../lib/upstream-schema';
import {
  buildHoldUntilPreviewPayload,
  buildPreviewContext,
  useBrowserWasmKernel,
} from '../lib/wasm-preview';
import { buildConditionFields, buildHoldUntilFields, buildTriggerFilterFields, type ConditionPlace, type FilterDraftEntry } from '../lib/condition-builder';
import { Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui';
import { ScheduleFields } from './ScheduleFields';
import { ResultView } from './TestResultsPanel';
import { classifyDryRunStepProvenance } from '../lib/test-results';
import { computeStepTestSignature, latestStepByNode, resolveStepTestView, resolveTestResultsView, runStepTest, type StepTestPlan } from '../lib/test-path';
import { reportPinPersistence } from '../lib/pin-sync';
import { isDropAnomaly, type NumbersState } from '../lib/flow-analytics';
import { readRunMode, applyRunMode, canSkipStep, MARKED_OFF_WARNING, ROUTING_ADVICE, shouldShowRunMode } from '../lib/run-mode';
import { ReentryPolicyField } from './ReentryPolicyField';
import { GoesToList } from './GoesToList';
import { buildGoesToRows, removeLineTo } from '../lib/goes-to';
import { offersReentryPolicy, type ReentryDraftEntry } from '../lib/reentry-policy';
import { RunModeField } from './RunModeField';
import { StepMetricsPanel } from './StepMetricsPanel';
import { TriggerAnomalyChart } from './TriggerAnomalyChart';
import { PinDataPanel } from './PinDataPanel';
import { ConditionBuilder } from './ConditionBuilder';
import { ExpressionInput } from './ExpressionInput';
import { ExpressionTarget, RepairTarget, SourceTarget, SchemaForm, type JsonSchema } from './SchemaForm';
import { collectExpressionSuggestions } from '../lib/expression-autocomplete';

function exprStringOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 1 && typeof record.$expr === 'string' ? record.$expr : undefined;
}

function formatArgLabel(key: string, title?: string): string {
  if (title) return title;
  if (key === 'order_id') return 'Order';
  const words = key.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface LoadOptionChoice {
  label: string;
  value: string;
}

interface NodeInspectorProps {
  node: StudioNode;
  flow: StudioFlow;
  dataSource: StudioDataSource;
  manifests: readonly ExtensionManifest[];
  connectTools?: readonly PinnedConnectToolDescriptor[];
  liveConnectTools?: readonly PinnedConnectToolDescriptor[];
  liveConnectToolNames?: ReadonlySet<string>;
  liveConnectDemoMode?: boolean;
  observedSchemas?: StudioObservedSchemas | null;
  onRefreshConnectTools?: () => void;
  runSteps: readonly StudioRunStep[];
  commitFlow: (flow: StudioFlow) => void;
  isTrigger: boolean;
  palette: readonly PaletteItem[];
  pickers: readonly ExtensionPicker[];
  findings: readonly FlowValidationFinding[];
  disabled: boolean;
  connectProfileSlug?: string;
  connectConsoleUrl?: string;
  loadOptions?: (picker: ExtensionPicker) => Promise<LoadOptionChoice[]>;
  codeDrafts?: Record<string, CodeSourceDraft>;
  onCodeDraftsChange?: Dispatch<SetStateAction<Record<string, CodeSourceDraft>>>;
  codeInputDrafts?: Record<string, CodeInputDraftEntry>;
  onCodeInputDraftsChange?: Dispatch<SetStateAction<Record<string, CodeInputDraftEntry>>>;
  codeInputModes?: Record<string, CodeInputModeCache>;
  onCodeInputModesChange?: Dispatch<SetStateAction<Record<string, CodeInputModeCache>>>;
  filterDrafts?: Record<string, FilterDraftEntry>;
  onFilterDraftsChange?: Dispatch<SetStateAction<Record<string, FilterDraftEntry>>>;
  reentryDrafts?: Record<string, ReentryDraftEntry>;
  onReentryDraftsChange?: Dispatch<SetStateAction<Record<string, ReentryDraftEntry>>>;
  onCommitPin?: (nodeId: string, payload: unknown | null) => Promise<void>;
  prepareStepTest?: () => StepTestPlan;
  onChange: (node: StudioNode) => void;
  onDelete?: () => void;
  onClose?: () => void;
  testSteps?: readonly StudioRunStep[];
  testStep?: StudioRunStep;
  testRunActive?: boolean;
  testRunStale?: boolean;
  testRunStatus?: string;
  testRunErrorSummary?: string;
  hidden?: boolean;
  tab?: InspectorTab;
  onTabChange?: (tab: InspectorTab) => void;
  stepPayload?: Record<string, unknown> | undefined;
  startPicker?: ReactNode;
  stepDataMenu?: ReactNode;
  testResults?: ReactNode;
  stepTitle?: string;
  onReplaceStart?: (() => void) | undefined;
  onSimulate?: (() => void) | undefined;
  onOpenJson?: () => void;
  onOpenFlowSettings?: (() => void) | undefined;
  numbers?: NumbersState;
  onToggleNumbers?: () => void;
  starts?: { windowDays: number; totalRuns: number };
  connectedAccounts?: readonly import('../lib/wave5c-api').ConnectedAccount[] | null;
  onAssignStepAccount?: (nodeId: string, account: import('../lib/wave5c-api').ConnectedAccount) => void;
  flowPublished?: boolean;
  apiPublicUrl?: string;
}

const TRIGGER_FILTER_TYPES: ReadonlySet<string> = new Set(['connections_event', 'webhook', 'form', 'chat', 'poll', 'email']);

export type InspectorTab = 'setup' | 'input' | 'results' | 'test';



export function NodeInspector({
  hidden = false,
  node,
  flow, dataSource, manifests, connectTools = [], liveConnectTools = [], liveConnectToolNames, liveConnectDemoMode = false, observedSchemas, onRefreshConnectTools, runSteps, commitFlow,
  isTrigger,
  palette,
  pickers,
  findings,
  disabled,
  connectProfileSlug,
  connectConsoleUrl,
  loadOptions,
  codeDrafts: controlledCodeDrafts,
  onCodeDraftsChange,
  codeInputDrafts: controlledCodeInputDrafts,
  onCodeInputDraftsChange,
  codeInputModes: controlledCodeInputModes,
  onCodeInputModesChange,
  filterDrafts: controlledFilterDrafts,
  onFilterDraftsChange,
  reentryDrafts: controlledReentryDrafts,
  onReentryDraftsChange,
  onCommitPin,
  prepareStepTest,
  onChange,
  onDelete,
  onClose,
  testSteps = [],
  testStep: selectedTestStep,
  testRunActive = false,
  testRunStale = false,
  testRunStatus,
  testRunErrorSummary,
  tab,
  onTabChange,
  stepPayload,
  stepDataMenu,
  testResults,
  stepTitle,
  startPicker,
  onReplaceStart,
  onSimulate,
  onOpenJson,
  onOpenFlowSettings,
  numbers, onToggleNumbers, starts,
  connectedAccounts,
  onAssignStepAccount,
  flowPublished = true,
  apiPublicUrl,
}: NodeInspectorProps) {
  const [httpTarget, setHttpTarget] = useState<HTMLDivElement | null>(null);
  const [lineTarget, setLineTarget] = useState<HTMLDivElement | null>(null);
  const [repairTarget, setRepairTarget] = useState<HTMLDivElement | null>(null);
  const [expressionTarget, setExpressionTarget] = useState<HTMLDivElement | null>(null);
  const [localTab, setLocalTab] = useState<InspectorTab>('setup');
  const inspectorTab = tab ?? localTab;
  const setInspectorTab = onTabChange ?? setLocalTab;
  const testStep = useMemo(
    () => (selectedTestStep?.nodeId === node.id ? selectedTestStep : latestStepByNode(testSteps).get(node.id)),
    [selectedTestStep, testSteps, node.id],
  );
  const testResultsView = useMemo(
    () =>
      resolveTestResultsView({
        active: testRunActive,
        stale: testRunStale,
        step: testStep,
        isTrigger,
        steps: testSteps,
        runStatus: testRunStatus,
        errorSummary: testRunErrorSummary,
      }),
    [testRunActive, testRunStale, testStep, isTrigger, testSteps, testRunStatus, testRunErrorSummary],
  );
  const pathState = testResultsView.pathState;
  const skippable = !isTrigger && canSkipStep(flow, node);
  const offerRunMode = !isTrigger && shouldShowRunMode(node) && (skippable || node.type !== 'merge');
  const goesToRows = useMemo(() => buildGoesToRows(flow, node.id), [flow, node.id]);
  const manualReviewItemsForStep = useMemo(
    () => findManualReviewItems(flow).filter(item => item.ownerId === node.id),
    [flow, node.id],
  );
  const [loadedChoices, setLoadedChoices] = useState<Record<string, LoadOptionChoice[]>>({});
  const [loadingPickerId, setLoadingPickerId] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string>('');
  const [confirmRepinKey, setConfirmRepinKey] = useState<string | null>(null);
  const [localFilterDrafts, setLocalFilterDrafts] = useState<Record<string, FilterDraftEntry>>({});
  const [localReentryDrafts, setLocalReentryDrafts] = useState<Record<string, ReentryDraftEntry>>({});
  const [localCodeDrafts, setLocalCodeDrafts] = useState<Record<string, CodeSourceDraft>>({});
  const [localCodeInputDrafts, setLocalCodeInputDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [localCodeInputModes, setLocalCodeInputModes] = useState<Record<string, CodeInputModeCache>>({});
  const [webhookEventDraft, setWebhookEventDraft] = useState<{ key: string; value: string } | null>(null);
  const [samplePinError, setSamplePinError] = useState<{ key: string; message: string } | null>(null);
  const [stepTestState, setStepTestState] = useState<{
    key: string;
    signature: string;
    running: boolean;
    result: SingleStepSimulationResult | null;
    error: string;
  }>(() => ({ key: `${flow.slug}:${node.id}`, signature: computeStepTestSignature(flow, node.id), running: false, result: null, error: '' }));
  const stepTestSeqRef = useRef(0);
  const inspectorMountedRef = useRef(true);
  const latestInspectorTargetRef = useRef({ slug: flow.slug, nodeId: node.id });
  latestInspectorTargetRef.current = { slug: flow.slug, nodeId: node.id };
  useEffect(() => {
    inspectorMountedRef.current = true;
    return () => {
      inspectorMountedRef.current = false;
    };
  }, []);
  const currentStepKey = `${flow.slug}:${node.id}`;
  const currentStepSignature = useMemo(() => JSON.stringify([computeStepTestSignature(flow, node.id), stepPayload]), [flow, node.id, stepPayload]);
  const latestStepSignatureRef = useRef(currentStepSignature);
  latestStepSignatureRef.current = currentStepSignature;
  useEffect(() => {
    stepTestSeqRef.current += 1;
    setStepTestState(prev =>
      prev.key === currentStepKey
        ? prev
        : { key: currentStepKey, signature: latestStepSignatureRef.current, running: false, result: null, error: '' },
    );
  }, [currentStepKey]);
  const stepTestView = resolveStepTestView(stepTestState, { key: currentStepKey, signature: currentStepSignature });
  const visibleStepTest = stepTestState.key === currentStepKey ? stepTestState : null;
  const currentStepResult = stepTestView === 'current' ? visibleStepTest?.result ?? null : null;

  async function handleRunSingleStep() {
    if (isTrigger || !dataSource.testStep) return;
    const reqSeq = ++stepTestSeqRef.current;
    const startSlug = flow.slug;
    const startNodeId = node.id;
    const key = `${startSlug}:${startNodeId}`;
    const signature = currentStepSignature;
    const isCurrentRequest = () =>
      inspectorMountedRef.current &&
      stepTestSeqRef.current === reqSeq &&
      latestInspectorTargetRef.current.slug === startSlug &&
      latestInspectorTargetRef.current.nodeId === startNodeId;
    try {
      const outcome = await runStepTest({
        plan: prepareStepTest ? prepareStepTest() : { kind: 'run', pinData: disabled ? undefined : flow.pinData },
        editMode: !disabled,
        flow,
        nodeId: startNodeId,
        ...(stepPayload ? { triggerPayload: stepPayload } : {}),
        testStep: dataSource.testStep,
        onStart: () => setStepTestState({ key, signature, running: true, result: null, error: '' }),
      });
      if (!isCurrentRequest()) return;
      setStepTestState(
        outcome.kind === 'blocked'
          ? { key, signature, running: false, result: null, error: outcome.message }
          : { key, signature, running: false, result: outcome.result, error: '' },
      );
    } catch (reason) {
      if (!isCurrentRequest()) return;
      setStepTestState({
        key,
        signature,
        running: false,
        result: null,
        error: reason instanceof Error ? reason.message : 'Unable to execute step test',
      });
    }
  }

  const codeDrafts = controlledCodeDrafts ?? localCodeDrafts;
  const setCodeDrafts = onCodeDraftsChange ?? setLocalCodeDrafts;
  const codeInputDrafts = controlledCodeInputDrafts ?? localCodeInputDrafts;
  const setCodeInputDrafts = onCodeInputDraftsChange ?? setLocalCodeInputDrafts;
  const codeInputModes = controlledCodeInputModes ?? localCodeInputModes;
  const setCodeInputModes = onCodeInputModesChange ?? setLocalCodeInputModes;
  const reentryDrafts = controlledReentryDrafts ?? localReentryDrafts;
  const setReentryDrafts = onReentryDraftsChange ?? setLocalReentryDrafts;
  const filterDrafts = controlledFilterDrafts ?? localFilterDrafts;
  const setFilterDrafts = onFilterDraftsChange ?? setLocalFilterDrafts;

  const [observationTarget, setObservationTarget] = useState<HTMLDivElement | null>(null);
  const isCodeNode = node.type === 'code' && !isTrigger;
  const codeExprInput = isCodeNode && isCodeInputExpr(node.input);
  const codeInputView = isCodeNode && !codeExprInput
    ? resolveCodeInputView(node.input, codeInputDrafts[node.id])
    : null;
  const activeCodeInputError = codeInputView?.error ?? '';

  const match = useMemo(() => {
    if (typeof node.tool === 'string') {
      const liveExact = palette.find(
        item =>
          item.id.startsWith('connect:') &&
          item.toolName === node.tool &&
          typeof node.schemaHash === 'string' &&
          item.schemaHash === node.schemaHash,
      );
      if (liveExact) return liveExact;
      const anyExact = palette.find(
        item =>
          item.toolName === node.tool &&
          typeof node.schemaHash === 'string' &&
          item.schemaHash === node.schemaHash,
      );
      if (anyExact) return anyExact;
      const byTool = palette.find(item => item.toolName === node.tool);
      if (byTool) return byTool;
    }
    return palette.find(
      item => item.type === node.type && (!item.schemaHash || item.schemaHash === node.schemaHash),
    );
  }, [palette, node.tool, node.type, node.schemaHash]);

  const expressionPaths = useMemo(
    () => computeUpstreamPaths(flow, node.id, manifests, runSteps, connectTools, observedSchemas),
    [flow, node.id, manifests, runSteps, connectTools, observedSchemas],
  );
  const autocompleteSuggestions = useMemo(
    () => collectExpressionSuggestions(flow, node.id, { manifests, connectTools }),
    [flow, node.id, manifests, connectTools],
  );
  const samples = expressionPaths.filter(path => path.group !== 'functions' && path.fieldLabel
    && path.sampleSource !== 'schema' && path.sampleValue !== undefined && typeof path.sampleValue !== 'object');
  const earlierValues = samples.filter((sample, index) => samples.findIndex(other => other.path === sample.path) === index);
  const [showAllFor, setShowAllFor] = useState('');
  const showAll = showAllFor === node.id;
  const inputSummary = earlierValues.filter(({ path, sourceId }) =>
    usesInput(node, path) || /\.(total_cents|totalCents)$/.test(path) ||
    flow.nodes.some(step => step.id === sourceId && step.type === 'approval'));
  const accounts = connectedAccounts?.filter(account => account.enabled && account.status !== 'unauthorized') ?? [];
  const allowedIds = useMemo(() => upstreamIds(flow, node.id), [flow, node.id]);
  const { kernel: wasmKernel } = useBrowserWasmKernel();
  const previewBundle = useMemo(
    () => buildPreviewContext(flow, node.id, manifests, runSteps, connectTools, observedSchemas),
    [flow, node.id, manifests, runSteps, connectTools, observedSchemas],
  );
  const filterFieldKey = getFilterFieldKey(node, isTrigger)
    ?? (isTrigger && TRIGGER_FILTER_TYPES.has(node.type) ? 'filter' : null);
  const conditionPlace: ConditionPlace | null = isTrigger
    ? 'trigger'
    : node.type === 'branch' || node.type === 'switch' || node.type === 'hold_until'
      ? node.type
      : null;
  const pinnedHoldEvent = node.type === 'hold_until' ? flow.pinData?.[node.id] : undefined;
  const conditionFields = useMemo(() => {
    if (conditionPlace === 'trigger') {
      return buildTriggerFilterFields(flow, manifests, runSteps, connectTools, observedSchemas);
    }
    if (conditionPlace === 'hold_until') return buildHoldUntilFields(node, manifests, pinnedHoldEvent);
    return conditionPlace ? buildConditionFields(expressionPaths, conditionPlace) : [];
  }, [flow, node, manifests, runSteps, connectTools, observedSchemas, expressionPaths, conditionPlace, pinnedHoldEvent]);
  const conditionPreviewContext = useMemo(() => {
    const holdEventPinned = node.type === 'hold_until' && Object.hasOwn(flow.pinData ?? {}, node.id);
    const hasTestData = holdEventPinned
      || Object.values(previewBundle.sources).some(source => source === 'pinned' || source === 'recorded');
    if (!hasTestData) return undefined;
    if (isTrigger) return previewBundle.triggerPayload;
    if (node.type === 'hold_until') {
      return buildHoldUntilPreviewPayload(node, previewBundle.triggerPayload, {
        context: previewBundle.context,
        pinData: flow.pinData,
      });
    }
    return previewBundle.context;
  }, [isTrigger, node, flow.pinData, previewBundle]);
  const commitCondition = (key: string, next: unknown) => {
    const nextNode: StudioNode = { ...node };
    if (next === undefined) delete nextNode[key];
    else nextNode[key] = next;
    onChange(nextNode);
  };
  const liveTool = liveConnectTools.find(tool => tool.name === node.tool);
  const schema = (match?.inputSchema ?? liveTool?.inputSchema) as JsonSchema | undefined;
  const relevantPickers = useMemo(() => {
    if (match?.pickers && match.pickers.length > 0) return match.pickers;
    if (typeof node.tool === 'string') {
      const prefix = node.tool.split('_')[0];
      return pickers.filter(picker => picker.id.startsWith(`${prefix}.`));
    }
    return [];
  }, [match, node.tool, pickers]);

  const keysUrl = connectConsoleUrl ? buildConnectKeysUrl(connectConsoleUrl) : null;
  const onError =
    node.onError && typeof node.onError === 'object' && !Array.isArray(node.onError)
      ? (node.onError as Record<string, unknown>)
      : {};

  function updateField(key: string, value: unknown) {
    const next = { ...node, [key]: value };
    if (value === undefined || value === '') {
      delete next[key];
    }
    onChange(next);
  }

  async function handleLoadPicker(picker: ExtensionPicker) {
    setPickerError('');
    setLoadingPickerId(picker.id);
    try {
      if (loadOptions) {
        const items = await loadOptions(picker);
        setLoadedChoices(prev => ({ ...prev, [picker.id]: items }));
      } else {
        setPickerError(
          `Connect a live Automations API to query ${picker.queryId} (${picker.labelPath} / ${picker.valuePath}).`,
        );
      }
    } catch (reason) {
      setPickerError(reason instanceof Error ? reason.message : 'Unable to load options');
    } finally {
      setLoadingPickerId(null);
    }
  }

  const [filterEditor, setFilterEditor] = useState<string>();
  const [sourceTarget, setSourceTarget] = useState<HTMLDivElement | null>(null);
  const isEvent = isTrigger && node.type === 'connections_event';
  const eventName = typeof node.eventName === 'string' ? node.eventName : '';
  const apps = manifests.filter(item => item.triggers.length);
  const app = isEvent ? apps.find(item => item.triggers.some(entry => entry.eventName === eventName)) : undefined;
  const zone = typeof node.timezone === 'string' ? node.timezone : 'UTC';
  const invalidSchedule = isTrigger && node.type === 'schedule' &&
    (typeof node.cron !== 'string' || !isValidFiveFieldCron(node.cron));
  const missingUrlSource = node.type === 'http_request' && node.url && typeof node.url === 'object' &&
    '$expr' in node.url && typeof node.url.$expr === 'string' &&
    validateExpressionPreview(node.url.$expr, allowedIds).error?.startsWith('Unknown upstream step:');
  const changedTool = Boolean(liveTool?.schemaHash && typeof node.schemaHash === 'string' && liveTool.schemaHash !== node.schemaHash);
  const brokenFields = Object.entries(node.args && typeof node.args === 'object' ? node.args : {})
    .filter(([key, value]) => Object.hasOwn(schema?.properties ?? {}, key) &&
      value && typeof value === 'object' && '$expr' in value && typeof value.$expr === 'string' &&
      validateExpressionPreview(value.$expr, allowedIds).error?.startsWith('Unknown upstream step:'))
    .map(([key]) => key);
  const brokenArgument = brokenFields.length > 0;
  const frequency = isTrigger && offersReentryPolicy(node.type) && (
    <ReentryPolicyField
      node={node}
      disabled={disabled}
      draft={reentryDrafts[node.id]}
      onDraftChange={entry =>
        setReentryDrafts(current => {
          if (entry === undefined) {
            const { [node.id]: _dropped, ...rest } = current;
            return rest;
          }
          return { ...current, [node.id]: entry };
        })
      }
      onChange={onChange}
    />
  );
  const defaultControlMode = ['subflow', 'for_each'].includes(node.type) && readRunMode(node) === 'live';
  const runModeField = offerRunMode && (
        <section className="studio-inspector-section" aria-label="When this step runs">
          <RunModeField node={node} disabled={disabled} onChange={mode => onChange(applyRunMode(node, mode))} />
        </section>
      );
  const failureOptions = !isTrigger && (
        <section className="studio-inspector-section" aria-label="If it fails">
          <label className="studio-field">
            <span className="studio-field-label">If it fails</span>
            <span className={['hold_until', 'wait', 'approval', 'for_each', 'merge', 'subflow'].includes(node.type) ? 'studio-help' : 'studio-sr-only'}>What happens next</span>
            <EditorSelect
              value={String(onError.strategy ?? 'fail')}
              disabled={disabled}
              onValueChange={selected =>
                onChange({
                  ...node,
                  onError: { ...onError, strategy: selected },
                })
              }
              options={[
                { value: "fail", label: "Stop the run" },
                { value: "continue", label: "Go on with the next step" },
                { value: "route", label: "Take the If it fails path" },
              ]}
            />
          </label>
        </section>
      );
  const compactStep = ['branch', 'subflow', 'wait', 'hold_until', 'approval', 'merge', 'for_each'].includes(node.type);
  const exits = goesToRows.length > 0 && (
        <GoesToList actionsTarget={compactStep ? lineTarget : undefined} rows={(node.type === 'for_each'
          ? [...goesToRows].sort((a, b) => Number(b.exit === 'Each item') - Number(a.exit === 'Each item'))
          : goesToRows).map(row => ({ ...row, exit:
          node.type === 'switch' && row.port === 'default' ? 'Otherwise' :
          node.type === 'switch' ? row.exit.charAt(0).toUpperCase() + row.exit.slice(1) :
          row.exit === 'Next step' ? 'Then' :
          node.type === 'for_each' && row.exit === 'When all are done' ? 'Done' :
          node.type === 'hold_until' && row.exit === 'It happened' ? 'Matched' :
          node.type === 'hold_until' && row.exit === 'Time ran out' ? 'Timed out' : row.exit
        }))} inline={node.type === 'http_request'} editable={!disabled} onRemove={row => row.targetId !== null && commitFlow(removeLineTo(flow, node.id, row.targetId, row.port))} />
      );
  const dynamicMethod = isDynamicHttpMethod(node.method);
  const hasExplicitLiteralMethod = typeof node.method === 'string' && node.method.trim().length > 0;
  const currentMethod = hasExplicitLiteralMethod
    ? (node.method as string).toUpperCase()
    : dynamicMethod
      ? '__dynamic__'
      : '';
  const readOnlyMethod = hasExplicitLiteralMethod && isReadOnlyHttpMethod(currentMethod);
  const requiresHttpKey = node.type === 'http_request' && !readOnlyMethod &&
    !(node.sideEffects === 'idempotent' && (currentMethod === 'PUT' || currentMethod === 'DELETE'));
  const requiresKey = requiresHttpKey || (node.type !== 'llm' && node.sideEffects === 'non_idempotent');
  const keyExpression = node.idempotencyKey && typeof node.idempotencyKey === 'object' && '$expr' in node.idempotencyKey
    ? node.idempotencyKey.$expr : undefined;
  const keyIssue = typeof keyExpression === 'string' ? validateExpressionPreview(keyExpression, allowedIds).error
    : node.sideEffects === 'non_idempotent' && !node.idempotencyKey ? 'Enter an idempotency key.' : undefined;

  const httpKeyFinding = node.type === 'http_request' && findings.find(finding =>
    finding.rule === 'MISSING_IDEMPOTENCY_KEY' || finding.rule === 'INVALID_IDEMPOTENCY_KEY');
  const visibleFindings = findings.filter(finding => {
    if (finding === httpKeyFinding && requiresKey) return false;
    if (invalidSchedule && finding.path === '$.trigger.cron' && finding.rule === 'R01_GRAPH_IDS_AND_PORTS') return false;
    if (changedTool && finding.message === 'Tool name or schema hash does not match the Connect descriptor.') return false;
    if (finding.message === 'Expression references an unavailable value' && brokenFields.some(key => finding.path.endsWith(`.args.${key}`))) return false;
    if (missingUrlSource && finding.path.endsWith('.url') && finding.message === 'Expression references an unavailable value') return false;
    return true;
  });
  const stepJson = !isTrigger && !isCodeNode && <>
    <div className="studio-step-type flex justify-between"><span>Step type</span><span>{node.type}</span></div>
    <div className="studio-field">
      <pre className="studio-pre mono" aria-label="Step JSON">{JSON.stringify(
        compactStep ? Object.fromEntries(Object.entries(node).filter(([key]) => !['type', 'title', 'id'].includes(key))) : node,
        null, 2)}</pre>
      {onOpenJson && <Button onClick={onOpenJson}>Open automation JSON</Button>}
    </div>
  </>;
  const showStepJson = !brokenArgument && node.type !== 'http_request';
  const stepTools = <>
    {!isTrigger && <div className="empty:hidden" ref={setRepairTarget} />}
    {showStepJson && stepJson}
  </>;
  const keyField = !isTrigger && node.type !== 'http_request' && node.type !== 'llm' && <div>
    <SchemaForm
      key={`${node.id}-idempotency`}
      expressionPaths={expressionPaths}
      allowedIds={allowedIds}
      previewContext={previewBundle.context}
      wasmKernel={wasmKernel}
      inlineEditor={requiresKey}
      label="Idempotency key"
      schema={{ type: 'string', description: 'Required when side effects are non-idempotent.' }}
      value={node.idempotencyKey ?? ''}
      disabled={disabled}
      required={node.sideEffects === 'non_idempotent'}
      onChange={value => {
        const next = { ...node };
        if (value === '') {
          delete next.idempotencyKey;
        } else {
          next.idempotencyKey = value;
        }
        onChange(next);
      }}
    />
  </div>;
  const toolDetails = !isTrigger && typeof node.tool === 'string' && !['branch', 'poll', 'webhook', 'http_request', 'chat'].includes(node.type);
  const extraSettings = <>
        {isTrigger ? <>
          {exits}
          {node.type === 'manual' && frequency}
          {node.type === 'webhook' && <div ref={setObservationTarget} />}
        </> : <>
        <div ref={setLineTarget} className="empty:hidden" />
        {!showStepJson && stepJson}
        {(typeof node.tool === 'string' || isCodeNode) && exits}
        {typeof node.tool === 'string' && <div ref={setObservationTarget} />}
        {isCodeNode && onOpenJson && <Button onClick={onOpenJson}>Open automation JSON</Button>}
      {relevantPickers.length > 0 && !isTrigger && (
        <div className="grid gap-3">
          {relevantPickers.map(picker => {
            const choices = loadedChoices[picker.id] ?? [];
            const currentLoadOptions =
              node.loadOptions && typeof node.loadOptions === 'object' && !Array.isArray(node.loadOptions)
                ? (node.loadOptions as Record<string, unknown>)
                : {};
            const selectedValue =
              typeof currentLoadOptions[picker.id] === 'string'
                ? String(currentLoadOptions[picker.id])
                : '';

            return (
              <div key={picker.id} className="studio-field">
                <div className="studio-field-heading">
                  <span className="studio-field-label">{picker.title}</span>
                  <button
                    type="button"
                    className="studio-button"
                    disabled={disabled || loadingPickerId === picker.id}
                    onClick={() => void handleLoadPicker(picker)}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>{loadingPickerId === picker.id ? 'Loading' : 'Load options'}</span>
                  </button>
                </div>
                {loadedChoices[picker.id] && !choices.length && <p className="studio-muted">No choices returned.</p>}
                <EditorSelect
                  aria-label={picker.title}
                  disabled={disabled}
                  value={selectedValue}
                  onValueChange={selected =>
                    onChange({
                      ...node,
                      loadOptions: { ...currentLoadOptions, [picker.id]: selected },
                    })
                  }
                  options={[
                    { value: "", label: choices.length ? 'Select option' : `Query ${picker.queryId}` },
                    ...(selectedValue && !choices.some(choice => choice.value === selectedValue) ? [{ value: selectedValue, label: selectedValue }] : []),
                    ...choices.map(choice => (
                    { value: choice.value, label: choice.label }
                  )),
                  ]}
                />
              </div>
            );
          })}
          {pickerError && <p role="alert" className="studio-error">{pickerError}</p>}
        </div>
      )}

        {defaultControlMode && runModeField}
        {node.type === 'http_request' && <div ref={setHttpTarget} />}
        <div className="grid gap-3" ref={setExpressionTarget} />


        <dl className="studio-developer-list">
          {connectProfileSlug && <><dt>Account</dt><dd>{connectProfileSlug}</dd></>}
          <dt>Step ID</dt>
          <dd className="mono">{node.id}</dd>
          {typeof node.tool === 'string' && (
            <>
              <dt>Tool name</dt>
              <dd className="mono">{node.tool}</dd>
            </>
          )}
          {typeof node.schemaHash === 'string' && (
            <>
              <dt>Schema hash</dt>
              <dd className="mono">{node.schemaHash}</dd>
            </>
          )}
        </dl>
        {!isTrigger && (
          <>
          {node.type === 'llm' ? (
            <div className="studio-field">
              <span className="studio-field-label">Side effects</span>
              <p className="studio-muted">None (read-only)</p>
              <span className="studio-help">Pure LLM calls have no side effects. Use Agent or Agent loop for tool use.</span>
            </div>
          ) : (
            <label className="studio-field">
              <span className="studio-field-label">Side effects</span>
              <EditorSelect
                value={String(node.sideEffects ?? 'none')}
                disabled={disabled}
                onValueChange={selected => {
                  const nextEffects = selected;
                  const nextNode: StudioNode = { ...node, sideEffects: nextEffects };
                  if (node.type === 'http_request' && nextEffects !== 'none') {
                    delete nextNode.paginate;
                    delete nextNode.pagination;
                  }
                  onChange(nextNode);
                }}
                options={[
                  { value: "none", label: "None (read-only)" },
                  { value: "idempotent", label: "Idempotent write" },
                  { value: "non_idempotent", label: "Non-idempotent write" },
                ]}
              />
            </label>
          )}

          {node.sideEffects !== 'non_idempotent' && keyField}

          <div className="studio-meta-block">
            <span className="studio-field-label">Connect profile</span>
            <code className="mono">{connectProfileSlug ?? 'Not configured'}</code>
            {keysUrl && (
              <a
                className="studio-inline-link"
                href={keysUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>Manage credentials in Console</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
          </div>
          </>
        )}
        </>}
  </>;
  const condition = filterFieldKey && conditionPlace && (
    <ConditionBuilder
      key={node.id}
      developerTools={node.type === 'branch' ? stepTools : undefined}
      beforeControls={node.type === 'branch' ? <>{failureOptions}{exits}</> : undefined}
      place={conditionPlace}
      label={isTrigger ? 'Trigger filter' : node.type === 'hold_until' ? 'Resume event filter' : 'Condition'}
      value={node[filterFieldKey]}
      disabled={disabled}
      fields={conditionFields}
      draft={filterDrafts[node.id]}
      onDraftChange={entry => setFilterDrafts(current => ({ ...current, [node.id]: entry }))}
      previewContext={conditionPreviewContext}
      wasmKernel={wasmKernel}
      expressionPaths={expressionPaths}
      allowedIds={allowedIds}
      onChange={next => {
        if (node.type === 'hold_until') setFilterEditor(node.id);
        commitCondition(filterFieldKey, next);
      }}
    />
  );

  const groupStartSettings = isTrigger && ['form', 'chat', 'webhook'].includes(node.type);
  const startSettings = groupStartSettings && <>
    {condition && <section aria-label="Trigger filter"><h3>Trigger filter</h3>{condition}</section>}
    {extraSettings}
  </>;
  const simpleHead = isTrigger || ['merge', 'for_each', 'branch', 'switch', 'wait', 'hold_until', 'code', 'http_request'].includes(node.type);
  const webhookStart = isTrigger && node.type === 'webhook' && !node.title;
  const stepNameField = <label className="studio-field">
          <span className="studio-field-label">Step name</span>
          <input
            className="studio-input"
            disabled={disabled}
            placeholder={stepTitle || describeFlowStep(isTrigger ? 'trigger' : 'node', node).title}
            value={typeof node.title === 'string' ? node.title : webhookStart ? 'Start from a webhook' : ''}
            onChange={event => updateField('title', event.target.value)}
          />
        </label>;
  return (
    <aside className="studio-inspector studio-panel is-floating nokey" aria-label="Node inspector" hidden={hidden} data-broken-argument={brokenArgument} onKeyDown={onClose ? event => handlePanelEscape(event, onClose) : undefined} tabIndex={-1}>
      {inspectorTab === 'test' && <>
        <div className="studio-panel-header">
          <h2 data-panel-title tabIndex={-1}>Test results</h2>
          {onClose && <button className="studio-icon-button studio-inspector-close" aria-label="Close inspector" onClick={onClose}><X size={15} /><span className="studio-inspector-back">Back</span></button>}
        </div>
        <div className="studio-inspector-body">{testResults}</div>
      </>}
      <div className="studio-inspector-head" hidden={inspectorTab === 'test'}>
        <div className="studio-panel-header studio-inspector-header">
          <span className="studio-small-icon">{app?.appSlug ? <AppIcon slug={app.appSlug} size="sm" /> : simpleHead ? <Workflow size={16} /> : <StepIcon visual={classifyFlowStep(isTrigger ? 'trigger' : 'node', node, false)} nodeType={node.type} />}</span>
          <div className="studio-inspector-title">
            <h2 tabIndex={-1} data-panel-title>{webhookStart ? 'Start from a webhook' : (isTrigger && stepTitle === 'Start' ? describeFlowStep('trigger', node).title : stepTitle) || (typeof node.title === 'string' && node.title) || (isTrigger ? 'Start' : node.type === 'llm' ? 'LLM call' : node.type.replaceAll('_', ' '))}</h2>
            {isTrigger && node.type === 'chat' && typeof node.title === 'string' && node.title.trim() && node.title !== 'Chat' && <p className="studio-muted">Chat</p>}
            {isTrigger && node.type === 'form' && <p className="studio-muted">Form</p>}
            {app && <p className="studio-muted">{app.title}</p>}
            {!simpleHead && <p className="studio-muted">{describeFlowStep('node', node).subtitle}</p>}
          </div>
          <div className="studio-panel-header-end studio-inspector-header-end">
            {pathState === 'on-path' && <span className="studio-path-badge is-on-path">On path</span>}
            {pathState === 'failed' && <span className="studio-path-badge is-failed">Failed</span>}
            {pathState === 'cancelled' && <span className="studio-path-badge is-cancelled">Cancelled</span>}
            {pathState === 'not-reached' && <span className="studio-path-badge is-not-reached">Not reached</span>}
            {onClose && (
              <button type="button" className="studio-icon-button studio-inspector-close" aria-label="Close inspector" onClick={onClose}>
                <X size={15} aria-hidden="true" /><span className="studio-inspector-back">Back</span>
              </button>
            )}
          </div>
        </div>
        <Tabs className="studio-inspector-tabs" value={inspectorTab} onValueChange={value => setInspectorTab(value as InspectorTab)}>
          <TabsList variant="page" aria-label="Step panel view">
            <TabsTrigger value="setup" id="studio-inspector-tab-setup" aria-controls="studio-inspector-panel-setup">Settings</TabsTrigger>
            <TabsTrigger value="input" id="studio-inspector-tab-input" aria-controls="studio-inspector-panel-input">Input</TabsTrigger>
            <TabsTrigger value="results" id="studio-inspector-tab-results" aria-controls="studio-inspector-panel-results">Output</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div className="studio-inspector-body" role="tabpanel" id="studio-inspector-panel-input"
        aria-labelledby="studio-inspector-tab-input" hidden={inspectorTab !== 'input'}>
        <section className="studio-inspector-section">
          {!isTrigger && Object.entries(Object.groupBy(showAll ? earlierValues : inputSummary, path => path.sourceId ?? '')).map(([source, paths]) => {
            const from = flow.nodes.find(item => item.id === source) ?? flow.trigger;
            return <div key={source}>
              <h3 className="input-source">From {describeFlowStep(from === flow.trigger ? 'trigger' : 'node', from, false).title}</h3>
              {paths?.map(path => {
                const field = path.fieldLabel!.replace(/^properties[. ]/i, '');
                const answer = from.type === 'approval' && field === 'approved' && typeof path.sampleValue === 'boolean';
                const currency = earlierValues.find(item => item.path === path.path.replace(/[^.]+$/, 'currency'))?.sampleValue;
                return <div className="flex justify-between gap-2 text-sm" key={path.path}>
                  <span>{answer ? 'Answer' : displayField(field, path.sampleValue)}</span>
                  <span className="break-all">{answer ? (path.sampleValue ? 'Approved' : 'Not approved') :
                    displayValue(field, path.sampleValue, currency ?? null)}</span>
                </div>;
              })}
            </div>;
          })}
          {!isTrigger && inputSummary.length < earlierValues.length && (
            <Button className="studio-show-all" onClick={() => setShowAllFor(showAll ? '' : node.id)}>{showAll ? 'Show fewer fields' : 'Show all'}</Button>
          )}
        </section>
      <PinDataPanel
        key={node.id}
        flow={flow}
        node={node}
        disabled={disabled}
        dataSource={dataSource}
        onChange={commitFlow}
        onCommitPin={onCommitPin}
      />

          <Disclosure summary="For developers">
          {Object.hasOwn(flow.pinData ?? {}, node.id) && <pre className="studio-pre">{JSON.stringify(flow.pinData?.[node.id], null, 2)}</pre>}
          {!isTrigger && showAll && <pre className="studio-pre">{JSON.stringify(Object.fromEntries(earlierValues.map(path => [path.path, path.sampleValue])), null, 2)}</pre>}
          {(testRunStale || testStep?.input !== undefined) && <h3>Test input</h3>}
          {testRunStale ? <p>The automation changed. Test again to see current input.</p>
            : testStep?.input !== undefined ? <ResultView value={testStep.input} raw={false} />
            : null}
          </Disclosure>
      {!isTrigger && dataSource.testStep && <div className="studio-inspector-footer">
        <Button disabled={visibleStepTest?.running} onClick={() => {
        setInspectorTab('results');
        void handleRunSingleStep();
      }}>Test this step</Button>
        <span className="studio-muted">{stepPayload ? 'Custom data' : String(flow.trigger.eventName).startsWith('order') ? 'Example order' : 'Example event'}</span>
      </div>}
      </div>

      <div
        className="studio-inspector-body"
        role="tabpanel"
        id="studio-inspector-panel-results"
        aria-labelledby="studio-inspector-tab-results"
        hidden={inspectorTab !== 'results'}
      >
      {inspectorTab === 'results' && !isTrigger && dataSource.testStep && (
        <section className="studio-inspector-section" aria-label="Single step test">
          <h3>Test this step</h3>
          {stepDataMenu}
          {currentStepResult?.executedExternalWrites === 0 && <p className="studio-muted">Nothing outside Archway was changed.</p>}
          {stepTestView === 'stale' && <p className="text-ds-danger" role="status">This test used an earlier draft.</p>}
          <div className="studio-toolbar-group">
            <button
              type="button"
              className="studio-button studio-test-primary w-full"
              disabled={visibleStepTest?.running}
              onClick={() => void handleRunSingleStep()}
            >
              <span>{visibleStepTest?.running ? 'Testing…' : stepTestView === 'stale' ? 'Test again' : 'Test this step'}</span>
            </button>
            {currentStepResult && (
              <span className={currentStepResult.status === 'succeeded' ? 'studio-sr-only' : 'studio-muted text-sm'}>
                {stepState(currentStepResult.status)}{currentStepResult.durationMs !== undefined && ` · ${durationText(currentStepResult.durationMs)}`}
              </span>
            )}
          </div>

          {stepTestView === 'current' && visibleStepTest?.error && (
            <p className="studio-error" role="alert">
              {visibleStepTest.error}
            </p>
          )}
          {stepTestView === 'stale' && visibleStepTest?.result && (() => {
            const staleProvenance =
              visibleStepTest.result.status !== 'failed'
                ? classifyDryRunStepProvenance({
                    status: visibleStepTest.result.status,
                    type: visibleStepTest.result.type ?? node.type,
                    usedPinData: visibleStepTest.result.usedPinData,
                    skippedWrite: visibleStepTest.result.skippedWrite,
                    output: visibleStepTest.result?.output,
                  })
                : null;
            return (
            <div className="studio-step-result">
              {staleProvenance && (
                <p className="studio-test-provenance-detail" data-provenance={staleProvenance.kind}>
                  <Badge tone={staleProvenance.tone} className={`studio-provenance-badge is-${staleProvenance.kind}`}>
                    {staleProvenance.label}
                  </Badge>
                  <span className="studio-muted">{staleProvenance.description}</span>
                </p>
              )}
              {visibleStepTest.result.skippedWrite && <p className="studio-would-run">Would run</p>}
              {visibleStepTest.result.error && <p role="alert">{visibleStepTest.result.error}</p>}
              <ResultView value={visibleStepTest.result?.output} skippedWrite={Boolean(visibleStepTest.result.skippedWrite)} />
              {!disabled && <Button disabled title="Test the current draft before saving its output">Save output as test data</Button>}
            </div>
            );
          })()}
          {currentStepResult && (() => {
            const stepProvenance =
              currentStepResult.status !== 'failed'
                ? classifyDryRunStepProvenance({
                    status: currentStepResult.status,
                    type: currentStepResult.type ?? node.type,
                    usedPinData: currentStepResult.usedPinData,
                    skippedWrite: currentStepResult.skippedWrite,
                    output: currentStepResult.output,
                  })
                : null;
            return (
            <div className="studio-step-result">
              {currentStepResult.error && (
                <p className="studio-error" role="alert">
                  {currentStepResult.error}
                </p>
              )}
              {stepProvenance && (
                <p className="studio-test-provenance-detail" data-provenance={stepProvenance.kind}>
                  <Badge tone={stepProvenance.tone} className={`studio-provenance-badge is-${stepProvenance.kind}`}>
                    {stepProvenance.label}
                  </Badge>
                  <span className="studio-muted">{stepProvenance.description}</span>
                </p>
              )}
              {currentStepResult.skippedWrite && (
                <p className="studio-would-run">Would run</p>
              )}
              {currentStepResult.output !== undefined && (
                <>
                  <ResultView value={currentStepResult.output} />
                  {!disabled && currentStepResult.output !== null && (
                    <button
                      type="button"
                      className="studio-button"
                      onClick={() => {
                        if (resolveStepTestView(stepTestState, { key: currentStepKey, signature: latestStepSignatureRef.current }) !== 'current') return;
                        const out = currentStepResult.output;
                        if (out === undefined || out === null) return;
                        if (onCommitPin) {
                          const key = currentStepKey;
                          setStepTestState(prev => (prev.key === key ? { ...prev, error: '' } : prev));
                          void reportPinPersistence(
                            () => onCommitPin(node.id, out),
                            message => setStepTestState(prev => (prev.key === key ? { ...prev, error: message } : prev)),
                            'Unable to pin this output.',
                          );
                        } else {
                          commitFlow({
                            ...flow,
                            pinData: { ...(flow.pinData ?? {}), [node.id]: structuredClone(out) },
                          });
                        }
                      }}
                    >
                      <span>Save output as test data</span>
                    </button>
                  )}
                </>
              )}
            </div>
            );
          })()}
        </section>
      )}

      {inspectorTab === 'results' && (isTrigger || !dataSource.testStep || testRunActive || testRunStale) && testResults}
      {(testRunActive || testRunStale) && <Button disabled={!onSimulate || invalidSchedule} onClick={onSimulate}>Test again</Button>}
      </div>

      {startPicker}
      <RepairTarget.Provider value={repairTarget}>
      <ExpressionTarget.Provider value={expressionTarget}>
      <div
        className="studio-inspector-body"
        role="tabpanel"
        id="studio-inspector-panel-setup" data-kind={node.type} data-changed-tool={changedTool}
        aria-labelledby="studio-inspector-tab-setup"
        hidden={inspectorTab !== 'setup' || Boolean(startPicker)}
      >

      <section className="studio-inspector-section studio-step-general">
        {stepNameField}
        {!toolDetails && !groupStartSettings && (!isTrigger || exits || node.type === 'webhook' || (node.type === 'manual' && frequency)) && (
          <Disclosure className="studio-step-more" summary="More" openOnError open={keyIssue && !requiresKey ? true : undefined}>
            {extraSettings}
          </Disclosure>
        )}

        {manualReviewItemsForStep.length > 0 && (
          <section
            className="studio-migration-review"
            aria-label="Migration manual review"
            data-migration-review="required"
          >
            {manualReviewItemsForStep.map(item => (
              <div key={item.path} className="studio-migration-review-item" data-review-path={item.path}>
                <div className="studio-migration-review-head">
                  <AlertCircle size={15} aria-hidden="true" />
                  <strong>
                    {item.nodeId !== node.id
                      ? `Manual review required · ${item.title}`
                      : 'Manual review required before publishing'}
                  </strong>
                </div>
                <ul className="studio-migration-review-reasons">
                  {item.reasons.map((reason, idx) => (
                    <li key={`${item.path}:reason:${idx}`}>{reason}</li>
                  ))}
                </ul>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => commitFlow(clearManualReviewAtPath(flow, item.path))}
                >
                  Mark reviewed
                </Button>
              </div>
            ))}
          </section>
        )}

        {!isTrigger && isStepDisabled(node) && (
          <div className="studio-marked-off" role="alert">
            <p>{MARKED_OFF_WARNING}</p>
            {skippable ? (
              <Button disabled={disabled} onClick={() => {
                const next = applyRunMode(node, 'draft');
                delete next.disabled;
                delete next.enabled;
                onChange(next);
              }}>Skip this step</Button>
            ) : <p>{ROUTING_ADVICE}</p>}
          </div>
        )}

        {typeof node.tool === 'string' && (() => {
          const liveMatch = liveTool;
          const isLive = Boolean(liveMatch) || (liveConnectToolNames?.has(node.tool) ?? false);
          const hashDrifted = changedTool;
          const inventory = node.tool.startsWith('inventory.');
          const readLabel = inventory ? 'Read-only inventory' : 'Read only';
          const writeLabel = inventory ? 'Inventory may write' : 'May write';
          const liveHasAnnotations =
            liveMatch?.annotations !== undefined && liveMatch?.annotations !== null;
          const liveIsReadOnly =
            liveHasAnnotations &&
            liveMatch!.annotations!.readOnlyHint === true &&
            liveMatch!.annotations!.destructiveHint !== true;
          const liveIsIdempotent =
            liveHasAnnotations &&
            (liveMatch!.annotations!.idempotentHint === true ||
              liveMatch!.annotations!.readOnlyHint === true) &&
            liveMatch!.annotations!.destructiveHint !== true;
          const nextSideEffects: 'idempotent' | 'non_idempotent' | null = (() => {
            if (node.type !== 'connect_tool' || !liveMatch) return null;
            if (node.sideEffects === 'none' && !liveIsReadOnly) {
              return liveIsIdempotent ? 'idempotent' : 'non_idempotent';
            }
            if (node.sideEffects === 'idempotent' && !liveIsIdempotent) {
              return 'non_idempotent';
            }
            return null;
          })();
          const readOnlyNodeBroken =
            (node.type === 'query' || node.type === 'refresh_entity') &&
            Boolean(liveMatch) &&
            !liveIsReadOnly;
          const hasStaleApprovalBinding = (() => {
            if (typeof node.schemaHash !== 'string') return false;
            const scanApprovals = (nodes: readonly unknown[], depth = 0): boolean => {
              if (depth > 4) return false;
              const stack: unknown[] = [nodes];
              let visited = 0;
              while (stack.length > 0 && visited < 500) {
                const group = stack.pop();
                if (!Array.isArray(group)) continue;
                for (const raw of group) {
                  if (++visited > 500) break;
                  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
                  const entry = raw as Record<string, unknown>;
                  if (
                    entry.type === 'approval' &&
                    entry.governedTool === node.tool &&
                    entry.governedSchemaHash === node.schemaHash
                  ) {
                    return true;
                  }
                  if (entry.type === 'for_each') {
                    if (Array.isArray(entry.body)) stack.push(entry.body);
                    else if (entry.body && typeof entry.body === 'object' && Array.isArray((entry.body as Record<string, unknown>).nodes)) {
                      stack.push((entry.body as Record<string, unknown>).nodes);
                    }
                  } else if (
                    entry.type === 'subflow' &&
                    entry.definition &&
                    typeof entry.definition === 'object' &&
                    Array.isArray((entry.definition as Record<string, unknown>).nodes) &&
                    scanApprovals((entry.definition as Record<string, unknown>).nodes as readonly unknown[], depth + 1)
                  ) {
                    return true;
                  }
                }
              }
              return false;
            };
            return scanApprovals(flow.nodes);
          })();
          const repinKey = `${connectProfileSlug ?? ''}:${node.id}:${node.tool}:${liveMatch?.schemaHash ?? ''}`;
          const confirmingRepin = hashDrifted && confirmRepinKey === repinKey;
          const hasPinnedHash = typeof node.schemaHash === 'string' && node.schemaHash.trim().length > 0;
          const scopedObsKey = scopedToolObservationKey(
            node.type,
            node.tool,
            hasPinnedHash ? (node.schemaHash as string) : undefined,
          );
          const observedEntry =
            (observedSchemas && Object.hasOwn(observedSchemas.byNodeId, node.id)
              ? observedSchemas.byNodeId[node.id]
              : undefined) ??
            (observedSchemas?.byScopedTool && Object.hasOwn(observedSchemas.byScopedTool, scopedObsKey)
              ? observedSchemas.byScopedTool[scopedObsKey]
              : undefined) ??
            (!hasPinnedHash && observedSchemas && Object.hasOwn(observedSchemas.byToolName, node.tool)
              ? observedSchemas.byToolName[node.tool]
              : undefined);
          const refresh = onRefreshConnectTools && (
            <button type="button" className="studio-button w-full" onClick={onRefreshConnectTools}>
              Refresh tools
            </button>
          );
          if (!hashDrifted && isLive && observationTarget) return createPortal(<>
            <p>{liveConnectDemoMode ? 'Demo mode tool' : 'Live tool'}</p>
            {observedEntry && <p className="studio-muted">Observed output schema from {observedEntry.sampleCount} sample{observedEntry.sampleCount === 1 ? '' : 's'}</p>}
            {refresh}
          </>, observationTarget);
          return (
            <div className="studio-inspector-section studio-meta-block">
              {observedEntry && observationTarget && createPortal(
                <span className="studio-muted">
                  Observed output schema from {observedEntry.sampleCount} sample
                  {observedEntry.sampleCount === 1 ? '' : 's'}
                </span>
              , observationTarget)}

              {hashDrifted && <>
                <div className="studio-field"><span className="studio-field-label">Outside tool</span>
                  <EditorSelect aria-label="Outside tool" disabled value={node.tool}
                    options={[{ value: node.tool, label: liveMatch?.title || displayField(node.tool) }]} />
                </div>
                {refresh}
                <p className="text-ds-danger">This tool has changed.</p>
              </>}
              {!hashDrifted && isLive && <p>{liveConnectDemoMode ? 'Demo mode tool' : 'Live tool'}</p>}
              <div className="studio-toolbar-group">
                {!hashDrifted && refresh}
                {hashDrifted && !disabled && liveMatch?.schemaHash && !confirmingRepin && (
                  <Button
                    type="button"
                    onClick={() => setConfirmRepinKey(repinKey)}
                  >
                    <span>Review the change</span>
                  </Button>
                )}
              </div>
              {confirmingRepin && liveMatch?.schemaHash && (
                <div className="studio-meta-block" role="alert">
                  <span className="studio-field-label">Review the change</span>
                  <dl className="studio-review-values grid grid-cols-2 gap-2">
                    <dt>Current</dt><dd>{node.sideEffects === 'none' ? readLabel : node.sideEffects ? writeLabel : 'Not known'}</dd>
                    <dt>Live</dt><dd>{liveIsReadOnly ? readLabel : writeLabel}</dd>
                  </dl>
                  {observationTarget && createPortal(
                    <p className="break-all">Live schema hash <code>{liveMatch.schemaHash}</code></p>, observationTarget)}
                  {nextSideEffects !== null && (
                    <span className="studio-help">
                      {nextSideEffects === 'non_idempotent'
                        ? `If the tool can update ${inventory ? 'inventory' : 'data'}, check who approves it and ${node.sideEffects === 'none' ? 'replace this reading step' : 'review the change'} before publishing. A retry could repeat the change. Set a unique key for each request before saving or publishing.`
                        : 'After this update the tool can change data. Repeating a request has the same effect as making it once.'}
                    </span>
                  )}
                  {readOnlyNodeBroken && (
                    <span className="studio-help">
                      Live tool annotations no longer permit read-only execution. Replace this step with an app action before saving.
                    </span>
                  )}
                  {hasStaleApprovalBinding && (
                    <span className="studio-help">
                      An approval still uses the previous tool definition. Update the approval before publishing.
                    </span>
                  )}
                  <div className="studio-toolbar-group">
                    <button
                      type="button"
                      className="studio-button"
                      onClick={() => setConfirmRepinKey(null)}
                    >
                      <span>Cancel</span>
                    </button>
                    <Button
                      type="button"
                      variant="primary"
                      onClick={() => {
                        const nextNode: StudioNode = { ...node, schemaHash: liveMatch.schemaHash };
                        if (nextSideEffects !== null) {
                          nextNode.sideEffects = nextSideEffects;
                        }
                        onChange(nextNode);
                        setConfirmRepinKey(null);
                      }}
                    >
                      <span>Accept change</span>
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}
        {!isTrigger && typeof node.tool === 'string' && <div className="studio-field">
          <span className="studio-field-label">Account</span>
          <EditorSelect aria-label="Account for this automation" disabled={disabled || !accounts.length}
            value={connectProfileSlug ?? ''}
            options={[
              ...accounts.some(account => account.profileSlug === connectProfileSlug) ? [] : [{
                value: connectProfileSlug ?? '', label: connectProfileSlug ? 'Current account unavailable' : 'No account selected',
              }],
              ...accounts.map(account => ({ value: account.profileSlug, label: account.displayName })),
            ]}
            onValueChange={slug => {
              if (accounts.some(account => account.profileSlug === slug)) {
                commitFlow({ ...flow, tenant: { ...flow.tenant, connectProfileSlug: slug } });
              }
            }} />
          <p className="studio-muted">Changing this account affects all steps that use the automation’s account.</p>
          {onOpenFlowSettings && <button className="studio-inline-link" type="button" onClick={onOpenFlowSettings}>Change in flow settings</button>}
        </div>}
      </section>
      {visibleFindings.length > 0 && (
        <section className="studio-inspector-section" aria-label="Validation findings">

          <ul className="studio-findings-list">
            {visibleFindings.map((finding, idx) => (
              <li
                key={`${finding.rule}-${idx}`}
                className={finding.severity === 'error' ? 'studio-finding-error' : 'studio-finding-warn'}
              >
                {finding.severity === 'error' ? (
                  <AlertCircle size={14} aria-hidden="true" />
                ) : (
                  <AlertTriangle size={14} aria-hidden="true" />
                )}
                <div>
                  <p>{friendlyStepText(flow, finding.message)}</p>
                  {friendlyStepText(flow, finding.message) !== finding.message && (
                    <Disclosure summary="Issue details">{finding.message}</Disclosure>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(() => {
        const needsAccount = findings.some(f => f.rule === 'ACCOUNT_REQUIRED' || f.rule === 'FORBIDDEN_SECRET_PROFILE');
        const eligible = connectedAccounts
          ? connectedAccounts.filter(a => a.enabled && a.status !== 'unauthorized' && a.credentialRef)
          : [];
        const currentRef = (() => {
          const walk = (v: unknown, d: number): string | undefined => {
            if (d > 16 || !v || typeof v !== 'object') return undefined;
            if (!Array.isArray(v)) {
              const rec = v as Record<string, unknown>;
              if (typeof rec.$secretRef === 'string' && /^connect:/.test(rec.$secretRef)) return rec.$secretRef;
              for (const child of Object.values(rec)) { const found = walk(child, d + 1); if (found) return found; }
            }
            return undefined;
          };
          return walk(node, 0);
        })();
        const currentSlug = eligible.find(a => a.credentialRef === currentRef)?.profileSlug ?? '';
        const hasOpenMark = (() => {
          const cm = flow.ui && typeof flow.ui === 'object' && !Array.isArray(flow.ui) ? (flow.ui as Record<string, unknown>).credentialMappings : undefined;
          if (!cm || typeof cm !== 'object' || Array.isArray(cm)) return false;
          return Object.values(cm as Record<string, unknown>).some(e => e && typeof e === 'object' && !Array.isArray(e) && (e as Record<string, unknown>).nodeId === node.id && (e as Record<string, unknown>).open === true);
        })();
        const showMenu = node.type === 'http_request' && (currentRef !== undefined || needsAccount) && eligible.length > 0 && Boolean(onAssignStepAccount);
        const showReimportNote = !showMenu && needsAccount && hasOpenMark && node.type !== 'for_each';
        if (!showMenu && !showReimportNote) return null;
        return (
          <section className="studio-inspector-section" aria-label="Step account">
            {showMenu && onAssignStepAccount && (
              <label className="studio-field">
                <span className="studio-field-label">Connected account</span>
                <span className="studio-muted">This also changes the account for all steps using the automation’s account.</span>
                <EditorSelect
                  aria-label="Step connected account"
                  disabled={disabled}
                  value={currentSlug}
                  onValueChange={selected => {
                    const account = eligible.find(a => a.profileSlug === selected);
                    if (account) onAssignStepAccount(node.id, account);
                  }}
                  options={[
                    { value: "", label: "Choose an account" },
                    ...eligible.map(a => (
                    { value: a.profileSlug, label: a.displayName }
                  )),
                  ]}
                />
              </label>
            )}
            {showReimportNote && (
              <p className="studio-help">Connect the account, then import the file again.</p>
            )}
          </section>
        );
      })()}

      <section className="studio-inspector-section">
        {isEvent && <>
          <label className="studio-field">
            <span className="studio-field-label">App</span>
            <EditorSelect aria-label="App" disabled={disabled || !apps.length} value={app?.appSlug ?? ''}
              options={[
                ...(!app ? [{ value: '', label: 'Not listed' }] : []),
                ...apps.map(item => ({ value: item.appSlug, label: item.title })),
              ]}
              onValueChange={slug => {
                const first = apps.find(item => item.appSlug === slug)?.triggers[0];
                if (first) updateField('eventName', first.eventName);
              }} />
          </label>
          <label className="studio-field">
            <span className="studio-field-label">Event</span>
            <EditorSelect aria-label="Event" disabled={disabled || !app} value={eventName}
              options={app ? app.triggers.map(item => ({
                value: item.eventName, label: item.eventName === 'order_created' ? 'Order placed' : displayField(item.eventName),
              })) : [{ value: eventName, label: eventName ? displayField(eventName) : 'Choose an app' }]}
              onValueChange={value => updateField('eventName', value)} />
          </label>
          {!app && <p className="studio-help">This event is not listed. Edit its name under For developers.</p>}
        </>}
        {isTrigger && node.type === 'manual' && <p className="studio-muted">Starts when someone runs it.</p>}
        {isTrigger && node.type === 'schedule' && (
          <>
            <ScheduleFields key={node.id} invalid={invalidSchedule} cron={typeof node.cron === 'string' ? node.cron : ''} disabled={Boolean(disabled)}
              onChange={cron => updateField('cron', cron)} />
            <label className="studio-field">
              <span className="studio-field-label">Time zone</span>
              <EditorSelect aria-label="Time zone" disabled={disabled} value={zone}
                options={Array.from(new Set(['UTC', zone, ...(Intl.supportedValuesOf?.('timeZone') ?? [])]),
                  value => ({ value, label: value === 'UTC' ? 'Coordinated Universal Time' : value }))}
                onValueChange={value => updateField('timezone', value)} />
            </label>

          </>
        )}

        {isTrigger && node.type === 'poll' && (() => {
          const pollSource = node.source && typeof node.source === 'object' && !Array.isArray(node.source)
            ? (node.source as Record<string, unknown>)
            : { kind: 'http_request', method: 'GET', url: 'https://api.example.com/events' };
          const sourceKind = pollSource.kind === 'connect_tool' ? 'connect_tool' : 'http_request';
          const cadenceMode = typeof node.cron === 'string' ? 'cron' : 'interval';
          return (
            <>
              <label className="studio-field">
                <span className="studio-field-label">Check for updates</span>
                <EditorSelect
                  aria-label="Polling cadence"
                  disabled={disabled}
                  value={cadenceMode}
                  onValueChange={selected => {
                    const next = { ...node };
                    if (selected === 'cron') {
                      delete next.intervalSec;
                      next.cron = typeof node.cron === 'string' && node.cron ? node.cron : '*/5 * * * *';
                    } else {
                      delete next.cron;
                      next.intervalSec = typeof node.intervalSec === 'number' ? node.intervalSec : 300;
                    }
                    onChange(next);
                  }}
                  options={[
                    { value: "interval", label: "At regular intervals" },
                    { value: "cron", label: "Cron schedule" },
                  ]}
                />
              </label>

              {cadenceMode === 'cron' ? (
                <label className="studio-field">
                  <span className="studio-field-label">Cron expression</span>
                  <input
                    className="studio-input"
                    disabled={disabled}
                    value={typeof node.cron === 'string' ? node.cron : ''}
                    onChange={event => updateField('cron', event.target.value)}
                  />
                </label>
              ) : (
                <label className="studio-field">
                  <span className="studio-field-label">Interval in seconds</span>
                  <input
                    type="number"
                    min={30}
                    max={86400}
                    className="studio-input"
                    disabled={disabled}
                    value={typeof node.intervalSec === 'number' ? node.intervalSec : 300}
                    onChange={event => {
                      const n = Number(event.target.value);
                      if (Number.isSafeInteger(n)) updateField('intervalSec', n);
                    }}
                  />
                  <span className="studio-help">30 to 86,400 seconds</span>
                </label>
              )}

              <label className="studio-field">
                <span className="studio-field-label">Read updates from</span>
                <EditorSelect
                  aria-label="Poll source"
                  disabled={disabled}
                  value={sourceKind}
                  onValueChange={selected => {
                    const nextKind = selected;
                    if (nextKind === 'connect_tool') {
                      const pollTools = connectTools.filter(isPollableConnectTool);
                      const first =
                        pollTools.find(t => {
                          const inferred = inferPollToolConfig(t);
                          return Boolean(inferred.itemsPath && inferred.cursorParam && inferred.cursorPath);
                        }) ?? pollTools[0];
                      if (first) {
                        onChange(buildConnectPollTriggerNode(node, first));
                      } else {
                        const nextNode: StudioNode = {
                          ...node,
                          source: { kind: 'connect_tool', tool: '', schemaHash: '', sideEffects: 'none' },
                        };
                        delete nextNode.cursorPath;
                        onChange(nextNode);
                      }
                    } else {
                      const nextNode: StudioNode = {
                        ...node,
                        source: {
                          kind: 'http_request',
                          method: 'GET',
                          url: 'https://api.example.com/events',
                          cursorQueryParam: 'after',
                        },
                        itemsPath: 'items',
                        dedupeKeyPath: 'id',
                        cursorPath: 'next_cursor',
                      };
                      onChange(nextNode);
                    }
                  }}
                  options={[
                    { value: "http_request", label: "Web address" },
                    { value: "connect_tool", label: "Connect read-only tool" },
                  ]}
                />
              </label>

              <p className="studio-help">You can also choose a tool that reads data.</p>
              {sourceKind === 'http_request' ? (
                <>
                  <label className="studio-field">
                    <span className="studio-field-label">Address</span>
                    <input
                      className="studio-input"
                      disabled={disabled}
                      value={typeof pollSource.url === 'string' ? pollSource.url : ''}
                      onChange={event => updateField('source', { ...pollSource, kind: 'http_request', method: 'GET', url: event.target.value })}
                    />
                  </label>
                  <p className="text-[13px] text-ds-dim">Use a read-only address.</p>
                </>
              ) : (() => {
                const pollTools = connectTools.filter(isPollableConnectTool);
                const selectedToolName = typeof pollSource.tool === 'string' ? pollSource.tool : '';
                const selectedTool = pollTools.find(t => t.name === selectedToolName);
                const hasUnlistedSelected = Boolean(selectedToolName && !selectedTool);
                const activeCursorParam = typeof pollSource.cursorParam === 'string' && pollSource.cursorParam.trim()
                  ? pollSource.cursorParam.trim()
                  : undefined;
                const pollArgsSchema = buildPollArgsSchema(selectedTool, activeCursorParam);
                const currentPollArgs =
                  pollSource.args && typeof pollSource.args === 'object' && !Array.isArray(pollSource.args)
                    ? (pollSource.args as Record<string, unknown>)
                    : {};
                return (
                  <>
                    <label className="studio-field">
                      <span className="studio-field-label">Connect polling tool</span>
                      <EditorSelect
                        aria-label="Connect polling tool"
                        disabled={disabled}
                        value={selectedToolName}
                        onValueChange={selected => {
                          const chosen = pollTools.find(t => t.name === selected);
                          if (!chosen) return;
                          onChange(buildConnectPollTriggerNode(node, chosen));
                        }}
                        options={[
                          { value: "", label: "Select a pinned polling tool" },
                          ...(hasUnlistedSelected ? [{ value: selectedToolName, label: [selectedToolName, " (not a list/polling tool)"].join(''), disabled: true }] : []),
                          ...pollTools.map(tool => (
                          { value: tool.name, label: tool.name }
                        )),
                        ]}
                      />
                    </label>
                    <Disclosure summary="Cursor parameters">
                      <label className="studio-field">
                        <span className="studio-field-label">Cursor input param</span>
                        <input
                          className="studio-input"
                          disabled={disabled}
                          placeholder="starting_after"
                          value={typeof pollSource.cursorParam === 'string' ? pollSource.cursorParam : ''}
                          onChange={event => {
                            const nextSrc: Record<string, unknown> = { ...pollSource, kind: 'connect_tool', sideEffects: 'none' };
                            const trimmed = event.target.value.trim();
                            if (trimmed) nextSrc.cursorParam = trimmed;
                            else delete nextSrc.cursorParam;
                            updateField('source', nextSrc);
                          }}
                        />
                      </label>
                    </Disclosure>
                    {pollArgsSchema && (
                      <SchemaForm
                        key={`poll-args:${selectedToolName}:${activeCursorParam ?? ''}`}
                        label="Poll arguments"
                        allowExpressions={false}
                        schema={pollArgsSchema}
                        value={currentPollArgs}
                        disabled={disabled}
                        onChange={nextValue => {
                          const cleaned = sanitizePollArgs(nextValue, activeCursorParam);
                          const nextSrc: Record<string, unknown> = { ...pollSource, kind: 'connect_tool', sideEffects: 'none' };
                          if (Object.keys(cleaned).length > 0) nextSrc.args = cleaned;
                          else delete nextSrc.args;
                          updateField('source', nextSrc);
                        }}
                      />
                    )}
                    {typeof pollSource.schemaHash === 'string' && pollSource.schemaHash && (
                      <Disclosure summary="Schema hash">
                        <span className="studio-field-label">Pinned poll schemaHash</span>
                        <code className="studio-hash mono">{pollSource.schemaHash}</code>
                      </Disclosure>
                    )}
                  </>
                );
              })()}

              <Disclosure summary="For developers" open>
              {sourceKind === 'http_request' && <label className="studio-field">Method
                <input className="studio-input" value="GET" readOnly />
              </label>}
              <label className="studio-field">
                <span className="studio-field-label">Items path</span>
                <input
                  className="studio-input"
                  disabled={disabled}
                  placeholder="items or $"
                  value={typeof node.itemsPath === 'string' ? node.itemsPath : ''}
                  onChange={event => updateField('itemsPath', event.target.value)}
                />
              </label>
                <label className="studio-field">
                  <span className="studio-field-label">Cursor path</span>
                  <input
                    className="studio-input"
                    disabled={disabled}
                    placeholder="next_cursor"
                    value={typeof node.cursorPath === 'string' ? node.cursorPath : ''}
                    onChange={event => {
                      const trimmed = event.target.value.trim();
                      if (trimmed) {
                        updateField('cursorPath', trimmed);
                      } else {
                        const nextNode: StudioNode = { ...node };
                        delete nextNode.cursorPath;
                        onChange(nextNode);
                      }
                    }}
                  />
                </label>
              {sourceKind === 'http_request' && <>


                    <label className="studio-field">
                      <span className="studio-field-label">Cursor query parameter</span>
                      <input
                        className="studio-input"
                        disabled={disabled}
                        placeholder="after"
                        value={typeof pollSource.cursorQueryParam === 'string' ? pollSource.cursorQueryParam : ''}
                        onChange={event => {
                          const nextSrc: Record<string, unknown> = { ...pollSource, kind: 'http_request', method: 'GET' };
                          const trimmed = event.target.value.trim();
                          if (trimmed) nextSrc.cursorQueryParam = trimmed;
                          else delete nextSrc.cursorQueryParam;
                          updateField('source', nextSrc);
                        }}
                      />
                    </label>
                                </>}
              <label className="studio-field">
                <span className="studio-field-label">Dedupe key path</span>
                <input
                  className="studio-input"
                  disabled={disabled}
                  placeholder="id"
                  value={typeof node.dedupeKeyPath === 'string' ? node.dedupeKeyPath : ''}
                  onChange={event => updateField('dedupeKeyPath', event.target.value)}
                />
              </label>

              {stepTools}
              </Disclosure>
            </>
          );
        })()}

        {isTrigger && node.type === 'webhook' && (() => {
          const activeProviderId = typeof node.provider === 'string' ? node.provider : 'archway';
          const providerMeta = getWebhookProvider(activeProviderId) ?? WEBHOOK_PROVIDERS[0]!;
          const activeEventTypes = Array.isArray(node.eventTypes)
            ? node.eventTypes.filter((v): v is string => typeof v === 'string')
            : [];
          const eventTypesKey = `${node.id}:${JSON.stringify(activeEventTypes)}`;
          const eventTypesInputValue =
            webhookEventDraft && webhookEventDraft.key === eventTypesKey
              ? webhookEventDraft.value
              : activeEventTypes.join(', ');
          const commitEventTypesDraft = (raw: string) => {
            const parsed = raw
              .split(',')
              .map(item => item.trim())
              .filter(Boolean);
            setWebhookEventDraft(null);
            updateField('eventTypes', parsed.length > 0 ? [...new Set(parsed)] : undefined);
          };
          const toggleEventType = (eventType: string) => {
            const exists = activeEventTypes.includes(eventType);
            const next = exists
              ? activeEventTypes.filter(item => item !== eventType)
              : [...activeEventTypes, eventType];
            setWebhookEventDraft(null);
            updateField('eventTypes', next.length > 0 ? next : undefined);
          };
          const loadProviderSamplePin = () => {
            const sampleEnvelope =
              typeof node.provider === 'string'
                ? buildWebhookProviderSampleEnvelope(providerMeta)
                : structuredClone(providerMeta.samplePayload);
            if (onCommitPin) {
              const key = currentStepKey;
              setSamplePinError(null);
              void reportPinPersistence(
                () => onCommitPin(node.id, sampleEnvelope),
                message => setSamplePinError({ key, message }),
                'Unable to load the sample fixture.',
              );
            } else {
              commitFlow({
                ...flow,
                pinData: { ...(flow.pinData ?? {}), [node.id]: sampleEnvelope },
              });
            }
          };
          return (
            <>
              <label className="studio-field">
                <span className="studio-field-label">Provider</span>
                <EditorSelect
                  aria-label="Webhook provider"
                  disabled={disabled}
                  value={typeof node.provider === 'string' ? node.provider : ''}
                  onValueChange={selected => {
                    const value = selected;
                    const next: StudioNode = { ...node };
                    if (value) {
                      next.provider = value;
                    } else {
                      delete next.provider;
                    }
                    delete next.eventTypes;
                    setWebhookEventDraft(null);
                    onChange(next);
                  }}
                  options={[
                    { value: "", label: "Default (Archway Signed Webhook)" },
                    ...WEBHOOK_PROVIDERS.map(provider => (
                    { value: provider.id, label: provider.name }
                  )),
                  ]}
                />
              </label>
              <div className="studio-field">
                <span className="studio-field-label">Accept events for</span>
                <p className="studio-input">
                  {activeEventTypes.length ? activeEventTypes.map(value => value === 'inventory_levels/update' ? 'Inventory updates' : displayField(value)).join(', ') : 'All verified events are accepted.'}
                </p>
                <button
                  type="button"
                  className="studio-button"
                  disabled={disabled}
                  onClick={loadProviderSamplePin}
                >
                  Load {providerMeta.id === 'shopify' ? 'a Shopify example' : `${providerMeta.name} sample data`}
                </button>
                {providerMeta.requiresSecretRef && <>
                  <Badge tone="warn">A signing secret is required</Badge>
                  <p className="studio-muted">{providerMeta.setupSummary}</p>
                </>}
                <WebhookSecretRefField
                  node={node}
                  disabled={disabled}
                  connectedAccounts={connectedAccounts}
                  onChange={onChange}
                />
                <TriggerEndpointShare
                  flowSlug={flow.slug}
                  kind="webhook"
                  webhookSecretRef={typeof node.webhookSecretRef === 'string' ? node.webhookSecretRef : undefined}
                  dataSource={dataSource}
                  published={flowPublished}
                  apiPublicUrl={apiPublicUrl}
                />
                <Disclosure summary="For developers" open>
                  {startSettings}
                  <div className="studio-meta-block">
                    <span className="studio-signature">{providerMeta.requiresSecretRef ? 'Signature required' : 'Signature verification'}</span>
                    {!providerMeta.requiresSecretRef && <p className="studio-muted">{providerMeta.setupSummary}</p>}
                    <div className="studio-chip-row">
                      <Disclosure summary="Signature header"><code className="mono">{providerMeta.signatureHeader}</code></Disclosure>
                      {providerMeta.supportsChallenge && (
                        <span className="studio-badge">Auto challenge</span>
                      )}
                    </div>
                  </div>
                  <label className="studio-field">Allowed event types
                  <input
                    aria-label="Allowed webhook event types"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="Leave empty to accept all verified events"
                    value={eventTypesInputValue}
                    onChange={event => {
                      setWebhookEventDraft({ key: eventTypesKey, value: event.target.value });
                    }}
                    onBlur={event => {
                      commitEventTypesDraft(event.target.value);
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        commitEventTypesDraft(event.currentTarget.value);
                      }
                    }}
                  />
                  </label>
                  <p className="studio-help">Leave empty to accept all verified events.</p>
                  <p className="studio-help block mt-3">Set up the signing credential outside the automation.</p>

                  {observationTarget && createPortal(<>
                  <p>Choose event types</p>
                  <div className="studio-chip-row">
                    {providerMeta.commonEventTypes.map(eventType => {
                      const selected = activeEventTypes.includes(eventType);
                      return (
                        <button
                          key={eventType}
                          type="button"
                          disabled={disabled}
                          className={selected ? 'studio-button studio-button-primary' : 'studio-button'}
                          onClick={() => toggleEventType(eventType)}
                        >
                          {displayField(eventType)}
                        </button>
                      );
                    })}
                  </div>
                  </>, observationTarget)}

                  {stepTools}
                </Disclosure>
              </div>
              {samplePinError?.key === currentStepKey && (
                <p className="studio-error" role="alert">
                  {samplePinError.message}
                </p>
              )}
            </>
          );
        })()}

        {isTrigger && node.type === 'form' && (
          <>
            <label className="studio-field">
              <span className="studio-field-label">Who can use this form</span>
              <EditorSelect
                aria-label="Form access mode"
                disabled={disabled}
                value={node.authMode === 'authenticated' ? 'authenticated' : 'public_signed'}
                onValueChange={selected => updateField('authMode', selected)}
                options={[
                  { value: "public_signed", label: "Anyone with the link" },
                  { value: "authenticated", label: "Signed-in organization members" },
                ]}
              />
              {node.authMode !== 'authenticated' && <span className="studio-help">You can also require staff sign-in.</span>}
            </label>
            <label className="studio-field">
              <span className="studio-field-label">Submit button label</span>
              <input
                className="studio-input"
                disabled={disabled}
                value={typeof node.submitLabel === 'string' ? node.submitLabel : 'Submit'}
                onChange={event => updateField('submitLabel', event.target.value)}
              />
            </label>
            <FormFieldsEditor node={node} disabled={disabled} onChange={onChange} />
            <p className="studio-help">Use a text field for codes and postcodes.</p>
            <TriggerEndpointShare
              flowSlug={flow.slug}
              kind="form"
              dataSource={dataSource}
              published={flowPublished}
              apiPublicUrl={apiPublicUrl}
            />
          </>
        )}

        {isTrigger && node.type === 'email' && (
          <>
            <EmailTriggerFields
              node={node}
              disabled={disabled}
              connectedAccounts={connectedAccounts}
              onChange={onChange}
            />
            <TriggerEndpointShare
              flowSlug={flow.slug}
              kind="email"
              webhookSecretRef={typeof node.webhookSecretRef === 'string' ? node.webhookSecretRef : undefined}
              dataSource={dataSource}
              published={flowPublished}
              apiPublicUrl={apiPublicUrl}
            />
          </>
        )}

        {isTrigger && node.type === 'chat' && (
          <>
            <label className="studio-field">
              <span className="studio-field-label">Who can use this chat</span>
              <EditorSelect
                aria-label="Chat access mode"
                disabled={disabled}
                value={node.authMode === 'authenticated' ? 'authenticated' : 'public_signed'}
                onValueChange={selected => updateField('authMode', selected)}
                options={[
                  { value: "public_signed", label: "Anyone with a signed link" },
                  { value: "authenticated", label: "Signed-in organization members" },
                ]}
              />
            </label>
            <label className="studio-field">
              <span className="studio-field-label">Welcome message</span>
              <input
                className="studio-input"
                disabled={disabled}
                value={typeof node.welcomeMessage === 'string' ? node.welcomeMessage : ''}
                onChange={event => updateField('welcomeMessage', event.target.value)}
              />
            </label>
            <p className="studio-help">Browser chat is available when the link allows direct messages.</p>
            <TriggerEndpointShare
              flowSlug={flow.slug}
              kind="chat"
              dataSource={dataSource}
              published={flowPublished}
              apiPublicUrl={apiPublicUrl}
            />
            <Disclosure summary="For developers" open>
              <label className="studio-field">
                <span className="studio-field-label">Session key path</span>
                <input
                  className="studio-input"
                  disabled={disabled}
                  placeholder="metadata.session_id"
                  value={typeof node.sessionKeyPath === 'string' ? node.sessionKeyPath : ''}
                  onChange={event => updateField('sessionKeyPath', event.target.value)}
                />
              </label>
            <label className="studio-field">
              <span className="studio-field-label">Max message bytes</span>
              <input
                type="number"
                min={64}
                max={65536}
                className="studio-input"
                disabled={disabled}
                value={typeof node.maxMessageBytes === 'number' ? node.maxMessageBytes : DEFAULT_CHAT_MAX_MESSAGE_BYTES}
                onChange={event => {
                  const n = Number(event.target.value);
                  if (Number.isSafeInteger(n)) updateField('maxMessageBytes', n);
                }}
              />
              <span className="studio-help">64 to 65,536 bytes<br />The hosted chat limits the composer to 4,000 characters.</span>
            </label>
            {frequency}
            {startSettings}
            </Disclosure>
          </>
        )}

        {isTrigger && numbers?.status === 'ready' && isDropAnomaly(numbers.analytics.anomaly) && (
          <TriggerAnomalyChart anomaly={numbers.analytics.anomaly} series={numbers.analytics.dailySeries} />
        )}

      </section>

      {!isTrigger && node.type === 'http_request' && (() => {
        const authConfig = extractHttpAuthConfig(node, connectProfileSlug);
        const paginationConfig = extractHttpPaginationConfig(node);
        const paginationEligible =
          readOnlyMethod && (node.sideEffects === undefined || node.sideEffects === 'none');
        const loopDepth = computeLoopDepth(flow, node.id);
        const observedHttp =
          observedSchemas && Object.hasOwn(observedSchemas.byNodeId, node.id)
            ? observedSchemas.byNodeId[node.id]
            : undefined;
        const defaultHttpIdempotencyKey = defaultHttpIdempotencyKeyForNode(flow, node.id);
        return (
          <section className="studio-inspector-section" aria-label="HTTP request configuration">
            <div className="studio-http-address">
            <label className="studio-field">
              <span className="studio-field-label">Method</span>
              <EditorSelect
                aria-label="HTTP method"
                disabled={disabled}
                value={currentMethod}
                onValueChange={selected => {
                  const nextMethod = selected;
                  if (nextMethod === '__dynamic__') return;
                  const nextNode: StudioNode = { ...node, method: nextMethod };
                  if (!isReadOnlyHttpMethod(nextMethod)) {
                    delete nextNode.paginate;
                    delete nextNode.pagination;
                    if (nextNode.sideEffects === undefined || nextNode.sideEffects === 'none') {
                      nextNode.sideEffects =
                        nextMethod === 'PUT' || nextMethod === 'DELETE'
                          ? 'idempotent'
                          : 'non_idempotent';
                    }
                    if (
                      (nextMethod === 'POST' || nextMethod === 'PATCH') &&
                      nextNode.idempotencyKey === undefined &&
                      defaultHttpIdempotencyKey !== undefined
                    ) {
                      nextNode.idempotencyKey = defaultHttpIdempotencyKey;
                    }
                  } else {
                    if (!readOnlyMethod) {
                      nextNode.sideEffects = 'none';
                      if (isAutoDefaultHttpIdempotencyKey(flow, node.id, nextNode.idempotencyKey)) {
                        delete nextNode.idempotencyKey;
                      }
                    } else if (nextNode.sideEffects === 'non_idempotent' && nextNode.idempotencyKey === undefined) {
                      nextNode.sideEffects = 'none';
                    }
                    if (
                      nextMethod === 'HEAD' &&
                      nextNode.pagination &&
                      typeof nextNode.pagination === 'object' &&
                      !Array.isArray(nextNode.pagination) &&
                      ['json_cursor', 'offset'].includes(
                        String((nextNode.pagination as Record<string, unknown>).mode),
                      )
                    ) {
                      delete nextNode.pagination;
                    }
                  }
                  onChange(nextNode);
                }}
                options={[
                  ...(!hasExplicitLiteralMethod && !dynamicMethod ? [{ value: "", label: "Select HTTP method" }] : []),
                  ...(dynamicMethod ? [{ value: "__dynamic__", label: ["Dynamic ($expr: ", (node.method as { $expr: string }).$expr, ")"].join('') }] : []),
                  ...HTTP_METHODS.map(verb => (
                  { value: verb, label: verb }
                )),
                ]}
              />
            </label>
            {dynamicMethod && (
              <p className="studio-muted">
                Dynamic HTTP methods require an explicit sideEffects classification and cannot enable pagination.
              </p>
            )}
            {loopDepth >= 2 && !readOnlyMethod && (
              <p className="studio-muted">
                Inside nested for_each loops, bind a globally unique per-item field (such as loop.item.id) as idempotencyKey because inner loop.index resets per outer iteration.
              </p>
            )}

            {missingUrlSource ? (
              <ExpressionTarget.Provider value={httpTarget}>
              <SchemaForm
                mapInEditor
                key={`${node.id}-http-url`}
                expressionPaths={expressionPaths}
                allowedIds={allowedIds}
                previewContext={previewBundle.context}
                wasmKernel={wasmKernel}
                label="URL"
                schema={{ type: 'string' }}
                value={node.url ?? ''}
                disabled={disabled}
                required
                onChange={value => updateField('url', value)}
              />
              </ExpressionTarget.Provider>
            ) : (() => {
              const urlExpr = exprStringOf(node.url);
              const isUrlExpr = urlExpr !== undefined;
              return (
                <div className="studio-field">
                  <div className="studio-field-heading">
                    <span className="studio-field-label">URL</span>
                    {!disabled && (
                      <button
                        type="button"
                        className="studio-segment-btn"
                        aria-pressed={isUrlExpr}
                        onClick={() => updateField('url', isUrlExpr ? '' : { $expr: typeof node.url === 'string' ? node.url : '' })}
                      >
                        {isUrlExpr ? '$expr' : '{{ }}'}
                      </button>
                    )}
                  </div>
                  <ExpressionInput
                    ariaLabel={isUrlExpr ? 'URL expression' : 'URL'}
                    mode={isUrlExpr ? 'expr' : 'template'}
                    value={isUrlExpr ? urlExpr : typeof node.url === 'string' ? node.url : ''}
                    suggestions={autocompleteSuggestions}
                    disabled={disabled}
                    placeholder={isUrlExpr ? 'concat("https://api.example.com/orders/", trigger.id)' : 'https://api.example.com/orders/{{ trigger.id }}'}
                    dataAttribute="http-url"
                    onChange={nextValue => updateField('url', isUrlExpr ? { $expr: nextValue } : nextValue)}
                  />
                </div>
              );
            })()}
            </div>
            {typeof node.url === 'string' && !node.url.startsWith('https://') && <p className="studio-help">Use an HTTPS address.</p>}

            <label className="studio-field">
              <span className="studio-field-label">Authentication</span>
              <EditorSelect
                aria-label="HTTP authentication"
                disabled={disabled}
                value={authConfig.kind}
                onValueChange={selected => {
                  const nextKind = selected as HttpAuthKind;
                  const nextNode = applyHttpAuthConfig(
                    node,
                    { ...authConfig, kind: nextKind },
                    connectProfileSlug,
                    authConfig.headerName,
                  );
                  if (nextKind === 'none') {
                    const cleared = clearInlineUnbroughtForNode(flow, node.id, nextNode);
                    if (cleared.ui !== flow.ui) {
                      commitFlow(cleared);
                      return;
                    }
                  }
                  onChange(nextNode);
                }}
                options={[
                  { value: "none", label: "None" },
                  { value: "connect", label: "Connect credential ($secretRef)" },
                  { value: "env", label: "Local dev secret binding (env:$NAME)" },
                ]}
              />
            </label>
            {!disabled &&
              findings.some(f => f.message === 'The key typed into this step is not brought in. Set the sign-in in the step.') && (
                <button
                  type="button"
                  className="studio-button"
                  onClick={() => commitFlow(clearInlineUnbroughtForNode(flow, node.id))}
                >
                  {authConfig.kind === 'none' ? 'Keep without sign-in' : 'Keep without that key'}
                </button>
              )}

            {authConfig.profileMismatch && (
              <p className="studio-help" role="alert">
                Connect secret profile &quot;{authConfig.configuredProfile}&quot; does not match automation profile &quot;{connectProfileSlug}&quot;.
              </p>
            )}

            {authConfig.kind !== 'none' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Auth header</span>
                  <input
                    aria-label="HTTP auth header name"
                    className="studio-input"
                    disabled={disabled}
                    value={authConfig.headerName}
                    onChange={event =>
                      onChange(
                        applyHttpAuthConfig(
                          node,
                          { ...authConfig, headerName: event.target.value },
                          connectProfileSlug,
                          authConfig.headerName,
                        ),
                      )
                    }
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Auth scheme prefix</span>
                  <EditorSelect
                    aria-label="HTTP auth prefix"
                    disabled={disabled}
                    value={authConfig.prefix}
                    onValueChange={selected =>
                      onChange(
                        applyHttpAuthConfig(
                          node,
                          { ...authConfig, prefix: selected },
                          connectProfileSlug,
                          authConfig.headerName,
                        ),
                      )
                    }
                    options={[
                      ...HTTP_AUTH_PREFIXES.map(pref => (
                      { value: pref, label: pref ? pref.trim() : 'Raw header value (no prefix)' }
                    )),
                    ]}
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">
                    {authConfig.kind === 'connect' ? 'Connect credential key' : 'Secret binding key (env:<NAME>)'}
                  </span>
                  <input
                    aria-label="HTTP auth credential key"
                    className="studio-input"
                    disabled={disabled}
                    placeholder={authConfig.kind === 'connect' ? 'stripe.api_key' : 'PARTNER_API_KEY'}
                    value={authConfig.key}
                    onChange={event =>
                      onChange(
                        applyHttpAuthConfig(
                          node,
                          { ...authConfig, key: event.target.value },
                          connectProfileSlug,
                          authConfig.headerName,
                        ),
                      )
                    }
                  />
                </label>
              </>
            )}

            <HttpExtrasFields
              node={node}
              disabled={disabled}
              onChange={onChange}
              exprCtx={{ expressionPaths, allowedIds, previewContext: previewBundle.context, wasmKernel }}
            />

            {(node.body === undefined || typeof node.body === 'string' || exprStringOf(node.body) !== undefined) && (() => {
              const bodyExpr = exprStringOf(node.body);
              const isBodyExpr = bodyExpr !== undefined;
              return (
                <div className="studio-field">
                  <div className="studio-field-heading">
                    <span className="studio-field-label">
                      {isBodyExpr ? 'Request body expression' : 'Request body template'}
                    </span>
                    {!disabled && (
                      <button
                        type="button"
                        className="studio-segment-btn"
                        aria-pressed={isBodyExpr}
                        onClick={() =>
                          updateField(
                            'body',
                            isBodyExpr ? '' : { $expr: typeof node.body === 'string' ? node.body : 'trigger' },
                          )
                        }
                      >
                        {isBodyExpr ? '$expr' : '{{ }}'}
                      </button>
                    )}
                  </div>
                  <ExpressionInput
                    multiline
                    rows={3}
                    ariaLabel={isBodyExpr ? 'HTTP body expression' : 'HTTP body template'}
                    mode={isBodyExpr ? 'expr' : 'template'}
                    value={isBodyExpr ? bodyExpr : typeof node.body === 'string' ? node.body : ''}
                    suggestions={autocompleteSuggestions}
                    disabled={disabled}
                    placeholder={isBodyExpr ? 'trigger' : '{"order_id": "{{ trigger.id }}"}'}
                    dataAttribute="http-body"
                    onChange={nextValue => updateField('body', isBodyExpr ? { $expr: nextValue } : nextValue || undefined)}
                  />
                </div>
              );
            })()}

            <label className="studio-field">
              <span className="studio-field-label">Read more pages</span>
              <EditorSelect
                aria-label="HTTP pagination mode"
                disabled={disabled || !paginationEligible}
                value={paginationEligible ? paginationConfig.mode : 'none'}
                onValueChange={selected =>
                  onChange(
                    applyHttpPaginationConfig(node, {
                      ...paginationConfig,
                      mode: selected as HttpPaginationModeValue,
                    }),
                  )
                }
                options={[
                  { value: "none", label: "None (single request)" },
                  { value: "link_header", label: "Link header (RFC 8288)" },
                  ...(currentMethod !== 'HEAD' ? [{ value: "json_cursor", label: "Follow the next page" }] : []),
                  ...(currentMethod !== 'HEAD' ? [{ value: "offset", label: "Offset / limit" }] : []),
                ]}
              />
            </label>

            {!paginationEligible && (
              <p className="studio-muted">
                Pagination is only available for literal GET, HEAD, or OPTIONS requests with read-only (none) side effects.
              </p>
            )}

            {paginationEligible && paginationConfig.mode !== 'none' && (
              <label className="studio-field">
                <span className="studio-field-label">Maximum pages <span className="studio-help">(1–10)</span></span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  aria-label="HTTP max pages"
                  className="studio-input"
                  disabled={disabled}
                  value={paginationConfig.maxPages ?? ''}
                  placeholder="10"
                  onChange={event => {
                    const raw = event.target.value.trim();
                    const parsed = raw ? Number(raw) : undefined;
                    onChange(
                      applyHttpPaginationConfig(node, {
                        ...paginationConfig,
                        maxPages: parsed && Number.isInteger(parsed) ? parsed : undefined,
                      }),
                    );
                  }}
                />
              </label>
            )}

            {readOnlyMethod && paginationConfig.mode === 'offset' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Offset query parameter</span>
                  <input
                    aria-label="Offset query parameter"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="offset"
                    value={paginationConfig.offsetParam ?? ''}
                    onChange={event =>
                      onChange(
                        applyHttpPaginationConfig(node, {
                          ...paginationConfig,
                          offsetParam: event.target.value,
                        }),
                      )
                    }
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Limit query parameter</span>
                  <input
                    aria-label="Limit query parameter"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="limit"
                    value={paginationConfig.limitParam ?? ''}
                    onChange={event =>
                      onChange(
                        applyHttpPaginationConfig(node, {
                          ...paginationConfig,
                          limitParam: event.target.value,
                        }),
                      )
                    }
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Page size (limit)</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    aria-label="Offset page limit"
                    className="studio-input"
                    disabled={disabled}
                    value={paginationConfig.limit ?? 50}
                    onChange={event => {
                      const n = Number(event.target.value);
                      if (Number.isInteger(n) && n >= 1) {
                        onChange(applyHttpPaginationConfig(node, { ...paginationConfig, limit: n }));
                      }
                    }}
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Start offset (optional)</span>
                  <input
                    type="number"
                    min={0}
                    aria-label="Offset start offset"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="0"
                    value={paginationConfig.startOffset ?? ''}
                    onChange={event => {
                      const raw = event.target.value.trim();
                      const n = raw === '' ? undefined : Number(raw);
                      if (n === undefined || (Number.isSafeInteger(n) && n >= 0)) {
                        onChange(applyHttpPaginationConfig(node, { ...paginationConfig, startOffset: n }));
                      }
                    }}
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Items JSON path</span>
                  <input
                    aria-label="Offset items path"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="items or $"
                    value={paginationConfig.itemsPath ?? ''}
                    onChange={event =>
                      onChange(
                        applyHttpPaginationConfig(node, {
                          ...paginationConfig,
                          itemsPath: event.target.value,
                        }),
                      )
                    }
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Has-more boolean path (optional)</span>
                  <input
                    aria-label="Offset has-more path"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="has_more"
                    value={paginationConfig.hasMorePath ?? ''}
                    onChange={event =>
                      onChange(
                        applyHttpPaginationConfig(node, {
                          ...paginationConfig,
                          hasMorePath: event.target.value,
                        }),
                      )
                    }
                  />
                </label>
              </>
            )}

            {requiresKey && <>
              {httpKeyFinding && <div role="alert" className="studio-error">
                Choose Expression and use a unique value from the start, an earlier step or the current loop item. The key must stay the same on a retry.
                <Disclosure summary="Issue details">{httpKeyFinding.message}</Disclosure>
              </div>}
              <SchemaForm
                key={`${node.id}-http-idempotency-key`}
                expressionPaths={expressionPaths}
                allowedIds={allowedIds}
                previewContext={previewBundle.context}
                wasmKernel={wasmKernel}
                inlineEditor
                label="Idempotency key ($expr)"
                schema={{
                  type: 'string',
                  description: 'This key helps prevent the same change from being made twice.',
                }}
                value={node.idempotencyKey ?? ''}
                disabled={disabled}
                required
                onChange={value => updateField('idempotencyKey', value)}
              />
            </>}
            {failureOptions}
            <Disclosure openOnError summary="For developers" open={!readOnlyMethod || requiresKey ? true : undefined}>

            {readOnlyMethod && paginationConfig.mode === 'json_cursor' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Where to find the next page token</span>
                  <input
                    aria-label="Cursor JSON path"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="meta.next_cursor"
                    value={paginationConfig.cursorPath ?? ''}
                    onChange={event =>
                      onChange(
                        applyHttpPaginationConfig(node, {
                          ...paginationConfig,
                          cursorPath: event.target.value,
                        }),
                      )
                    }
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Next page query parameter</span>
                  <input
                    aria-label="Cursor query parameter"
                    className="studio-input"
                    disabled={disabled}
                    placeholder="cursor"
                    value={paginationConfig.queryParam ?? ''}
                    onChange={event =>
                      onChange(
                        applyHttpPaginationConfig(node, {
                          ...paginationConfig,
                          queryParam: event.target.value,
                        }),
                      )
                    }
                  />
                </label>
              </>
            )}

            {(!readOnlyMethod || node.sideEffects !== 'none' || node.idempotencyKey !== undefined) && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Side effects</span>
                  <EditorSelect
                    aria-label="HTTP side effects"
                    disabled={disabled}
                    value={typeof node.sideEffects === 'string' ? node.sideEffects : readOnlyMethod ? 'none' : 'non_idempotent'}
                    onValueChange={selected => {
                      const nextEffects = selected;
                      const nextNode: StudioNode = { ...node, sideEffects: nextEffects };
                      if (nextEffects !== 'none') {
                        delete nextNode.paginate;
                        delete nextNode.pagination;
                      }
                      if (
                        nextEffects === 'non_idempotent' &&
                        nextNode.idempotencyKey === undefined &&
                        defaultHttpIdempotencyKey !== undefined
                      ) {
                        nextNode.idempotencyKey = defaultHttpIdempotencyKey;
                      }
                      onChange(nextNode);
                    }}
                    options={[
                      ...(readOnlyMethod ? [{ value: "none", label: "Read only" }] : []),
                      { value: "idempotent", label: "idempotent" },
                      { value: "non_idempotent", label: "non_idempotent" },
                    ]}
                  />
                  <span className="studio-help">For requests that change data, check what trying again can repeat.</span>
                </label>
              </>
            )}

            {stepTools}
            </Disclosure>
            {observedHttp && (
              <p className="studio-muted">
                Observed response schema from {observedHttp.sampleCount} sample
                {observedHttp.sampleCount === 1 ? '' : 's'} ({observedHttp.sources.join(', ')})
              </p>
            )}
          </section>
        );
      })()}

      {activeCodeInputError && <p role="alert">{activeCodeInputError} Check the input under For developers.</p>}
      {!isTrigger && <ControlStepFields detailsTarget={expressionTarget} key={node.id} node={node} flow={flow} paths={expressionPaths}
        disabled={disabled} manifests={manifests} dataSource={dataSource} parallelJoin={!skippable && node.type === 'merge'}
        update={updateField} onChange={onChange} />}
      {!isTrigger && (
        <DataAndCoreNodeFields
          key={`${node.id}:${node.type}`}
          node={node}
          disabled={disabled}
          connectProfileSlug={connectProfileSlug}
          connectTools={connectTools}
          connectedAccounts={connectedAccounts}
          onChange={onChange}
          exprCtx={{ expressionPaths, allowedIds, previewContext: previewBundle.context, wasmKernel }}
        />
      )}
      {!isTrigger && (node.type === 'llm' || node.type === 'agent' || node.type === 'agent_loop') && (() => {
        const instructionsExpr = exprStringOf(node.instructions);
        const isInstructionsExpr = instructionsExpr !== undefined;
        const inputExpr = exprStringOf(node.input);
        const isInputExpr = inputExpr !== undefined || node.input === undefined;
        return (
          <section className="studio-inspector-section" aria-label="Prompt and input expressions">
            <div className="studio-field">
              <div className="studio-field-heading">
                <span className="studio-field-label">Instructions template</span>
                {!disabled && (
                  <button
                    type="button"
                    className="studio-segment-btn"
                    aria-pressed={isInstructionsExpr}
                    onClick={() =>
                      updateField(
                        'instructions',
                        isInstructionsExpr
                          ? instructionsExpr
                          : { $expr: typeof node.instructions === 'string' ? node.instructions : '' },
                      )
                    }
                  >
                    {isInstructionsExpr ? '$expr' : '{{ }}'}
                  </button>
                )}
              </div>
              <ExpressionInput
                multiline
                rows={3}
                ariaLabel="LLM instructions template"
                mode={isInstructionsExpr ? 'expr' : 'template'}
                value={isInstructionsExpr ? instructionsExpr : typeof node.instructions === 'string' ? node.instructions : ''}
                suggestions={autocompleteSuggestions}
                disabled={disabled}
                placeholder="Summarize order {{ trigger.order_number }} for {{ trigger.customer.email }}"
                dataAttribute="llm-instructions"
                onChange={nextValue => updateField('instructions', isInstructionsExpr ? { $expr: nextValue } : nextValue)}
              />
            </div>
            {node.type === 'llm' && (isInputExpr || typeof node.input === 'string') && (
              <div className="studio-field">
                <span className="studio-field-label">Input expression</span>
                <ExpressionInput
                  ariaLabel="LLM input expression"
                  mode={isInputExpr ? 'expr' : 'template'}
                  value={inputExpr ?? (typeof node.input === 'string' ? node.input : '')}
                  suggestions={autocompleteSuggestions}
                  disabled={disabled}
                  placeholder="trigger"
                  dataAttribute="llm-input"
                  onChange={nextValue => {
                    const trimmed = nextValue.trim();
                    if (!trimmed) {
                      updateField('input', undefined);
                    } else if (isInputExpr) {
                      updateField('input', { $expr: nextValue });
                    } else {
                      updateField('input', nextValue);
                    }
                  }}
                />
              </div>
            )}
          </section>
        );
      })()}
      {(() => {
        if (isTrigger) return null;
        const argsRecord =
          node.args && typeof node.args === 'object' && !Array.isArray(node.args)
            ? (node.args as Record<string, unknown>)
            : {};
        const isConnectTool = node.type === 'connect_tool';
        const schemaProps = schema?.properties ?? {};
        const requiredSet = new Set(schema?.required ?? []);
        const stringArgEntries: Array<[string, JsonSchema]> = [];
        const remainingProps: Record<string, JsonSchema> = {};

        if (isConnectTool && !brokenArgument) {
          for (const [key, prop] of Object.entries(schemaProps)) {
            if (prop.type === 'string' && !prop.enum) {
              stringArgEntries.push([key, prop]);
            } else {
              remainingProps[key] = prop;
            }
          }
          for (const [key, val] of Object.entries(argsRecord)) {
            if (Object.hasOwn(schemaProps, key)) continue;
            if (typeof val === 'string' || exprStringOf(val) !== undefined) {
              stringArgEntries.push([key, { type: 'string' }]);
            }
          }
        }

        const remainingSchema: JsonSchema | undefined =
          isConnectTool && !brokenArgument
            ? Object.keys(remainingProps).length > 0
              ? {
                  ...schema,
                  properties: remainingProps,
                  required: (schema?.required ?? []).filter(key => Object.hasOwn(remainingProps, key)),
                }
              : undefined
            : schema;

        const showSchemaForm =
          Boolean(remainingSchema) &&
          !(
            remainingSchema!.type === 'object' &&
            !Object.keys(remainingSchema!.properties ?? {}).length &&
            !remainingSchema!.required?.length &&
            !remainingSchema!.description &&
            isConnectTool
          );

        return (
          <>
            {stringArgEntries.length > 0 && (
              <section className="studio-inspector-section" aria-label="Tool template arguments">
                {stringArgEntries.map(([argKey, argSchema]) => {
                  const rawVal = argsRecord[argKey];
                  const exprVal = exprStringOf(rawVal);
                  const isArgExpr = exprVal !== undefined;
                  const argLabel = formatArgLabel(argKey, argSchema.title);
                  const updateArg = (nextVal: unknown) => {
                    const updated = { ...argsRecord };
                    if (nextVal === undefined) delete updated[argKey];
                    else updated[argKey] = nextVal;
                    onChange({ ...node, args: updated });
                  };
                  return (
                    <div key={argKey} className="studio-field">
                      <div className="studio-field-heading">
                        <span className="studio-field-label">
                          {argLabel}
                          {requiredSet.has(argKey) && <span className="studio-sr-only"> required</span>}
                        </span>
                        {!disabled && (
                          <button
                            type="button"
                            className="studio-segment-btn"
                            aria-pressed={isArgExpr}
                            onClick={() =>
                              updateArg(isArgExpr ? '' : { $expr: typeof rawVal === 'string' ? rawVal : '' })
                            }
                          >
                            {isArgExpr ? '$expr' : '{{ }}'}
                          </button>
                        )}
                      </div>
                      {argSchema.description && <p className="studio-help">{argSchema.description}</p>}
                      <ExpressionInput
                        ariaLabel={argLabel}
                        mode={isArgExpr ? 'expr' : 'template'}
                        value={isArgExpr ? exprVal : typeof rawVal === 'string' ? rawVal : ''}
                        suggestions={autocompleteSuggestions}
                        disabled={disabled}
                        placeholder={isArgExpr ? 'trigger.id' : 'Type {{ to insert data'}
                        dataAttribute={`connect-arg-${argKey}`}
                        onChange={nextValue => updateArg(isArgExpr ? { $expr: nextValue } : nextValue)}
                      />
                    </div>
                  );
                })}
              </section>
            )}
            {showSchemaForm && remainingSchema && (
              <section className="studio-inspector-section">
                <SourceTarget.Provider value={sourceTarget}>
                <SchemaForm
                  key={`${node.id}:${typeof node.tool === 'string' ? node.tool : ''}:${typeof node.schemaHash === 'string' ? node.schemaHash : ''}`}
                  label="Arguments" hideLabel mapInEditor
                  expressionPaths={expressionPaths}
                  allowedIds={allowedIds}
                  previewContext={previewBundle.context}
                  wasmKernel={wasmKernel}
                  schema={remainingSchema}
                  value={node.args ?? {}}
                  disabled={disabled}
                  onChange={value => onChange({ ...node, args: value })}
                />
                </SourceTarget.Provider>
              </section>
            )}
          </>
        );
      })()}

      {!groupStartSettings && condition && (isTrigger
        ? <Disclosure summary={eventName.startsWith('order_') ? 'Limit which orders can start it' : 'Trigger filter'}
            open={node.filter != null || undefined}>{condition}</Disclosure>
        : node.type === 'hold_until' && node.filter == null && filterEditor !== node.id
          ? <div className="studio-field">
              <span className="studio-field-label">Condition</span>
              <EditorSelect aria-label="Condition" disabled={disabled} value="current"
                onValueChange={choice => { if (choice === 'add') setFilterEditor(node.id); }}
                options={[
                  { value: 'current', label: typeof node.correlationKey === 'object' && node.correlationKey !== null &&
                    '$expr' in node.correlationKey && node.correlationKey.$expr === 'trigger.properties.order_id'
                    ? 'Matches the starting order' : node.correlationKey ? 'Matches the selected value' : 'Every event counts' },
                  { value: 'add', label: 'Add an event filter' },
                ]} />
            </div>
        : <section className="studio-inspector-section" aria-label="Condition filter preview">
            <h3>Condition</h3>{condition}
            {node.type === 'branch' && (
              <div className="studio-field studio-branch-expr-field">
                <span className="studio-field-label">Condition expression ($expr)</span>
                <ExpressionInput
                  ariaLabel="Condition expression"
                  mode="expr"
                  value={exprStringOf(node.condition) ?? ''}
                  suggestions={autocompleteSuggestions}
                  disabled={disabled}
                  placeholder="trigger.total_price"
                  dataAttribute="branch-condition"
                  onChange={nextValue => {
                    if (nextValue.trim() === '' && exprStringOf(node.condition) !== undefined) {
                      commitCondition('condition', { $expr: '' });
                    } else if (nextValue.length > 0) {
                      commitCondition('condition', { $expr: nextValue });
                    }
                  }}
                />
                <span className="studio-help">Type trigger., steps., vars., or press Ctrl+Space for suggestions.</span>
              </div>
            )}
          </section>)}
      {isEvent && (node.reentryPolicy || reentryDrafts[node.id]) && frequency}
      {isEvent && onToggleNumbers && <>
        <div className="studio-metrics-row py-4 text-sm">
          <span>Starts in the last {starts?.windowDays ?? 30} days</span>
          <span>{starts?.totalRuns?.toLocaleString() ?? 'Not known'}</span>
        </div>
        <Button className="w-full" aria-pressed={numbers?.status !== 'off'} onClick={onToggleNumbers}>Numbers</Button>
      </>}

      {node.type === 'switch' && Array.isArray(node.cases) && (
        <section className="studio-inspector-section" aria-label="Switch cases">
          <h3>Cases</h3>
          {node.cases.map((entry, index) => {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
            const record = entry as Record<string, unknown>;
            const caseKey = record.condition === undefined && record.when !== undefined ? 'when' : 'condition';
            const caseName = String(record.port ?? record.name ?? `Path ${index + 1}`);
            const current = record[caseKey];
            const simple = current && typeof current === 'object' ? current as Record<string, unknown> : null;
            const caption = simple?.op === 'eq' && typeof simple.path === 'string' && typeof simple.value === 'string'
              && !simple.caseInsensitive && Object.keys(simple).every(key => ['op', 'path', 'value'].includes(key))
              ? displayField(simple.path.split('.').at(-1) ?? '') + ' is ' + simple.value : undefined;
            const name = caseName.charAt(0).toUpperCase() + caseName.slice(1);
            return (
              <div className="studio-condition-case" key={`${node.id}:${index}`}>
                <h4>{name} path</h4>
                <Disclosure openOnError summary={caption ?? 'Edit condition'} open={!caption || filterDrafts[switchCaseDraftKey(node.id, index)] ? true : undefined}>
                <ConditionBuilder
                  place="switch"
                  label={`Path ${caseName}`}
                  value={record[caseKey]}
                  disabled={disabled}
                  fields={conditionFields}
                  draft={filterDrafts[switchCaseDraftKey(node.id, index)]}
                  onDraftChange={entry => setFilterDrafts(current => ({ ...current, [switchCaseDraftKey(node.id, index)]: entry }))}
                  previewContext={conditionPreviewContext}
                  wasmKernel={wasmKernel}
                  expressionPaths={expressionPaths}
                  allowedIds={allowedIds}
                  onChange={next => {
                    const cases = (node.cases as unknown[]).map((item, at) => (at === index ? { ...record, [caseKey]: next } : item));
                    onChange({ ...node, cases });
                  }}
                />
                </Disclosure>
              </div>
            );
          })}
        </section>
      )}

      {node.type !== 'http_request' && node.type !== 'branch' && failureOptions}

      {!defaultControlMode && runModeField}
      {node.sideEffects === 'non_idempotent' && keyField}
      <div className="studio-earlier-fields empty:hidden" ref={setSourceTarget} />

      <StepMetricsPanel numbers={numbers} nodeId={node.id} isTrigger={isTrigger} />

      {!schema && node.args != null && node.type !== 'connect_tool' && <div className="studio-inspector-section"><p className="studio-muted">These fields can only be edited in the automation’s For developers view.</p></div>}
      {!isTrigger && !isCodeNode && node.type !== 'branch' && typeof node.tool !== 'string' && exits}
      {(!isTrigger || node.type === 'schedule' || isEvent || groupStartSettings || typeof node.eventName === 'string' || (!isEvent && node.type !== 'manual' && frequency)) &&
        !['branch', 'poll', 'webhook', 'http_request', 'chat'].includes(node.type) && <Disclosure className="studio-inspector-section studio-developer-details" open={(groupStartSettings && (node.filter != null || filterDrafts[node.id])) || (keyIssue && !requiresKey) || invalidSchedule || isCodeNode || activeCodeInputError || ['wait', 'hold_until', 'subflow', 'merge', 'for_each', 'approval'].includes(node.type) ? true : undefined} openOnError summary="For developers">
        {(!isEvent || (!node.reentryPolicy && !reentryDrafts[node.id])) && frequency}
        {startSettings}
        {isTrigger && typeof node.eventName === 'string' && (
          <label className="studio-field">
            <span className="studio-field-label">Event name</span>
            <input
              className="studio-input"
              disabled={disabled}
              value={node.eventName}
              onChange={event => updateField('eventName', event.target.value)}
            />
          </label>
        )}

        {!isTrigger && node.type === 'approval' && (node.ledgerAction === undefined ||
          (typeof node.ledgerAction === 'string' && !/[\r\n]/.test(node.ledgerAction))) && (
          <label className="studio-field">Action Ledger code
            <input className="studio-input" disabled={disabled} value={node.ledgerAction ?? ''}
              onChange={event => updateField('ledgerAction', event.target.value)} />
          </label>
        )}
        {isTrigger && node.type === 'schedule' && (
            <label className="studio-field">
              <span className="studio-field-label">Schedule code</span>
              <input
                className="studio-input"
                aria-invalid={invalidSchedule}
                disabled={disabled}
                value={typeof node.cron === 'string' ? node.cron : ''}
                onChange={event => updateField('cron', event.target.value)}
              />
              {invalidSchedule && <span role="alert" className="studio-field-error">Enter a valid schedule.</span>}
              <span className="studio-help">For Monday at 9:00, enter 0 9 * * 1.</span>
            </label>
        )}
      {isCodeNode && (() => {
        const isWasmMode = typeof node.wasmBase64 === 'string' || node.transformSpec !== undefined;
        const literalValue = codeInputView?.raw ?? 'null';
        const syncedFrom = codeInputView?.formatted ?? 'null';
        return (
        <section className="studio-inspector-section">

          <label className="studio-field">
            <span className="studio-field-label">Language</span>
            <EditorSelect
              aria-label="Code language"
              disabled={disabled}
              value={
                isWasmMode
                  ? 'wasm'
                  : node.language === 'typescript' || node.language === 'ts'
                    ? 'typescript'
                    : 'javascript'
              }
              onValueChange={selected => {
                const mode = selected;
                const prevDraft = codeDrafts[node.id] ?? {};
                const saved = {
                  ...prevDraft,
                  ...(typeof node.code === 'string' ? { code: node.code } : {}),
                  ...(typeof node.wasmBase64 === 'string' ? { wasmBase64: node.wasmBase64 } : {}),
                  ...(node.transformSpec !== undefined ? { transformSpec: node.transformSpec } : {}),
                };
                setCodeDrafts(current => ({ ...current, [node.id]: saved }));
                const next: StudioNode = { ...node };
                if (mode === 'wasm') {
                  delete next.code;
                  next.language = 'wasm';
                  if (typeof saved.wasmBase64 === 'string') {
                    next.wasmBase64 = saved.wasmBase64;
                  } else if (saved.transformSpec !== undefined) {
                    next.transformSpec = saved.transformSpec;
                  } else if (typeof next.wasmBase64 !== 'string' && next.transformSpec === undefined) {
                    next.transformSpec = 'Identity';
                  }
                } else {
                  delete next.wasmBase64;
                  delete next.transformSpec;
                  next.language = mode;
                  const restored = typeof next.code === 'string' && next.code.trim()
                    ? next.code
                    : saved.code;
                  next.code =
                    restored && restored.trim()
                      ? restored
                      : mode === 'typescript'
                        ? 'export default function run(input: Record<string, unknown>) {\n  return input;\n}'
                        : 'export default function run(input) {\n  return input;\n}';
                }
                onChange(next);
              }}
              options={[
                { value: "javascript", label: "JavaScript" },
                { value: "typescript", label: "TypeScript" },
                { value: "wasm", label: "WebAssembly / TransformSpec" },
              ]}
            />
          </label>

          <p className="studio-help">JavaScript, TypeScript or WebAssembly / TransformSpec.</p>
          {!isWasmMode && (
            <CodeNodeEditor
              label="Source code"
              disabled={disabled}
              language={node.language === 'typescript' || node.language === 'ts' ? 'typescript' : 'javascript'}
              value={typeof node.code === 'string' ? node.code : ''}
              contextSuggestions={autocompleteSuggestions}
              inputExpr={codeExprInput ? String((node.input as { $expr: string }).$expr) : 'trigger'}
              previewInput={
                flow.pinData && Object.keys(flow.pinData).length > 0
                  ? buildPreviewInput(flow, node.id)
                  : node.input === undefined || (isCodeInputExpr(node.input) && node.input.$expr === 'trigger')
                    ? previewBundle.triggerPayload
                    : buildPreviewInput(flow, node.id)
              }
              onChange={nextCode => {
                const next: StudioNode = { ...node, code: nextCode };
                if (!next.language || next.language === 'wasm') {
                  next.language = 'javascript';
                }
                onChange(next);
              }}
              onLanguageChange={nextLang => {
                const next: StudioNode = { ...node, language: nextLang };
                delete next.wasmBase64;
                delete next.transformSpec;
                if (typeof next.code !== 'string' || !next.code.trim()) {
                  next.code =
                    nextLang === 'typescript'
                      ? 'export default function run(input: Record<string, unknown>) {\n  return input;\n}'
                      : 'export default function run(input) {\n  return input;\n}';
                }
                onChange(next);
              }}
            />
          )}

          <CodeWasmAndTimeoutFields
            node={node}
            isWasmMode={isWasmMode}
            disabled={disabled}
            onChange={onChange}
          />

          <div className="studio-field">
            <div className="studio-code-mode">
              <span className="studio-field-label">Input to the code</span>
              <div className="studio-segmented" role="group" aria-label="Input payload value mode">
                <button
                  type="button"
                  className="studio-segment-btn"
                  disabled={disabled}
                  aria-pressed={!codeExprInput}
                  onClick={() => {
                    setCodeInputDrafts(current => {
                      const nextDrafts = { ...current };
                      delete nextDrafts[node.id];
                      return nextDrafts;
                    });
                    const { nextInput, nextCache } = switchCodeInputMode(
                      node.input,
                      'json',
                      codeInputModes[node.id],
                    );
                    setCodeInputModes(current => ({ ...current, [node.id]: nextCache }));
                    if (nextInput !== node.input) {
                      onChange({ ...node, input: nextInput });
                    }
                  }}
                >
                  JSON
                </button>
                <button
                  type="button"
                  className="studio-segment-btn"
                  disabled={disabled}
                  aria-pressed={codeExprInput}
                  onClick={() => {
                    setCodeInputDrafts(current => {
                      const nextDrafts = { ...current };
                      delete nextDrafts[node.id];
                      return nextDrafts;
                    });
                    const { nextInput, nextCache } = switchCodeInputMode(
                      node.input,
                      'expr',
                      codeInputModes[node.id],
                    );
                    setCodeInputModes(current => ({ ...current, [node.id]: nextCache }));
                    if (nextInput !== node.input) {
                      onChange({ ...node, input: nextInput });
                    }
                  }}
                >
                  Expression
                </button>
              </div>
            </div>


            {codeExprInput ? (
              <ExpressionInput
                ariaLabel="Input payload expression"
                mode="expr"
                value={String((node.input as { $expr: string }).$expr)}
                suggestions={autocompleteSuggestions}
                disabled={disabled}
                placeholder="trigger"
                dataAttribute="code-input"
                onChange={nextExpr => onChange({ ...node, input: { $expr: nextExpr } })}
              />
            ) : (
              <>
                <textarea
                  aria-label="Input payload JSON"
                  className="studio-textarea mono"
                  rows={4}
                  spellCheck={false}
                  disabled={disabled}
                  value={literalValue}
                  onChange={event => {
                    const result = applyCodeInputEdit(event.target.value, syncedFrom);
                    setCodeInputDrafts(current => ({ ...current, [node.id]: result.entry }));
                    if (result.ok) {
                      setCodeInputModes(current => ({
                        ...current,
                        [node.id]: { ...(current[node.id] ?? {}), literal: result.parsed },
                      }));
                      onChange({ ...node, input: result.parsed });
                    }
                  }}
                />
                {activeCodeInputError && <p className="studio-help" role="alert">{activeCodeInputError}</p>}
              </>
            )}
          </div>
        </section>
        );
      })()}


        {stepTools}
        {toolDetails && extraSettings}
      </Disclosure>}

      {isTrigger && onOpenFlowSettings && <Button onClick={onOpenFlowSettings}>Flow settings</Button>}
      {isTrigger && onReplaceStart && (
        <div className="studio-inspector-footer">
          <Button disabled={disabled} onClick={onReplaceStart}>Replace start</Button>
          <Button variant="primary" disabled={!onSimulate || invalidSchedule} onClick={onSimulate}>Test the start</Button>
        </div>
      )}
      {!isTrigger && (onDelete || dataSource.testStep) && (
        <div className="studio-inspector-footer">
          {dataSource.testStep && <Button disabled={visibleStepTest?.running} onClick={() => {
            setInspectorTab('results');
            void handleRunSingleStep();
          }}>Test this step</Button>}
          {onDelete && (
            <button type="button" className="studio-plain-choice" disabled={disabled} onClick={onDelete}>
              <span>Remove</span>
            </button>
          )}
        </div>
      )}
      </div>
      </ExpressionTarget.Provider>
      </RepairTarget.Provider>
    </aside>
  );
}
