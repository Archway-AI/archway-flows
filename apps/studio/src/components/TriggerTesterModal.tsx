'use client';

import { AlertCircle, Pin, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { handleTablistKeyDown } from '../lib/tabs';
import {
  applyRecentEventToDrafts,
  buildFormTriggerPayload,
  buildManualTriggerPayload,
  buildPollTriggerPayload,
  buildWebhookTriggerPayload,
  createInitialFormDraft,
  createInitialManualDraft,
  createInitialPollDraft,
  createInitialWebhookDraft,
  describeRecentEvent,
  formatRecentEventTimestamp,
  resolveDefaultTriggerMode,
  type FormTriggerDraft,
  type ManualTriggerDraft,
  type PollTriggerDraft,
  type SyntheticTriggerMode,
  type TriggerTesterSource,
  type WebhookHeaderRow,
  type WebhookTriggerDraft,
} from '../lib/trigger-tester';
import type { StudioFlow } from '../lib/types';
import {
  getDefaultWave5cClient,
  RECENT_EVENTS_LIMIT,
  type RecentEventsResult,
  type RecentTriggerEvent,
} from '../lib/wave5c-api';
import '../wave5c.css';

const TRIGGER_MODES: readonly SyntheticTriggerMode[] = ['webhook', 'form', 'poll', 'manual'];

const TESTER_SOURCES: readonly TriggerTesterSource[] = ['manual', 'recent'];

const SOURCE_LABELS: Readonly<Record<TriggerTesterSource, string>> = {
  manual: 'Sample / Manual',
  recent: 'Recent events',
};

export type RecentEventsState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'ok'; readonly events: readonly RecentTriggerEvent[]; readonly eventName?: string }
  | { readonly phase: 'unavailable'; readonly reason: string };

const IDLE_RECENT_EVENTS: RecentEventsState = { phase: 'idle' };

function toRecentEventsState(result: RecentEventsResult): RecentEventsState {
  if (result.status === 'unavailable') return { phase: 'unavailable', reason: result.reason };
  return {
    phase: 'ok',
    events: result.events.slice(0, RECENT_EVENTS_LIMIT),
    ...(result.eventName ? { eventName: result.eventName } : {}),
  };
}

function defaultLoadRecentEvents(slug: string): Promise<RecentEventsResult> {
  return getDefaultWave5cClient().fetchRecentEvents(slug);
}

