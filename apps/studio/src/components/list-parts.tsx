'use client';

import { ConnectConnectorIcon } from '@archwayai/ui/connect';
import { AppIcon } from '@archwayai/ui/frame';
import { TOP25_CONNECTOR_PACK } from '@archwayai/flows-extensions';
import { Check, Copy, Search } from 'lucide-react';
import { useState, type ReactNode } from 'react';

/** The row above a list: search and filters on the left, a count on the right. */
export function ListToolbar({ children, count }: { children: ReactNode; count?: string }) {
  return (
    <div className="studio-toolbar">
      <div className="studio-toolbar-controls">{children}</div>
      {count && <span className="studio-toolbar-count" role="status">{count}</span>}
    </div>
  );
}

export function SearchField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  // The value comes back from the address after the key press. A field bound to it loses keys.
  const [typed, setTyped] = useState<string>();
  return (
    <label className="studio-search">
      <Search size={15} aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={typed ?? value}
        onChange={event => {
          setTyped(event.target.value);
          onChange(event.target.value);
        }}
        onBlur={() => setTyped(undefined)}
      />
    </label>
  );
}

export interface FilterOption {
  readonly value: string;
  readonly label: string;
  /** Left out when the number on screen would not be true. */
  readonly count?: number;
  readonly icon?: ReactNode;
}

/** One choice at a time. The empty value stands for all. */
export function FilterPills({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly FilterOption[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="studio-pills" role="group" aria-label={label}>
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          className="studio-pill"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.icon}
          <span>{option.label}</span>
          {option.count !== undefined && <span className="studio-pill-count">{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

export type StatusTone = 'ok' | 'waiting' | 'failed' | 'running' | 'neutral';

export function StatusMark({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  return (
    <span className="studio-status" data-tone={tone}>
      {children}
    </span>
  );
}

const CONNECTED_SERVICES = new Set(TOP25_CONNECTOR_PACK.map(connector => connector.slug));

/** The icon of an Archway app or of a connected service. The name always stands beside it. */
export function ServiceIcon({ slug }: { slug: string }) {
  return (
    <span className="studio-service-icon" aria-hidden="true">
      {CONNECTED_SERVICES.has(slug) ? (
        <ConnectConnectorIcon slug={slug} category="external_mcp" />
      ) : (
        <AppIcon slug={slug} size="sm" />
      )}
    </span>
  );
}

export function CopyButton({ label, value }: { label: string; value: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <button
      type="button"
      className="studio-button"
      aria-label={label}
      onClick={() => {
        // Over plain HTTP, except on localhost, the browser has no clipboard.
        const copied = navigator.clipboard?.writeText(value) ?? Promise.reject(new Error('No clipboard'));
        copied.then(() => setState('copied'), () => setState('failed'));
      }}
      onBlur={() => setState('idle')}
    >
      {state === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      <span role="status">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}</span>
    </button>
  );
}
