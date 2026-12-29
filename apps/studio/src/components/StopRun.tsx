'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@archwayai/ui/ui';
import { useRef, useState } from 'react';
import type { StudioDataSource, StudioRun } from '../lib/types';

const active = new Set(['pending', 'queued', 'running', 'waiting', 'waiting_approval']);

export function StopRun({ run, source, onRefresh, completed }: {
  completed?: string[];
  run: StudioRun;
  source: StudioDataSource;
  onRefresh: (updated: StudioRun) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const sending = useRef(false);
  const eligible = source.stopRun && active.has(run.status) && !run.finishedAt &&
    !run.dryRun && !run.isEmbeddedChild && run.trigger?.type !== 'subflow';

  async function confirm() {
    if (!eligible || !source.stopRun || sending.current) return;
    sending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const outcome = await source.stopRun(run.id).catch(() => undefined);
      const updated = await source.getRun(run.id).catch(() => undefined);
      const verified = updated?.id === run.id && updated.flowSlug === run.flowSlug;
      if (verified) onRefresh(updated);
      if (!outcome?.ok) {
        setMessage(outcome?.error === 'cancel_unavailable' ? 'Stopping runs is unavailable here.'
          : outcome?.error === 'run_not_active' ? 'The run was no longer active.'
          : 'The service did not confirm the stop request. Check the run before trying again.');
      } else if (!verified || updated.status !== 'cancelled') {
        setMessage('Stop requested. The service has not confirmed cancellation.');
      } else {
        setMessage('Run stopped.');
      }
    } finally {
      sending.current = false;
      setBusy(false);
      setOpen(false);
    }
  }

  return <>
    {(eligible || busy) && <Dialog open={open} onOpenChange={next => { if (!sending.current) setOpen(next); }}>
      <DialogTrigger asChild><Button>Stop run</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Stop this run?</DialogTitle>
          <DialogDescription>This asks the service to cancel the run between steps. A step already under way can finish. Messages, charges and other actions that completed stay in place.</DialogDescription>
          {completed?.length ? <p className="text-[13px] leading-[18px] text-ds-muted">Already done · {completed.join(', ')}</p> : null}
        </DialogHeader>
        <DialogFooter>
          <Button disabled={busy} onClick={() => setOpen(false)}>Keep running</Button>
          <Button variant="danger" disabled={busy || !eligible} onClick={() => void confirm()}>{busy ? 'Stopping…' : 'Stop run'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
    {message && <p role="status">{message}</p>}
  </>;
}
