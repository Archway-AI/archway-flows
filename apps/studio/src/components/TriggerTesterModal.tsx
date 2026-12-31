'use client';

import { EditorSelect } from './EditorSelect';
import { Checkbox, Button } from '@archwayai/ui/ui';

import { AlertCircle } from 'lucide-react';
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
  resolveDefaultTriggerMode,
  summarizeRecentEvent,
  type FormTriggerDraft,
  type ManualTriggerDraft,
  type PollTriggerDraft,
  type SyntheticTriggerMode,
  type WebhookHeaderRow,
  type WebhookTriggerDraft,
} from '../lib/trigger-tester';
import type { StudioFlow } from '../lib/types';
import type { RecentEventsResult, RecentTriggerEvent } from '../lib/wave5c-api';

const TRIGGER_MODES: readonly SyntheticTriggerMode[] = ['webhook', 'form', 'poll', 'manual'];

const MODE_LABELS: Readonly<Record<SyntheticTriggerMode, string>> = {
  webhook: 'Webhook',
  form: 'Form',
  poll: 'Poll',
  manual: 'Manual',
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
  loadRecentEvents?: (slug: string) => Promise<RecentEventsResult>;
  onClose: () => void;
  onRunSimulation: (triggerPayload: Record<string, unknown>) => Promise<TriggerSimulationOutcome> | TriggerSimulationOutcome;
  onPinFixture?: (triggerPayload: Record<string, unknown>) => Promise<void> | void;
}

