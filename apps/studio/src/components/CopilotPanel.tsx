'use client';

import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { CheckCircle2, Play, Wand2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  StudioCopilotDraftResponse,
  StudioDataSource,
  StudioFlow,
} from '../lib/types';
import { useBrowserWasmKernel, type PreviewEngine } from '../lib/wasm-preview';

interface CopilotPanelProps {
  flow: StudioFlow;
  flowFingerprint: string;
  hasUnappliedJson?: boolean;
  dataSource: StudioDataSource;
  editable: boolean;
  canAuthor?: boolean;
  connectTools?: readonly PinnedConnectToolDescriptor[];
  onApply: (nextFlow: StudioFlow, summary: string, expectedFingerprint: string) => void;
  onClose: () => void;
  inFrame?: boolean;
}

interface VerifiedDraftState {
  readonly response: StudioCopilotDraftResponse;
  readonly sourceFingerprint: string;
  readonly verifiedEngine: PreviewEngine;
}

export const MAX_COPILOT_REQUEST_BYTES = 240 * 1024;
const utf8Encoder = new TextEncoder();

export function measureCopilotRequestBytes(payload: unknown): number {
  return utf8Encoder.encode(JSON.stringify(payload)).length;
}

export function fitCopilotConnectToolsToByteBudget(
  basePayload: { readonly prompt: string; readonly slug: string; readonly currentFlow: StudioFlow },
  connectTools: readonly PinnedConnectToolDescriptor[],
  maxBytes = MAX_COPILOT_REQUEST_BYTES,
): { readonly ok: true; readonly connectTools: readonly PinnedConnectToolDescriptor[]; readonly bytes: number } | { readonly ok: false; readonly bytes: number } {
  const baseBytes = measureCopilotRequestBytes(basePayload);
  if (baseBytes > maxBytes) {
    return { ok: false, bytes: baseBytes };
  }
  if (!connectTools.length) {
    return { ok: true, connectTools: [], bytes: baseBytes };
  }
  const fitted: PinnedConnectToolDescriptor[] = [];
  let lastBytes = baseBytes;
  for (const tool of connectTools) {
    const candidate = [...fitted, tool];
    const nextBytes = measureCopilotRequestBytes({ ...basePayload, connectTools: candidate });
    if (nextBytes > maxBytes) continue;
    fitted.push(tool);
    lastBytes = nextBytes;
  }
  return { ok: true, connectTools: fitted, bytes: lastBytes };
}

const STARTER_PROMPTS = [
  'When a high-value order over $500 is created, look up the order, require Action Ledger approval, and hold fulfillment.',
  'When a review is submitted with rating 2 or lower, format the payload in JavaScript and alert helpdesk.',
  'Wait 24 hours after an order is paid, refresh the order, and notify if still unfulfilled.',
] as const;

