'use client';

import { useMemo, useState } from 'react';
import { buildInvokeSnippets, type InvokeSnippetInput } from '../lib/agent-invoke';
import '../wave5b.css';

export interface AgentInvokeDrawerProps extends InvokeSnippetInput {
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
  const snippets = useMemo(() => buildInvokeSnippets(input), [input.flowSlug, input.origin, input.webhookToken, input.formToken, input.chatToken, input.emailAddress]);
  if (!open) return null;
  return (
    <aside className="w5b-drawer" role="dialog" aria-modal="false" aria-label={`Invoke ${input.flowSlug}`}>
      <div className="w5b-row-between">
        <h2 className="w5b-card-title">Invoke {input.flowSlug}</h2>
        <button type="button" className="w5b-button" onClick={onClose}>
          Close
        </button>
      </div>
      <p className="w5b-muted">Replace the placeholders with your own token and signing secret. Real secrets are never shown here.</p>
      <CopyBlock label="MCP tool call" value={snippets.mcpToolCall} multiline />
      <CopyBlock label="Archway CLI" value={snippets.cliCommand} multiline />
      <CopyBlock label="Signed curl" value={snippets.signedCurl} multiline />
      {snippets.endpoints.map(endpoint => (
        <CopyBlock key={endpoint.label} label={endpoint.label} value={endpoint.value} />
      ))}
    </aside>
  );
}
