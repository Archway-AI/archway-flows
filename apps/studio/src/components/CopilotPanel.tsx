'use client';

import { Button, Disclosure } from '@archwayai/ui/ui';

import type { PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { Eye, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type {
  StudioCopilotDraftResponse,
  StudioDataSource,
  StudioFlow,
} from '../lib/types';
import { describeFlowStep } from './FlowNodeCard';
import { stepName } from '../lib/run-words';
import { useBrowserWasmKernel, type PreviewEngine } from '../lib/wasm-preview';

function reachable(flow: StudioFlow, avoid?: string) {
  const next = new Map<string, string[]>();
  for (const edge of flow.edges) {
    const targets = next.get(edge.from) ?? [];
    targets.push(edge.to);
    next.set(edge.from, targets);
  }
  const seen = new Set([flow.trigger.id]);
  for (const from of seen) {
    if (from !== avoid) for (const to of next.get(from) ?? []) seen.add(to);
  }
  return seen;
}

function bypassedApprovals(before: StudioFlow, after: StudioFlow) {
  const original = reachable(before);
  return before.nodes.filter(node => {
    if (node.type !== 'approval' || !original.has(node.id)) return false;
    const previous = reachable(before, node.id);
    const proposed = reachable(after, node.id);
    return before.nodes.some(step => original.has(step.id) && !previous.has(step.id) && proposed.has(step.id));
  });
}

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
  initialPrompt?: string;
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
  'Hold an order over $500 until a person approves it.',
  'Tell Help Desk when a review has 2 stars or fewer.',
  'Wait 24 hours after payment and post a note if the order has not shipped.',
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
  initialPrompt = '',
}: CopilotPanelProps) {
  const [prompt, setPrompt] = useState(initialPrompt);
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

  const generating = useRef(false);
  async function handleGenerate() {
    if (!canAuthor || generating.current) return;
    const text = prompt.trim();
    if (!text) return;
    if (!dataSource.draftWithCopilot) {
      setError('Assistant drafting is unavailable for this data source.');
      return;
    }
    generating.current = true;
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
          `Assistant request (${Math.ceil(budgeted.bytes / 1024)} KiB) exceeds the 240 KiB size limit. Reduce the prompt or pinned fixture size before drafting.`,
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
        setError('The Assistant draft is for a different automation.');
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
      setError(reason instanceof Error ? reason.message : 'Unable to generate automation draft');
    } finally {
      generating.current = false;
      if (seq === requestSeq.current) setBusy(false);
    }
  }

  const draft = draftState?.response ?? null;
  const changes = draft ? ([['Added', draft.diff.addedNodes], ['Changed', draft.diff.modifiedNodes], ['Removed', draft.diff.removedNodes]] as const)
    .flatMap(([label, ids]) => ids.map(id => {
      const nodes = label === 'Removed' ? flow.nodes : draft.definition.nodes;
      const node = nodes.find(item => item.id === id);
      const definition = label === 'Removed' ? flow : draft.definition;
      const words = node && describeFlowStep('node', node);
      const after = definition.edges.filter(edge => edge.to === id).map(edge => {
        const previous = definition.nodes.find(item => item.id === edge.from);
        return previous ? describeFlowStep('node', previous).title : 'Start';
      });
      return <div className="studio-assistant-change" key={id}><span aria-label={label}>{label === 'Added' ? '+' : label === 'Removed' ? '−' : 'Changed'}</span><strong className="font-normal">{words?.title ?? 'Unnamed step'}</strong>
        <p>{[words?.subtitle, after.length ? (words?.subtitle ? 'after ' : 'After ') + [...new Set(after)].join(', ') : 'No incoming path'].filter(Boolean).join(', ')}</p>
      </div>;
    })) : [];
  const isStale = Boolean(draftState && draftState.sourceFingerprint !== flowFingerprint);

  return (
    <aside className="studio-inspector studio-panel nokey" aria-label="Automation assistant" data-in-frame={inFrame ? '' : undefined}>
      {!inFrame && (
        <div className="studio-panel-header">
          <div>
            <h2>Assistant</h2>

          </div>
          <button
            type="button"
            className="studio-icon-button"
            aria-label="Close Assistant"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      <section className="studio-inspector-section studio-assistant-request" hidden={Boolean(draft && !error)}>
        <p className="studio-muted flex items-center gap-2"><Eye size={14} aria-hidden />Looking at {flow.title}</p>
        <p>Describe what should happen. I make a draft that you check before you use it.</p>
        {!canAuthor && (
          <p className="studio-muted">
            Your organization role has read-only access. Ask an editor or admin to generate or modify automation drafts.
          </p>
        )}
        <label className="studio-field">
          <span className="studio-field-label">Describe the automation</span>
          <textarea
            aria-label="Describe the automation"
            className="studio-input"
            rows={4}
            disabled={busy || !canAuthor}
            placeholder="When an order over $500 is placed…"
            value={prompt}
            onChange={event => {
              setPrompt(event.target.value);
              if (draftState) setDraftState(null);
            }}
          />
        </label>

        <p className="studio-muted">Or start from one of these</p>
        <div className="studio-copilot-starters" aria-label="Starter prompts">
          {STARTER_PROMPTS.map(sample => (
            <button
              key={sample}
              type="button"
              className="studio-data-pill"
              disabled={busy || !canAuthor}
              onClick={() => {
                setPrompt(sample);
                setDraftState(null);
                setError('');
              }}
            >
              {sample}
            </button>
          ))}
        </div>

        <Button
          type="button"
          className="studio-assistant-generate"
          variant={draft ? 'secondary' : 'primary'}
          disabled={busy || !canAuthor || !dataSource.draftWithCopilot || prompt.trim().length < 3}
          onClick={() => void handleGenerate()}
        >
          <span>{busy ? 'Making a draft…' : 'Make a draft'}</span>
        </Button>

        {error && (
          <p className="studio-error" role="alert">
            {error}
          </p>
        )}
      </section>

      {draft && draftState && (
        <section className="studio-assistant-preview" aria-label="Assistant draft preview">
          <p className="rounded bg-ds-subtle p-3">{prompt}</p>
          <p>{draft.summary}</p>
          <div className="studio-assistant-card">
          <h3 className="flex justify-between">Draft ready <span className="font-normal"><span className="inline-block size-1.5 rounded-full bg-ds-success" /> Checked</span></h3>
          <p className="studio-muted" data-draft-mode={draft.mode}>
            {draft.mode === 'llm'
              ? 'Generated with your configured LLM.'
              : 'Generated offline from built-in templates (no LLM configured).'}
          </p>
          <p>{draft.diff.addedNodes.length} {draft.diff.addedNodes.length === 1 ? 'step' : 'steps'} added, {draft.diff.removedNodes.length} removed{draft.diff.modifiedNodes.length > 0 && `, ${draft.diff.modifiedNodes.length} changed`}</p>
          {(draft.diff.addedEdges > 0 || draft.diff.removedEdges > 0) && (
            <p>Paths change · {draft.diff.addedEdges} added, {draft.diff.removedEdges} removed</p>
          )}
          {bypassedApprovals(flow, draft.definition).map(node => (
            <p key={node.id} role="alert">A path now skips the approval “{describeFlowStep('node', node).title}”.</p>
          ))}
          {draft.diff.triggerChanged && <p>The start changes.</p>}
          {draft.diff.errorFlowChanged && <p>The automation that handles failures changes.</p>}
          {draft.diff.tenantChanged && <p>Review the account settings before applying.</p>}
          {draft.diff.pinDataChanged && <p>Saved test data changes.</p>}
          {changes.slice(0, 5)}
          {changes.length > 5 && <Disclosure summary={`Show ${changes.length - 5} more changes`}>
            {changes.slice(5)}
          </Disclosure>}
          {draft.simulation && (!draft.simulation.ok || draft.simulation.executedExternalWrites !== 0) && <p>Test · {stepName(draft.simulation.finalStatus)} · {draft.simulation.steps.length} steps,
            {' '}{draft.simulation.executedExternalWrites} external writes</p>}
          {draft.simulation?.ok && draft.simulation.executedExternalWrites === 0 &&
            <p className="studio-simulation-note">A test run changed nothing outside Archway.</p>}
          </div>
          <Disclosure summary="For developers">
          <p>Generation mode · {draft.mode}</p>
          <p>Validation · {draftState.verifiedEngine}</p>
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
              {draft.diff.slugChanged ? ', automation slug changed' : ''}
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

          </Disclosure>
          <p className="studio-muted">Apply stages these changes. Save draft or Publish keeps them.</p>
          <div className="studio-inspector-footer">
            <button
              type="button"
              className="px-2 text-sm"
              disabled={busy}
              onClick={() => setDraftState(null)}
            >
              Discard
            </button>
            <Button
              type="button"
              variant="primary"
              disabled={!editable || busy || isStale || hasUnappliedJson}
              onClick={() => {
                onApply(draft.definition, draft.summary, draftState.sourceFingerprint);
                setDraftState(null);
              }}
            >
              Apply to draft
            </Button>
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
              The automation changed after this draft was created. Generate a fresh draft to apply.
            </p>
          )}
        </section>
      )}
    </aside>
  );
}
