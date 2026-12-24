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
  initialConfirming?: { runId: string; decision: ApprovalDecision };
}

const usd = (value: number): string => `$${value.toFixed(2)}`;
const count = (value: number): string => value.toLocaleString('en-US');

const STATUS_LABEL: Record<AgentApproval['status'], string> = {
  pending: 'Pending',
  approving: 'Approving',
  rejecting: 'Rejecting',
  approved: 'Approved',
  rejected: 'Rejected',
};

const HEALTH_PILL: Record<AgentOpsSummary['callbackOutbox']['health'], string> = {
  idle: 'neutral',
  healthy: 'connected',
  degraded: 'degraded',
};

export function AgentOpsConsole({ client, initialSummary, initialConfirming }: AgentOpsConsoleProps) {
  const api = useMemo(() => client ?? createWave5bClient(), [client]);
  const [summary, setSummary] = useState<AgentOpsSummary | null>(initialSummary ?? null);
  const [approvals, setApprovals] = useState<AgentApproval[]>(initialSummary?.waitingApprovals ?? []);
  const [loading, setLoading] = useState(!initialSummary);
  const [error, setError] = useState<string | null>(null);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState<{ runId: string; decision: ApprovalDecision } | null>(initialConfirming ?? null);

  useEffect(() => {
    if (initialSummary) return;
    let active = true;
    void api
      .agentSummary()
      .then(next => {
        if (!active) return;
        setSummary(next);
        setApprovals(next.waitingApprovals);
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

  const decide = async (approval: AgentApproval, decision: ApprovalDecision): Promise<void> => {
    setError(null);
    setConfirming(null);
    const outcome = await decideApprovalFlow(api, approval, decision, reasons[approval.runId], apply => setApprovals(current => apply(current)));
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
              <span className="w5b-muted">Agent runs ({summary.windowDays} days)</span>
              <strong data-testid="stat-runs">{count(summary.runs)}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Succeeded / failed</span>
              <strong data-testid="stat-outcomes">
                {count(summary.succeeded)} / {count(summary.failed)}
              </strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Pending approvals</span>
              <strong data-testid="stat-pending">{count(summary.pendingApprovals)}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Tokens</span>
              <strong data-testid="stat-tokens">{count(summary.totalTokens)}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">LLM cost</span>
              <strong data-testid="stat-cost">{usd(summary.totalCostUsd)}</strong>
            </div>
            <div className="w5b-card w5b-stat">
              <span className="w5b-muted">Average turns</span>
              <strong data-testid="stat-turns">{summary.avgTurns.toFixed(1)}</strong>
            </div>
          </div>

          <section className="w5b-card" aria-label="Callback outbox">
            <div className="w5b-row-between">
              <h2 className="w5b-card-title">Callback outbox</h2>
              <span className={`w5b-pill w5b-pill-${HEALTH_PILL[summary.callbackOutbox.health]}`} data-testid="outbox-health">
                {summary.callbackOutbox.health}
              </span>
            </div>
            <p className="w5b-muted">
              {count(summary.callbackOutbox.registeredCallbacks)} registered · {count(summary.callbackOutbox.pending)} pending · {count(summary.callbackOutbox.retrying)} retrying · oldest{' '}
              {count(summary.callbackOutbox.oldestAgeSec)}s · max attempts {count(summary.callbackOutbox.maxAttempts)}
            </p>
          </section>

          <section className="w5b-card" aria-label="Active agents">
            <h2 className="w5b-card-title">Active agents</h2>
            {summary.activeAgents.length === 0 ? (
              <p className="w5b-muted">No agents have handed off work in this window.</p>
            ) : (
              <ol className="w5b-run-list">
                {summary.activeAgents.map(agent => (
                  <li key={agent.agentId}>
                    <span className="w5b-mono">{agent.agentId}</span> <span className="w5b-muted">{agent.handoffs} handoffs · last seen {agent.lastSeenAt}</span>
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
                  <th scope="col">Run</th>
                  <th scope="col">Flow</th>
                  <th scope="col">Step</th>
                  <th scope="col">Waiting since</th>
                  <th scope="col">Reason (optional)</th>
                  <th scope="col">Decision</th>
                </tr>
              </thead>
              <tbody>
                {approvals.map(approval => {
                  const decided = approval.status === 'approved' || approval.status === 'rejected';
                  const busy = approval.status === 'approving' || approval.status === 'rejecting';
                  const pendingConfirm = confirming?.runId === approval.runId ? confirming.decision : null;
                  return (
                    <tr key={approval.runId} data-status={approval.status}>
                      <td>
                        <a href={`/runs?run=${encodeURIComponent(approval.runId)}`}>{approval.runId}</a>
                      </td>
                      <td>{approval.flowSlug}</td>
                      <td className="w5b-mono">{approval.nodeId ?? ''}</td>
                      <td>{approval.startedAt}</td>
                      <td>
                        <input
                          className="w5b-input"
                          aria-label={`Reason for ${approval.runId}`}
                          maxLength={1000}
                          disabled={decided || busy || !approval.decidable}
                          value={reasons[approval.runId] ?? ''}
                          onChange={event => setReasons(current => ({ ...current, [approval.runId]: event.target.value }))}
                        />
                      </td>
                      <td>
                        {decided || busy ? (
                          <span className={`w5b-pill w5b-pill-${approval.status === 'rejected' || approval.status === 'rejecting' ? 'unauthorized' : 'connected'}`}>{STATUS_LABEL[approval.status]}</span>
                        ) : pendingConfirm ? (
                          <div className="w5b-actions" role="group" aria-label={`Confirm ${pendingConfirm === 'approved' ? 'approval' : 'rejection'} for ${approval.runId}`}>
                            <button
                              type="button"
                              className={`w5b-button ${pendingConfirm === 'approved' ? 'w5b-button-primary' : 'w5b-button-danger'}`}
                              onClick={() => void decide(approval, pendingConfirm)}
                            >
                              {pendingConfirm === 'approved' ? 'Confirm approve' : 'Confirm reject'}
                            </button>
                            <button type="button" className="w5b-button" onClick={() => setConfirming(null)}>
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="w5b-actions">
                            <button
                              type="button"
                              className="w5b-button w5b-button-primary"
                              disabled={!approval.decidable}
                              onClick={() => setConfirming({ runId: approval.runId, decision: 'approved' })}
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              className="w5b-button w5b-button-danger"
                              disabled={!approval.decidable}
                              onClick={() => setConfirming({ runId: approval.runId, decision: 'rejected' })}
                            >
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

      <section className="w5b-card" aria-label="Recent handoffs">
        <h2 className="w5b-card-title">Recent handoffs{summary ? ` (${count(summary.handoffs.total)})` : ''}</h2>
        {!summary || summary.handoffs.recent.length === 0 ? (
          <p className="w5b-muted">No recent handoffs.</p>
        ) : (
          <div className="w5b-table-wrap">
            <table className="w5b-table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">Sender</th>
                  <th scope="col">Target flow</th>
                  <th scope="col">Reply channel</th>
                  <th scope="col">Dispatched</th>
                </tr>
              </thead>
              <tbody>
                {summary.handoffs.recent.map(handoff => (
                  <tr key={`${handoff.runId}:${handoff.handoffId ?? handoff.createdAt}`}>
                    <td>
                      <a href={`/runs?run=${encodeURIComponent(handoff.runId)}`}>{handoff.runId}</a>
                    </td>
                    <td>{handoff.senderAgent ?? ''}</td>
                    <td>{handoff.targetFlowSlug ?? ''}</td>
                    <td>{handoff.replyChannelKind ?? ''}</td>
                    <td>{handoff.createdAt}</td>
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
