'use client';

import { BaseEdge, EdgeLabelRenderer, useViewportStore, type Edge, type EdgeProps } from '@xyflow/react';
import { AlertCircle, Plus, Trash2 } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  AROUND_CLEARANCE,
  buildRoundedPath,
  DIRECTION_METRICS,
  joinExitLabels,
  LABEL_HEIGHT,
  PLUS_HIT_SIZE,
  STEP_HALF,
  type FlowDirection,
  type FlowLine,
  type FlowPoint,
} from '../lib/edge-layout';
import type { StudioEdge, StudioFlow } from '../lib/types';
import { describeFlowStep, isCanvasKey } from './FlowNodeCard';

export const PLUS_MIN_ZOOM = 0.6;
export const SUPPRESS_CLICK_MS = 50;

export interface FlowEdgeData extends Record<string, unknown> {
  definition?: StudioEdge;
  line?: FlowLine;
  primary?: boolean;
  editing?: boolean;
  fromTitle?: string;
  direction?: FlowDirection;
  onInsert?: (line: FlowLine) => void;
  onRemove?: (edgeId: string) => void;
}

export type FlowEdgeType = Edge<FlowEdgeData, 'flow'>;

export function buildPlusAriaLabel(fromTitle: string, label: string): string {
  return label ? `Add a step after ${fromTitle}, ${label}` : `Add a step after ${fromTitle}`;
}

export function buildInsertAfterLabel(flow: StudioFlow, source: { nodeId: string; port: string; ports?: readonly string[] }): string {
  const isTrigger = source.nodeId === flow.trigger.id;
  const node = isTrigger ? flow.trigger : flow.nodes.find(entry => entry.id === source.nodeId);
  if (!node) return `After ${source.nodeId}`;
  const title = describeFlowStep(isTrigger ? 'trigger' : 'node', node, !flow.edges.some(edge => edge.from === node.id)).title;
  const label = joinExitLabels(node, source.ports?.length ? source.ports : [source.port]);
  return label ? `After ${title}, ${label}` : `After ${title}`;
}

export function fallbackOrthogonalPoints(source: FlowPoint, target: FlowPoint, direction: FlowDirection): FlowPoint[] {
  if (direction === 'down') {
    if (source.x === target.x) return [source, target];
    const mid = source.y + (target.y - source.y) / 2;
    return [source, { x: source.x, y: mid }, { x: target.x, y: mid }, target];
  }
  if (source.y === target.y) return [source, target];
  const mid = source.x + (target.x - source.x) / 2;
  return [source, { x: mid, y: source.y }, { x: mid, y: target.y }, target];
}

export function selfLoopPoints(source: FlowPoint, target: FlowPoint, direction: FlowDirection): FlowPoint[] {
  const { split } = DIRECTION_METRICS[direction];
  if (direction === 'down') {
    const side = Math.min(source.x, target.x) - STEP_HALF - AROUND_CLEARANCE;
    return [source, { x: source.x, y: source.y + split }, { x: side, y: source.y + split }, { x: side, y: target.y - split }, { x: target.x, y: target.y - split }, target];
  }
  const side = Math.min(source.y, target.y) - STEP_HALF - AROUND_CLEARANCE;
  return [source, { x: source.x + split, y: source.y }, { x: source.x + split, y: side }, { x: target.x - split, y: side }, { x: target.x - split, y: target.y }, target];
}

function placeAt(point: FlowPoint): { transform: string } {
  return { transform: `translate(-50%, -50%) translate(${point.x}px, ${point.y}px)` };
}

export function hintTransform(direction: FlowDirection, plus: FlowPoint): string {
  return direction === 'right'
    ? `translate(${plus.x + PLUS_HIT_SIZE / 2 + 4}px, ${plus.y}px) translateY(-50%)`
    : `translate(${plus.x}px, ${plus.y + PLUS_HIT_SIZE / 2 + 4}px) translateX(-50%)`;
}

export function endMarkTransform(direction: FlowDirection, end: FlowPoint): string {
  return direction === 'right' ? `translate(${end.x + 4}px, ${end.y}px) translateY(-50%)` : `translate(${end.x - 4}px, ${end.y + 4}px)`;
}

function stopCanvasKeys(event: KeyboardEvent<HTMLButtonElement>) {
  if (isCanvasKey(event.key)) event.stopPropagation();
}

export function EdgeLabelPill({ line }: { line: FlowLine }) {
  if (!line.label || !line.labelAt || line.labelShared) return null;
  return (
    <div
      className={`studio-edge-label nodrag nopan${line.danger ? ' is-danger' : ''}`}
      style={{ ...placeAt(line.labelAt), height: LABEL_HEIGHT }}
      title={line.ports.join(', ')}
      data-ports={line.ports.join(' ')}
    >
      {line.danger && <AlertCircle size={12} aria-hidden="true" />}
      <span>{line.label}</span>
    </div>
  );
}

