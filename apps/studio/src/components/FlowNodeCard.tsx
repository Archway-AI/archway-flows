'use client';

import { AppIcon, type AppSlug } from '@archwayai/ui/frame';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  CirclePause,
  Clock3,
  Code2,
  Filter,
  GitBranch,
  Globe,
  LoaderCircle,
  Play,
  Plus,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { formatDiffKindLabel, type RunStepDiffKind } from '../lib/run-diff';
import type { NodePathState } from '../lib/test-path';

type FlowNodeViewData = Record<string, unknown> & {
  definition: Record<string, unknown>;
  kind: string;
  ports: string[];
  isTerminal?: boolean;
  errorCount?: number;
  warningCount?: number;
  runStatus?: string;
  durationMs?: number;
  receiptId?: string;
  pinned?: boolean;
  pathState?: NodePathState;
  diffKind?: RunStepDiffKind;
  addNextPorts?: string[];
  onAddNext?: (nodeId: string, port: string) => void;
};

export type StepShape = 'start' | 'check' | 'wait' | 'approval' | 'message' | 'action' | 'end';

const WAIT_OR_RULE_TYPES = new Set([
  'wait',
  'hold_until',
  'dedupe',
  'limit',
  'sort',
  'split_out',
  'aggregate',
  'compare_datasets',
]);

const CHECK_TYPES = new Set(['branch', 'switch']);

function BranchPortLabel({ nodeType, port }: { nodeType: string; port: string }) {
  if (nodeType === 'branch' && (port === 'true' || port === 'false')) {
    const isTrue = port === 'true';
    return (
      <span className={`studio-branch-pill ${isTrue ? 'is-true' : 'is-false'}`}>
        {isTrue ? <Check size={11} aria-hidden="true" /> : <X size={11} aria-hidden="true" />}
        <span>{isTrue ? 'True' : 'False'}</span>
      </span>
    );
  }
  if (port === 'out') return null;
  return <span className="studio-port-label mono">{port}</span>;
}

const ARCHWAY_APP_PREFIXES: readonly (readonly [string, AppSlug, string])[] = [
  ['commerce', 'commerce', 'Commerce'],
  ['subscriptions', 'subscriptions', 'Subscriptions'],
  ['reviews', 'reviews', 'Reviews'],
  ['convert', 'convert', 'Convert'],
  ['campaigns', 'campaigns', 'Campaigns'],
  ['helpdesk', 'helpdesk', 'Help Desk'],
  ['connections', 'connections', 'Connections'],
  ['attribution', 'attribution', 'Analytics'],
];

const EXTERNAL_SERVICE_PREFIXES: readonly (readonly [string, string, string])[] = [
  ['shopify', 'Shopify', 'Sh'],
  ['stripe', 'Stripe', 'St'],
  ['slack', 'Slack', 'Sl'],
  ['gorgias', 'Gorgias', 'Go'],
  ['zendesk', 'Zendesk', 'Zd'],
  ['klaviyo', 'Klaviyo', 'Kl'],
  ['resend', 'Resend', 'Rs'],
  ['postmark', 'Postmark', 'Pm'],
  ['twilio', 'Twilio', 'Tw'],
  ['intercom', 'Intercom', 'Ic'],
  ['linear', 'Linear', 'Li'],
  ['github', 'GitHub', 'Gh'],
  ['hubspot', 'HubSpot', 'Hs'],
  ['google_sheets', 'Google Sheets', 'Gs'],
  ['postgres', 'Postgres', 'Pg'],
  ['airtable', 'Airtable', 'At'],
];

interface ResolvedStepVisual {
  readonly shape: StepShape;
  readonly appSlug?: AppSlug;
  readonly serviceMark?: string;
  readonly subtitle: string;
  readonly isExitEnd?: boolean;
}

