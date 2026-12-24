'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = '[data-autofocus], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])';

type DialogDocument = Pick<Document, 'activeElement' | 'addEventListener' | 'removeEventListener'>;
type DialogContainer = Pick<HTMLElement, 'querySelector' | 'querySelectorAll' | 'contains'>;

export function bindDialog(doc: DialogDocument, container: DialogContainer | null, onClose: () => void): () => void {
  const previous = doc.activeElement as HTMLElement | null;
  container?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  const trapTab = (event: KeyboardEvent): void => {
    const focusable = container ? Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)) : [];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      event.preventDefault();
      return;
    }
    const active = doc.activeElement as HTMLElement | null;
    const inside = active !== null && container !== null && container.contains(active);
    if (event.shiftKey && (!inside || active === first)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (!inside || active === last)) {
      event.preventDefault();
      first.focus();
    }
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Tab') {
      trapTab(event);
      return;
    }
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onClose();
  };
  doc.addEventListener('keydown', onKey);
  return () => {
    doc.removeEventListener('keydown', onKey);
    previous?.focus?.();
  };
}

export function useDialogFocus<T extends HTMLElement>(active: boolean, onClose: () => void): RefObject<T | null> {
  const containerRef = useRef<T | null>(null);
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!active) return;
    return bindDialog(document, containerRef.current, () => closeRef.current());
  }, [active]);

  return containerRef;
}
