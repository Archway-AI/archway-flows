'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  createWave5bClient,
  Wave5bApiError,
  type AgentApproval,
  type AgentOpsSummary,
  type ApprovalDecision,
} from '../lib/wave5b-api';
import { decideApprovalFlow } from '../lib/wave5b-controllers';
import '../wave5b.css';

export interface AgentOpsConsoleProps {
  client?: ReturnType<typeof createWave5bClient>;
  initialSummary?: AgentOpsSummary;
  initialApprovals?: AgentApproval[];
}

const usd = (value: number): string => `$${value.toFixed(2)}`;

const STATUS_LABEL: Record<AgentApproval['status'], string> = {
  pending: 'Pending',
  approving: 'Approving',
  rejecting: 'Rejecting',
  approved: 'Approved',
  rejected: 'Rejected',
};

export function AgentOpsConsole({ client, initialSummary, initialApprovals }: AgentOpsConsoleProps) {
  const api = useMemo(() => client ?? createWave5bClient(), [client]);
  const [summary, setSummary] = useState<AgentOpsSummary | null>(initialSummary ?? null);
  const [approvals, setApprovals] = useState<AgentApproval[]>(initialApprovals ?? []);
  const [loading, setLoading] = useState(!initialSummary);
  const [error, setError] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});

  useEffect(() => {
    if (initialSummary) return;
    let active = true;
    void Promise.all([api.agentSummary(), api.listApprovals()])
      .then(([nextSummary, nextApprovals]) => {
        if (!active) return;
        setSummary(nextSummary);
        setApprovals(nextApprovals);
      })
      .catch((caught: unknown) => {
        if (active) setError(caught instanceof Wave5bApiError ? caught.message : 'Could not load agent operations.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, initialSummary]);

  const decide = async (id: string, decision: ApprovalDecision): Promise<void> => {
    setError(null);
    const outcome = await decideApprovalFlow(api, approvals, id, decision, reasons[id], setApprovals);
    setApprovals(outcome.approvals);
    if (!outcome.ok) setError(outcome.message);
    else setSummary(current => (current ? { ...current, pendingApprovals: Math.max(0, current.pendingApprovals - 1) } : current));
  };

  if (loading) {
    return (
      <div className="w5b-page" aria-busy="true">
        <p className="w5b-muted" role="status">
          Loading agent operations
        </p>
      </div>
    );
  }

  return (
    <div className="w5b-page">
      {error && (
        <p className="w5b-error" role="alert">
          {error}
        </p>
      )}
      {summary && (
        <>
          <div className="w5b-stat-grid">
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Active agent runs</span>
              <strong data-testid="stat-active">{summary.activeRuns}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Pending approvals</span>
              <strong data-testid="stat-pending">{summary.pendingApprovals}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Tool calls</span>
              <strong data-testid="stat-tools">{summary.toolCallTotal}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Estimated LLM cost</span>
              <strong data-testid="stat-cost">{usd(summary.estimatedCostUsd)}</strong>
            </div>
          </div>

          <section className="w5b-card" aria-label="Top flows">
            <h2 className="w5b-card-title">Top flows</h2>
            {summary.topFlows.length === 0 ? (
              <p className="w5b-muted">No agent activity yet.</p>
            ) : (
              <ol className="w5b-run-list">
                {summary.topFlows.map(flow => (
                  <li key={flow.slug}>
                    <a href={`/flows/${encodeURIComponent(flow.slug)}`}>{flow.slug}</a> <span className="w5b-muted">{flow.runs} runs</span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </>
      )}

      <section className="w5b-card" aria-label="Pending approvals">
        <h2 className="w5b-card-title">Pending approvals</h2>
        {approvals.length === 0 ? (
          <p className="w5b-muted">Nothing is waiting for approval.</p>
        ) : (
          <div className="w5b-table-wrap">
            <table className="w5b-table">
              <thead>
                <tr>
                  <th scope="col">Action</th>
                  <th scope="col">Flow</th>
                  <th scope="col">Requested</th>
                  <th scope="col">Reason (optional)</th>
                  <th scope="col">Decision</th>
                </tr>
              </thead>
              <tbody>
                {approvals.map(approval => {
                  const decided = approval.status === 'approved' || approval.status === 'rejected';
                  const busy = approval.status === 'approving' || approval.status === 'rejecting';
                  return (
                    <tr key={approval.id} data-status={approval.status}>
                      <td>
                        {approval.action}
                        {approval.riskLevel && <span className="w5b-pill w5b-pill-degraded">{approval.riskLevel}</span>}
                      </td>
                      <td>{approval.flowSlug}</td>
                      <td>{approval.requestedAt ?? ''}</td>
                      <td>
                        <input
                          className="w5b-input"
                          aria-label={`Reason for ${approval.action}`}
                          maxLength={500}
                          disabled={decided || busy}
                          value={reasons[approval.id] ?? ''}
                          onChange={event => setReasons(current => ({ ...current, [approval.id]: event.target.value }))}
                        />
                      </td>
                      <td>
                        {decided || busy ? (
                          <span className={`w5b-pill w5b-pill-${approval.status === 'rejected' || approval.status === 'rejecting' ? 'unauthorized' : 'connected'}`}>{STATUS_LABEL[approval.status]}</span>
                        ) : (
                          <div className="w5b-actions">
                            <button type="button" className="w5b-button w5b-button-primary" onClick={() => void decide(approval.id, 'approve')}>
                              Approve
                            </button>
                            <button type="button" className="w5b-button w5b-button-danger" onClick={() => void decide(approval.id, 'reject')}>
                              Reject
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="w5b-card" aria-label="Recent agent runs">
        <h2 className="w5b-card-title">Recent agent runs and handoffs</h2>
        {!summary || summary.recentRuns.length === 0 ? (
          <p className="w5b-muted">No recent agent runs.</p>
        ) : (
          <div className="w5b-table-wrap">
            <table className="w5b-table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Flow</th>
                  <th scope="col">Status</th>
                  <th scope="col">Tool calls</th>
                  <th scope="col">Handoff from</th>
                </tr>
              </thead>
              <tbody>
                {summary.recentRuns.map(run => (
                  <tr key={run.id}>
                    <td>
                      <a href={`/runs?run=${encodeURIComponent(run.id)}`}>{run.id}</a>
                    </td>
                    <td>{run.flowSlug}</td>
                    <td>{run.status}</td>
                    <td>{run.toolCalls ?? ''}</td>
                    <td>{run.handoffFrom ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