export function classifyFlowStep(
  kind: string,
  def: Record<string, unknown>,
  isTerminal = true,
): ResolvedStepVisual {
  const nodeType = String(def.type ?? kind);
  if (kind === 'trigger') {
    const eventName = typeof def.eventName === 'string' ? def.eventName : '';
    return { shape: 'start', subtitle: eventName || nodeType.replaceAll('_', ' ') };
  }
  if (CHECK_TYPES.has(nodeType)) {
    return { shape: 'check', subtitle: nodeType === 'switch' ? 'Switch' : 'Check' };
  }
  if (WAIT_OR_RULE_TYPES.has(nodeType)) {
    return { shape: 'wait', subtitle: nodeType.replaceAll('_', ' ') };
  }
  if (nodeType === 'approval') {
    return { shape: 'approval', appSlug: 'action-ledger', subtitle: 'Approval · Action Ledger' };
  }
  if (nodeType === 'stop_and_error') {
    return { shape: 'end', subtitle: 'Exit', isExitEnd: true };
  }
  if (nodeType === 'noop' && isTerminal) {
    return { shape: 'end', subtitle: 'Done', isExitEnd: false };
  }

  const toolName =
    typeof def.tool === 'string'
      ? def.tool.toLowerCase()
      : typeof def.flowSlug === 'string'
        ? def.flowSlug.toLowerCase()
        : '';

  if (
    nodeType === 'subflow' &&
    /^campaigns[._-](?:send|notify|message|transactional|email|sms|push)(?:[._-]|$)/.test(toolName)
  ) {
    return { shape: 'message', appSlug: 'campaigns', subtitle: 'Flow in Campaigns' };
  }

  for (const [prefix, slug, label] of ARCHWAY_APP_PREFIXES) {
    if (toolName.startsWith(`${prefix}.`) || toolName.startsWith(`${prefix}_`)) {
      if (slug === 'campaigns') {
        const isCustomerMessage =
          nodeType !== 'query' &&
          nodeType !== 'refresh_entity' &&
          /^campaigns[._](?:trigger_transactional|send|notify|start_flow|trigger_flow)(?:[._]|$)/.test(
            toolName,
          );
        return {
          shape: isCustomerMessage ? 'message' : 'action',
          appSlug: 'campaigns',
          subtitle: 'Campaigns',
        };
      }
      return { shape: 'action', appSlug: slug, subtitle: label };
    }
  }

  for (const [prefix, label, mark] of EXTERNAL_SERVICE_PREFIXES) {
    if (toolName.startsWith(`${prefix}.`) || toolName.startsWith(`${prefix}_`)) {
      return {
        shape: 'action',
        serviceMark: mark,
        subtitle: label,
      };
    }
  }

  if (nodeType === 'subflow') {
    return { shape: 'action', appSlug: 'flows', subtitle: 'Subflow' };
  }

  const fallbackLabel =
    nodeType === 'http_request'
      ? 'HTTP request'
      : nodeType === 'code'
        ? 'Code'
        : nodeType === 'agent'
          ? 'Agent'
          : nodeType === 'cli'
            ? 'CLI command'
            : nodeType === 'respond_to_webhook'
              ? 'Webhook reply'
              : nodeType === 'noop'
                ? 'No-op'
                : nodeType.replaceAll('_', ' ');

  return { shape: 'action', subtitle: fallbackLabel };
}

function StepTile({
  visual,
  nodeType,
}: {
  visual: ResolvedStepVisual;
  nodeType: string;
}) {
  if (visual.appSlug) {
    return <AppIcon slug={visual.appSlug} size="sm" />;
  }
  if (visual.serviceMark) {
    return (
      <span className="studio-step-tile studio-step-service-mark" aria-hidden="true">
        {visual.serviceMark}
      </span>
    );
  }
  const icon =
    nodeType === 'http_request' ? (
      <Globe size={14} aria-hidden="true" />
    ) : nodeType === 'code' ? (
      <Code2 size={14} aria-hidden="true" />
    ) : nodeType === 'agent' ? (
      <Bot size={14} aria-hidden="true" />
    ) : nodeType === 'cli' ? (
      <Terminal size={14} aria-hidden="true" />
    ) : (
      <Wrench size={14} aria-hidden="true" />
    );
  return (
    <span className="studio-step-tile" aria-hidden="true">
      {icon}
    </span>
  );
}

export function isCanvasKey(key: string): boolean {
  return key === 'Enter' || key === ' ' || key.startsWith('Arrow') || key === 'Backspace' || key === 'Delete';
}

