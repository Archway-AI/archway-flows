'use client';

import { Upload } from 'lucide-react';
import { createPortal } from 'react-dom';
import { FlowsApiError } from '../lib/api-client';
import { useImportWarnings } from './FlowsAppFrame';
import { SlowRetry } from './SlowRetry';
import { canonicalizeJson } from '@archwayai/flows-config';
import { DataTable, Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Disclosure, SidePanel } from '@archwayai/ui/ui';
import { describeFlowStep } from './FlowNodeCard';
import { whenText, stepName } from '../lib/run-words';
import { isPausedFlowStatus } from '../lib/automations';
import { useEffect, useMemo, useRef, useState } from 'react';
import { planStudioConfig, exportStudioConfig } from '../lib/gitops';
import { diffStudioFlowVersions } from '../lib/version-diff';
import { findManualReviewItems, findMigrationPlaceholderNodes } from '../lib/migration-placeholders';
import { mutateServerThenReload } from '../lib/test-path';
import type { StudioDataSource, StudioFlow, StudioFlowVersion } from '../lib/types';

export function loadedVersion(versions: StudioFlowVersion[], baseline: StudioFlow, id?: string) {
  if (id) return versions.find(row => row.id === id);
  const definition = canonicalizeJson(baseline);
  return versions.filter(row => canonicalizeJson(row.definition) === definition)
    .sort((a, b) => b.version - a.version)[0];
}

function StepChanges({ before, after }: { before?: StudioFlow; after?: StudioFlow }) {
  const previous = new Map(before?.nodes.map(node => [node.id, node]));
  const next = new Map(after?.nodes.map(node => [node.id, node]));
  const changed = [...new Set([...previous.keys(), ...next.keys()])].filter(id =>
    !previous.has(id) || !next.has(id) || canonicalizeJson(previous.get(id)) !== canonicalizeJson(next.get(id)));
  if (!changed.length) return null;
  const removed = changed.filter(id => !next.has(id)).length;
  return <table className="studio-result-table changes-table sm:col-span-3">
    <caption><div className="flex items-baseline justify-between gap-2"><h3 className="font-semibold">What this file changes</h3><span className="studio-muted">{changed.length} {changed.length === 1 ? 'change' : 'changes'}, {removed || 'nothing'} removed</span></div></caption>
    <thead><tr><th>Step</th><th>Now</th><th>After</th></tr></thead>
    <tbody>{changed.map(id => {
      const oldStep = previous.get(id);
      const newStep = next.get(id);
      const oldWords = oldStep && describeFlowStep('node', oldStep);
      const newWords = newStep && describeFlowStep('node', newStep);
      return <tr key={id}>
        <th scope="row">{newWords?.title ?? oldWords?.title}<span className="studio-muted block">{oldStep ? newStep ? 'Changed' : 'Removed' : 'Added'}</span></th>
        <td>{oldWords?.title ?? '—'}</td>
        <td>{newWords?.title ?? '—'}{newWords && oldWords?.title === newWords.title && ' · Settings changed'}</td>
      </tr>;
    })}</tbody>
  </table>;
}

function changes(before: StudioFlow, after: StudioFlow, includeSteps = true) {
  const diff = diffStudioFlowVersions(before, after);
  const items = [
    ...includeSteps ? diff.addedNodes.map(node => 'Added ' + (node.title ?? stepName(node.id))) : [],
    ...includeSteps ? diff.removedNodes.map(node => 'Removed ' + (node.title ?? stepName(node.id))) : [],
    ...includeSteps ? diff.modifiedNodes.map(node => 'Changed ' + (node.title ?? stepName(node.id))) : [],
    diff.triggerChanged && 'Start changed',
    diff.metadataChanged && 'Name or description changed',
    diff.tenantChanged && 'Organization settings changed',
    diff.errorFlowChanged && 'Error handling changed',
    diff.pinDataChanged && 'Test data changed',
    diff.notesChanged && 'Notes changed',
    (diff.addedEdges || diff.removedEdges) && 'Connections changed',
  ].filter(Boolean);
  return items.join(' · ');
}