export function RecentEventsPanel({
  state,
  error = '',
  onUse,
  onRefresh,
}: {
  state: RecentEventsState;
  error?: string;
  onUse: (event: RecentTriggerEvent) => void;
  onRefresh: () => void;
}) {
  const loading = state.phase === 'idle' || state.phase === 'loading';
  return (
    <div className="w5c-events" aria-busy={loading}>
      <div className="studio-field-heading">
        <span className="studio-field-label">
          Recent events{state.phase === 'ok' && state.eventName ? ` for ${state.eventName}` : ''}
        </span>
        <button type="button" className="studio-button" disabled={loading} onClick={onRefresh}>
          <RefreshCw size={13} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>
      {loading && (
        <p className="studio-muted" role="status">
          Loading recent events…
        </p>
      )}
      {state.phase === 'unavailable' && (
        <div className="w5c-events-unavailable" role="status">
          <p>{state.reason}</p>
          <p className="studio-muted">Manual JSON and sample payload testing still work.</p>
        </div>
      )}
      {state.phase === 'ok' && state.events.length === 0 && (
        <p className="studio-muted w5c-events-empty">No recent events recorded yet</p>
      )}
      {error && (
        <p className="w5c-events-error" role="alert">
          {error}
        </p>
      )}
      {state.phase === 'ok' && state.events.length > 0 && (
        <ul className="w5c-events-list">
          {state.events.slice(0, RECENT_EVENTS_LIMIT).map((event, index) => {
            const title = describeRecentEvent(event);
            return (
              <li key={`${event.eventId}-${index}`} className="w5c-events-row">
                <div className="w5c-events-meta">
                  <strong>{title}</strong>
                  <time className="studio-muted" dateTime={event.receivedAt || undefined}>
                    {formatRecentEventTimestamp(event.receivedAt)}
                  </time>
                  <code className="mono w5c-events-id">{event.eventId}</code>
                  {event.matchedFilter !== undefined && (
                    <span className={`w5c-events-tag${event.matchedFilter ? ' is-matched' : ' is-filtered'}`}>
                      {event.matchedFilter ? 'Matched filter' : 'Filtered out'}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="studio-button"
                  aria-label={`Use this event: ${title}, ${event.eventId}`}
                  onClick={() => onUse(event)}
                >
                  Use this event
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const MODE_LABELS: Readonly<Record<SyntheticTriggerMode, string>> = {
  webhook: 'Webhook',
  form: 'Form',
  poll: 'Poll',
  manual: 'Manual / Event',
};

export type TriggerSimulationOutcome =
  | boolean
  | { readonly ok: boolean; readonly error?: string }
  | void;

export interface TriggerTesterModalProps {
  open: boolean;
  flow: StudioFlow;
  editable: boolean;
  busy?: boolean;
  onClose: () => void;
  onRunSimulation: (triggerPayload: Record<string, unknown>) => Promise<TriggerSimulationOutcome> | TriggerSimulationOutcome;
  onPinFixture?: (triggerPayload: Record<string, unknown>) => Promise<void> | void;
  loadRecentEvents?: (slug: string) => Promise<RecentEventsResult>;
  initialSource?: TriggerTesterSource;
  initialRecentEvents?: RecentEventsState;
}

export function TriggerTesterModal({
  open,
  flow,
  editable,
  busy = false,
  onClose,
  onRunSimulation,
  onPinFixture,
  loadRecentEvents = defaultLoadRecentEvents,
  initialSource = 'manual',
  initialRecentEvents,
}: TriggerTesterModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const loadRecentEventsRef = useRef(loadRecentEvents);
  loadRecentEventsRef.current = loadRecentEvents;
  const recentSeqRef = useRef(0);
  const [source, setSource] = useState<TriggerTesterSource>(initialSource);
  const [recent, setRecent] = useState<{ slug: string | null; state: RecentEventsState }>(() => ({
    slug: initialRecentEvents ? flow.slug : null,
    state: initialRecentEvents ?? IDLE_RECENT_EVENTS,
  }));
  const [recentError, setRecentError] = useState('');
  const recentState = recent.slug === flow.slug ? recent.state : IDLE_RECENT_EVENTS;

  const existingTriggerPin = flow.pinData?.[flow.trigger.id];
  const [mode, setMode] = useState<SyntheticTriggerMode>(() => resolveDefaultTriggerMode(flow.trigger));
  const [webhookDraft, setWebhookDraft] = useState<WebhookTriggerDraft>(() =>
    createInitialWebhookDraft(flow.trigger, existingTriggerPin),
  );
  const [formDraft, setFormDraft] = useState<FormTriggerDraft>(() =>
    createInitialFormDraft(flow.trigger, existingTriggerPin),
  );
  const [pollDraft, setPollDraft] = useState<PollTriggerDraft>(() =>
    createInitialPollDraft(flow.trigger, existingTriggerPin),
  );
  const [manualDraft, setManualDraft] = useState<ManualTriggerDraft>(() =>
    createInitialManualDraft(flow.trigger, existingTriggerPin),
  );
  const [headerSeq, setHeaderSeq] = useState(10);
  const [pinNotice, setPinNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [pinning, setPinning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const lockedRef = useRef(false);
  lockedRef.current = busy || pinning || submitting;

  function loadRecent() {
    const slug = flow.slug;
    const seq = ++recentSeqRef.current;
    setRecent({ slug, state: { phase: 'loading' } });
    setRecentError('');
    loadRecentEventsRef.current(slug).then(
      result => {
        if (seq === recentSeqRef.current) setRecent({ slug, state: toRecentEventsState(result) });
      },
      (reason: unknown) => {
        if (seq !== recentSeqRef.current) return;
        setRecent({
          slug,
          state: { phase: 'unavailable', reason: reason instanceof Error && reason.message ? reason.message : 'Recent events could not be loaded.' },
        });
      },
    );
  }

  useEffect(() => {
    if (!open || source !== 'recent') return;
    if (recent.slug === flow.slug && recent.state.phase !== 'idle') return;
    loadRecent();
  }, [open, source, flow.slug]);

  useEffect(() => {
    if (!open) return;
    const pinned = flow.pinData?.[flow.trigger.id];
    setSource(initialSource);
    setRecentError('');
    setMode(resolveDefaultTriggerMode(flow.trigger));
    setWebhookDraft(createInitialWebhookDraft(flow.trigger, pinned));
    setFormDraft(createInitialFormDraft(flow.trigger, pinned));
    setPollDraft(createInitialPollDraft(flow.trigger, pinned));
    setManualDraft(createInitialManualDraft(flow.trigger, pinned));
    setPinNotice('');
    setActionError('');
  }, [open, flow.slug, flow.trigger.id, flow.trigger.type, flow.trigger.provider]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!lockedRef.current) onCloseRef.current();
        return;
      }
      if (event.key === 'Tab') {
        const focusable = [
          ...(dialogRef.current?.querySelectorAll<HTMLElement>(
            'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ) ?? []),
        ];
        if (!focusable.length) {
          event.preventDefault();
          return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, [open]);

  const buildResult = useMemo(() => {
    if (mode === 'webhook') {
      return buildWebhookTriggerPayload({
        trigger: flow.trigger,
        bodyText: webhookDraft.bodyText,
        headers: webhookDraft.headers,
        deliveryId: webhookDraft.deliveryId,
        eventType: webhookDraft.eventType,
      });
    }
    if (mode === 'form') {
      return buildFormTriggerPayload({
        fields: formDraft.fields,
        values: formDraft.values,
        rawJsonText: formDraft.rawJsonText,
        submissionId: formDraft.submissionId,
      });
    }
    if (mode === 'poll') {
      return buildPollTriggerPayload({
        itemText: pollDraft.itemText,
        cursor: pollDraft.cursor,
        key: pollDraft.key,
      });
    }
    return buildManualTriggerPayload({ payloadText: manualDraft.payloadText });
  }, [mode, flow.trigger, webhookDraft, formDraft, pollDraft, manualDraft]);

  if (!open) return null;

  function updateHeader(id: string, patch: Partial<WebhookHeaderRow>) {
    setWebhookDraft(prev => ({
      ...prev,
      headers: prev.headers.map(row => (row.id === id ? { ...row, ...patch } : row)),
    }));
  }

  function addHeader() {
    const nextId = `hdr_${headerSeq + 1}`;
    setHeaderSeq(value => value + 1);
    setWebhookDraft(prev => ({
      ...prev,
      headers: [...prev.headers, { id: nextId, key: '', value: '' }],
    }));
  }

  function removeHeader(id: string) {
    setWebhookDraft(prev => ({
      ...prev,
      headers: prev.headers.filter(row => row.id !== id),
    }));
  }

  function handleUseRecent(event: RecentTriggerEvent) {
    const applied = applyRecentEventToDrafts(flow.trigger, event, mode);
    if (!applied.ok) {
      setRecentError(applied.error);
      return;
    }
    const { patch } = applied;
    setRecentError('');
    setActionError('');
    setPinNotice('');
    setMode(patch.mode);
    if (patch.webhook) setWebhookDraft(patch.webhook);
    if (patch.form) setFormDraft(patch.form);
    if (patch.poll) setPollDraft(patch.poll);
    if (patch.manual) setManualDraft(patch.manual);
    setSource('manual');
  }

  async function handleRun() {
    if (!buildResult.ok || source !== 'manual' || busy || pinning || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    setPinNotice('');
    try {
      const outcome = await onRunSimulation(buildResult.payload);
      if (outcome === false) {
        setActionError('Unable to run simulation. Resolve pending editor issues and try again.');
        return;
      }
      if (outcome && typeof outcome === 'object' && 'ok' in outcome && !outcome.ok) {
        setActionError(outcome.error || 'Unable to run simulation.');
        return;
      }
      onClose();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : 'Unable to run simulation');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function handlePin() {
    if (!buildResult.ok || source !== 'manual' || !editable || !onPinFixture || pinning || busy || submittingRef.current) return;
    setActionError('');
    setPinNotice('');
    setPinning(true);
    try {
      await onPinFixture(buildResult.payload);
      setPinNotice(`Pinned synthetic payload on trigger "${flow.trigger.id}". Save the workflow to persist.`);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : 'Unable to pin trigger fixture');
    } finally {
      setPinning(false);
    }
  }

  return (
    <div
      className="studio-modal-backdrop nokey"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !busy && !pinning) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="studio-trigger-tester-title"
        className="studio-modal"
      >
        <div className="studio-modal-header">
          <div>
            <h2 id="studio-trigger-tester-title">Test with custom input</h2>
            <p className="studio-muted">
              Synthetic payload for <code className="mono">{flow.trigger.id}</code> ({flow.trigger.type.replaceAll('_', ' ')}). Runs with zero external writes.
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="studio-icon-button"
            aria-label="Close trigger tester"
            disabled={busy || pinning}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="studio-modal-body">
          <div
            className="studio-segmented"
            role="tablist"
            aria-label="Test input source"
            onKeyDown={event => handleTablistKeyDown(event, TESTER_SOURCES, source, setSource)}
          >
            {TESTER_SOURCES.map(entry => (
              <button
                key={entry}
                type="button"
                role="tab"
                id={`studio-trigger-source-${entry}`}
                aria-controls="studio-trigger-source-panel"
                aria-selected={source === entry}
                tabIndex={source === entry ? 0 : -1}
                className="studio-segment-btn"
                onClick={() => setSource(entry)}
              >
                {SOURCE_LABELS[entry]}
              </button>
            ))}
          </div>

          {source === 'recent' && (
            <div role="tabpanel" id="studio-trigger-source-panel" aria-labelledby="studio-trigger-source-recent">
              <RecentEventsPanel state={recentState} error={recentError} onUse={handleUseRecent} onRefresh={loadRecent} />
            </div>
          )}

          {source === 'manual' && (
          <div
            className="studio-segmented"
            role="tablist"
            aria-label="Synthetic trigger mode"
            onKeyDown={event => handleTablistKeyDown(event, TRIGGER_MODES, mode, setMode)}
          >
            {TRIGGER_MODES.map(entry => (
              <button
                key={entry}
                type="button"
                role="tab"
                id={`studio-trigger-tab-${entry}`}
                aria-controls={`studio-trigger-panel-${entry}`}
                aria-selected={mode === entry}
                tabIndex={mode === entry ? 0 : -1}
                className="studio-segment-btn"
                onClick={() => setMode(entry)}
              >
                {MODE_LABELS[entry]}
              </button>
            ))}
          </div>

          )}

          {source === 'manual' && (
          <div
            role="tabpanel"
            id={`studio-trigger-panel-${mode}`}
            aria-labelledby={`studio-trigger-tab-${mode}`}
            className="studio-modal-fields"
          >
            {mode === 'webhook' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Event type (optional)</span>
                  <input
                    className="studio-input mono"
                    placeholder="orders/create"
                    value={webhookDraft.eventType}
                    onChange={event =>
                      setWebhookDraft(prev => ({ ...prev, eventType: event.target.value }))
                    }
                  />
                </label>
                <label className="studio-field">
                  <span className="studio-field-label">Delivery ID (optional)</span>
                  <input
                    className="studio-input mono"
                    placeholder="del_test_01"
                    value={webhookDraft.deliveryId}
                    onChange={event =>
                      setWebhookDraft(prev => ({ ...prev, deliveryId: event.target.value }))
                    }
                  />
                </label>
                <div className="studio-field">
                  <div className="studio-field-heading">
                    <span className="studio-field-label">Headers</span>
                    <button type="button" className="studio-button" onClick={addHeader}>
                      <Plus size={13} aria-hidden="true" />
                      <span>Add header</span>
                    </button>
                  </div>
                  <div className="studio-kv-list">
                    {webhookDraft.headers.map(row => (
                      <div key={row.id} className="studio-kv-row">
                        <input
                          className="studio-input mono"
                          aria-label="Header name"
                          placeholder="x-event-id"
                          value={row.key}
                          onChange={event => updateHeader(row.id, { key: event.target.value })}
                        />
                        <input
                          className="studio-input mono"
                          aria-label="Header value"
                          placeholder="value"
                          value={row.value}
                          onChange={event => updateHeader(row.id, { value: event.target.value })}
                        />
                        <button
                          type="button"
                          className="studio-icon-button"
                          aria-label={`Remove header ${row.key || row.id}`}
                          onClick={() => removeHeader(row.id)}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
                <label className="studio-field">
                  <span className="studio-field-label">Webhook JSON body</span>
                  <textarea
                    className="studio-textarea mono"
                    rows={7}
                    value={webhookDraft.bodyText}
                    onChange={event =>
                      setWebhookDraft(prev => ({ ...prev, bodyText: event.target.value }))
                    }
                  />
                </label>
              </>
            )}

            {mode === 'form' && (
              <>
                <label className="studio-field">
                  <span className="studio-field-label">Submission ID</span>
                  <input
                    className="studio-input mono"
                    placeholder="sub_studio_test_01"
                    value={formDraft.submissionId}
                    onChange={event =>
                      setFormDraft(prev => ({ ...prev, submissionId: event.target.value }))
                    }
                  />
                </label>
                {formDraft.fields.length > 0 ? (
                  <div className="studio-modal-fields">
                    {formDraft.fields.map(field => {
                      const currentVal = formDraft.values[field.name];
                      if (field.type === 'boolean') {
                        return (
                          <label key={field.name} className="studio-checkbox-row">
                            <input
                              type="checkbox"
                              checked={currentVal === true}
                              onChange={event =>
                                setFormDraft(prev => ({
                                  ...prev,
                                  values: { ...prev.values, [field.name]: event.target.checked },
                                }))
                              }
                            />
                            <span>
                              {field.label} <code className="mono">({field.name})</code>
                            </span>
                          </label>
                        );
                      }
                      if (field.type === 'json') {
                        return (
                          <label key={field.name} className="studio-field">
                            <span className="studio-field-label">
                              {field.label} {field.required && <span className="studio-required">Required</span>}
                            </span>
                            <textarea
                              className="studio-textarea mono"
                              rows={3}
                              value={typeof currentVal === 'string' ? currentVal : '{}'}
                              onChange={event =>
                                setFormDraft(prev => ({
                                  ...prev,
                                  values: { ...prev.values, [field.name]: event.target.value },
                                }))
                              }
                            />
                          </label>
                        );
                      }
                      return (
                        <label key={field.name} className="studio-field">
                          <span className="studio-field-label">
                            {field.label} {field.required && <span className="studio-required">Required</span>}
                          </span>
                          <input
                            type={field.type === 'number' ? 'number' : 'text'}
                            className={`studio-input${field.type === 'number' ? ' mono' : ''}`}
                            value={typeof currentVal === 'string' ? currentVal : ''}
                            onChange={event =>
                              setFormDraft(prev => ({
                                ...prev,
                                values: { ...prev.values, [field.name]: event.target.value },
                              }))
                            }
                          />
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <label className="studio-field">
                    <span className="studio-field-label">Form fields JSON</span>
                    <textarea
                      className="studio-textarea mono"
                      rows={6}
                      value={formDraft.rawJsonText}
                      onChange={event =>
                        setFormDraft(prev => ({ ...prev, rawJsonText: event.target.value }))
                      }
                    />
                  </label>
                )}
              </>
            )}

            {mode === 'poll' && (
              <>
                <div className="studio-two-col">
                  <label className="studio-field">
                    <span className="studio-field-label">Dedupe key</span>
                    <input
                      className="studio-input mono"
                      placeholder="item_001"
                      value={pollDraft.key}
                      onChange={event => setPollDraft(prev => ({ ...prev, key: event.target.value }))}
                    />
                  </label>
                  <label className="studio-field">
                    <span className="studio-field-label">Cursor</span>
                    <input
                      className="studio-input mono"
                      placeholder="cursor_001"
                      value={pollDraft.cursor}
                      onChange={event =>
                        setPollDraft(prev => ({ ...prev, cursor: event.target.value }))
                      }
                    />
                  </label>
                </div>
                <label className="studio-field">
                  <span className="studio-field-label">Synthetic poll item JSON</span>
                  <textarea
                    className="studio-textarea mono"
                    rows={7}
                    value={pollDraft.itemText}
                    onChange={event =>
                      setPollDraft(prev => ({ ...prev, itemText: event.target.value }))
                    }
                  />
                </label>
              </>
            )}

            {mode === 'manual' && (
              <label className="studio-field">
                <span className="studio-field-label">Trigger payload JSON</span>
                <textarea
                  className="studio-textarea mono"
                  rows={8}
                  value={manualDraft.payloadText}
                  onChange={event => setManualDraft({ payloadText: event.target.value })}
                />
              </label>
            )}
          </div>
          )}

          {source === 'manual' && !buildResult.ok && (
            <div className="studio-error" role="alert">
              <div className="studio-alert-head">
                <AlertCircle size={15} aria-hidden="true" />
                <strong>Payload blocked</strong>
              </div>
              <p>{buildResult.error}</p>
            </div>
          )}

          {actionError && (
            <p className="studio-error" role="alert">
              {actionError}
            </p>
          )}

          {pinNotice && (
            <p className="studio-notice" role="status">
              {pinNotice}
            </p>
          )}
        </div>

        <div className="studio-modal-footer">
          <button type="button" className="studio-button" disabled={busy || pinning} onClick={onClose}>
            Cancel
          </button>
          <div className="studio-toolbar-group">
            {onPinFixture && (
              <button
                type="button"
                className="studio-button"
                disabled={!editable || busy || pinning || submitting || source !== 'manual' || !buildResult.ok}
                title={!editable ? 'Switch to Edit mode to pin trigger fixtures' : undefined}
                onClick={() => void handlePin()}
              >
                <Pin size={14} aria-hidden="true" />
                <span>{pinning ? 'Pinning…' : 'Pin as trigger fixture'}</span>
              </button>
            )}
            <button
              type="button"
              className="studio-button studio-primary"
              disabled={busy || pinning || submitting || source !== 'manual' || !buildResult.ok}
              onClick={() => void handleRun()}
            >
              <Play size={14} aria-hidden="true" />
              <span>{busy || submitting ? 'Running…' : 'Run dry-run with payload'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
