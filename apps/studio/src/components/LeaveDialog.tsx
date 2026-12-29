'use client';

import { Button } from '@archwayai/ui/ui';

import { useEffect, useRef } from 'react';
import { LEAVE_CHOICES, type LeaveChoice, type LeaveGuardState } from '../lib/workspace-guards';

export function LeaveDialog({
  state,
  draftLabel,
  onChoose,
}: {
  state: LeaveGuardState;
  draftLabel?: string;
  onChoose: (choice: LeaveChoice) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const stayRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    stayRef.current?.focus();
    return () => {
      if (previous && previous.isConnected && previous !== document.body) previous.focus();
    };
  }, []);
  return (
    <div className="studio-modal-backdrop nokey">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="studio-leave-title"
        aria-describedby="studio-leave-text"
        className="studio-modal studio-leave-dialog"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (!state.saving) onChoose('stay');
            return;
          }
          if (event.key !== 'Tab') return;
          const buttons = Array.from(dialogRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
          if (buttons.length === 0) return;
          const first = buttons[0]!;
          const last = buttons[buttons.length - 1]!;
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <div className="studio-modal-header">
          <h2 id="studio-leave-title">You have unsaved changes</h2>
        </div>
        <div className="studio-modal-body">
          <p id="studio-leave-text">Your {draftLabel?.split(' · ')[0]?.toLowerCase() || 'draft'} is not saved. Leaving this page now would lose your changes.</p>
          {state.error && (
            <p className="studio-test-error" role="alert">
              {state.error}
            </p>
          )}
        </div>
        <div className="studio-modal-footer studio-leave-actions">
          {LEAVE_CHOICES.map(choice => (
            <Button
              key={choice.id}
              ref={choice.id === 'stay' ? stayRef : undefined}
              type="button"
              variant={choice.id === 'save' ? 'primary' : choice.id === 'leave' ? 'danger' : 'secondary'}
              disabled={state.saving}
              onClick={() => onChoose(choice.id)}
            >
              {choice.id === 'save' && state.saving ? 'Saving…' : choice.label}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}