type VersionReload = { startRev: number | undefined; generation: number };

export function GitOpsPanel({ onImportView, actionsTarget, flow, baseline = flow, status, editable, canPublish = editable, mutationBusy = false, editorSaveToken = 0, hasUnappliedDrafts = false, acquireMutationLock, releaseMutationLock, dataSource, onChange, onReplaceFlow, onServerMutated, getFlowRevision, onPublished, onReloadPublished }: { onImportView?: (open: boolean) => void; actionsTarget?: HTMLElement | null; flow: StudioFlow; baseline?: StudioFlow; status?: string; editable: boolean; canPublish?: boolean; mutationBusy?: boolean; editorSaveToken?: number; hasUnappliedDrafts?: boolean; acquireMutationLock?: () => symbol | null; releaseMutationLock?: (token: symbol) => void; dataSource: StudioDataSource; onChange: (flow: StudioFlow) => void; onReplaceFlow: (flow: StudioFlow, expectedRevision: number | undefined, options: { pinsAuthoritative: boolean }) => void; onServerMutated?: () => void; getFlowRevision?: () => number; onPublished?: () => void; onReloadPublished?: (version: number, startRev: number | undefined) => Promise<void> }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const focusAfterPublish = useRef(false);
  const generation = useRef(0);
  const [pendingReload, setPendingReload] = useState<VersionReload | null>(null);
  const [versionBusy, setVersionBusy] = useState(false);
  const busy = versionBusy || mutationBusy;
  const [versionFailure, setVersionFailure] = useState('');
  const [workspaceFailure, setWorkspaceFailure] = useState('');
  const [workspaceAttempt, setWorkspaceAttempt] = useState(0);
  const [loadingVersions, setLoadingVersions] = useState(Boolean(dataSource.listVersions));
  const [versions, setVersions] = useState<StudioFlowVersion[]>([]);
  const [importName, setImportName] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const [versionRefresh, setVersionRefresh] = useState(0);
  const [rollbackId, setRollbackId] = useState<string | null>(null);
  const [diffVersionId, setDiffVersionId] = useState<string | null>(null);
  const [workspaceFlows, setWorkspaceFlows] = useState<StudioFlow[]>([flow]);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [unconfirmed, setUnconfirmed] = useImportWarnings();
  const [source, setSource] = useState(''); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const exported = useMemo(() => exportStudioConfig(flow), [flow]);
  const text = JSON.stringify(exported.envelope, null, 2);
  const result = useMemo(() => {
    if (!workspaceReady || !source.trim()) return { plan: null, error: '' };
    try { return { plan: planStudioConfig([...workspaceFlows.filter(item => item.slug !== flow.slug), flow], JSON.parse(source)), error: '' }; }
    catch (reason) { return { plan: null, error: reason instanceof Error ? reason.message : 'Unable to plan config' }; }
  }, [flow, workspaceFlows, workspaceReady, source]);
  const { plan } = result;
  const blocked = plan?.ok ? unconfirmed.find(warning => plan.operations.some(operation =>
    operation.resource === 'flow' && operation.slug === warning.target)) : undefined;
  const needsReview = Boolean(blocked);
  const warning = blocked ?? unconfirmed.find(item => item.from === flow.slug || item.target === flow.slug);
  const hasDeletes = !!plan?.ok && plan.operations.some(operation => operation.action === 'delete');
  useEffect(() => {
    setNotice('');
    setError('');
    setPendingReload(null);
    return () => { generation.current++; };
  }, [dataSource, flow.slug, editorSaveToken]);
  useEffect(() => {
    let live = true;
    setVersions([]); setRollbackId(null); setVersionFailure('');
    setLoadingVersions(Boolean(dataSource.listVersions));
    dataSource.listVersions?.(flow.slug).then(items => { if (live) setVersions(items); }).catch(reason => { if (live) setVersionFailure(reason instanceof Error && reason.message || 'Unable to load versions'); }).finally(() => { if (live) setLoadingVersions(false); });
    return () => { live = false; };
  }, [dataSource, flow.slug, versionRefresh, editorSaveToken]);
  useEffect(() => {
    let live = true; setWorkspaceReady(false); setWorkspaceFailure('');
    dataSource.listFlows().then(flows => { if (live) { setWorkspaceFlows(flows); setWorkspaceReady(true); } }).catch(reason => { if (live) setWorkspaceFailure(reason instanceof Error && reason.message || 'Unable to load organization flows'); });
    return () => { live = false; };
  }, [dataSource, flow.slug, workspaceAttempt]);
  async function withVersionLock(action: () => Promise<void>) {
    if (busy) return;
    const lockToken = acquireMutationLock ? acquireMutationLock() : Symbol('gitops');
    if (!lockToken) return;
    setVersionBusy(true);
    try { await action(); }
    finally { setVersionBusy(false); releaseMutationLock?.(lockToken); }
  }

  async function reloadPublished(request: VersionReload) {
    if (request.generation !== generation.current) return;
    // A retry must preserve edits made since the original publication.
    const { startRev } = request;
    try {
      const reloaded = await dataSource.getFlow(flow.slug);
      if (request.generation !== generation.current) return;
      onReplaceFlow(reloaded, startRev, { pinsAuthoritative: true });
      setPendingReload(null);
    } catch {
      if (request.generation === generation.current) setPendingReload(request);
    }
  }

  async function rollback({ id, version, definition }: StudioFlowVersion, confirm: HTMLButtonElement) {
    if (!editable || !canPublish || busy) return;
    setNotice('');
    setError('');
    if (hasUnappliedDrafts) { setError('Apply or discard pending JSON/inspector edits before rolling back.'); return; }
    const placeholders = findMigrationPlaceholderNodes(definition);
    if (placeholders.length > 0) {
      setError(
        placeholders.length === 1
          ? `Cannot publish version ${version}: replace or remove the unresolved migration placeholder "${placeholders[0]!.title}" first.`
          : `Cannot publish version ${version}: replace or remove ${placeholders.length} unresolved migration placeholders first.`,
      );
      return;
    }
    const manualReviews = findManualReviewItems(definition);
    if (manualReviews.length > 0) {
      setError(
        manualReviews.length === 1
          ? `Cannot publish version ${version}: inspect and mark "${manualReviews[0]!.title}" as reviewed first.`
          : `Cannot publish version ${version}: inspect and mark ${manualReviews.length} migration items as reviewed first.`,
      );
      return;
    }
    const request = { startRev: getFlowRevision?.(), generation: generation.current };
    await withVersionLock(async () => {
      try {
        await mutateServerThenReload({
          mutate: () => dataSource.publishFlow(flow.slug, id),
          invalidate: () => {
            onServerMutated?.();
            onPublished?.();
            if (request.generation !== generation.current) return;
            setVersionRefresh(value => value + 1);
            setRollbackId(null);
            setPendingReload(null);
            setNotice(`Published version ${version}.`);
            focusAfterPublish.current = document.activeElement === confirm;
          },
          // The workspace outlives this tab, including an in-flight reload.
          reload: () => onReloadPublished ? onReloadPublished(version, request.startRev) : reloadPublished(request),
        });
      } catch (reason) {
        if (request.generation === generation.current) setError(reason instanceof Error ? reason.message : 'Unable to publish version');
      }
    });
  }

  async function apply() {
    if (!editable || mutationBusy || !plan?.ok || hasDeletes || needsReview) return;
    if (hasUnappliedDrafts) { setError('Apply or discard pending JSON/inspector edits before applying a GitOps plan.'); return; }
    if ((plan.effective_resources.schedules?.length ?? 0) > 0) { setError('Schedules cannot be applied from this organization.'); return; }
    const lockToken = acquireMutationLock ? acquireMutationLock() : Symbol('gitops');
    if (!lockToken) return;
    const candidates = plan.effective_resources.flows as StudioFlow[];
    const changes = new Set(plan.operations.filter(operation => operation.resource === 'flow' && operation.action !== 'delete').map(operation => operation.slug));
    const completed: string[] = [];
    let saving: string | undefined;
    const startRev = getFlowRevision?.();
    try {
      for (const candidate of candidates) if (changes.has(candidate.slug)) {
        saving = candidate.slug;
        const saved = await dataSource.saveDraft(candidate);
        saving = undefined;
        completed.push(saved.slug);
        if (saved.slug === flow.slug) {
          setPendingReload(null);
          onReplaceFlow(saved, startRev, { pinsAuthoritative: false });
        }
      }
      setError('');
      setNotice('Plan applied as drafts.');
      setImportOpen(false);
      setSource('');
      setVersionRefresh(value => value + 1);
    } catch (reason) {
      const problem = reason instanceof Error ? reason.message : 'Unable to apply plan';
      const saved = completed.length ? ` Saved before the error: ${completed.join(', ')}.` : '';
      const refused = reason instanceof FlowsApiError && reason.status >= 400 && reason.status < 500 && reason.status !== 408;
      if (saving && !refused) {
        const warning = { from: flow.slug, target: saving };
        setUnconfirmed(previous => [warning, ...previous.filter(item => item.target !== warning.target)]);
      }
      setError(`${problem}${/[.!?]$/.test(problem) ? '' : '.'}${saved}`);
      setVersionRefresh(value => value + 1);
    } finally {
      // A lost response can leave a new draft on the server.
      setWorkspaceReady(false);
      setWorkspaceAttempt(value => value + 1);
      releaseMutationLock?.(lockToken);
    }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(text); setError(''); setNotice('JSON copied.'); }
    catch (reason) { setNotice(''); setError(reason instanceof Error ? reason.message : 'Unable to copy JSON'); }
  }
  const comparison = versions.find(version => version.id === diffVersionId);
  const diff = comparison && diffStudioFlowVersions(comparison.definition, flow);
  const target = versions.find(version => version.id === rollbackId);
  const loaded = loadedVersion(versions, baseline, dataSource.getLoadedVersionId?.(flow.slug) ?? undefined);
  const draft = loaded && !loaded.published ? loaded.id : undefined;
  const savedTime = (version: StudioFlowVersion) => Date.parse(version.createdAt) > 0
    ? <time dateTime={version.createdAt}>{whenText(version.createdAt)}</time> : '—';
  const previous = new Map(versions.map(version => [version.version, version.definition]));
  const filename = `${flow.slug}.flows-config.json`;
  const fileRead = useRef(0);
  const [importOpen, setImportOpen] = useState(false);
  useEffect(() => {
    onImportView?.(importOpen);
    return () => onImportView?.(false);
  }, [importOpen, onImportView]);
  const retryVersions = () => setVersionRefresh(value => value + 1);
  const retryWorkspace = () => setWorkspaceAttempt(value => value + 1);
  const actions = <>
      {importOpen && (
      <div className="flex flex-wrap justify-end gap-2">
        <Button className="import-cancel" disabled={mutationBusy} onClick={() => { fileRead.current++; setImportName(''); setSource(''); setImportOpen(false); }}>Cancel</Button>
        <Button variant="primary" disabled={!editable || mutationBusy || !plan?.ok || hasDeletes || needsReview || !plan.operations.length}
          onClick={() => void apply()}>Apply to draft</Button>
      </div>
      )}
      {!importOpen && <div className="flex gap-2">
        <Button aria-expanded={importOpen} aria-controls="import-version" onClick={() => { fileRead.current++; setImportOpen(open => !open); setSource(''); }}>Import a file</Button>
        <Button onClick={() => setExportOpen(true)}>Export</Button>
      </div>}
  </>;
  return <div className="studio-json-pane">
    {actionsTarget ? createPortal(actions, actionsTarget) : <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 ref={heading} tabIndex={-1}>{importOpen ? 'Import a file' : 'Versions'}</h2>
      {actions}
    </div>}
    {error && <p className="studio-error" role="alert">{error}</p>}
    <p role="status" tabIndex={-1} ref={feedback} className={notice ? undefined : 'studio-sr-only'}>{notice}</p>
    {pendingReload && <div role="alert" className="runs-notice">
      The editor could not reload the automation. Your draft may be out of date.
      <Button disabled={busy || hasUnappliedDrafts} onClick={() => void withVersionLock(() => reloadPublished(pendingReload))}>
        {versionBusy ? 'Reloading…' : 'Reload automation'}
      </Button>
    </div>}
    {warning && <div role="alert" className="runs-notice">
      An import may have saved a draft.{' '}
      <a className="underline" href={`/flows/${encodeURIComponent(warning.target)}?tab=gitops`} target="_blank" rel="noopener noreferrer">
        Check version history for {warning.target} in a new tab
      </a>
      {needsReview && <p>Applying again could create another draft. Continue only if the change is missing.</p>}
      <Button onClick={() => setUnconfirmed(previous => previous.filter(item => item !== warning))}>I checked the saved version</Button>
    </div>}
    {workspaceFailure && <div role="alert" className="runs-notice">
      {workspaceFailure}<Button onClick={retryWorkspace}>Try again</Button>
    </div>}
    {importOpen && !workspaceReady && !workspaceFailure && <SlowRetry retry={retryWorkspace} />}
    {!importOpen && versionFailure && <div role="alert" className="runs-notice">
      {versionFailure}<Button onClick={retryVersions}>Try again</Button>
    </div>}
    {!importOpen && loadingVersions && <SlowRetry retry={retryVersions} />}
    {!importOpen && loadingVersions && <div className="studio-loading-rows" aria-busy="true" aria-label="Loading versions"><div /><div /><div /></div>}
    {!importOpen && !loadingVersions && !versionFailure && (versions.length ? <DataTable label="Version history" rows={[...versions].sort((a,b) => b.version - a.version)}
      rowId={version => version.id}
      columns={[
        { id: 'version', label: 'Version', width: comparison ? '40%' : '52%', phone: 'primary', cell: version => {
          const before = previous.get(version.version - 1);
          return <><span className="font-medium">Version {version.version}</span>
            <p className="studio-muted">{comparison ? savedTime(version) : before ? changes(before, version.definition) : version.version === 1 ? 'First version' : ''}</p></>;
        } },
        ...comparison ? [] : [{ id: 'saved', label: 'Saved', phone: 'secondary' as const, cell: savedTime }],
        { id: 'state', label: 'State', phone: 'state', cell: version =>
          version.id !== draft && !version.published ? 'Earlier' :
          <Badge className="font-normal" tone={version.published ? 'ok' : 'idle'}>
            {version.id === draft ? 'Draft' : isPausedFlowStatus(status) ? 'Paused' : 'Live'}
          </Badge> },
      ]}
      rowActions={version => version.id === draft ? null : <div className="flex flex-wrap justify-end gap-2 whitespace-nowrap">
        <Button aria-pressed={comparison?.id === version.id} onClick={() => setDiffVersionId(comparison?.id === version.id ? null : version.id)}>
          {comparison?.id === version.id ? 'Hide changes' : 'Compare with draft'}
        </Button>
        {canPublish && !version.published && <Button disabled={!editable || busy} onClick={() => { setError(''); setRollbackId(version.id); }}>Go back to it</Button>}
      </div>}
    /> : <p>{dataSource.listVersions ? 'No saved versions.' : 'Version history is unavailable from this data source.'}</p>)}
    {comparison && diff && <SidePanel title={`Version ${comparison.version} and your draft`} onClose={() => setDiffVersionId(null)}
      footer={<Button onClick={() => setDiffVersionId(null)}>Close</Button>}>
      <div className="grid gap-4 text-sm">
        {!diff.hasChanges && <p>Your draft matches this version.</p>}
        {diff.triggerChanged && <p>What starts the automation changed from {diff.triggerFrom} to {diff.triggerTo}.</p>}
        {diff.tenantChanged && <p>Organization settings changed.</p>}
        {diff.errorFlowChanged && <p>The automation for errors changed.</p>}
        {diff.metadataChanged && <p>Title or description changed.</p>}
        {diff.pinDataChanged && <p>Saved test data changed.</p>}
        {diff.notesChanged && <p>Canvas notes changed.</p>}
        <div className="studio-version-changes">
        {([['Added', diff.addedNodes], ['Removed', diff.removedNodes], ['Changed', diff.modifiedNodes]] as const)
          .flatMap(([label, steps]) => steps.map(step => {
            const source = label === 'Removed' ? comparison.definition : flow;
            const node = source.nodes.find(item => item.id === step.id);
            const from = source.edges.filter(edge => edge.to === step.id).map(edge => {
              const previous = source.nodes.find(item => item.id === edge.from);
              return previous ? describeFlowStep('node', previous).title : 'Start';
            });
            return <div key={step.id} className="p-3">
              <p>{label}: {step.title ?? stepName(step.id)}</p>
              <p className="text-[13px] text-ds-muted">{step.type === 'noop' ? 'No action' : (node && describeFlowStep('node', node).subtitle || stepName(step.type))}
                {from.length > 0 && `, ${label === 'Removed' ? 'ran' : 'runs'} after ${from.join(', ')}`}</p>
            </div>;
          }))}
        </div>
        {(diff.addedEdges > 0 || diff.removedEdges > 0) && <p>Connections added {diff.addedEdges}, removed {diff.removedEdges}</p>}
        {!diff.triggerChanged && diff.hasChanges && <p className="studio-muted">The start stays the same.</p>}
      </div>
    </SidePanel>}
    <Dialog open={Boolean(target)} onOpenChange={open => { if (!open && !busy) setRollbackId(null); }}>
      {target && <DialogContent onCloseAutoFocus={event => {
        if (!focusAfterPublish.current) return;
        focusAfterPublish.current = false;
        event.preventDefault();
        (heading.current ?? feedback.current)?.focus();
      }}>
        <DialogHeader>
          <DialogTitle>Go back to version {target.version}?</DialogTitle>
          <DialogDescription>This publishes version {target.version} for new runs. Runs already under way keep the version they started on.{' '}
            {isPausedFlowStatus(status) ? 'This also turns the automation on. ' : status !== 'active' ? 'Publishing turns the automation on. ' : ''}
            This replaces the draft on screen. Unsaved changes will be lost.</DialogDescription>
        </DialogHeader>
        {hasUnappliedDrafts && <p role="alert">Apply or discard pending edits first.</p>}
        {error && <p role="alert">{error}</p>}
        <DialogFooter>
          <Button disabled={busy} onClick={() => setRollbackId(null)}>{loaded && draft ? `Keep draft version ${loaded.version}` : 'Cancel'}</Button>
          <Button variant="primary" disabled={busy || hasUnappliedDrafts || !editable || !canPublish}
            onClick={event => void rollback(target, event.currentTarget)}>Publish version {target.version}</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
    <Dialog open={exportOpen} onOpenChange={setExportOpen}>
      <DialogContent className="max-h-[90dvh] overflow-auto">
        <DialogHeader>
          <DialogTitle>Export {flow.title}</DialogTitle>
          <DialogDescription>The file holds the steps and settings of your draft. Review its contents before sharing. Check for private values and saved test data.</DialogDescription>
        </DialogHeader>
        <dl className="text-[13px] grid grid-cols-[auto_minmax(0,1fr)] gap-3 rounded border border-ds-line p-4">
          <dt className="text-[13px] text-ds-muted">File</dt><dd className="break-all text-right">{filename}</dd>
          <dt className="text-[13px] text-ds-muted">From</dt><dd className="break-words text-right">{loaded ? `Draft of version ${loaded.version}` : `Open automation “${flow.title}”`}</dd>
        </dl>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        <Disclosure summary="For developers">
          <p className="mono break-all">{exported.envelope.content_sha256} {exported.revision}</p>
          {versions.map(version => version.contentSha256 && <p key={version.id}>
            Saved version {version.version} · <code className="break-all">{version.contentSha256}</code>
          </p>)}
          <pre className="studio-pre mono">{text}</pre>
        </Disclosure>
        <DialogFooter>
          <Button onClick={() => setExportOpen(false)}>Close</Button>
          <Button onClick={() => void copy()}>Copy</Button>
          <Button variant="primary" onClick={() => { const url = URL.createObjectURL(new Blob([text], { type: 'application/json' })); const link = document.createElement('a'); link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }}>Download file</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {importOpen && <div id="import-version" className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="studio-button cursor-pointer focus-within:outline">
          <Upload size={14} aria-hidden />{plan?.ok ? 'Choose another file' : 'Choose a file'}
        <input className="studio-sr-only" type="file" accept="application/json,.json" aria-label="Upload config JSON" disabled={mutationBusy}
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            setImportName(file.name);
            setSource('');
            const read = ++fileRead.current;
            void file.text().then(value => { if (read === fileRead.current) { setSource(value); setError(''); } })
              .catch(() => { if (read === fileRead.current) setError('Unable to read file'); });
          }} />
      </label>
      <span className="studio-muted">{importName}</span>
      </div>
      {result.error && <p className="studio-error" role="alert">{result.error}</p>}
      {plan && !plan.ok && <div role="alert">This file cannot be applied. Fix these problems and try again.
        {plan.conflict ? <p>The saved version changed. Export it again before importing.</p> : (
          <ul className="studio-issue-list">
            {plan.findings.map((finding, index) => (
              <li key={index}>{finding.path.replace(/^\$\.?/, '') || 'File'} · {finding.message}</li>
            ))}
          </ul>
        )}
      </div>}
      {plan?.ok && <>
        {plan.operations.length === 0 && <p>No changes.</p>}
        {plan.operations.map(operation => {
          const before = flow.slug === operation.slug ? flow : workspaceFlows.find(item => item.slug === operation.slug);
          const after = (plan.effective_resources.flows as StudioFlow[]).find(item => item.slug === operation.slug);
          if (operation.resource !== 'flow') return <p key={'schedule-' + operation.slug}>Schedule · {stepName(operation.slug)} · {stepName(operation.action)}</p>;
          return <div className="grid gap-2 pb-3 sm:grid-cols-3" key={operation.slug}>
            {(plan.operations.length > 1 || operation.slug !== flow.slug) && <strong>{after?.title ?? before?.title ?? stepName(operation.slug)}</strong>}
            <StepChanges before={before} after={after} />
            {before && after && <p className="studio-muted mt-3 sm:col-span-3">{changes(before, after, false)}</p>}
          </div>;
        })}
        <p className="studio-muted">Risk · {plan.risk}. This saves drafts only. A draft can remove steps. Plans that delete entire resources are blocked. If a later save fails, earlier saves stay in place.</p>
      </>}
      <Disclosure summary="For developers" openOnError open={!importName || !plan?.ok || undefined}>
        <label className="grid gap-2">Paste JSON
          <textarea className="studio-input mono w-full" rows={5} aria-label="Config JSON" value={source}
            disabled={mutationBusy} onChange={event => { fileRead.current++; setImportName(''); setSource(event.target.value); }} />
        </label>
        {plan?.ok && <>
          {plan.operations.filter(op => op.resource === 'flow').map(operation => {
            const before = flow.slug === operation.slug ? flow : workspaceFlows.find(item => item.slug === operation.slug);
            const after = (plan.effective_resources.flows as StudioFlow[]).find(item => item.slug === operation.slug);
            return <div key={operation.slug}>
              <p>Now · {before ? `${before.title} · ${before.nodes.length} steps` : 'No automation'}</p>
              <p>After · {after ? `${after.title} · ${after.nodes.length} steps` : 'Removed'}</p>
              <pre className="studio-pre mono">{JSON.stringify({ before, after }, null, 2)}</pre>
            </div>;
          })}
          <p className="mono break-all">Plan {plan.plan_hash}</p>
          <p className="mono break-all">{plan.before_content_sha256} → {plan.after_content_sha256}</p>
        </>}
        {plan && !plan.ok && <pre className="studio-pre">{JSON.stringify(plan, null, 2)}</pre>}
      </Disclosure>
      {hasDeletes && <div className="studio-error">This file would delete data. Review the deletions separately before applying them.<Disclosure summary="Deletion command"><code>archway-flows apply --prune</code></Disclosure></div>}

    </div>}
  </div>;
}