export function TriggerTesterModal({
  open,
  flow,
  editable,
  busy = false,
  loadRecentEvents,
  onClose,
  onRunSimulation,
  onPinFixture,
}: TriggerTesterModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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
  const [serverDeliveries, setServerDeliveries] = useState<readonly RecentTriggerEvent[]>([]);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState('');
  const [deliveriesLoading, setDeliveriesLoading] = useState(false);
  const deliveriesSeqRef = useRef(0);
  const submittingRef = useRef(false);
  const lockedRef = useRef(false);
  lockedRef.current = busy || pinning || submitting;

  useEffect(() => {
    if (!open || !loadRecentEvents) {
      setServerDeliveries([]);
      setSelectedDeliveryId('');
      setDeliveriesLoading(false);
      return;
    }
    const seq = ++deliveriesSeqRef.current;
    setDeliveriesLoading(true);
    setSelectedDeliveryId('');
    void loadRecentEvents(flow.slug)
      .then(result => {
        if (seq !== deliveriesSeqRef.current) return;
        setServerDeliveries(result.status === 'ok' ? result.events : []);
      })
      .catch(() => {
        if (seq === deliveriesSeqRef.current) setServerDeliveries([]);
      })
      .finally(() => {
        if (seq === deliveriesSeqRef.current) setDeliveriesLoading(false);
      });
  }, [open, flow.slug, loadRecentEvents]);

  const resetKeyRef = useRef(`${flow.slug}|${flow.trigger.id}|${flow.trigger.type}|${flow.trigger.provider ?? ''}`);
  useEffect(() => {
    const key = `${flow.slug}|${flow.trigger.id}|${flow.trigger.type}|${flow.trigger.provider ?? ''}`;
    if (resetKeyRef.current === key) {
      setPinNotice('');
      setActionError('');
      return;
    }
    resetKeyRef.current = key;
    const pinned = flow.pinData?.[flow.trigger.id];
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

  function handleSelectRecordedDelivery(eventId: string) {
    setSelectedDeliveryId(eventId);
    if (!eventId) return;
    const chosen = serverDeliveries.find(entry => entry.eventId === eventId);
    if (!chosen) return;
    const applied = applyRecentEventToDrafts(flow.trigger, chosen, mode);
    if (!applied.ok) {
      setActionError(applied.error);
      return;
    }
    setActionError('');
    setPinNotice('');
    setMode(applied.patch.mode);
    if (applied.patch.webhook) setWebhookDraft(applied.patch.webhook);
    if (applied.patch.form) setFormDraft(applied.patch.form);
    if (applied.patch.poll) setPollDraft(applied.patch.poll);
    if (applied.patch.manual) setManualDraft(applied.patch.manual);
  }

  async function handleRun() {
    if (!buildResult.ok || busy || pinning || submittingRef.current) return;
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
    if (!buildResult.ok || !editable || !onPinFixture || pinning || busy || submittingRef.current) return;
    setActionError('');
    setPinNotice('');
    setPinning(true);
    try {
      await onPinFixture(buildResult.payload);
      setPinNotice('Test data added to the start. Save the draft to keep it.');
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
            <div className="studio-muted">
              Nothing outside Archway changes during this simulation.

            </div>
          </div>
        </div>

        <div className="studio-modal-body">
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

          {loadRecentEvents && (deliveriesLoading || serverDeliveries.length > 0) && (
            <label className="studio-field">
              <span className="studio-field-label">Recorded deliveries</span>
              {deliveriesLoading ? (
                <p className="studio-muted" role="status">Loading recorded deliveries…</p>
              ) : (
                <EditorSelect
                  aria-label="Recorded deliveries"
                  value={selectedDeliveryId}
                  onValueChange={handleSelectRecordedDelivery}
                  options={[
                    { value: '', label: 'Fill from a recorded delivery' },
                    ...serverDeliveries.map(entry => ({
                      value: entry.eventId,
                      label: summarizeRecentEvent(entry).label,
                    })),
                  ]}
                />
              )}
            </label>
          )}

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
                    className="studio-input"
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
                    className="studio-input"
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
                      <span>Add header</span>
                    </button>
                  </div>
                  <div className="studio-kv-list">
                    {webhookDraft.headers.length > 0 && <div className="studio-kv-row" aria-hidden><span>Name</span><span>Value</span></div>}
                    {webhookDraft.headers.map(row => (
                      <div key={row.id} className="studio-kv-row">
                        <input
                          className="studio-input"
                          aria-label="Header name"
                          placeholder="x-event-id"
                          value={row.key}
                          onChange={event => updateHeader(row.id, { key: event.target.value })}
                        />
                        <input
                          className="studio-input"
                          aria-label="Header value"
                          placeholder="value"
                          value={row.value}
                          onChange={event => updateHeader(row.id, { value: event.target.value })}
                        />
                        <button
                          type="button"
                          className="studio-button"
                          aria-label={`Remove header ${row.key || row.id}`}
                          onClick={() => removeHeader(row.id)}
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
                <label className="studio-field">
                  <span className="studio-field-label">Example event data</span>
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
                    className="studio-input"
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
                      if (field.options?.length) {
                        const value = typeof currentVal === 'string' ? currentVal : '';
                        const choices = value && !field.options.includes(value) ? [value, ...field.options] : field.options;
                        return <label key={field.name} className="studio-field">
                          <span className="studio-field-label">{field.label} {field.required && <span className="studio-muted">Required</span>}</span>
                          <EditorSelect aria-label={field.label} value={value}
                            options={[{ value: '', label: 'Choose' }, ...choices.map(option => ({ value: option, label: option }))]}
                            onValueChange={next => setFormDraft(prev => ({ ...prev, values: { ...prev.values, [field.name]: next } }))} />
                        </label>;
                      }
                      if (field.type === 'boolean') {
                        return (
                          <label key={field.name} className="studio-checkbox-row">
                            <Checkbox
                              checked={currentVal === true}
                              onCheckedChange={checked =>
                                setFormDraft(prev => ({
                                  ...prev,
                                  values: { ...prev.values, [field.name]: checked === true },
                                }))
                              }
                            />
                            <span>
                              {field.label} <code className="mono">({field.name})</code>
                            </span>
                          </label>
                        );
                      }
                      if (field.type === 'json' || field.multiline) {
                        return (
                          <label key={field.name} className="studio-field">
                            <span className="studio-field-label">
                              {field.label} {field.required && <span className="studio-muted">Required</span>}
                            </span>
                            <textarea
                              aria-required={field.required}
                              className={field.multiline ? 'studio-textarea' : 'studio-textarea mono'}
                              rows={3}
                              value={typeof currentVal === 'string' ? currentVal : field.multiline ? '' : '{}'}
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
                            {field.label} {field.required && <span className="studio-muted">Required</span>}
                          </span>
                          <input
                            aria-required={field.required}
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
                <div className="studio-modal-fields">
                  <label className="studio-field">
                    <span className="studio-field-label">Key for avoiding repeats</span>
                    <input
                      className="studio-input"
                      placeholder="item_001"
                      value={pollDraft.key}
                      onChange={event => setPollDraft(prev => ({ ...prev, key: event.target.value }))}
                    />
                  </label>
                  <label className="studio-field">
                    <span className="studio-field-label">Next page token</span>
                    <input
                      className="studio-input"
                      placeholder="cursor_001"
                      value={pollDraft.cursor}
                      onChange={event =>
                        setPollDraft(prev => ({ ...prev, cursor: event.target.value }))
                      }
                    />
                  </label>
                </div>
                <label className="studio-field">
                  <span className="studio-field-label">Example item data</span>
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
                <span className="studio-field-label">Example start data</span>
                <textarea
                  className="studio-textarea mono"
                  rows={8}
                  value={manualDraft.payloadText}
                  onChange={event => setManualDraft({ payloadText: event.target.value })}
                />
              </label>
            )}
          </div>

          {!buildResult.ok && (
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
          <button ref={closeButtonRef} type="button" className="studio-button" disabled={busy || pinning} onClick={onClose}>
            Cancel
          </button>
          <div className="studio-toolbar-group">
            {onPinFixture && (
              <button
                type="button"
                className="studio-button"
                disabled={!editable || busy || pinning || submitting || !buildResult.ok}
                title={!editable ? 'Switch to Edit mode to pin trigger fixtures' : undefined}
                onClick={() => void handlePin()}
              >
                <span>{pinning ? 'Pinning…' : 'Save as test data'}</span>
              </button>
            )}
            <Button
              type="button"
              variant="primary"
              disabled={busy || pinning || submitting || !buildResult.ok}
              onClick={() => void handleRun()}
            >
              <span>{busy || submitting ? 'Running…' : 'Test with this input'}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