export function EdgePlusButton({
  line,
  fromTitle,
  onClick,
  onPointerDown,
}: {
  line: FlowLine;
  fromTitle: string;
  onClick?: () => void;
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
  if (!line.plusAt) return null;
  const label = buildPlusAriaLabel(fromTitle, line.label);
  return (
    <button
      type="button"
      className="studio-edge-plus nodrag nopan nokey"
      style={{ ...placeAt(line.plusAt), width: PLUS_HIT_SIZE, height: PLUS_HIT_SIZE }}
      aria-label={label}
      title={label}
      data-focus-key={`plus:${line.id}`}
      onKeyDown={stopCanvasKeys}
      onPointerDown={onPointerDown}
      onClick={event => {
        event.stopPropagation();
        onClick?.();
      }}
    >
      <span className="studio-edge-plus-disc" aria-hidden="true">
        <Plus size={14} />
      </span>
    </button>
  );
}

export const REMOVE_LINE_LABEL = 'Remove line';

function pieceAt(points: readonly FlowPoint[], spot: FlowPoint): { horizontal: boolean } {
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1]!;
    const q = points[i]!;
    const within = spot.x >= Math.min(p.x, q.x) - 1 && spot.x <= Math.max(p.x, q.x) + 1 && spot.y >= Math.min(p.y, q.y) - 1 && spot.y <= Math.max(p.y, q.y) + 1;
    if (within && p.x !== q.x) return { horizontal: true };
    if (within && p.y !== q.y) return { horizontal: false };
  }
  return { horizontal: true };
}

function longestMidpoint(points: readonly FlowPoint[]): FlowPoint {
  let best = points[0] ?? { x: 0, y: 0 };
  let bestLength = -1;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1]!;
    const q = points[i]!;
    const length = Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
    if (length > bestLength) {
      bestLength = length;
      best = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
    }
  }
  return best;
}

export function removeButtonSpot(points: readonly FlowPoint[], plusAt: FlowPoint | undefined): FlowPoint {
  if (!plusAt) return longestMidpoint(points);
  return pieceAt(points, plusAt).horizontal ? { x: plusAt.x, y: plusAt.y - PLUS_HIT_SIZE } : { x: plusAt.x + PLUS_HIT_SIZE, y: plusAt.y };
}

export function EdgeRemoveButton({ at, onRemove }: { at: FlowPoint; onRemove: () => void }) {
  return (
    <button
      type="button"
      className="studio-edge-remove nodrag nopan nokey"
      style={{ ...placeAt(at), width: PLUS_HIT_SIZE, height: PLUS_HIT_SIZE }}
      aria-label={REMOVE_LINE_LABEL}
      title={REMOVE_LINE_LABEL}
      onKeyDown={stopCanvasKeys}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        onRemove();
      }}
    >
      <span className="studio-edge-remove-disc" aria-hidden="true">
        <Trash2 size={13} />
      </span>
    </button>
  );
}

export function resolveEdgePoints(input: {
  line: FlowLine | undefined;
  source: string;
  target: string;
  sourcePoint: FlowPoint;
  targetPoint: FlowPoint;
  direction: FlowDirection;
}): readonly FlowPoint[] {
  if (input.line?.points.length) return input.line.points;
  if (input.source === input.target) return selfLoopPoints(input.sourcePoint, input.targetPoint, input.direction);
  return fallbackOrthogonalPoints(input.sourcePoint, input.targetPoint, input.direction);
}

