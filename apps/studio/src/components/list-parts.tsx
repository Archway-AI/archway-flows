'use client';

import { ConnectConnectorIcon } from '@archwayai/ui/connect';
import { AppIcon } from '@archwayai/ui/frame';
import { TOP25_CONNECTOR_PACK } from '@archwayai/flows-extensions';
import { Badge, Button, FilterChips, ListControls, Popover, PopoverContent, PopoverTrigger } from '@archwayai/ui/ui';
import { Check, ChevronDown, Copy, ListFilter } from 'lucide-react';
import { useState, type ComponentProps, type ReactNode } from 'react';

export interface FilterOption {
  readonly value: string;
  readonly label: string;
  /** Left out when the number on screen would not be true. */
  readonly pending?: boolean;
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
  return <FilterChips label={label} value={value} onValueChange={onChange}
    options={options.map(option => ({ ...option, label: <>{option.icon}{option.label}{option.pending && ' ···'}</> }))} />;
}

export type StatusTone = 'ok' | 'waiting' | 'failed' | 'running' | 'neutral';

export function StatusMark({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  const tones = { ok: 'ok', failed: 'bad', waiting: 'warn', running: 'info', neutral: 'idle' } as const;
  return <Badge tone={tones[tone]}>{children}</Badge>;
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

export function CopyButton({ label, value, text = 'Copy' }: { label: string; value: string; text?: string }) {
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
      <span role="status">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : text}</span>
    </button>
  );
}

interface Choices {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly FilterOption[];
}

export function FilterBar({ choices, ...controls }: Omit<ComponentProps<typeof ListControls>, 'filters'> & { choices: Choices }) {
  return (
    <div className="studio-filter-bar">
      <ListControls {...controls} />
      <ChoiceMenu choices={choices} />
    </div>
  );
}

export function ChoiceMenu({ choices, showSelection = false }: { choices: Choices; showSelection?: boolean }) {
  const [open, setOpen] = useState(false);
  const selected = choices.options.find(option => option.value === choices.value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {showSelection ? <button type="button" className="flex whitespace-nowrap items-center gap-2 px-2 py-2 text-sm"
          aria-label={choices.label + ', ' + (selected?.label ?? choices.value)}>
          {selected?.label ?? choices.value}<ChevronDown size={14} aria-hidden />
        </button> : <Button><ListFilter size={14} aria-hidden />Filter</Button>}
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={choices.label} className="studio-choice-menu max-h-80 overflow-auto">
        <p className="px-2 py-1 text-sm font-medium">{showSelection ? choices.label : 'Filter'}</p>
        {!showSelection && choices.label !== 'App' && <p className="studio-muted px-2 py-1 text-sm font-medium">{choices.label}</p>}
        {choices.options.map(({ value, label }) => (
          <button key={value} type="button" aria-pressed={value === choices.value}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-[0.8125rem] leading-[1.125rem] text-ds-muted hover:bg-ds-subtle aria-pressed:bg-ds-subtle"
            onClick={() => { choices.onValueChange(value); setOpen(false); }}>
            {label}
            {value === choices.value && <Check size={14} aria-hidden className="ml-auto" />}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
