'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { planStudioConfig, exportStudioConfig } from '../lib/gitops';
import { diffStudioFlowVersions } from '../lib/version-diff';
import { mutateServerThenReload } from '../lib/test-path';
import type { StudioDataSource, StudioFlow, StudioFlowVersion } from '../lib/types';

export function GitOpsPanel({ flow, editable, canPublish = editable, mutationBusy = false, editorSaveToken = 0, hasUnappliedDrafts = false, acquireMutationLock, releaseMutationLock, dataSource, onChange, onReplaceFlow, onServerMutated, getFlowRevision, onPublished }: { flow: StudioFlow; editable: boolean; canPublish?: boolean; mutationBusy?: boolean; editorSaveToken?: number; hasUnappliedDrafts?: boolean; acquireMutationLock?: () => symbol | null; releaseMutationLock?: (token: symbol) => void; dataSource: StudioDataSource; onChange: (flow: StudioFlow) => void; onReplaceFlow: (flow: StudioFlow, expectedRevision: number | undefined, options: { pinsAuthoritative: boolean }) => void; onServerMutated?: () => void; getFlowRevision?: () => number; onPublished?: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [versions, setVersions] = useState<StudioFlowVersion[]>([]);
  const [versionRefresh, setVersionRefresh] = useState(0);
  const [rollbackId, setRollbackId] = useState<string | null>(null);
  const [diffVersionId, setDiffVersionId] = useState<string | null>(null);
  const [workspaceFlows, setWorkspaceFlows] = useState<StudioFlow[]>([flow]);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [source, setSource] = useState(''); const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const exported = useMemo(() => exportStudioConfig(flow), [flow]);
  const text = JSON.stringify(exported.envelope, null, 2);
  const result = useMemo(() => {
    if (!workspaceReady || !source.trim()) return { plan: null, error: '' };
    try { return { plan: planStudioConfig([...workspaceFlows.filter(item => item.slug !== flow.slug), flow], JSON.parse(source)), error: '' }; }
    catch (reason) { return { plan: null, error: reason instanceof Error ? reason.message : 'Unable to plan config' }; }
  }, [flow, workspaceFlows, workspaceReady, source]);
  const { plan } = result;
  const hasDeletes = !!plan?.ok && plan.operations.some(operation => operation.action === 'delete');
  useEffect(() => {
    setNotice('');
    setError('');
  }, [editorSaveToken]);
  useEffect(() => {
    let live = true;
    setVersions([]); setRollbackId(null);
    dataSource.listVersions?.(flow.slug).then(items => { if (live) setVersions(items); }).catch(reason => { if (live) setError(reason instanceof Error ? reason.message : 'Unable to load versions'); });
    return () => { live = false; };
  }, [dataSource, flow.slug, versionRefresh, editorSaveToken]);
  useEffect(() => {
    let live = true; setWorkspaceReady(false);
    dataSource.listFlows().then(flows => { if (live) { setWorkspaceFlows(flows); setWorkspaceReady(true); } }).catch(reason => { if (live) setError(reason instanceof Error ? reason.message : 'Unable to load organization automations'); });
    return () => { live = false; };
  }, [dataSource, flow.slug]);
  async function rollback({ id, version }: StudioFlowVersion, confirm: HTMLButtonElement) {
    if (!editable || !canPublish || mutationBusy) return;
    setNotice('');
    setError('');
    if (hasUnappliedDrafts) { setError('Apply or discard pending JSON/inspector edits before rolling back.'); return; }
    const lockToken = acquireMutationLock ? acquireMutationLock() : Symbol('gitops');
    if (!lockToken) return;
    const startRev = getFlowRevision?.();
    try {
      const reloaded = await mutateServerThenReload({ mutate: () => dataSource.publishFlow(flow.slug, id), invalidate: () => onServerMutated?.(), reload: () => dataSource.getFlow(flow.slug) });
      onReplaceFlow(reloaded, startRev, { pinsAuthoritative: true });
      onPublished?.();
      setVersionRefresh(value => value + 1);
      setRollbackId(null);
      setNotice(`Published version ${version}.`);
      if (document.activeElement === confirm) heading.current?.focus();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to publish version'); }
    finally { releaseMutationLock?.(lockToken); }
  }
  async function apply() {
    if (!editable || mutationBusy || !plan?.ok || hasDeletes) return;
    if (hasUnappliedDrafts) { setError('Apply or discard pending JSON/inspector edits before applying a GitOps plan.'); return; }
    if ((plan.effective_resources.schedules?.length ?? 0) > 0) { setError('Schedules cannot be applied from this organization.'); return; }
    const lockToken = acquireMutationLock ? acquireMutationLock() : Symbol('gitops');
    if (!lockToken) return;
    const candidates = plan.effective_resources.flows as StudioFlow[];
    const changes = new Set(plan.operations.filter(operation => operation.resource === 'flow' && operation.action !== 'delete').map(operation => operation.slug));
    const completed: string[] = [];
    const startRev = getFlowRevision?.();
    try {
      for (const candidate of candidates) if (changes.has(candidate.slug)) {
        const saved = await dataSource.saveDraft(candidate); completed.push(saved.slug);
        if (saved.slug === flow.slug) onReplaceFlow(saved, startRev, { pinsAuthoritative: false });
      }
      setWorkspaceFlows(await dataSource.listFlows()); setError(''); setNotice('Plan applied as drafts.'); setVersionRefresh(value => value + 1);
    } catch (reason) { setError(`${reason instanceof Error ? reason.message : 'Unable to apply plan'}${completed.length ? `. Saved before the error: ${completed.join(', ')}` : ''}`); }
    finally { releaseMutationLock?.(lockToken); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(text); setError(''); setNotice('JSON copied.'); }
    catch (reason) { setNotice(''); setError(reason instanceof Error ? reason.message : 'Unable to copy JSON'); }
  }
  return <div className="studio-json-pane">
    <h2 ref={heading} tabIndex={-1}>GitOps</h2>
    {error && <p className="studio-error" role="alert">{error}</p>}
    <p role="status" className={notice ? undefined : 'studio-sr-only'}>{notice}</p>
    <section><h3>Version history</h3>{versions.length ? <ul>{versions.map(version => { const diff = diffVersionId === version.id ? diffStudioFlowVersions(version.definition, flow) : null; return <li key={version.id}><strong>v{version.version}</strong> {version.published ? 'Published' : 'Draft'} <time>{version.createdAt}</time> <code className="mono">{version.contentSha256}</code> <button type="button" className="studio-button" onClick={() => setDiffVersionId(cur => cur === version.id ? null : version.id)}>{diffVersionId === version.id ? 'Hide diff' : 'Compare with draft'}</button> {canPublish && <button type="button" className="studio-button" disabled={!editable || version.published} onClick={() => setRollbackId(version.id)}>Rollback &amp; publish</button>}{canPublish && rollbackId === version.id && <span> Publish this version and replace the current automation? <button type="button" className="studio-button" onClick={event => void rollback(version, event.currentTarget)}>Confirm rollback</button> <button type="button" className="studio-button" onClick={() => setRollbackId(null)}>Cancel</button></span>}{diff && <div className="studio-diff-box">{!diff.hasChanges ? <p className="studio-muted">Current draft matches v{version.version}.</p> : <>{diff.triggerChanged && <p>Trigger changed from <code className="mono">{diff.triggerFrom}</code> to <code className="mono">{diff.triggerTo}</code>.</p>}{diff.tenantChanged && <p>Tenant settings changed.</p>}{diff.errorFlowChanged && <p>Error automation changed.</p>}{diff.metadataChanged && <p>Title or description changed.</p>}{diff.pinDataChanged && <p>Pinned fixtures changed.</p>}{diff.notesChanged && <p>Canvas notes changed.</p>}{diff.addedNodes.length > 0 && <p>Added nodes ({diff.addedNodes.length}): {diff.addedNodes.map(n => n.id).join(', ')}</p>}{diff.removedNodes.length > 0 && <p>Removed nodes ({diff.removedNodes.length}): {diff.removedNodes.map(n => n.id).join(', ')}</p>}{diff.modifiedNodes.length > 0 && <p>Modified nodes ({diff.modifiedNodes.length}): {diff.modifiedNodes.map(n => n.id).join(', ')}</p>}{(diff.addedEdges > 0 || diff.removedEdges > 0) && <p>Edges changed: +{diff.addedEdges}, -{diff.removedEdges}.</p>}</>}</div>}</li>; })}</ul> : <p>{dataSource.listVersions ? 'No saved versions.' : 'Version history is unavailable from this data source.'}</p>}</section>
    <section><h3>Export config</h3><p className="mono">{exported.envelope.content_sha256} {exported.revision}</p><div className="studio-toolbar-group"><button type="button" className="studio-button" onClick={() => void copy()}>Copy JSON</button><button type="button" className="studio-button" onClick={() => { const url = URL.createObjectURL(new Blob([text], { type: 'application/json' })); const link = document.createElement('a'); link.href = url; link.download = `${flow.slug}.flows-config.json`; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }}>Download JSON</button></div><pre className="studio-pre mono">{text}</pre></section>
    <section><h3>Import and plan</h3><textarea className="studio-input mono" rows={8} aria-label="Config JSON" value={source} onChange={event => setSource(event.target.value)} /><input type="file" accept="application/json,.json" aria-label="Upload config JSON" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void file.text().then(value => { setSource(value); setError(''); }).catch(reason => setError(reason instanceof Error ? reason.message : 'Unable to read file')); }} />
      {result.error && <p className="studio-error" role="alert">{result.error}</p>}
      {plan && !plan.ok && <pre className="studio-pre">{JSON.stringify(plan, null, 2)}</pre>}
      {plan?.ok && <><p>Risk: {plan.risk}</p><p className="mono">Plan {plan.plan_hash}</p><p className="mono">{plan.before_content_sha256} → {plan.after_content_sha256}</p><ul>{plan.operations.map(operation => <li key={`${operation.resource}:${operation.slug}`}>{operation.action} {operation.resource} {operation.slug}</li>)}</ul></>}
      {hasDeletes && <p className="studio-error">Destructive deletes must be reviewed and executed via <code>archway-flows apply --prune</code>.</p>}
      <button type="button" className="studio-button whitespace-nowrap" disabled={!editable || mutationBusy || !plan?.ok || hasDeletes} onClick={() => void apply()}>Apply plan</button>
    </section>
  </div>;
}
