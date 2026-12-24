'use client';

import { useMemo, useState } from 'react';
import { buildInvokeSnippets, type InvokeSnippetInput } from '../lib/agent-invoke';
import '../wave5b.css';
import { useDialogFocus } from './useDialogFocus';

export interface AgentInvokeDrawerProps extends Omit<InvokeSnippetInput, 'revealTokens'> {
  open: boolean;
  onClose: () => void;
}

function CopyBlock({ label, value, multiline }: { label: string; value: string; multiline?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="w5b-copy-block">
      <div className="w5b-row-between">
        <h3 className="w5b-binding-name">{label}</h3>
        <button type="button" className="w5b-button" onClick={() => void copy()} aria-label={`Copy ${label}`}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {multiline ? <pre className="w5b-code">{value}</pre> : <code className="w5b-code w5b-break">{value}</code>}
    </div>
  );
}

export function AgentInvokeDrawer({ open, onClose, ...input }: AgentInvokeDrawerProps) {
  const [reveal, setReveal] = useState(false);
  const close = (): void => {
    setReveal(false);
    onClose();
  };
  const containerRef = useDialogFocus<HTMLElement>(open, close);
  const hasToken = Boolean(input.webhookToken || input.formToken || input.chatToken);
  const snippets = useMemo(
    () => buildInvokeSnippets({ ...input, revealTokens: reveal }),
    [input.flowSlug, input.origin, input.studioOrigin, input.webhookToken, input.formToken, input.chatToken, input.emailAddress, reveal],
  );

  if (!open) return null;
  return (
    <aside ref={containerRef} className="w5b-drawer" role="dialog" aria-modal="false" aria-label={`Invoke ${input.flowSlug}`}>
      <div className="w5b-row-between">
        <h2 className="w5b-card-title">Invoke {input.flowSlug}</h2>
        <button type="button" className="w5b-button" data-autofocus onClick={close}>
          Close
        </button>
      </div>
      <p className="w5b-muted">Set ARCHWAY_FLOWS_TOKEN to your API token and ARCHWAY_WEBHOOK_SECRET to the webhook signing secret. Secrets are never shown here.</p>
      {hasToken && (
        <div className="w5b-actions">
          <button type="button" className="w5b-button" aria-pressed={reveal} onClick={() => setReveal(current => !current)}>
            {reveal ? 'Hide ingress tokens' : 'Reveal ingress tokens'}
          </button>
          <span className="w5b-muted">{reveal ? 'Live tokens are visible and will be copied.' : 'Tokens are masked and copies contain the masked value.'}</span>
        </div>
      )}
      <CopyBlock label="MCP tool call" value={snippets.mcpToolCall} multiline />
      <CopyBlock label="Archway Flows CLI" value={snippets.cliCommand} multiline />
      <CopyBlock label="Signed webhook" value={snippets.signedCurl} multiline />
      <CopyBlock label="Agent handoff" value={snippets.handoffCurl} multiline />
      {snippets.endpoints.map(endpoint => (
        <CopyBlock key={endpoint.label} label={endpoint.label} value={endpoint.value} />
      ))}
    </aside>
  );
}
