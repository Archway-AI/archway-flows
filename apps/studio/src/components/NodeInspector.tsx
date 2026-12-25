'use client';

import { AlertCircle, AlertTriangle, ExternalLink, LoaderCircle, Pin, Play, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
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
  applyFilterDraftEdit,
  getFilterFieldKey,
  isCodeInputExpr,
  resolveCodeInputView,
  resolveFilterDraftView,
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
  previewFilter,
  useBrowserWasmKernel,
} from '../lib/wasm-preview';
import { handleTablistKeyDown } from '../lib/tabs';
import { computeStepTestSignature, formatStepDuration, formatStepOutput, latestStepByNode, pinConfirmationVisible, pinFeedbackKey, pinValueKey, resolveStepTestView, resolveTestResultsView, runStepTest, type StepTestPlan, type TestResultsView } from '../lib/test-path';
import { reportPinPersistence } from '../lib/pin-sync';
import { PinDataPanel } from './PinDataPanel';
import { ExpressionEditor } from './ExpressionEditor';
import { SchemaForm, type JsonSchema } from './SchemaForm';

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
  filterDrafts?: Record<string, CodeInputDraftEntry>;
  onFilterDraftsChange?: Dispatch<SetStateAction<Record<string, CodeInputDraftEntry>>>;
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
  testRunId?: string;
  testRunErrorSummary?: string;
  testBusy?: boolean;
  hidden?: boolean;
  onTestWorkflow?: () => void;
  onPinOutput?: (nodeId: string, output: unknown) => Promise<void>;
  connectedAccounts?: readonly import('../lib/wave5c-api').ConnectedAccount[] | null;
  onAssignStepAccount?: (nodeId: string, account: import('../lib/wave5c-api').ConnectedAccount) => void;
}

type InspectorTab = 'configuration' | 'results';

const INSPECTOR_TABS: readonly InspectorTab[] = ['configuration', 'results'];

