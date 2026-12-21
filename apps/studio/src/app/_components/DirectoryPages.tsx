'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ExternalLink } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ExtensionRegistry } from '@archwayai/flows-extensions';
import { buildActionLedgerUrl } from '../../lib/api-client';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { standaloneDataSource } from '../../lib/standalone-catalog';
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

export function FlowsDirectory() {
  const loadFlows = useCallback(async (): Promise<FlowDirectoryEntry[]> => {
    const [flows, summaries] = await Promise.all([
      standaloneDataSource.listFlows(),
      standaloneDataSource.listFlowSummaries(),
    ]);
    const statusBySlug = new Map<string, StudioFlowSummary>(
      summaries.map(summary => [summary.slug, summary]),
    );
    return flows.map(flow => ({
      flow,
      status: statusBySlug.get(flow.slug)?.status ?? 'draft',
    }));
  }, []);

  const [resource, retry] = useResource(loadFlows);
  const { search, setParam } = useUrlFilters();
  const query = search.get('q') ?? '';
  const statusFilter = search.get('status') ?? '';

  return (
    <main className="studio-page">
      <div className="studio-heading">
        <div>
          <h1>Flows</h1>
          <p>Inspect, validate, and edit workflow definitions in this workspace.</p>
        </div>
      </div>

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

          if (!filtered.length) {
            return (
              <div className="studio-empty">
                <p>No flows match the active filters.</p>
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
    </main>
  );
}

export function RunsDirectory({ actionLedgerUrl }: { actionLedgerUrl?: string }) {
  const [resource, retry] = useResource(
    useCallback(() => standaloneDataSource.listRuns(), []),
  );
  const { search, setParam } = useUrlFilters();
  const statusFilter = search.get('status') ?? '';
  const flowFilter = search.get('flow') ?? '';

  return (
    <main className="studio-page">
      <div className="studio-heading">
        <div>
          <h1>Runs</h1>
          <p>Inspect workflow executions, step traces, and governance receipts.</p>
        </div>
      </div>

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
    </main>
  );
}

export function ExtensionsDirectory() {
  const [resource, retry] = useResource(
    useCallback(() => standaloneDataSource.listExtensions(), []),
  );

  return (
    <main className="studio-page">
      <div className="studio-heading">
        <div>
          <h1>Extensions</h1>
          <p>Registered estate manifests, operations, pickers, and pinned schema hashes.</p>
        </div>
      </div>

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
    </main>
  );
}
