import { useEffect, useState } from 'react';
import type { StudioDataSource, StudioFlowSummary, StudioFlowVersion, StudioNode } from '../lib/types';
import { createPortal } from 'react-dom';
import { EditorSelect } from './EditorSelect';

interface Props {
  node: StudioNode;
  parent: string;
  detailsTarget?: HTMLDivElement | null;
  dataSource: StudioDataSource;
  disabled: boolean;
  onChange: (step: StudioNode) => void;
}

export function SubflowFields({ node, detailsTarget, parent, dataSource, disabled, onChange }: Props) {
  const [flows, setFlows] = useState<StudioFlowSummary[] | null>();
  const [versions, setVersions] = useState<StudioFlowVersion[] | null>();
  const [retry, setRetry] = useState(0);
  const [candidate, setCandidate] = useState('');
  const slug = typeof node.flowSlug === 'string' ? node.flowSlug : '';
  const selected = candidate || slug;
  const pin = typeof node.flowVersionId === 'string' ? node.flowVersionId : '';
  const custom = node.definition !== undefined || node.slug !== undefined ||
    (node.flowSlug !== undefined && !slug) || (node.flowVersionId !== undefined && !pin);

  useEffect(() => {
    if (custom || !dataSource.listVersions) return;
    let active = true;
    setFlows(undefined);
    dataSource.listFlowSummaries().then(rows => {
      if (active) setFlows(rows.filter(row => row.slug && row.slug !== parent));
    }).catch(() => { if (active) setFlows(null); });
    return () => { active = false; };
  }, [custom, dataSource, parent, retry]);

  useEffect(() => {
    if (custom || !selected || !dataSource.listVersions) return;
    let active = true;
    setVersions(undefined);
    dataSource.listVersions(selected).then(rows => {
      if (active) setVersions(rows.filter(row => row.id && row.version > 0));
    }).catch(() => { if (active) setVersions(null); });
    return () => { active = false; };
  }, [custom, dataSource, selected, retry]);

  if (custom || !dataSource.listVersions) {
    const title = node.definition && typeof node.definition === 'object' && 'title' in node.definition
      ? node.definition.title : undefined;
    return <p>{typeof title === 'string' && title ? `Run ${title}. ` : ''}This automation uses a custom reference. See For developers.</p>;
  }
  const missing = slug && flows && !flows.some(row => row.slug === slug);
  const unknownPin = selected === slug && pin && versions && !versions.some(row => row.id === pin);
  const saved = flows?.find(row => row.slug === slug);
  const fields = <>
    <div className="studio-field">
      <span className="studio-field-label">Run</span>
      <EditorSelect aria-label="Run" value={selected} disabled={disabled || !flows?.length}
        placeholder={flows === undefined ? 'Loading automations…' : 'Choose an automation'}
        options={[
          ...(missing ? [{ value: slug, label: 'Saved automation unavailable', disabled: true }] : []),
          ...(flows ?? []).map(row => ({ value: row.slug, label: row.title })),
        ]}
        onValueChange={value => {
          if (value !== selected) { setVersions(undefined); setCandidate(value); }
        }} />
    </div>
    {selected && <div className="studio-field">
      <span className="studio-field-label">Version</span>
      <EditorSelect aria-label="Version" value={selected === slug ? pin : ''} disabled={disabled || !versions?.length}
        placeholder={versions === undefined ? 'Loading versions…' : 'Choose a version'}
        options={[
          ...(unknownPin ? [{ value: pin, label: 'Saved version unavailable', disabled: true }] : []),
          ...(versions ?? []).map(row => ({ value: row.id, label: `Version ${row.version}${row.published ? ' (published)' : ''}` })),
        ]}
        onValueChange={value => {
          if (!versions?.some(row => row.id === value)) return;
          setCandidate('');
          onChange({ ...node, flowSlug: selected, flowVersionId: value });
        }} />
    </div>}
    {selected !== slug && <p>Choose a version to change the automation. The draft has not changed yet.</p>}
    {(missing || unknownPin) && <p role="alert">The saved reference is preserved under For developers.</p>}
    {flows?.length === 0 && <p>No other automations are available.</p>}
    {versions?.length === 0 && <p>No saved versions are available.</p>}
    {(flows === null || versions === null) && <p role="alert">Could not load {flows === null ? 'automations' : 'versions'}.{" "}
      <button className="studio-inline-link" type="button" onClick={() => setRetry(count => count + 1)}>Try again</button>
    </p>}
  </>;
  return detailsTarget && selected === slug && saved && pin && !unknownPin && versions
    ? <><p className="studio-subflow-fact flex justify-between text-[13px]"><span className="studio-muted">Run</span>{saved.title}</p>
        {createPortal(fields, detailsTarget)}</>
    : fields;
}