export function FlowNodeCard({ id, data, selected }: NodeProps<Node<FlowNodeViewData>>) {
  const def = data.definition;
  const status = data.runStatus;
  const isDisabled = def.disabled === true || def.enabled === false;
  const nodeType = String(def.type ?? data.kind);
  const visual = classifyFlowStep(data.kind, def, data.isTerminal ?? true);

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
  const detailLine =
    typeof def.tool === 'string'
      ? def.tool
      : typeof def.eventName === 'string'
        ? def.eventName
        : '';

  const pathClass =
    data.pathState === 'on-path'
      ? ' is-on-path'
      : data.pathState === 'failed'
        ? ' is-path-failed'
        : data.pathState === 'cancelled'
          ? ' is-path-cancelled'
          : '';

  const diffKind = data.diffKind && data.diffKind !== 'unchanged' ? data.diffKind : undefined;
  const diffClass = diffKind ? ` is-diff-diverged is-diff-${diffKind}` : '';

  const showBadges =
    Boolean(data.errorCount) ||
    Boolean(data.warningCount) ||
    Boolean(status) ||
    Boolean(data.pinned) ||
    Boolean(diffKind) ||
    isDisabled;

  return (
    <div
      className={`studio-flow-node is-shape-${visual.shape}${selected ? ' is-selected' : ''}${isDisabled ? ' is-disabled' : ''}${data.kind === 'trigger' ? ' is-trigger' : ''}${pathClass}${diffClass}`}
      data-step-shape={visual.shape}
      data-run-status={status ?? undefined}
      data-path-state={data.pathState}
      data-diff-kind={diffKind}
    >
      {visual.shape === 'check' && (
        <svg
          className="studio-check-outline"
          viewBox="0 0 248 56"
          preserveAspectRatio="none"
          aria-hidden="true"
          focusable="false"
        >
          <polygon
            points="16,1 232,1 247,28 232,55 16,55 1,28"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      )}

      {data.kind !== 'trigger' && (
        <Handle type="target" position={Position.Left} className="studio-handle" />
      )}

      {visual.shape === 'start' ? (
        <div className="studio-step-pill-body">
          <Play size={13} aria-hidden="true" />
          <span className="studio-step-pill-label">{displayName}</span>
        </div>
      ) : visual.shape === 'check' ? (
        <div className="studio-step-check-body">
          <GitBranch size={14} aria-hidden="true" />
          <span className="studio-step-check-label">{displayName}</span>
        </div>
      ) : visual.shape === 'wait' ? (
        <div className="studio-step-pill-body">
          {nodeType === 'wait' || nodeType === 'hold_until' ? (
            <Clock3 size={13} aria-hidden="true" />
          ) : (
            <Filter size={13} aria-hidden="true" />
          )}
          <span className="studio-step-pill-label">{displayName}</span>
        </div>
      ) : visual.shape === 'end' ? (
        <div className="studio-step-end-body">
          <span
            className={`studio-step-end-mark${visual.isExitEnd ? ' is-exit' : ''}`}
            aria-hidden="true"
          />
          <span className="studio-step-end-label">
            {def.title || def.name ? displayName : visual.subtitle}
          </span>
        </div>
      ) : (
        <div className="studio-step-card-body">
          <StepTile visual={visual} nodeType={nodeType} />
          <div className="studio-step-card-copy">
            <div className="studio-node-title">{displayName}</div>
            <div className="studio-step-subtitle">
              <span>{visual.subtitle}</span>
              {detailLine && visual.subtitle.toLowerCase() !== detailLine.toLowerCase() && (
                <span className="studio-step-detail mono">{detailLine}</span>
              )}
            </div>
          </div>
        </div>
      )}

      {showBadges && (
        <div className="studio-node-meta">
          {isDisabled && <span className="studio-node-disabled-tag">Disabled</span>}
          {data.pinned && <span className="studio-node-pinned-tag">Pinned</span>}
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
          {diffKind && (
            <span className={`studio-node-diff-badge is-${diffKind} mono`}>
              {formatDiffKindLabel(diffKind)}
            </span>
          )}
          {typeof data.receiptId === 'string' && data.receiptId && (
            <span className="studio-node-receipt mono" title={`Action Ledger receipt ${data.receiptId}`}>
              Receipt {data.receiptId.slice(0, 12)}
            </span>
          )}
        </div>
      )}

      {data.ports.length > 0 && (
        <div className="studio-node-ports">
          {data.ports.map((port, index) => {
            const top = `${((index + 1) / (data.ports.length + 1)) * 100}%`;
            return (
              <div className="studio-node-port" key={port}>
                <BranchPortLabel nodeType={nodeType} port={port} />
                <Handle
                  type="source"
                  id={port}
                  position={Position.Right}
                  className={`studio-handle${port === 'error' ? ' is-error-port' : ''}`}
                  style={{ top }}
                />
                {data.onAddNext && data.addNextPorts?.includes(port) && (
                  <button
                    type="button"
                    className="studio-node-add nodrag nopan nokey"
                    aria-label={port === 'out' ? 'Add next step' : `Add next step from ${port}`}
                    title={port === 'out' ? 'Add next step' : `Add next step from ${port}`}
                    style={{ top }}
                    onKeyDown={event => {
                      if (isCanvasKey(event.key)) event.stopPropagation();
                    }}
                    onClick={event => {
                      event.stopPropagation();
                      data.onAddNext?.(id, port);
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