export function CopilotPanel({
  flow,
  flowFingerprint,
  hasUnappliedJson = false,
  dataSource,
  editable,
  canAuthor = true,
  connectTools = [],
  onApply,
  onClose,
  inFrame = false,
}: CopilotPanelProps) {
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draftState, setDraftState] = useState<VerifiedDraftState | null>(null);
  const requestSeq = useRef(0);
  const { kernel } = useBrowserWasmKernel();

  useEffect(() => {
    setDraftState(current =>
      current && current.sourceFingerprint !== flowFingerprint ? null : current,
    );
  }, [flowFingerprint]);

  async function handleGenerate(overridePrompt?: string) {
    if (!canAuthor) return;
    const text = (overridePrompt ?? prompt).trim();
    if (!text) return;
    if (!dataSource.draftWithCopilot) {
      setError('Copilot drafting is unavailable for this data source.');
      return;
    }
    const seq = ++requestSeq.current;
    const sourceFingerprint = flowFingerprint;
    setBusy(true);
    setError('');
    setDraftState(null);
    try {
      const budgeted = fitCopilotConnectToolsToByteBudget(
        { prompt: text, slug: flow.slug, currentFlow: flow },
        connectTools,
      );
      if (!budgeted.ok) {
        setError(
          `Copilot request (${Math.ceil(budgeted.bytes / 1024)} KiB) exceeds the 240 KiB size limit. Reduce the prompt or pinned fixture size before drafting.`,
        );
        return;
      }
      const result = await dataSource.draftWithCopilot({
        prompt: text,
        slug: flow.slug,
        currentFlow: flow,
        ...(budgeted.connectTools.length ? { connectTools: budgeted.connectTools } : {}),
      });
      if (seq !== requestSeq.current) return;
      if (result.definition.slug !== flow.slug) {
        setError('Copilot draft slug does not match the open flow.');
        return;
      }
      let verifiedEngine: PreviewEngine = 'ts';
      if (kernel) {
        const report = kernel.validateFlow(result.definition);
        if (!report.valid) {
          setError('WASM kernel rejected the generated draft.');
          return;
        }
        verifiedEngine = 'wasm';
      }
      setDraftState({ response: result, sourceFingerprint, verifiedEngine });
    } catch (reason) {
      if (seq !== requestSeq.current) return;
      setError(reason instanceof Error ? reason.message : 'Unable to generate flow draft');
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  }

  const draft = draftState?.response ?? null;
  const isStale = Boolean(draftState && draftState.sourceFingerprint !== flowFingerprint);

  return (
    <aside className="studio-inspector studio-panel nokey" aria-label="Schema-locked flow copilot" data-in-frame={inFrame ? '' : undefined}>
      {!inFrame && (
        <div className="studio-panel-header">
          <div>
            <h2>Flow copilot</h2>
            <p className="studio-muted">Schema-locked synthesis with dry-run proof</p>
          </div>
          <button
            type="button"
            className="studio-icon-button"
            aria-label="Close copilot"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      <section className="studio-inspector-section">
        {!canAuthor && (
          <p className="studio-muted">
            Your organization role has read-only access. Ask an editor or admin to generate or modify automation drafts.
          </p>
        )}
        <label className="studio-field">
          <span className="studio-field-label">Describe the automation</span>
          <textarea
            aria-label="Copilot flow prompt"
            className="studio-input"
            rows={4}
            disabled={busy || !canAuthor}
            placeholder="Describe trigger, conditions, approvals, JS shaping, and pinned actions..."
            value={prompt}
            onChange={event => {
              setPrompt(event.target.value);
              if (draftState) setDraftState(null);
            }}
          />
        </label>

        <div className="studio-copilot-starters" aria-label="Starter prompts">
          {STARTER_PROMPTS.map(sample => (
            <button
              key={sample}
              type="button"
              className="studio-data-pill"
              disabled={busy || !canAuthor}
              onClick={() => {
                setPrompt(sample);
                void handleGenerate(sample);
              }}
            >
              {sample}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="studio-button studio-primary"
          disabled={busy || !canAuthor || prompt.trim().length < 3}
          onClick={() => void handleGenerate()}
        >
          <Wand2 size={14} aria-hidden="true" />
          <span>{busy ? 'Generating draft' : 'Generate schema-locked draft'}</span>
        </button>

        {error && (
          <p className="studio-error" role="alert">
            {error}
          </p>
        )}
      </section>

      {draft && draftState && (
        <section className="studio-inspector-section" aria-label="Copilot draft preview">
          <div className="studio-field-heading">
            <h3>Draft ready</h3>
            <span className="studio-code-tag mono">
              {draftState.verifiedEngine === 'wasm' ? 'WASM verified' : 'TS verified'}
            </span>
          </div>

          <p className="studio-muted">{draft.summary}</p>

          <div className="studio-copilot-badges">
            <span className="studio-validation-pill is-ok">
              <CheckCircle2 size={13} aria-hidden="true" />
              <span className="mono">Valid IR</span>
            </span>
            <span className="studio-validation-pill is-ok">
              <Play size={13} aria-hidden="true" />
              <span className="mono">
                {draft.simulation.steps.length} steps, {draft.simulation.executedExternalWrites} external writes
              </span>
            </span>
          </div>

          <div className="studio-meta-block">
            <span className="studio-field-label">Canvas diff</span>
            <p className="studio-help mono">
              +{draft.diff.addedNodes.length} added, ~{draft.diff.modifiedNodes.length} modified, -{draft.diff.removedNodes.length} removed
              {draft.diff.addedEdges > 0 || draft.diff.removedEdges > 0
                ? `, +${draft.diff.addedEdges}/-${draft.diff.removedEdges} edges`
                : ''}
              {draft.diff.triggerChanged ? ', trigger updated' : ''}
              {draft.diff.errorFlowChanged ? ', error handler updated' : ''}
              {draft.diff.tenantChanged ? ', tenant settings updated' : ''}
              {draft.diff.pinDataChanged ? ', fixtures updated' : ''}
              {draft.diff.slugChanged ? ', flow slug changed' : ''}
            </p>
            {draft.diff.addedNodes.length > 0 && (
              <p className="studio-help mono">Added: {draft.diff.addedNodes.join(', ')}</p>
            )}
            {draft.diff.removedNodes.length > 0 && (
              <p className="studio-help mono">Removed: {draft.diff.removedNodes.join(', ')}</p>
            )}
          </div>

          {draft.usedTools.length > 0 && (
            <div className="studio-meta-block">
              <span className="studio-field-label">Pinned tools</span>
              <code className="studio-hash mono">{draft.usedTools.join(', ')}</code>
            </div>
          )}

          <div className="studio-toolbar-group">
            <button
              type="button"
              className="studio-button studio-primary"
              disabled={!editable || busy || isStale || hasUnappliedJson}
              onClick={() => {
                onApply(draft.definition, draft.summary, draftState.sourceFingerprint);
                setDraftState(null);
              }}
            >
              Apply to canvas
            </button>
            <button
              type="button"
              className="studio-button"
              disabled={busy}
              onClick={() => setDraftState(null)}
            >
              Discard
            </button>
          </div>
          {!editable && (
            <p className="studio-help">Switch to Edit mode to apply this draft to the canvas.</p>
          )}
          {hasUnappliedJson && (
            <p className="studio-help" role="status">
              Apply or discard your JSON first.
            </p>
          )}
          {isStale && (
            <p className="studio-help" role="status">
              The flow changed after this draft was created. Generate a fresh draft to apply.
            </p>
          )}
        </section>
      )}
    </aside>
  );
}