function NodeTestResults({
  node,
  view,
  feedbackKey,
  testBusy,
  pinnedValueKey,
  onTestWorkflow,
  onPinOutput,
}: {
  node: StudioNode;
  view: TestResultsView;
  feedbackKey: string;
  testBusy: boolean;
  pinnedValueKey: string | null;
  onTestWorkflow?: () => void;
  onPinOutput?: (nodeId: string, output: unknown) => Promise<void>;
}) {
  const [pinState, setPinState] = useState<{ key: string; status: 'saving' | 'saved' | 'error'; message?: string; valueKey?: string } | null>(null);
  const visiblePinState = pinState?.key === feedbackKey ? pinState : null;
  const pinned = pinnedValueKey !== null;

  if (view.kind === 'idle') {
    const testRunStale = view.stale;
    return (
      <section className="studio-inspector-section studio-test-empty" aria-label="Test results">
        <h3>{testRunStale ? 'Workflow changed since last test' : 'No test results yet'}</h3>
        <p className="studio-muted">
          {testRunStale
            ? 'Those results came from an earlier version of this workflow. Test again to see what this step receives and returns now.'
            : 'Test the workflow to see what this step receives and returns.'}
        </p>
        {onTestWorkflow && (
          <button
            type="button"
            className="studio-button studio-primary"
            disabled={testBusy}
            aria-busy={testBusy}
            onClick={onTestWorkflow}
          >
            {testBusy ? <LoaderCircle size={14} className="studio-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            <span>{testBusy ? 'Testing workflow…' : 'Test workflow'}</span>
          </button>
        )}
      </section>
    );
  }

  if (view.kind === 'failed-before-execution') {
    return (
      <section className="studio-inspector-section studio-test-results" aria-label="Test results">
        <div className="studio-test-meta">
          <span className="studio-node-status is-failed mono">failed</span>
        </div>
        <h3>Test run failed before any step ran</h3>
        <p className="studio-test-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{view.errorSummary}</span>
        </p>
      </section>
    );
  }

  if (view.kind === 'trigger-start') {
    return (
      <section className="studio-inspector-section studio-test-empty" aria-label="Test results">
        <h3>Started the test run</h3>
        <p className="studio-muted">The trigger supplied the test payload. Select a later step to see what it received and returned.</p>
      </section>
    );
  }

  if (view.kind === 'not-reached') {
    return (
      <section className="studio-inspector-section studio-test-empty" aria-label="Test results">
        <h3>Not reached</h3>
        <p className="studio-muted">The last test run took a different path, so this step did not run.</p>
      </section>
    );
  }

  const step = view.step;
  const outputText = formatStepOutput(step.output);
  const stepDuration = formatStepDuration(step);
  const canPin = Boolean(onPinOutput) && step.output !== undefined && step.output !== null;

  async function handlePin() {
    if (!onPinOutput) return;
    const key = feedbackKey;
    setPinState({ key, status: 'saving' });
    try {
      await onPinOutput(node.id, step.output);
      setPinState({ key, status: 'saved', valueKey: pinValueKey(step.output) });
    } catch (reason) {
      setPinState({
        key,
        status: 'error',
        message: reason instanceof Error ? reason.message : 'Unable to pin this output.',
      });
    }
  }

  return (
    <section className="studio-inspector-section studio-test-results" aria-label="Test results">
      <div className="studio-test-meta">
        <span className={`studio-node-status is-${step.status} mono`}>{step.status.replaceAll('_', ' ')}</span>
        {stepDuration && <span className="studio-test-chip mono">{stepDuration}</span>}
        {step.skippedWrite && <span className="studio-test-chip">Write skipped</span>}
        {(step.usedPinData || pinned) && <span className="studio-test-chip">Pinned</span>}
      </div>
      {step.error && (
        <p className="studio-test-error" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{step.error}</span>
        </p>
      )}
      <div className="studio-field">
        <span className="studio-field-label">Output</span>
        {outputText ? (
          <pre className="studio-test-output mono">{outputText}</pre>
        ) : (
          <p className="studio-muted">This step returned no output.</p>
        )}
        {step.outputTruncated && <p className="studio-muted">Output was truncated for display.</p>}
      </div>
      {canPin && (
        <div className="studio-toolbar-group">
          <button
            type="button"
            className="studio-button"
            disabled={visiblePinState?.status === 'saving'}
            onClick={() => void handlePin()}
          >
            <Pin size={13} aria-hidden="true" />
            <span>{visiblePinState?.status === 'saving' ? 'Pinning…' : 'Pin this output'}</span>
          </button>
          {pinConfirmationVisible(visiblePinState, pinnedValueKey) && <span className="studio-muted">Pinned as test data.</span>}
        </div>
      )}
      {visiblePinState?.status === 'error' && <p className="studio-test-error">{visiblePinState.message}</p>}
    </section>
  );
}

export function NodeInspector({
  hidden = false,
  node,
  flow, dataSource, manifests, connectTools = [], liveConnectTools = [], liveConnectToolNames, observedSchemas, onRefreshConnectTools, runSteps, commitFlow,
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
  testRunId,
  testRunErrorSummary,
  testBusy = false,
  onTestWorkflow,
  onPinOutput,
  connectedAccounts,
  onAssignStepAccount,
}: NodeInspectorProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('configuration');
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
  const testFeedbackKey = pinFeedbackKey({
    runKey: testRunId,
    stepIndex: testStep ? testSteps.indexOf(testStep) : null,
    nodeId: node.id,
  });
  const [loadedChoices, setLoadedChoices] = useState<Record<string, LoadOptionChoice[]>>({});
  const [loadingPickerId, setLoadingPickerId] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string>('');
  const [confirmRepinKey, setConfirmRepinKey] = useState<string | null>(null);
  const [localFilterDrafts, setLocalFilterDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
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
  const currentStepSignature = useMemo(() => computeStepTestSignature(flow, node.id), [flow, node.id]);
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
    const signature = computeStepTestSignature(flow, startNodeId);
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
  const filterDrafts = controlledFilterDrafts ?? localFilterDrafts;
  const setFilterDrafts = onFilterDraftsChange ?? setLocalFilterDrafts;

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
  const allowedIds = useMemo(() => upstreamIds(flow, node.id), [flow, node.id]);
  const { kernel: wasmKernel } = useBrowserWasmKernel();
  const previewBundle = useMemo(
    () => buildPreviewContext(flow, node.id, manifests, runSteps, connectTools, observedSchemas),
    [flow, node.id, manifests, runSteps, connectTools, observedSchemas],
  );
  const filterFieldKey = getFilterFieldKey(node, isTrigger);
  const activeFilterValue = filterFieldKey ? node[filterFieldKey] : undefined;
  const isExprCondition = filterFieldKey === 'condition' && isCodeInputExpr(activeFilterValue);
  const filterView = filterFieldKey && !isExprCondition
    ? resolveFilterDraftView(activeFilterValue, filterDrafts[node.id], isTrigger)
    : null;
  const activeFilterPreview = useMemo(() => {
    if (!filterFieldKey || activeFilterValue === undefined || isExprCondition || filterView?.error) return null;
    const targetContext = isTrigger
      ? previewBundle.triggerPayload
      : node.type === 'hold_until'
        ? buildHoldUntilPreviewPayload(node, previewBundle.triggerPayload, {
            context: previewBundle.context,
            pinData: flow.pinData,
          })
        : previewBundle.context;
    return previewFilter(activeFilterValue, targetContext, wasmKernel);
  }, [filterFieldKey, activeFilterValue, isExprCondition, filterView?.error, isTrigger, node, flow.pinData, previewBundle, wasmKernel]);
  const schema = match?.inputSchema as JsonSchema | undefined;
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

  return (
    <aside className="studio-inspector studio-panel is-floating nokey" aria-label="Node inspector" hidden={hidden}>
      <div className="studio-inspector-head">
        <div className="studio-panel-header studio-inspector-header">
          <div className="studio-inspector-title">
            <h2>{isTrigger ? 'Trigger settings' : 'Node settings'}</h2>
            <p className="studio-muted">{node.type.replaceAll('_', ' ')}</p>
          </div>
          <div className="studio-panel-header-end studio-inspector-header-end">
            {pathState === 'on-path' && <span className="studio-path-badge is-on-path">On path</span>}
            {pathState === 'failed' && <span className="studio-path-badge is-failed">Failed</span>}
            {pathState === 'cancelled' && <span className="studio-path-badge is-cancelled">Cancelled</span>}
            {pathState === 'not-reached' && <span className="studio-path-badge is-not-reached">Not reached</span>}
            <span className="studio-code-tag studio-inspector-node-id mono" title={node.id}>{node.id}</span>
            {onClose && (
              <button type="button" className="studio-icon-button studio-inspector-close" aria-label="Close inspector" onClick={onClose}>
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        <div className="studio-inspector-tabs">
          <div
            className="studio-segmented"
            role="tablist"
            aria-label="Inspector view"
            onKeyDown={event => handleTablistKeyDown(event, INSPECTOR_TABS, inspectorTab, setInspectorTab)}
          >
            <button
              type="button"
              role="tab"
              id="studio-inspector-tab-configuration"
              aria-controls="studio-inspector-panel-configuration"
              className="studio-segment-btn"
              aria-selected={inspectorTab === 'configuration'}
              tabIndex={inspectorTab === 'configuration' ? 0 : -1}
              onClick={() => setInspectorTab('configuration')}
            >
              Configuration
            </button>
            <button
              type="button"
              role="tab"
              id="studio-inspector-tab-results"
              aria-controls="studio-inspector-panel-results"
              className="studio-segment-btn"
              aria-selected={inspectorTab === 'results'}
              tabIndex={inspectorTab === 'results' ? 0 : -1}
              onClick={() => setInspectorTab('results')}
            >
              Test results
            </button>
          </div>
        </div>
      </div>

      <div
        className="studio-inspector-body"
        role="tabpanel"
        id="studio-inspector-panel-results"
        aria-labelledby="studio-inspector-tab-results"
        hidden={inspectorTab !== 'results'}
      >
        {inspectorTab === 'results' && (
          <NodeTestResults
            node={node}
            view={testResultsView}
            feedbackKey={testFeedbackKey}
            testBusy={testBusy}
            pinnedValueKey={flow.pinData && Object.hasOwn(flow.pinData, node.id) ? pinValueKey(flow.pinData[node.id]) : null}
            onTestWorkflow={onTestWorkflow}
            onPinOutput={onPinOutput}
          />
        )}
      </div>

      <div
        className="studio-inspector-body"
        role="tabpanel"
        id="studio-inspector-panel-configuration"
        aria-labelledby="studio-inspector-tab-configuration"
        hidden={inspectorTab !== 'configuration'}
      >

      {!isTrigger && dataSource.testStep && (
        <section className="studio-inspector-section" aria-label="Single step test">
          <div className="studio-toolbar-group">
            <button
              type="button"
              className="studio-button"
              disabled={visibleStepTest?.running}
              onClick={() => void handleRunSingleStep()}
            >
              <Play size={13} aria-hidden="true" />
              <span>{visibleStepTest?.running ? 'Running step…' : 'Run this step'}</span>
            </button>
            {currentStepResult && (
              <span className="studio-badge mono">
                {currentStepResult.status} · {currentStepResult.durationMs}ms
              </span>
            )}
          </div>
          {stepTestView === 'stale' && (
            <p className="studio-muted" role="status">
              Workflow changed since last step test. Run this step again to see current output.
            </p>
          )}
          {stepTestView === 'current' && visibleStepTest?.error && (
            <p className="studio-error" role="alert">
              {visibleStepTest.error}
            </p>
          )}
          {currentStepResult && (
            <div className="studio-step-result">
              {currentStepResult.error && (
                <p className="studio-error" role="alert">
                  {currentStepResult.error}
                </p>
              )}
              {currentStepResult.skippedWrite && (
                <p className="studio-muted">Dry-run mode: external write skipped (0 side effects).</p>
              )}
              {currentStepResult.output !== undefined && (
                <>
                  <pre className="studio-pre mono">
                    {JSON.stringify(currentStepResult.output, null, 2)}
                  </pre>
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
                      <Pin size={13} aria-hidden="true" />
                      <span>Pin output</span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      )}

      {findings.length > 0 && (
        <section className="studio-inspector-section" aria-label="Validation findings">
          <h3>Validation</h3>
          <ul className="studio-findings-list">
            {findings.map((finding, idx) => (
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
                  <strong className="mono">{finding.rule}</strong>
                  <p>{finding.message}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(() => {
        const needsAccount = findings.some(f => f.rule === 'ACCOUNT_REQUIRED');
        if (!needsAccount) return null;
        const eligible = connectedAccounts
          ? connectedAccounts.filter(a => a.enabled && a.status === 'connected' && a.credentialRef)
          : [];
        if (node.type === 'http_request' && eligible.length > 0 && onAssignStepAccount) {
          return (
            <section className="studio-inspector-section" aria-label="Step account">
              <label className="studio-field">
                <span className="studio-field-label">Connected account</span>
                <select
                  aria-label="Step connected account"
                  className="studio-input"
                  disabled={disabled}
                  value=""
                  onChange={event => {
                    const account = eligible.find(a => a.profileSlug === event.target.value);
                    if (account) onAssignStepAccount(node.id, account);
                  }}
                >
                  <option value="">Choose an account</option>
                  {eligible.map(a => (
                    <option key={a.profileSlug} value={a.profileSlug}>{a.displayName}</option>
                  ))}
                </select>
              </label>
            </section>
          );
        }
        return (
          <section className="studio-inspector-section" aria-label="Step account">
            <p className="studio-help">Connect the account, then import the file again.</p>
          </section>
        );
      })()}

      <section className="studio-inspector-section">
        <label className="studio-field">
          <span className="studio-field-label">Display label</span>
          <input
            className="studio-input"
            disabled={disabled}
            placeholder={node.id}
            value={typeof node.title === 'string' ? node.title : ''}
            onChange={event => updateField('title', event.target.value)}
          />
        </label>

        {!isTrigger && (
          <label className="studio-checkbox-row">
            <input
              type="checkbox"
              checked={node.disabled !== true && node.enabled !== false}
              disabled={disabled}
              onChange={event => {
                const enabled = event.target.checked;
                const next = { ...node };
                if (enabled) {
                  delete next.disabled;
                  if (next.enabled === false) next.enabled = true;
                } else {
                  next.disabled = true;
                }
                onChange(next);
              }}
            />
            <span>Node enabled during execution</span>
          </label>
        )}

        {isTrigger && typeof node.eventName === 'string' && (
          <label className="studio-field">
            <span className="studio-field-label">Event name</span>
            <input
              className="studio-input mono"
              disabled={disabled}
              value={node.eventName}
              onChange={event => updateField('eventName', event.target.value)}
            />
          </label>
        )}

        {isTrigger && node.type === 'schedule' && (
          <>
            <label className="studio-field">
              <span className="studio-field-label">Cron expression</span>
              <input
                className="studio-input mono"
                disabled={disabled}
                value={typeof node.cron === 'string' ? node.cron : ''}
                onChange={event => updateField('cron', event.target.value)}
              />
            </label>
            <label className="studio-field">
              <span className="studio-field-label">Timezone</span>
              <input
                className="studio-input"
                disabled={disabled}
                value={typeof node.timezone === 'string' ? node.timezone : 'UTC'}
                onChange={event => updateField('timezone', event.target.value)}
              />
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
                <span className="studio-field-label">Polling cadence</span>
                <select
                  aria-label="Polling cadence"
                  className="studio-input"
                  disabled={disabled}
                  value={cadenceMode}
                  onChange={event => {
                    const next = { ...node };
                    if (event.target.value === 'cron') {
                      delete next.intervalSec;
                      next.cron = typeof node.cron === 'string' && node.cron ? node.cron : '*/5 * * * *';
                    } else {
                      delete next.cron;
                      next.intervalSec = typeof node.intervalSec === 'number' ? node.intervalSec : 300;
                    }
                    onChange(next);
                  }}
                >
                  <option value="interval">Interval (seconds)</option>
                  <option value="cron">Cron schedule</option>
                </select>
              </label>

              {cadenceMode === 'cron' ? (
                <label className="studio-field">
                  <span className="studio-field-label">Cron expression</span>
                  <input
                    className="studio-input mono"
                    disabled={disabled}
                    value={typeof node.cron === 'string' ? node.cron : ''}
                    onChange={event => updateField('cron', event.target.value)}
                  />
                </label>
              ) : (
                <label className="studio-field">
                  <span className="studio-field-label">Interval seconds (30 - 86400)</span>
                  <input
                    type="number"
                    min={30}
                    max={86400}
                    className="studio-input mono"
                    disabled={disabled}
                    value={typeof node.intervalSec === 'number' ? node.intervalSec : 300}
                    onChange={event => {
                      const n = Number(event.target.value);
                      if (Number.isSafeInteger(n)) updateField('intervalSec', n);
                    }}
                  />
                </label>
              )}

              <label className="studio-field">
                <span className="studio-field-label">Poll source</span>
                <select
                  aria-label="Poll source"
                  className="studio-input"
                  disabled={disabled}
                  value={sourceKind}
                  onChange={event => {
                    const nextKind = event.target.value;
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
                >
                  <option value="http_request">HTTP GET endpoint</option>
                  <option value="connect_tool">Connect read-only tool</option>
                </select>
              </label>

              {sourceKind === 'http_request' ? (
                <>
                  <label className="studio-field">
                    <span className="studio-field-label">GET URL</span>
                    <input
                      className="studio-input mono"
                      disabled={disabled}
                      value={typeof pollSource.url === 'string' ? pollSource.url : ''}
                      onChange={event => updateField('source', { ...pollSource, kind: 'http_request', method: 'GET', url: event.target.value })}
                    />
                  </label>
                  <label className="studio-field">
                    <span className="studio-field-label">Cursor query param</span>
                    <input
                      className="studio-input mono"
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
                      <select
                        aria-label="Connect polling tool"
                        className="studio-input mono"
                        disabled={disabled}
                        value={selectedToolName}
                        onChange={event => {
                          const chosen = pollTools.find(t => t.name === event.target.value);
                          if (!chosen) return;
                          onChange(buildConnectPollTriggerNode(node, chosen));
                        }}
                      >
                        <option value="">Select a pinned polling tool</option>
                        {hasUnlistedSelected && (
                          <option value={selectedToolName} disabled>
                            {selectedToolName} (not a list/polling tool)
                          </option>
                        )}
                        {pollTools.map(tool => (
                          <option key={tool.name} value={tool.name}>
                            {tool.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="studio-field">
                      <span className="studio-field-label">Cursor input param</span>
                      <input
                        className="studio-input mono"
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
                      <div className="studio-meta-block">
                        <span className="studio-field-label">Pinned poll schemaHash</span>
                        <code className="studio-hash mono">{pollSource.schemaHash}</code>
                      </div>
                    )}
                  </>
                );
              })()}

              <label className="studio-field">
                <span className="studio-field-label">Items path</span>
                <input
                  className="studio-input mono"
                  disabled={disabled}
                  placeholder="items or $"
                  value={typeof node.itemsPath === 'string' ? node.itemsPath : ''}
                  onChange={event => updateField('itemsPath', event.target.value)}
                />
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Dedupe key path</span>
                <input
                  className="studio-input mono"
                  disabled={disabled}
                  placeholder="id"
                  value={typeof node.dedupeKeyPath === 'string' ? node.dedupeKeyPath : ''}
                  onChange={event => updateField('dedupeKeyPath', event.target.value)}
                />
              </label>
              <label className="studio-field">
                <span className="studio-field-label">Cursor path</span>
                <input
                  className="studio-input mono"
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
                <span className="studio-field-label">Webhook provider</span>
                <select
                  aria-label="Webhook provider"
                  className="studio-input"
                  disabled={disabled}
                  value={typeof node.provider === 'string' ? node.provider : ''}
                  onChange={event => {
                    const value = event.target.value;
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
                >
                  <option value="">Default (Archway Signed Webhook)</option>
                  {WEBHOOK_PROVIDERS.map(provider => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name} ({provider.category})
                    </option>
                  ))}
                </select>
              </label>
              <div className="studio-meta-block">
                <span className="studio-field-label">Signature verification</span>
                <p className="studio-muted">{providerMeta.setupSummary}</p>
                <div className="studio-chip-row">
                  <code className="mono">{providerMeta.signatureHeader}</code>
                  {providerMeta.requiresSecretRef && (
                    <span className="studio-badge studio-badge-warn">Secret ref required</span>
                  )}
                  {providerMeta.supportsChallenge && (
                    <span className="studio-badge">Auto challenge</span>
                  )}
                </div>
              </div>
              <div className="studio-field">
                <span className="studio-field-label">Allowed event types (optional)</span>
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
                        {eventType}
                      </button>
                    );
                  })}
                </div>
                <input
                  aria-label="Allowed webhook event types"
                  className="studio-input mono"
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
              </div>
              <button
                type="button"
                className="studio-button"
                disabled={disabled}
                onClick={loadProviderSamplePin}
              >
                Load {providerMeta.name} sample pinData
              </button>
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
              <span className="studio-field-label">Access mode</span>
              <select
                aria-label="Form access mode"
                className="studio-input"
                disabled={disabled}
                value={node.authMode === 'authenticated' ? 'authenticated' : 'public_signed'}
                onChange={event => updateField('authMode', event.target.value)}
              >
                <option value="public_signed">Public signed token</option>
                <option value="authenticated">Authenticated org member</option>
              </select>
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
            {Array.isArray(node.fields) && (
              <div className="studio-meta-block">
                <span className="studio-field-label">Form fields</span>
                <code className="mono">{node.fields.length} configured</code>
              </div>
            )}
          </>
        )}

        {isTrigger && node.type === 'chat' && (
          <>
            <label className="studio-field">
              <span className="studio-field-label">Access mode</span>
              <select
                aria-label="Chat access mode"
                className="studio-input"
                disabled={disabled}
                value={node.authMode === 'authenticated' ? 'authenticated' : 'public_signed'}
                onChange={event => updateField('authMode', event.target.value)}
              >
                <option value="public_signed">Public signed token</option>
                <option value="authenticated">Authenticated org member</option>
              </select>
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
            <label className="studio-field">
              <span className="studio-field-label">Session key path</span>
              <input
                className="studio-input mono"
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
                className="studio-input mono"
                disabled={disabled}
                value={typeof node.maxMessageBytes === 'number' ? node.maxMessageBytes : DEFAULT_CHAT_MAX_MESSAGE_BYTES}
                onChange={event => {
                  const n = Number(event.target.value);
                  if (Number.isSafeInteger(n)) updateField('maxMessageBytes', n);
                }}
              />
            </label>
          </>
        )}

        {typeof node.tool === 'string' && (() => {
          const liveMatch = liveConnectTools.find(item => item.name === node.tool);
          const isLive = Boolean(liveMatch) || (liveConnectToolNames?.has(node.tool) ?? false);
          const hashDrifted =
            Boolean(liveMatch?.schemaHash) &&
            typeof node.schemaHash === 'string' &&
            liveMatch!.schemaHash !== node.schemaHash;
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
          return (
            <div className="studio-meta-block">
              <div className="studio-field-heading">
                <span className="studio-field-label">Pinned tool</span>
                <span className="studio-code-tag mono">{isLive ? 'Live Connect' : 'Catalog'}</span>
              </div>
              <code className="mono">{node.tool}</code>
              {typeof node.schemaHash === 'string' && (
                <code className="studio-hash mono">{node.schemaHash}</code>
              )}
              {observedEntry && (
                <span className="studio-muted">
                  Observed output schema from {observedEntry.sampleCount} sample
                  {observedEntry.sampleCount === 1 ? '' : 's'} ({observedEntry.sources.join(', ')})
                </span>
              )}
              <div className="studio-toolbar-group">
                {onRefreshConnectTools && (
                  <button
                    type="button"
                    className="studio-button"
                    onClick={onRefreshConnectTools}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>Refresh Connect tools</span>
                  </button>
                )}
                {hashDrifted && !disabled && liveMatch?.schemaHash && !confirmingRepin && (
                  <button
                    type="button"
                    className="studio-button studio-primary"
                    onClick={() => setConfirmRepinKey(repinKey)}
                  >
                    <span>Re-pin live schema</span>
                  </button>
                )}
              </div>
              {confirmingRepin && liveMatch?.schemaHash && (
                <div className="studio-meta-block" role="alert">
                  <span className="studio-field-label">Confirm schema hash update</span>
                  <span className="studio-muted">
                    Current: <code className="mono">{String(node.schemaHash).slice(0, 19)}...</code>
                    {' -> '}
                    Live: <code className="mono">{liveMatch.schemaHash.slice(0, 19)}...</code>
                  </span>
                  {nextSideEffects !== null && (
                    <span className="studio-help">
                      Live tool annotations require stricter side effects. Confirming will change sideEffects from {String(node.sideEffects)} to {nextSideEffects}
                      {nextSideEffects === 'non_idempotent' ? ' (a dynamic $expr idempotencyKey is required before saving or publishing)' : ''}.
                    </span>
                  )}
                  {readOnlyNodeBroken && (
                    <span className="studio-help">
                      Live tool annotations no longer permit read-only execution. Replace this {node.type} node with a connect_tool node before saving.
                    </span>
                  )}
                  {hasStaleApprovalBinding && (
                    <span className="studio-help">
                      An approval node binds the previous schemaHash. Review and update governedSchemaHash before publishing.
                    </span>
                  )}
                  <div className="studio-toolbar-group">
                    <button
                      type="button"
                      className="studio-button studio-primary"
                      onClick={() => {
                        const nextNode: StudioNode = { ...node, schemaHash: liveMatch.schemaHash };
                        if (nextSideEffects !== null) {
                          nextNode.sideEffects = nextSideEffects;
                        }
                        onChange(nextNode);
                        setConfirmRepinKey(null);
                      }}
                    >
                      <span>Confirm re-pin</span>
                    </button>
                    <button
                      type="button"
                      className="studio-button"
                      onClick={() => setConfirmRepinKey(null)}
                    >
                      <span>Cancel</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </section>

      {!isTrigger && node.type === 'http_request' && (() => {
        const authConfig = extractHttpAuthConfig(node, connectProfileSlug);
        const paginationConfig = extractHttpPaginationConfig(node);
        const dynamicMethod = isDynamicHttpMethod(node.method);
        const hasExplicitLiteralMethod = typeof node.method === 'string' && node.method.trim().length > 0;
        const currentMethod = hasExplicitLiteralMethod
          ? (node.method as string).toUpperCase()
          : dynamicMethod
            ? '__dynamic__'
            : '';
        const readOnlyMethod = hasExplicitLiteralMethod && isReadOnlyHttpMethod(currentMethod);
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
            <h3>HTTP request</h3>
            <label className="studio-field">
              <span className="studio-field-label">Method</span>
              <select
                aria-label="HTTP method"
                className="studio-input"
                disabled={disabled}
                value={currentMethod}
                onChange={event => {
                  const nextMethod = event.target.value;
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
              >
                {!hasExplicitLiteralMethod && !dynamicMethod && (
                  <option value="">Select HTTP method</option>
                )}
                {dynamicMethod && (
                  <option value="__dynamic__">
                    Dynamic ($expr: {(node.method as { $expr: string }).$expr})
                  </option>
                )}
                {HTTP_METHODS.map(verb => (
                  <option key={verb} value={verb}>
                    {verb}
                  </option>
                ))}
              </select>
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

            {(!readOnlyMethod || node.sideEffects !== 'none' || node.idempotencyKey !== undefined) && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Side effects</span>
                  <select
                    aria-label="HTTP side effects"
                    className="studio-input"
                    disabled={disabled}
                    value={typeof node.sideEffects === 'string' ? node.sideEffects : readOnlyMethod ? 'none' : 'non_idempotent'}
                    onChange={event => {
                      const nextEffects = event.target.value;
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
                  >
                    {readOnlyMethod && <option value="none">none (read-only)</option>}
                    <option value="idempotent">idempotent</option>
                    <option value="non_idempotent">non_idempotent</option>
                  </select>
                </label>
                {(!readOnlyMethod && !(node.sideEffects === 'idempotent' && (currentMethod === 'PUT' || currentMethod === 'DELETE'))) ||
                node.sideEffects === 'non_idempotent' ? (
                  <SchemaForm
                    key={`${node.id}-http-idempotency-key`}
                    expressionPaths={expressionPaths}
                    allowedIds={allowedIds}
                    previewContext={previewBundle.context}
                    wasmKernel={wasmKernel}
                    label="Idempotency key ($expr)"
                    schema={{
                      type: 'string',
                      description: 'Dynamic $expr (trigger, steps, or loop) required for non-idempotent HTTP writes.',
                    }}
                    value={node.idempotencyKey ?? ''}
                    disabled={disabled}
                    required
                    onChange={value => updateField('idempotencyKey', value)}
                  />
                ) : null}
              </>
            )}

            <SchemaForm
              key={`${node.id}-http-url`}
              expressionPaths={expressionPaths}
              allowedIds={allowedIds}
              previewContext={previewBundle.context}
              wasmKernel={wasmKernel}
              label="URL"
              schema={{ type: 'string', description: 'HTTPS endpoint URL or $expr.' }}
              value={node.url ?? ''}
              disabled={disabled}
              required
              onChange={value => updateField('url', value)}
            />

            <label className="studio-field">
              <span className="studio-field-label">Authentication</span>
              <select
                aria-label="HTTP authentication"
                className="studio-input"
                disabled={disabled}
                value={authConfig.kind}
                onChange={event => {
                  const nextKind = event.target.value as HttpAuthKind;
                  onChange(
                    applyHttpAuthConfig(
                      node,
                      { ...authConfig, kind: nextKind },
                      connectProfileSlug,
                      authConfig.headerName,
                    ),
                  );
                }}
              >
                <option value="none">None</option>
                <option value="connect">Connect credential ($secretRef)</option>
                <option value="env">Local dev secret binding (env:$NAME)</option>
              </select>
            </label>

            {authConfig.profileMismatch && (
              <p className="studio-help" role="alert">
                Connect secret profile &quot;{authConfig.configuredProfile}&quot; does not match flow profile &quot;{connectProfileSlug}&quot;.
              </p>
            )}

            {authConfig.kind !== 'none' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Auth header</span>
                  <input
                    aria-label="HTTP auth header name"
                    className="studio-input mono"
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
                  <select
                    aria-label="HTTP auth prefix"
                    className="studio-input mono"
                    disabled={disabled}
                    value={authConfig.prefix}
                    onChange={event =>
                      onChange(
                        applyHttpAuthConfig(
                          node,
                          { ...authConfig, prefix: event.target.value },
                          connectProfileSlug,
                          authConfig.headerName,
                        ),
                      )
                    }
                  >
                    {HTTP_AUTH_PREFIXES.map(pref => (
                      <option key={pref || 'raw'} value={pref}>
                        {pref ? pref.trim() : 'Raw header value (no prefix)'}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">
                    {authConfig.kind === 'connect' ? 'Connect credential key' : 'Secret binding key (env:<NAME>)'}
                  </span>
                  <input
                    aria-label="HTTP auth credential key"
                    className="studio-input mono"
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
                {authConfig.kind === 'connect' && !authConfig.key && (
                  <p className="studio-help">
                    Connect the account, then import the file again.
                  </p>
                )}
              </>
            )}

            <label className="studio-field">
              <span className="studio-field-label">Pagination</span>
              <select
                aria-label="HTTP pagination mode"
                className="studio-input"
                disabled={disabled || !paginationEligible}
                value={paginationEligible ? paginationConfig.mode : 'none'}
                onChange={event =>
                  onChange(
                    applyHttpPaginationConfig(node, {
                      ...paginationConfig,
                      mode: event.target.value as HttpPaginationModeValue,
                    }),
                  )
                }
              >
                <option value="none">None (single request)</option>
                <option value="link_header">Link header (RFC 8288)</option>
                {currentMethod !== 'HEAD' && <option value="json_cursor">JSON cursor</option>}
                {currentMethod !== 'HEAD' && <option value="offset">Offset / limit</option>}
              </select>
            </label>

            {!paginationEligible && (
              <p className="studio-muted">
                Pagination is only available for literal GET, HEAD, or OPTIONS requests with read-only (none) side effects.
              </p>
            )}

            {paginationEligible && paginationConfig.mode !== 'none' && (
              <label className="studio-field">
                <span className="studio-field-label">Max pages (1-10)</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  aria-label="HTTP max pages"
                  className="studio-input mono"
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

            {readOnlyMethod && paginationConfig.mode === 'json_cursor' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Cursor JSON path</span>
                  <input
                    aria-label="Cursor JSON path"
                    className="studio-input mono"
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
                  <span className="studio-field-label">Cursor query parameter</span>
                  <input
                    aria-label="Cursor query parameter"
                    className="studio-input mono"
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

            {readOnlyMethod && paginationConfig.mode === 'offset' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Offset query parameter</span>
                  <input
                    aria-label="Offset query parameter"
                    className="studio-input mono"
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
                    className="studio-input mono"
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
                    className="studio-input mono"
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
                    className="studio-input mono"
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
                    className="studio-input mono"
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
                    className="studio-input mono"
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

            {observedHttp && (
              <p className="studio-muted">
                Observed response schema from {observedHttp.sampleCount} sample
                {observedHttp.sampleCount === 1 ? '' : 's'} ({observedHttp.sources.join(', ')})
              </p>
            )}
          </section>
        );
      })()}

      {filterFieldKey && !isExprCondition && filterView && (
        <section className="studio-inspector-section" aria-label="Condition filter preview">
          <div className="studio-field-heading">
            <h3>{isTrigger ? 'Trigger filter' : node.type === 'hold_until' ? 'Resume event filter' : 'Condition filter'}</h3>
            {activeFilterPreview && (
              <span
                className={`studio-validation-pill${activeFilterPreview.ok ? (activeFilterPreview.matched ? ' is-ok' : ' is-warn') : ' is-error'}`}
                role="status"
              >
                <span className="mono">{activeFilterPreview.engine.toUpperCase()}</span>
                <span>
                  {activeFilterPreview.ok
                    ? activeFilterPreview.matched
                      ? 'Matches (true)'
                      : 'No match (false)'
                    : activeFilterPreview.error}
                </span>
              </span>
            )}
          </div>
          <textarea
            aria-label={isTrigger ? 'Trigger filter JSON' : node.type === 'hold_until' ? 'Resume event filter JSON' : 'Condition filter JSON'}
            className="studio-textarea mono"
            rows={5}
            spellCheck={false}
            disabled={disabled}
            value={filterView.raw}
            onChange={event => {
              const result = applyFilterDraftEdit(event.target.value, filterView.formatted, isTrigger);
              setFilterDrafts(current => ({ ...current, [node.id]: result.entry }));
              if (result.ok) {
                const nextNode: StudioNode = { ...node, [filterFieldKey]: result.parsed };
                if (node.type === 'hold_until' && Object.hasOwn(nextNode, 'condition')) {
                  delete nextNode.condition;
                }
                onChange(nextNode);
              }
            }}
          />
          {filterView.error && (
            <p className="studio-help" role="alert">
              {filterView.error}
            </p>
          )}
        </section>
      )}

      {isCodeNode && (() => {
        const isWasmMode = typeof node.wasmBase64 === 'string' || node.transformSpec !== undefined;
        const literalValue = codeInputView?.raw ?? 'null';
        const syncedFrom = codeInputView?.formatted ?? 'null';
        return (
        <section className="studio-inspector-section">
          <h3>Code sandbox</h3>
          <label className="studio-field">
            <span className="studio-field-label">Language</span>
            <select
              aria-label="Code language"
              className="studio-input"
              disabled={disabled}
              value={
                isWasmMode
                  ? 'wasm'
                  : node.language === 'typescript' || node.language === 'ts'
                    ? 'typescript'
                    : 'javascript'
              }
              onChange={event => {
                const mode = event.target.value;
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
            >
              <option value="javascript">JavaScript (QuickJS sandbox)</option>
              <option value="typescript">TypeScript (stripped + QuickJS sandbox)</option>
              <option value="wasm">WebAssembly / TransformSpec</option>
            </select>
          </label>

          {!isWasmMode && (
            <label className="studio-field">
              <span className="studio-field-label">Source code</span>
              <textarea
                aria-label="Inline code source"
                className="studio-textarea mono"
                rows={10}
                spellCheck={false}
                disabled={disabled}
                placeholder={'export default function run(input) {\n  return input;\n}'}
                value={typeof node.code === 'string' ? node.code : ''}
                onChange={event => {
                  const next: StudioNode = { ...node, code: event.target.value };
                  if (!next.language || next.language === 'wasm') {
                    next.language = 'javascript';
                  }
                  onChange(next);
                }}
              />
            </label>
          )}

          <div className="studio-field">
            <div className="studio-field-heading">
              <span className="studio-field-label">Input payload</span>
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
                  className="studio-segment-btn mono"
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
                  $expr
                </button>
              </div>
            </div>
            <p className="studio-help">Expression or JSON passed as input to run(input).</p>
            {codeExprInput ? (
              <ExpressionEditor
                label="Input payload"
                value={String((node.input as { $expr: string }).$expr)}
                disabled={disabled}
                paths={expressionPaths}
                allowedIds={allowedIds}
                previewContext={previewBundle.context}
                wasmKernel={wasmKernel}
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

      {schema && !isTrigger && (
        <section className="studio-inspector-section">
          <h3>Parameters</h3>
          <SchemaForm
            key={`${node.id}:${typeof node.tool === 'string' ? node.tool : ''}:${typeof node.schemaHash === 'string' ? node.schemaHash : ''}`}
            label="Arguments"
            expressionPaths={expressionPaths}
            allowedIds={allowedIds}
            previewContext={previewBundle.context}
            wasmKernel={wasmKernel}
            schema={schema}
            value={node.args ?? {}}
            disabled={disabled}
            onChange={value => onChange({ ...node, args: value })}
          />
        </section>
      )}

      {relevantPickers.length > 0 && !isTrigger && (
        <section className="studio-inspector-section">
          <h3>Dynamic options</h3>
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
                <select
                  aria-label={picker.title}
                  className="studio-input"
                  disabled={disabled}
                  value={selectedValue}
                  onChange={event =>
                    onChange({
                      ...node,
                      loadOptions: { ...currentLoadOptions, [picker.id]: event.target.value },
                    })
                  }
                >
                  <option value="">
                    {choices.length ? 'Select option' : `Query ${picker.queryId}`}
                  </option>
                  {choices.map(choice => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
          {pickerError && <p className="studio-help">{pickerError}</p>}
        </section>
      )}

      {!isTrigger && (
        <section className="studio-inspector-section">
          <h3>Reliability and governance</h3>

          <label className="studio-field">
            <span className="studio-field-label">On error strategy</span>
            <select
              className="studio-input"
              value={String(onError.strategy ?? 'fail')}
              disabled={disabled}
              onChange={event =>
                onChange({
                  ...node,
                  onError: { ...onError, strategy: event.target.value },
                })
              }
            >
              <option value="fail">Fail run</option>
              <option value="continue">Continue</option>
              <option value="route">Route to error port</option>
            </select>
          </label>

          <label className="studio-field">
            <span className="studio-field-label">Side effects</span>
            <select
              className="studio-input"
              value={String(node.sideEffects ?? 'none')}
              disabled={disabled}
              onChange={event => {
                const nextEffects = event.target.value;
                const nextNode: StudioNode = { ...node, sideEffects: nextEffects };
                if (node.type === 'http_request' && nextEffects !== 'none') {
                  delete nextNode.paginate;
                  delete nextNode.pagination;
                }
                onChange(nextNode);
              }}
            >
              <option value="none">None (read-only)</option>
              <option value="idempotent">Idempotent write</option>
              <option value="non_idempotent">Non-idempotent write</option>
            </select>
          </label>

          <SchemaForm
            key={`${node.id}-idempotency`}
            expressionPaths={expressionPaths}
            allowedIds={allowedIds}
            previewContext={previewBundle.context}
            wasmKernel={wasmKernel}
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
        </section>
      )}

      <PinDataPanel
        key={node.id}
        flow={flow}
        node={node}
        disabled={disabled}
        dataSource={dataSource}
        onChange={commitFlow}
        onCommitPin={onCommitPin}
      />

      {!isTrigger && onDelete && (
        <div className="studio-inspector-footer">
          <button
            type="button"
            className="studio-button studio-danger-btn"
            disabled={disabled}
            onClick={onDelete}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Delete node</span>
          </button>
        </div>
      )}
      </div>
    </aside>
  );
}
