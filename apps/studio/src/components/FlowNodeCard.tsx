'use client';

import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  CirclePause,
  Clock3,
  LoaderCircle,
  XCircle,
} from 'lucide-react';

type FlowNodeViewData = Record<string, unknown> & {
  definition: Record<string, unknown>;
  kind: string;
  ports: string[];
  errorCount?: number;
  warningCount?: number;
  runStatus?: string;
  durationMs?: number;
  receiptId?: string;
  pinned?: boolean;
};

export function FlowNodeCard({ data, selected }: NodeProps<Node<FlowNodeViewData>>) {
  const def = data.definition;
  const status = data.runStatus;
  const isDisabled = def.disabled === true || def.enabled === false;
  const statusIcon =
    status === 'succeeded' ? (
      <CheckCircle2 size={13} aria-hidden="true" />
    ) : status === 'failed' ? (
      <XCircle size={13} aria-hidden="true" />
    ) : status === 'running' ? (
      <LoaderCircle size={13} aria-hidden="true" />
    ) : status === 'waiting_approval' ? (
      <CirclePause size={13} aria-hidden="true" />
    ) : (
      <Clock3 size={13} aria-hidden="true" />
    );

  const displayName = String(def.title ?? def.name ?? def.id);
  const typeLabel = String(def.type ?? data.kind).replaceAll('_', ' ');
  const toolName = typeof def.tool === 'string' ? def.tool : typeof def.eventName === 'string' ? def.eventName : '';

  return (
    <div
      className={`studio-flow-node${selected ? ' is-selected' : ''}${isDisabled ? ' is-disabled' : ''}${data.kind === 'trigger' ? ' is-trigger' : ''}`}
      data-run-status={status ?? undefined}
    >
      {data.kind !== 'trigger' && (
        <Handle type="target" position={Position.Left} className="studio-handle" />
      )}
      <div className="studio-node-head">
        <span className="studio-node-type">{typeLabel}</span>
        {isDisabled && <span className="studio-node-disabled-tag">Disabled</span>}
        {data.pinned && <span className="studio-node-pinned-tag">Pinned</span>}
      </div>
      <div className="studio-node-title">{displayName}</div>
      {toolName && <div className="studio-node-sub mono">{toolName}</div>}

      {(Boolean(data.errorCount) || Boolean(data.warningCount) || Boolean(status)) && (
        <div className="studio-node-meta">
          {Boolean(data.errorCount) && (
            <span className="studio-badge-error mono" title={`${data.errorCount} validation error(s)`}>
              <AlertCircle size={13} aria-hidden="true" />
              <span>{data.errorCount}</span>
            </span>
          )}
          {Boolean(data.warningCount) && (
            <span className="studio-badge-warn mono" title={`${data.warningCount} validation warning(s)`}>
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{data.warningCount}</span>
            </span>
          )}
          {status && (
            <span className={`studio-node-status is-${status} mono`}>
              {statusIcon}
              <span>{status.replaceAll('_', ' ')}</span>
              {typeof data.durationMs === 'number' && <span>{data.durationMs} ms</span>}
            </span>
          )}
          {typeof data.receiptId === 'string' && data.receiptId && (
            <span className="studio-node-receipt mono" title={`Action Ledger receipt ${data.receiptId}`}>
              Receipt {data.receiptId.slice(0, 12)}
            </span>
          )}
        </div>
      )}

      <div className="studio-node-ports">
        {data.ports.map((port, index) => (
          <div className="studio-node-port" key={port}>
            <span className="studio-port-label mono">{port}</span>
            <Handle
              type="source"
              id={port}
              position={Position.Right}
              className={`studio-handle${port === 'error' ? ' is-error-port' : ''}`}
              style={{ top: `${((index + 1) / (data.ports.length + 1)) * 100}%` }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
