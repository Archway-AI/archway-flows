'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = '[data-autofocus], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])';

type DialogDocument = Pick<Document, 'activeElement' | 'addEventListener' | 'removeEventListener'>;

export function bindDialog(doc: DialogDocument, container: Pick<HTMLElement, 'querySelector'> | null, onClose: () => void): () => void {
  const previous = doc.activeElement as HTMLElement | null;
  container?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  const onKey = (event: KeyboardEvent): void => {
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
