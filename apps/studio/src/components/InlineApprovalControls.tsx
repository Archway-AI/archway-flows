'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@archwayai/ui/ui';
import { Check, X } from 'lucide-react';
import { useState } from 'react';
import { FlowsApiError } from '../lib/api-client';
import type { StudioDataSource } from '../lib/types';

export function describeApprovalError(reason: unknown): string {
  if (reason instanceof FlowsApiError) {
    if (reason.status === 404 || reason.status === 405 || reason.status === 501) {
      return 'Inline approvals are not supported by the connected API version.';
    }
    if (reason.status === 409) {
      return 'This approval has already been decided.';
    }
    if (reason.status === 503) {
      return 'The approval service is temporarily unavailable.';
    }
    if (reason.status === 401 || reason.status === 403) {
      return 'You do not have permission to decide this approval.';
    }
  }
  return reason instanceof Error && reason.message ? reason.message : 'Unable to submit approval decision.';
}

export interface InlineApprovalControlsProps {
  runId: string;
  actionId: string;
  targetLabel?: string;
  dataSource: StudioDataSource;
  disabled?: boolean;
  onDecided: (decision: 'approved' | 'declined', actionId: string) => void;
  onError?: (message: string) => void;
}

export function InlineApprovalControls({
  runId,
  actionId,
  targetLabel,
  dataSource,
  disabled = false,
  onDecided,
  onError,
}: InlineApprovalControlsProps) {
  const [busy, setBusy] = useState<'approved' | 'declined' | null>(null);
  const [trackedActionId, setTrackedActionId] = useState(actionId);
  const [confirmDecline, setConfirmDecline] = useState(false);
  const [reason, setReason] = useState('');
  const [localError, setLocalError] = useState('');

  if (trackedActionId !== actionId) {
    setTrackedActionId(actionId);
    setConfirmDecline(false);
    setReason('');
    setLocalError('');
  }

  if (!dataSource.submitApproval) return null;

  async function submit(decision: 'approved' | 'declined', note?: string) {
    if (!dataSource.submitApproval || busy) return;
    const targetActionId = actionId;
    setBusy(decision);
    setLocalError('');
    try {
      await dataSource.submitApproval(runId, {
        actionId: targetActionId,
        decision,
        ...(note && note.trim() ? { reason: note.trim() } : {}),
      });
      setConfirmDecline(false);
      setReason('');
      onDecided(decision, targetActionId);
    } catch (err) {
      const msg = describeApprovalError(err);
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div
        className="studio-toolbar-group"
        role="group"
        aria-label={targetLabel ? `Approval decision for ${targetLabel}` : 'Approval decision'}
        data-approval-action-id={actionId}
      >
        <Button
          type="button"
          variant="primary"
          disabled={disabled || busy !== null}
          onClick={() => void submit('approved')}
        >
          <Check size={14} aria-hidden="true" />
          <span>{busy === 'approved' ? 'Approving…' : 'Approve'}</span>
        </Button>
        <Button
          type="button"
          disabled={disabled || busy !== null}
          onClick={() => {
            setLocalError('');
            setConfirmDecline(true);
          }}
        >
          <X size={14} aria-hidden="true" />
          <span>{busy === 'declined' ? 'Declining…' : 'Decline'}</span>
        </Button>
      </div>
      {localError && !onError && (
        <p className="studio-error" role="alert">
          {localError}
        </p>
      )}
      <Dialog open={confirmDecline} onOpenChange={setConfirmDecline}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Decline this approval?</DialogTitle>
            <DialogDescription>
              {targetLabel
                ? `Declining ${targetLabel} (${actionId}). The waiting run will follow its rejected path or stop.`
                : 'The waiting run will follow its rejected path or stop.'}
            </DialogDescription>
          </DialogHeader>
          <div className="studio-frame-body">
            <label className="studio-field">
              <span className="studio-field-label">Reason (optional)</span>
              <input
                aria-label="Decline reason"
                className="studio-input"
                placeholder="Order flagged for manual review"
                disabled={busy !== null}
                value={reason}
                onChange={event => setReason(event.target.value)}
              />
            </label>
          </div>
          <DialogFooter>
            <Button type="button" autoFocus disabled={busy !== null} onClick={() => setConfirmDecline(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={busy !== null}
              onClick={() => void submit('declined', reason)}
            >
              {busy === 'declined' ? 'Declining…' : 'Decline approval'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
