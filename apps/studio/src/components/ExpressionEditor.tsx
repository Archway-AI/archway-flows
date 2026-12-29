'use client';

import { CircleAlert } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { validateExpressionPreview, type UpstreamPath } from '../lib/upstream-schema';
import { previewExpression, type BrowserWasmKernel } from '../lib/wasm-preview';
import { DataPillPicker } from './DataPillPicker';

export function ExpressionEditor({
  value,
  onChange,
  label,
  disabled,
  paths = [],
  allowedIds = [],
  previewContext,
  wasmKernel,
  missingSource,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  disabled?: boolean;
  paths?: readonly UpstreamPath[];
  allowedIds?: Iterable<string>;
  previewContext?: Record<string, unknown>;
  missingSource?: boolean;
  wasmKernel?: BrowserWasmKernel | null;
}) {
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [pillsOpen, setPillsOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const groups = ['typed', 'recorded', 'functions'] as const;
  const ordered = groups.flatMap(group => paths.filter(path => path.group === group));
  const suggestionKey = JSON.stringify(ordered.map(item => `${item.group}:${item.path}`));
  useEffect(() => {
    setActive(-1);
  }, [suggestionKey]);

  const validation = useMemo(() => validateExpressionPreview(value, allowedIds), [value, allowedIds]);
  const livePreview = useMemo(() => {
    if (!previewContext || !value.trim()) return null;
    return previewExpression(value, previewContext, allowedIds, wasmKernel);
  }, [value, previewContext, allowedIds, wasmKernel]);

  const hasDataPills = paths.some(item => item.group !== 'functions');

  function insert(path: string) {
    const start = input.current?.selectionStart ?? value.length;
    const end = input.current?.selectionEnd ?? start;
    onChange(value.slice(0, start) + path + value.slice(end));
    setOpen(false);
    setActive(-1);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(start + path.length, start + path.length);
    });
  }

  return (
    <div className="studio-expr-editor">
      <div className={missingSource ? 'grid min-w-0 gap-2' : 'studio-expr-input-row'}>
        <input
          ref={input}
          role="combobox"
          aria-label={`${label} expression`}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && active >= 0 && ordered[active] ? `${listId}-${active}` : undefined}
          className="studio-input mono"
          disabled={disabled}
          value={value}
          placeholder="trigger.properties.order_id"
          onChange={event => onChange(event.target.value)}
          onFocus={() => setOpen(!missingSource)}
          onBlur={() => {
            setOpen(false);
            setActive(-1);
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              setOpen(false);
              setActive(-1);
              return;
            }
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && ordered.length) {
              event.preventDefault();
              setOpen(true);
              setActive(index =>
                index < 0
                  ? event.key === 'ArrowDown'
                    ? 0
                    : ordered.length - 1
                  : Math.max(0, Math.min(ordered.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))),
              );
            }
            if (event.key === 'Enter' && open && active >= 0 && ordered[active]) {
              event.preventDefault();
              insert(ordered[active].path);
            }
          }}
        />
        {missingSource && <p className="studio-help">Calculation unavailable until the source is replaced.</p>}
        {hasDataPills && !disabled && (
          <button
            type="button"
            className="studio-button"
            aria-expanded={pillsOpen}
            onClick={() => setPillsOpen(prev => !prev)}
          >
            Pick data from an earlier step
          </button>
        )}
      </div>

      {!missingSource && !validation.ok && (
        <p className="studio-help" role="status">
          {validation.error}
        </p>
      )}

      {!missingSource && livePreview && (
        <div
          className={`studio-preview-bar${livePreview.ok ? ' is-ok' : ' is-error'}`}
          role="status"
          aria-label={`${label} live preview`}
        >
          <span className="studio-preview-engine mono">{livePreview.engine === 'wasm' ? 'WASM' : 'TS'}</span>
          {livePreview.ok ? (
            <>
              <span className="studio-preview-value mono">{livePreview.formatted}</span>
              <span className="studio-preview-type mono">{livePreview.valueType}</span>
            </>
          ) : (
            <>
              <CircleAlert size={14} aria-hidden="true" />
              <span className="studio-preview-value">{livePreview.error}</span>
            </>
          )}
        </div>
      )}

      {pillsOpen && hasDataPills && !disabled && (
        <DataPillPicker
          paths={paths}
          disabled={disabled}
          includeFunctions
          label={`${label} data pills`}
          onPick={path => insert(path)}
        />
      )}

      {open && (
        <div id={listId} role="listbox" className="studio-field-group" aria-label="Expression suggestions">
          {groups.map(group => (
            <div
              key={group}
              role="group"
              aria-label={
                group === 'typed' ? 'Typed schema fields' : group === 'recorded' ? 'Pinned / recorded JSON' : 'Functions'
              }
            >
              {ordered.some(path => path.group === group) && (
                <strong>
                  {group === 'typed'
                    ? 'Typed schema fields'
                    : group === 'recorded'
                      ? 'Pinned / recorded JSON'
                      : 'Functions'}
                </strong>
              )}
              {ordered.map((path, index) =>
                path.group === group ? (
                  <button
                    id={`${listId}-${index}`}
                    key={`${group}:${path.path}`}
                    type="button"
                    role="option"
                    className="studio-button mono"
                    aria-selected={active === index}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => insert(path.path)}
                    title={path.description}
                  >
                    {path.path}
                    {path.type ? ` (${path.type})` : ''}
                  </button>
                ) : null,
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
