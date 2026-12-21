'use client';

import { AlertCircle, AlertTriangle, ExternalLink, RefreshCw, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ExtensionPicker } from '@archwayai/flows-extensions';
import { buildConnectKeysUrl } from '../lib/api-client';
import type { FlowValidationFinding, PaletteItem, StudioNode, StudioFlow, StudioDataSource, StudioRunStep, ExtensionManifest } from '../lib/types';
import { computeUpstreamPaths, upstreamIds } from '../lib/upstream-schema';
import { PinDataPanel } from './PinDataPanel';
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
  onChange: (node: StudioNode) => void;
  onDelete?: () => void;
}

export function NodeInspector({
  node,
  flow, dataSource, manifests, runSteps, commitFlow,
  isTrigger,
  palette,
  pickers,
  findings,
  disabled,
  connectProfileSlug,
  connectConsoleUrl,
  loadOptions,
  onChange,
  onDelete,
}: NodeInspectorProps) {
  const [loadedChoices, setLoadedChoices] = useState<Record<string, LoadOptionChoice[]>>({});
  const [loadingPickerId, setLoadingPickerId] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string>('');

  const match = useMemo(
    () =>
      palette.find(
        item =>
          (typeof node.tool === 'string' && item.toolName === node.tool) ||
          (item.type === node.type && (!item.schemaHash || item.schemaHash === node.schemaHash)),
      ),
    [palette, node.tool, node.type, node.schemaHash],
  );

  const expressionPaths = useMemo(() => computeUpstreamPaths(flow, node.id, manifests, runSteps), [flow, node.id, manifests, runSteps]);
  const allowedIds = useMemo(() => upstreamIds(flow, node.id), [flow, node.id]);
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

      {schema && !isTrigger && (
        <section className="studio-inspector-section">
          <h3>Parameters</h3>
          <SchemaForm
            key={node.id}
            label="Arguments"
            expressionPaths={expressionPaths}
            allowedIds={allowedIds}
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

      <PinDataPanel key={node.id} flow={flow} node={node} disabled={disabled} dataSource={dataSource} onChange={commitFlow} />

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
