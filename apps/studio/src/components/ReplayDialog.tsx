import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Disclosure } from '@archwayai/ui/ui';
import { useEffect, useRef, useState } from 'react';
import { collectNodes } from '../lib/check-findings';
import { isStepDisabled } from './FlowNodeCard';
import { readRunMode } from '../lib/run-mode';
import { UNCERTAIN_REPLAY } from '../lib/run-replay';
import { runState, stepName } from '../lib/run-words';
import type { StudioDataSource, StudioFlowVersion, StudioNode, StudioRun } from '../lib/types';

export function canRepeat(run: StudioRun) {
  return !run.dryRun && !run.isEmbeddedChild && run.trigger?.type !== 'subflow' &&
    ['failed', 'succeeded', 'cancelled'].includes(runState(run).filter);
}

export function useReplayVersion(source: StudioDataSource, run?: StudioRun) {
  const slug = run?.flowSlug;
  const id = run?.flowVersionId;
  const [snapshot, setSnapshot] = useState<{ version?: StudioFlowVersion; live?: number; slug: string; id: string }>();
  useEffect(() => {
    if (!slug || !id || !source.listVersions) return;
    let active = true;
    Promise.all([source.listVersions(slug), source.listFlowSummaries().catch(() => [])])
      .then(([versions, summaries]) => {
        const summary = summaries.find(row => row.slug === slug);
        if (active) setSnapshot({ slug, id, version: versions.find(v => v.id === id),
          live: summary?.status === 'active' ? summary.activeVersionNum ?? versions.find(v => v.published)?.version : undefined });
      }).catch(() => { if (active) setSnapshot({ slug, id }); });
    return () => { active = false; };
  }, [source, slug, id]);
  const current = snapshot && snapshot.slug === slug && snapshot.id === id ? snapshot : undefined;
  const nodes = collectNodes(current?.version?.definition?.nodes ?? []);
  function name(key: string) {
    const trigger = current?.version?.definition?.trigger;
    const node = trigger?.id === key ? trigger : nodes.find(item => item.id === key);
    return String(node?.title || node?.name || stepName(key));
  }
  return { ...current, name, loading: Boolean(id && slug && source.listVersions && !current) };
}

