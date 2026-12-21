'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { validateExpressionPreview, type UpstreamPath } from '../lib/upstream-schema';

export function ExpressionEditor({ value, onChange, label, disabled, paths = [], allowedIds = [] }: { value: string; onChange: (value: string) => void; label: string; disabled?: boolean; paths?: readonly UpstreamPath[]; allowedIds?: Iterable<string> }) {
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const groups = ['typed', 'recorded', 'functions'] as const;
  const ordered = groups.flatMap(group => paths.filter(path => path.group === group));
  const suggestionKey = JSON.stringify(ordered);
  useEffect(() => { setActive(-1); }, [suggestionKey]);
  const validation = validateExpressionPreview(value, allowedIds);
  function insert(path: string) {
    const start = input.current?.selectionStart ?? value.length;
    const end = input.current?.selectionEnd ?? start;
    onChange(value.slice(0, start) + path + value.slice(end));
    setOpen(false); setActive(-1);
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start + path.length, start + path.length); });
  }
  return <div>
    <input ref={input} role="combobox" aria-label={`${label} expression`} aria-expanded={open} aria-controls={open ? listId : undefined} aria-activedescendant={open && active >= 0 && ordered[active] ? `${listId}-${active}` : undefined} className="studio-input mono" disabled={disabled} value={value} placeholder="trigger.properties.order_id" onChange={event => onChange(event.target.value)} onFocus={() => setOpen(true)} onBlur={() => { setOpen(false); setActive(-1); }} onKeyDown={event => {
      if (event.key === 'Escape') { setOpen(false); setActive(-1); return; }
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && ordered.length) { event.preventDefault(); setOpen(true); setActive(index => index < 0 ? (event.key === 'ArrowDown' ? 0 : ordered.length - 1) : Math.max(0, Math.min(ordered.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))); }
      if (event.key === 'Enter' && open && active >= 0 && ordered[active]) { event.preventDefault(); insert(ordered[active].path); }
    }} />
    {!validation.ok && <p className="studio-help" role="status">{validation.error}</p>}
    {open && <div id={listId} role="listbox" className="studio-field-group" aria-label="Expression suggestions">
      {groups.map(group => <div key={group} role="group" aria-label={group === 'typed' ? 'Typed schema fields' : group === 'recorded' ? 'Pinned / recorded JSON' : 'Functions'}>
        {ordered.some(path => path.group === group) && <strong>{group === 'typed' ? 'Typed schema fields' : group === 'recorded' ? 'Pinned / recorded JSON' : 'Functions'}</strong>}
        {ordered.map((path, index) => path.group === group ? <button id={`${listId}-${index}`} key={`${group}:${path.path}`} type="button" role="option" className="studio-button mono" aria-selected={active === index} onMouseDown={event => event.preventDefault()} onClick={() => insert(path.path)} title={path.description}>{path.path}{path.type ? ` (${path.type})` : ''}</button> : null)}
      </div>)}
    </div>}
  </div>;
}