export function FlowEdge({ id, data, selected, source, target, sourceX, sourceY, targetX, targetY, className }: EdgeProps<FlowEdgeType> & { className?: string }) {
  const zoomVisible = useViewportStore(state => state.transform[2] >= PLUS_MIN_ZOOM);
  const line = data?.line;
  const points = resolveEdgePoints({
    line,
    source,
    target,
    sourcePoint: { x: sourceX, y: sourceY },
    targetPoint: { x: targetX, y: targetY },
    direction: data?.direction ?? 'right',
  });
  const path = buildRoundedPath(points);
  const primary = data?.primary !== false;
  const showPlus = Boolean(primary && line?.plusAt && data?.editing && zoomVisible && data?.onInsert);
  const showLabel = Boolean(primary && line?.label && line.labelAt && !line.labelShared);
  const onRemove = data?.onRemove;
  const showRemove = Boolean(primary && selected && data?.editing && onRemove);
  return (
    <>
      <BaseEdge id={id} path={path} className={`studio-flow-line${className ? ` ${className}` : ''}`} interactionWidth={16} />
      {(showLabel || showPlus || showRemove) && (
        <EdgeLabelRenderer>
          {line && showLabel && <EdgeLabelPill line={line} />}
          {line && showPlus && <EdgePlusButton line={line} fromTitle={data?.fromTitle ?? ''} onClick={() => data?.onInsert?.(line)} />}
          {showRemove && onRemove && <EdgeRemoveButton at={removeButtonSpot(points, showPlus ? line?.plusAt : undefined)} onRemove={() => onRemove(id)} />}
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export interface OpenExitsProps {
  lines: readonly FlowLine[];
  editing: boolean;
  direction: FlowDirection;
  titles: ReadonlyMap<string, string>;
  emptyFlow: boolean;
  onInsert?: (line: FlowLine) => void;
  onConnect?: (line: FlowLine, targetId: string) => void;
  toFlowPoint?: (screen: { x: number; y: number }) => FlowPoint;
}

export function OpenExits({ lines, editing, direction, titles, emptyFlow, onInsert, onConnect, toFlowPoint }: OpenExitsProps) {
  const zoomVisible = useViewportStore(state => state.transform[2] >= PLUS_MIN_ZOOM);
  return <OpenExitsView lines={lines} editing={editing} direction={direction} titles={titles} emptyFlow={emptyFlow} zoomVisible={zoomVisible} {...(onInsert ? { onInsert } : {})} {...(onConnect ? { onConnect } : {})} {...(toFlowPoint ? { toFlowPoint } : {})} />;
}

export function OpenExitsView({
  lines,
  editing,
  direction,
  titles,
  emptyFlow,
  zoomVisible,
  onInsert,
  onConnect,
  toFlowPoint,
}: OpenExitsProps & { zoomVisible: boolean }) {
  const [drag, setDrag] = useState<{ line: FlowLine; to: FlowPoint } | null>(null);
  const dragStart = useRef<{ x: number; y: number; moved: boolean; line: FlowLine } | null>(null);
  const suppressedLine = useRef<string | null>(null);
  const visible = lines.filter(line => line.open);
  if (!visible.length) return null;

  function suppressNextClick(lineId: string) {
    suppressedLine.current = lineId;
    window.setTimeout(() => {
      if (suppressedLine.current === lineId) suppressedLine.current = null;
    }, SUPPRESS_CLICK_MS);
  }

  function handlePointerDown(line: FlowLine, event: PointerEvent<HTMLButtonElement>) {
    if (!onConnect || !toFlowPoint || event.button !== 0) return;
    dragStart.current = { x: event.clientX, y: event.clientY, moved: false, line };
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    const move = (moveEvent: globalThis.PointerEvent) => {
      const start = dragStart.current;
      if (!start) return;
      if (!start.moved && Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 4) return;
      start.moved = true;
      setDrag({ line: start.line, to: toFlowPoint({ x: moveEvent.clientX, y: moveEvent.clientY }) });
    };
    const finish = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', cancel);
      const start = dragStart.current;
      dragStart.current = null;
      setDrag(null);
      return start;
    };
    const up = (upEvent: globalThis.PointerEvent) => {
      const start = finish();
      if (!start?.moved) return;
      suppressNextClick(start.line.id);
      const hit = document.elementFromPoint(upEvent.clientX, upEvent.clientY)?.closest('.react-flow__node');
      const targetId = hit?.getAttribute('data-id');
      if (targetId) onConnect(start.line, targetId);
    };
    const cancel = () => {
      finish();
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', cancel);
  }

  return (
    <div className="studio-open-exits" data-direction={direction}>
      <svg className="studio-open-exit-lines" aria-hidden="true" focusable="false">
        {visible.map(line => (
          <path key={line.id} className="studio-flow-line-path" d={buildRoundedPath(line.points)} />
        ))}
        {drag?.line.endAt && <path className="studio-flow-line-path is-dragging" d={buildRoundedPath([drag.line.endAt, drag.to])} />}
      </svg>
      {visible.map(line => {
        const fromTitle = titles.get(line.from) ?? line.from;
        return (
          <div key={line.id} className="studio-open-exit" data-line={line.id}>
            <EdgeLabelPill line={line} />
            {editing && zoomVisible && onInsert && (
              <EdgePlusButton
                line={line}
                fromTitle={fromTitle}
                onClick={() => {
                  if (suppressedLine.current === line.id) {
                    suppressedLine.current = null;
                    return;
                  }
                  onInsert(line);
                }}
                onPointerDown={event => handlePointerDown(line, event)}
              />
            )}
            {editing && emptyFlow && line.plusAt && (
              <div className={`studio-open-exit-hint is-${direction}`} style={{ transform: hintTransform(direction, line.plusAt) }}>
                Add the first step
              </div>
            )}
            {!editing && line.endAt && (
              <div className={`studio-open-exit-end is-${direction}`} style={{ transform: endMarkTransform(direction, line.endAt) }}>
                <span className="studio-open-exit-end-mark" aria-hidden="true" />
                <span>Ends here</span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
