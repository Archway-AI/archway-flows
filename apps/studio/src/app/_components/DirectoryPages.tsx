'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ExternalLink } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ExtensionRegistry } from '@archwayai/flows-extensions';
import { useFlowsFrame } from '../../components/FlowsAppFrame';
import { buildActionLedgerUrl } from '../../lib/api-client';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { listAllStudioTemplates } from '../../lib/standalone-catalog';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { ExtensionManifest, StudioFlow, StudioFlowSummary, StudioRun } from '../../lib/types';

ensureBrowserBuffer();

type Resource<T> =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: T };

function useResource<T>(load: () => Promise<T>) {
  const [value, setValue] = useState<Resource<T>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setValue({ state: 'loading' });
    load().then(
      data => {
        if (live) setValue({ state: 'ready', data });
      },
      error => {
        if (live) {
          setValue({
            state: 'error',
            message: error instanceof Error ? error.message : 'Unable to load data',
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [load, attempt]);

  return [value, () => setAttempt(count => count + 1)] as const;
}

function ResourceView<T>({
  value,
  retry,
  children,
}: {
  value: Resource<T>;
  retry: () => void;
  children: (data: T) => ReactNode;
}) {
  if (value.state === 'loading') {
    return (
      <div aria-busy="true" aria-label="Loading">
        <div className="studio-skeleton" />
        <div className="studio-skeleton" />
        <div className="studio-skeleton" />
      </div>
    );
  }
  if (value.state === 'error') {
    return (
      <div className="studio-error" role="alert">
        <p>{value.message}</p>
        <button type="button" className="studio-button" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }
  return children(value.data);
}

function useUrlFilters() {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  function setParam(updates: Record<string, string>) {
    const params = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    router.replace(`${pathname}${params.size ? `?${params}` : ''}`, { scroll: false });
  }

  return { search, setParam };
}

interface FlowDirectoryEntry {
  flow: StudioFlow;
  status: string;
}

export function FlowsDirectory({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const frame = useFlowsFrame();
  const canCreateFlow =
    !frame?.consoleConfigured ||
    frame.orgRole === 'owner' ||
    frame.orgRole === 'admin' ||
    frame.orgRole === 'editor';
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const loadFlows = useCallback(async (): Promise<FlowDirectoryEntry[]> => {
    const [flows, summaries] = await Promise.all([
      dataSource.listFlows(),
      dataSource.listFlowSummaries(),
    ]);
    const statusBySlug = new Map<string, StudioFlowSummary>(
      summaries.map(summary => [summary.slug, summary]),
    );
    return flows.map(flow => ({
      flow,
      status: statusBySlug.get(flow.slug)?.status ?? 'draft',
    }));
  }, [dataSource]);

  const [resource, retry] = useResource(loadFlows);
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const statusFilter = search.get('status') ?? '';
  const category = search.get('category') ?? '';
  const app = search.get('app') ?? '';
  const router = useRouter();
  const templates = listAllStudioTemplates();
  const [templateError, setTemplateError] = useState('');
  const [cloningSlug, setCloningSlug] = useState<string | null>(null);
  async function cloneTemplate(slug: string, title: string) {
    if (cloningSlug) return;
    setCloningSlug(slug); setTemplateError('');
    try {
      if (!dataSource.createFlowFromTemplate) throw new Error('Template cloning is unavailable');
      const existing = new Set((await dataSource.listFlowSummaries()).map(flow => flow.slug));
      let suffix = 2; let newSlug = `${slug.slice(0, 55)}-copy`;
      while (existing.has(newSlug)) newSlug = `${slug.slice(0, 52)}-copy-${suffix++}`;
      const flow = await dataSource.createFlowFromTemplate(slug, newSlug, `${title} copy`);
      router.push(`/flows/${encodeURIComponent(flow.slug)}?mode=edit`);
    } catch (reason) { setTemplateError(reason instanceof Error ? reason.message : 'Unable to create flow'); } finally { setCloningSlug(null); }
  }

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        Inspect, validate, and edit automations in this organization.
      </p>

      <section aria-label="Starter templates">
        <h2>Starter templates</h2>
        <div className="studio-filters">
          <select className="studio-input" aria-label="Template category" value={category} onChange={event => setParam({ category: event.target.value })}><option value="">All categories</option>{[...new Set(templates.map(template => template.category))].sort().map(value => <option key={value}>{value}</option>)}</select>
          <select className="studio-input" aria-label="Template app" value={app} onChange={event => setParam({ app: event.target.value })}><option value="">All apps</option>{[...new Set(templates.flatMap(template => [...template.apps]))].sort().map(value => <option key={value}>{value}</option>)}</select>
        </div>
        {templateError && <p className="studio-error" role="alert">{templateError}</p>}
        <div className="studio-table-wrap"><table className="studio-table"><thead><tr><th>Template</th><th>Category</th><th>Apps</th><th>Action</th></tr></thead><tbody>{templates.filter(template => (!category || template.category === category) && (!app || template.apps.includes(app))).map(template => <tr key={template.slug}><td><strong>{template.title}</strong><p className="studio-muted">{template.description}</p></td><td>{template.category}</td><td>{template.apps.join(', ')}</td><td>{canCreateFlow ? <button type="button" className="studio-button" disabled={cloningSlug !== null} onClick={() => void cloneTemplate(template.slug, template.title)}>Use template</button> : <span className="studio-muted">Read-only</span>}</td></tr>)}</tbody></table></div>
      </section>

      <div className="studio-filters">
        <input
          className="studio-input"
          aria-label="Search flows"
          placeholder="Search flows by title or slug"
          value={query}
          onChange={event => setParam({ q: event.target.value })}
        />
        <select
          className="studio-input"
          aria-label="Flow status"
          value={statusFilter}
          onChange={event => setParam({ status: event.target.value })}
        >
          <option value="">All statuses</option>
          <option value="active">Active</option>
          <option value="draft">Draft</option>
          <option value="inactive">Inactive</option>
        </select>
      </div>

      <ResourceView value={resource} retry={retry}>
        {entries => {
          const filtered = entries.filter(({ flow, status }) => {
            const matchesQuery = `${flow.title} ${flow.slug} ${flow.description ?? ''}`
              .toLowerCase()
              .includes(query.toLowerCase());
            const matchesStatus = !statusFilter || status === statusFilter;
            return matchesQuery && matchesStatus;
          });

          if (!entries.length) {
            return (
              <div className="studio-empty">
                <p>
                  {canCreateFlow
                    ? 'No automations yet. Choose a starter template above to create your first flow.'
                    : 'No automations in this organization yet.'}
                </p>
              </div>
            );
          }

          if (!filtered.length) {
            return (
              <div className="studio-empty">
                <p>No automations match the active filters.</p>
                <button
                  type="button"
                  className="studio-button"
                  onClick={() => setParam({ q: '', status: '' })}
                >
                  Clear filters
                </button>
              </div>
            );
          }

          return (
            <div className="studio-table-wrap">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th>Flow</th>
                    <th>Slug</th>
                    <th>Trigger</th>
                    <th>Steps</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(({ flow, status }) => (
                    <tr key={flow.slug}>
                      <td>
                        <Link href={`/flows/${encodeURIComponent(flow.slug)}`}>
                          {flow.title}
                        </Link>
                        {flow.description && (
                          <p className="studio-muted">{flow.description}</p>
                        )}
                      </td>
                      <td className="mono">{flow.slug}</td>
                      <td className="mono">
                        {typeof flow.trigger.eventName === 'string'
                          ? flow.trigger.eventName
                          : flow.trigger.type}
                      </td>
                      <td className="mono">{flow.nodes.length}</td>
                      <td>{status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}

export function RunsDirectory({
  apiEnabled = false,
  actionLedgerUrl,
}: {
  apiEnabled?: boolean;
  actionLedgerUrl?: string;
}) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(
    useCallback(() => dataSource.listRuns(), [dataSource]),
  );
  const { search, setParam } = useUrlFilters();
  const statusFilter = search.get('status') ?? '';
  const flowFilter = search.get('flow') ?? '';

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        Inspect automation executions, step traces, and Action Ledger receipts.
      </p>

      <div className="studio-filters">
        <input
          className="studio-input"
          aria-label="Filter by flow slug"
          placeholder="Filter by flow slug"
          value={flowFilter}
          onChange={event => setParam({ flow: event.target.value })}
        />
        <select
          className="studio-input"
          aria-label="Run status"
          value={statusFilter}
          onChange={event => setParam({ status: event.target.value })}
        >
          <option value="">All statuses</option>
          {['succeeded', 'failed', 'running', 'waiting_approval', 'cancelled'].map(status => (
            <option key={status} value={status}>
              {status.replaceAll('_', ' ')}
            </option>
          ))}
        </select>
      </div>

      <ResourceView value={resource} retry={retry}>
        {(runs: StudioRun[]) => {
          const filtered = runs.filter(
            run =>
              (!statusFilter || run.status === statusFilter) &&
              (!flowFilter || run.flowSlug.toLowerCase().includes(flowFilter.toLowerCase())),
          );

          if (!runs.length) {
            return (
              <div className="studio-empty">
                <p>No runs recorded yet. Open a flow and trigger a dry run to inspect a trace.</p>
                <Link className="studio-button" href="/">
                  Browse flows
                </Link>
              </div>
            );
          }

          if (!filtered.length) {
            return (
              <div className="studio-empty">
                <p>No runs match the active filters.</p>
                <button
                  type="button"
                  className="studio-button"
                  onClick={() => setParam({ flow: '', status: '' })}
                >
                  Clear filters
                </button>
              </div>
            );
          }

          return (
            <div className="studio-table-wrap">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Flow</th>
                    <th>Status</th>
                    <th>Started</th>
                    <th>Duration</th>
                    <th>Action Ledger</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(run => {
                    const actionStep = run.steps?.find(step => Boolean(step.actionId));
                    const ledgerHref =
                      actionStep?.actionId && actionLedgerUrl
                        ? buildActionLedgerUrl(actionLedgerUrl, actionStep.actionId)
                        : null;
                    return (
                      <tr key={run.id}>
                        <td>
                          <Link
                            href={`/flows/${encodeURIComponent(run.flowSlug)}?tab=runs&run=${encodeURIComponent(run.id)}`}
                            className="mono"
                          >
                            {run.id}
                          </Link>
                        </td>
                        <td className="mono">{run.flowSlug}</td>
                        <td>{run.status.replaceAll('_', ' ')}</td>
                        <td className="mono">{run.startedAt ?? 'Pending'}</td>
                        <td className="mono">
                          {run.durationMs === undefined ? 'Pending' : `${run.durationMs} ms`}
                        </td>
                        <td>
                          {ledgerHref ? (
                            <a
                              className="studio-inline-link"
                              href={ledgerHref}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              <span>Inspect request</span>
                              <ExternalLink size={13} aria-hidden="true" />
                            </a>
                          ) : (
                            <span className="studio-muted">None</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}

export function ExtensionsDirectory({ apiEnabled = false }: { apiEnabled?: boolean }) {
  const dataSource = useMemo(() => getStudioDataSource(apiEnabled), [apiEnabled]);
  const [resource, retry] = useResource(
    useCallback(() => dataSource.listExtensions(), [dataSource]),
  );

  return (
    <div className="studio-page">
      <p className="studio-page-lead">
        Registered estate manifests, operations, pickers, and pinned schema hashes.
      </p>

      <ResourceView value={resource} retry={retry}>
        {(manifests: ExtensionManifest[]) => {
          if (!manifests.length) {
            return (
              <div className="studio-empty">
                <p>No extensions are registered.</p>
                <button type="button" className="studio-button" onClick={retry}>
                  Refresh catalog
                </button>
              </div>
            );
          }

          const registry = new ExtensionRegistry();
          manifests.forEach(manifest => registry.register(manifest));
          const descriptors = registry.exportConnectToolDescriptors();

          return (
            <div className="studio-table-wrap">
              <table className="studio-table">
                <thead>
                  <tr>
                    <th>Extension</th>
                    <th>Kind</th>
                    <th>Operation</th>
                    <th>Schema hash</th>
                  </tr>
                </thead>
                <tbody>
                  {manifests.flatMap(manifest =>
                    (['triggers', 'queries', 'actions', 'pickers'] as const).flatMap(kind =>
                      manifest[kind].map(item => (
                        <tr key={`${manifest.appSlug}-${item.id}`}>
                          <td>{manifest.title}</td>
                          <td>{kind}</td>
                          <td>
                            <strong>{item.title}</strong>
                            <p className="studio-muted mono">{item.id}</p>
                          </td>
                          <td className="mono studio-hash-cell">
                            {'toolOrOperation' in item
                              ? descriptors[item.connectToolName ?? item.toolOrOperation]
                                  ?.schemaHash ?? 'Not pinned'
                              : 'Not applicable'}
                          </td>
                        </tr>
                      )),
                    ),
                  )}
                </tbody>
              </table>
            </div>
          );
        }}
      </ResourceView>
    </div>
  );
}
