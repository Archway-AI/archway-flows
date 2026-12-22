'use client';

import { AlertCircle, AlertTriangle, ExternalLink, RefreshCw, Trash2 } from 'lucide-react';
import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { DEFAULT_CHAT_MAX_MESSAGE_BYTES } from '@archwayai/flows-config';
import { type ExtensionPicker, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { buildConnectKeysUrl } from '../lib/api-client';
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
import type { FlowValidationFinding, PaletteItem, StudioNode, StudioFlow, StudioDataSource, StudioRunStep, ExtensionManifest } from '../lib/types';
import { computeUpstreamPaths, upstreamIds } from '../lib/upstream-schema';
import {
  buildHoldUntilPreviewPayload,
  buildPreviewContext,
  previewFilter,
  useBrowserWasmKernel,
} from '../lib/wasm-preview';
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
  onChange: (node: StudioNode) => void;
  onDelete?: () => void;
}

export function NodeInspector({
  node,
  flow, dataSource, manifests, connectTools = [], runSteps, commitFlow,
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
  onChange,
  onDelete,
}: NodeInspectorProps) {
  const [loadedChoices, setLoadedChoices] = useState<Record<string, LoadOptionChoice[]>>({});
  const [loadingPickerId, setLoadingPickerId] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string>('');
  const [localFilterDrafts, setLocalFilterDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [localCodeDrafts, setLocalCodeDrafts] = useState<Record<string, CodeSourceDraft>>({});
  const [localCodeInputDrafts, setLocalCodeInputDrafts] = useState<Record<string, CodeInputDraftEntry>>({});
  const [localCodeInputModes, setLocalCodeInputModes] = useState<Record<string, CodeInputModeCache>>({});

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

  const match = useMemo(
    () =>
      palette.find(
        item =>
          (typeof node.tool === 'string' && item.toolName === node.tool) ||
          (item.type === node.type && (!item.schemaHash || item.schemaHash === node.schemaHash)),
      ),
    [palette, node.tool, node.type, node.schemaHash],
  );

  const expressionPaths = useMemo(
    () => computeUpstreamPaths(flow, node.id, manifests, runSteps, connectTools),
    [flow, node.id, manifests, runSteps, connectTools],
  );
  const allowedIds = useMemo(() => upstreamIds(flow, node.id), [flow, node.id]);
  const { kernel: wasmKernel } = useBrowserWasmKernel();
  const previewBundle = useMemo(
    () => buildPreviewContext(flow, node.id, manifests, runSteps, connectTools),
    [flow, node.id, manifests, runSteps, connectTools],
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
          `Connect a live Flows API to query ${picker.queryId} (${picker.labelPath} / ${picker.valuePath}).`,
        );
      }
    } catch (reason) {
      setPickerError(reason instanceof Error ? reason.message : 'Unable to load options');
    } finally {
      setLoadingPickerId(null);
    }
  }

  return (
    <aside className="studio-inspector studio-panel" aria-label="Node inspector">
      <div className="studio-panel-header">
        <div>
          <h2>{isTrigger ? 'Trigger settings' : 'Node settings'}</h2>
          <p className="studio-muted">{node.type.replaceAll('_', ' ')}</p>
        </div>
        <span className="studio-code-tag mono">{node.id}</span>
      </div>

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

        {typeof node.tool === 'string' && (
          <div className="studio-meta-block">
            <span className="studio-field-label">Pinned tool</span>
            <code className="mono">{node.tool}</code>
            {typeof node.schemaHash === 'string' && (
              <code className="studio-hash mono">{node.schemaHash}</code>
            )}
          </div>
        )}
      </section>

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
            key={node.id}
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
              onChange={event => onChange({ ...node, sideEffects: event.target.value })}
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
    </aside>
  );
}
