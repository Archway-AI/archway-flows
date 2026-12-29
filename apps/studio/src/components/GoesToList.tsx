'use client';

import { createPortal } from 'react-dom';
import { Disclosure } from '@archwayai/ui/ui';
import { useEffect, useRef } from 'react';
import { GOES_TO_HEADING, GOES_TO_OPEN_TEXT, type GoesToRow } from '../lib/goes-to';
import { REMOVE_LINE_LABEL } from './FlowEdge';

export function GoesToList({
  rows,
  editable,
  actionsTarget,
  inline = false,
  onRemove,
}: {
  readonly rows: readonly GoesToRow[];
  readonly actionsTarget?: HTMLDivElement | null | undefined;
  readonly inline?: boolean;
  readonly editable: boolean;
  readonly onRemove: (row: GoesToRow) => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const buttonsRef = useRef<Array<HTMLButtonElement | null | undefined>>([]);
  const focusIndex = useRef<number | null>(null);
  const signature = rows.map(row => row.key).join('|');
  useEffect(() => {
    const wanted = focusIndex.current;
    if (wanted === null) return;
    focusIndex.current = null;
    const removable = buttonsRef.current.filter((button): button is HTMLButtonElement => Boolean(button?.isConnected));
    const next =
      buttonsRef.current.slice(wanted).find((button): button is HTMLButtonElement => Boolean(button?.isConnected)) ??
      removable[removable.length - 1];
    if (next) next.focus();
    else headingRef.current?.focus();
  }, [signature]);
  if (rows.length === 0) return null;
  const labelTotals = new Map<string, number>();
  for (const row of rows) {
    if (row.targetId === null) continue;
    const base = `${REMOVE_LINE_LABEL}: ${row.exit} to ${row.targetTitle}`;
    labelTotals.set(base, (labelTotals.get(base) ?? 0) + 1);
  }
  const labelSeen = new Map<string, number>();
  const buttons = rows.map((row, index) => {
    const base = `${REMOVE_LINE_LABEL}: ${row.exit} to ${row.targetTitle}`;
    let removeLabel = base;
    if (row.targetId !== null) {
      const total = labelTotals.get(base) ?? 1;
      const seen = (labelSeen.get(base) ?? 0) + 1;
      labelSeen.set(base, seen);
      if (total > 1) removeLabel = `${base} (${seen} of ${total})`;
    }
    if (row.targetId === null) return null;
    return (
          <button key={row.key}
            ref={element => {
              buttonsRef.current[index] = element;
            }}
            type="button"
            className="studio-button studio-goes-to-remove"
            aria-label={removeLabel}
            onClick={() => {
              focusIndex.current = index;
              onRemove(row);
            }}
          >
            <span className={actionsTarget ? undefined : 'studio-sr-only'}>{REMOVE_LINE_LABEL}: </span>{row.exit} → {row.targetTitle}
          </button>
    );
  });
  return (
    <section className="studio-inspector-section studio-goes-to studio-paths" aria-label={GOES_TO_HEADING}>
      <h3 ref={headingRef} tabIndex={-1}>{GOES_TO_HEADING}</h3>
      {inline && editable && rows.length === 1 && rows[0]?.targetId ? (
        <div className="studio-goes-to-row">
          <span>{rows[0].targetTitle}</span>
          <button type="button" className="studio-button" onClick={() => onRemove(rows[0]!)}>{REMOVE_LINE_LABEL}</button>
        </div>
      ) : <>
      <ul className="studio-goes-to-list">
        {rows.map(row => (
          <li key={row.key} className="studio-goes-to-row">
            <span className="studio-goes-to-exit">{row.exit}</span>
            <span className="studio-goes-to-target">{row.targetTitle ?? GOES_TO_OPEN_TEXT}</span>
          </li>
        ))}
      </ul>
      {editable && labelTotals.size > 0 && (actionsTarget === undefined
        ? <Disclosure summary={REMOVE_LINE_LABEL} className="studio-line-choices">{buttons}</Disclosure>
        : actionsTarget && createPortal(buttons, actionsTarget))}
      </>}
    </section>
  );
}
