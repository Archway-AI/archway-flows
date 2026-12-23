'use client';

import Link from 'next/link';
import { ExternalLink } from 'lucide-react';
import { useCallback, useMemo } from 'react';
import { buildActionLedgerUrl } from '../../lib/api-client';
import { ensureBrowserBuffer } from '../../lib/browser-shims/ensure-buffer';
import { getStudioDataSource } from '../../lib/studio-data-source';
import type { StudioRun } from '../../lib/types';
import { ResourceView, useResource, useUrlFilters } from './resource';

ensureBrowserBuffer();

export function RunsPage({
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
                <p>No runs yet. Open an automation and start a test run to see one here.</p>
                <Link className="studio-button" href="/">
                  See automations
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
                    <th>Automation</th>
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