export function ReplayDialog({ run, node, snapshot, blocked, reason, busy, uncertain, retrying, problem, onCancel, onConfirm, returnTo }: {
  run: StudioRun; node: string; snapshot: ReturnType<typeof useReplayVersion>;
  blocked?: readonly string[]; reason?: string; busy: boolean; uncertain?: boolean; retrying?: boolean; problem?: string;
  onCancel: () => void; onConfirm: () => void; returnTo?: () => HTMLElement | null;
}) {
  const { version, live, name, loading } = snapshot;
  const cancel = useRef<HTMLButtonElement>(null);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!blocked) return;
    cancel.current?.focus();
    const timer = setTimeout(() => setArmed(true), 1000);
    return () => clearTimeout(timer);
  }, [blocked]);
  if (!canRepeat(run)) return null;
  const refused = problem === 'Access denied' || problem === 'This run cannot be run again from this step.';
  const held = refused || busy || loading || (!!blocked && !armed);
  const flow = version?.definition;
  const path = new Set([node]);
  for (const from of path) {
    for (const edge of flow?.edges ?? []) if (edge.from === from) path.add(edge.to);
  }
  const byId = new Map(flow?.nodes.map(step => [step.id, step]));
  const steps = [...path].flatMap(id => {
    const step = byId.get(id);
    if (!step) return [];
    return readRunMode(step) === 'draft' ? [step] : collectNodes([step]);
  });
  const titleOf = (step: StudioNode) => String(step.title || step.name || name(step.id));
  // A parallel fork executes its join directly.
  const parallel = steps.some(step => step.type === 'parallel');
  const joinsBranches = (step: StudioNode) => parallel && step.type === 'merge' && step.id !== node;
  const running = steps.filter(step => joinsBranches(step) || readRunMode(step) !== 'draft');
  const later = running.filter(step => step.id !== node);
  const details = steps.flatMap(step => {
    const title = titleOf(step);
    if (joinsBranches(step) && (step.runMode === 'draft' || step.runMode === 'manual')) {
      const mode = step.runMode === 'draft' ? 'is in draft' : 'is set to ask first';
      const detail = step.runMode === 'draft' ? 'is skipped' : 'asks for approval';
      return [
        ...(isStepDisabled(step) ? [title + ' is switched off, but runs again here.'] : []),
        title + ' ' + mode + '. It runs automatically when joining parallel paths. Otherwise it ' + detail + '.',
      ];
    }
    if (readRunMode(step) === 'draft') return [title + ' is in draft and is skipped.'];
    const words: string[] = [];
    if (isStepDisabled(step)) words.push(title + ' is switched off, but runs again here.');
    if (step.runMode === 'draft') words.push(title + ' is in draft, but runs again here.');
    if (step.type === 'approval' || readRunMode(step) === 'manual') words.push(title + ' asks for approval again.');
    return words;
  });
  return <Dialog open onOpenChange={open => { if (!open && !busy) onCancel(); }}>
    <DialogContent className="[&>p+p]:mt-3 [&_p:where(:not(.text-ds-muted))]:text-sm" onCloseAutoFocus={event => {
      const target = returnTo?.();
      if (target) { event.preventDefault(); target.focus(); }
    }}>
      <DialogHeader>
        <DialogTitle>Run again from “{name(node)}”?</DialogTitle>
        <DialogDescription>{refused ? 'The service refused to start this run again.' : blocked ? 'This request was blocked.' : loading ? 'Checking the starting version…' :
          version ? `This uses version ${version.version}, the one this run started on.${live && live !== version.version ? ` Version ${live} is live now.` : ''}`
          : 'This uses the version this run started on. Its number and full step list are unavailable. Check what already happened.'}</DialogDescription>
      </DialogHeader>
      {retrying && !blocked && !refused && <p>If the earlier request went through, you’ll see its result. Otherwise, the run will start now.</p>}
      {uncertain && <p role="alert">{UNCERTAIN_REPLAY}</p>}
      {blocked ? <>
        <p className="text-ds-danger" role="alert">{blocked.length ? blocked.map(name).join(', ') : 'These steps'} could repeat an email, a refund or another real action. Check what already happened before you go on.</p>

      </> : null}
      {refused && <p className="studio-muted" role="alert">{name(node)} and later steps may run again. Check what already happened.</p>}
      {!loading && !refused && <>
        <p>Starts again at {name(node)}.{later.length > 0 && ` Depending on the path, these steps can run again too: ${later.map(titleOf).join(', ')}.`}
          {!flow && ' Later steps can run again.'} Finished steps before it are not repeated.</p>
        {details.length > 0 && <ul>{details.map((line, index) => <li key={index}>{line}</li>)}</ul>}
        {running.some(step => ['wait', 'hold_until'].includes(step.type)) && <p>Waits start over.</p>}
        <p className="text-[13px] leading-[18px] text-ds-muted">Any waits or approval requests after that step start again.</p>
        {blocked && (<Disclosure summary="For developers"><code className="break-all">HTTP 409 · REPLAY_NON_IDEMPOTENT_REFUSED · {reason} {blocked.join(', ')}</code></Disclosure>)}
        {!blocked && <p>If a step could repeat a real action, you are asked once more.</p>}
      </>}
      {problem && !refused && <p role="alert">{problem}</p>}
      <DialogFooter>
        <Button ref={cancel} disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button variant={refused ? 'secondary' : blocked ? 'danger' : 'primary'} disabled={loading || refused} aria-disabled={held}
          onClick={() => { if (!held) onConfirm(); }}>{blocked ? 'Run again anyway' : retrying ? 'Retry this request' : 'Run again'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
