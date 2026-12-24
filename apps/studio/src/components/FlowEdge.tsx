'use client';

import { BaseEdge, EdgeLabelRenderer, useViewportStore, type Edge, type EdgeProps } from '@xyflow/react';
import { AlertCircle, Plus } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  buildRoundedPath,
  LABEL_HEIGHT,
  PLUS_HIT_SIZE,
  type FlowDirection,
  type FlowLine,
  type FlowPoint,
} from '../lib/edge-layout';
import type { StudioEdge } from '../lib/types';
import { isCanvasKey } from './FlowNodeCard';

export const PLUS_MIN_ZOOM = 0.6;

export interface FlowEdgeData extends Record<string, unknown> {
  definition?: StudioEdge;
  line?: FlowLine;
  primary?: boolean;
  editing?: boolean;
  fromTitle?: string;
  onInsert?: (line: FlowLine) => void;
}

export type FlowEdgeType = Edge<FlowEdgeData, 'flow'>;

export function buildPlusAriaLabel(fromTitle: string, label: string): string {
  return label ? `Add a step after ${fromTitle}, ${label}` : `Add a step after ${fromTitle}`;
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

export function FlowEdge({ id, data, sourceX, sourceY, targetX, targetY, className }: EdgeProps<FlowEdgeType> & { className?: string }) {
  const zoomVisible = useViewportStore(state => state.transform[2] >= PLUS_MIN_ZOOM);
  const line = data?.line;
  const points = line?.points.length ? line.points : fallbackOrthogonalPoints({ x: sourceX, y: sourceY }, { x: targetX, y: targetY }, 'right');
  const path = buildRoundedPath(points);
  const primary = data?.primary !== false;
  const showPlus = Boolean(primary && line?.plusAt && data?.editing && zoomVisible && data?.onInsert);
  const showLabel = Boolean(primary && line?.label && line.labelAt && !line.labelShared);
  return (
    <>
      <BaseEdge id={id} path={path} className={`studio-flow-line${className ? ` ${className}` : ''}`} interactionWidth={16} />
      {line && (showLabel || showPlus) && (
        <EdgeLabelRenderer>
          {showLabel && <EdgeLabelPill line={line} />}
          {showPlus && <EdgePlusButton line={line} fromTitle={data?.fromTitle ?? ''} onClick={() => data?.onInsert?.(line)} />}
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
  const suppressClick = useRef(false);
  const visible = lines.filter(line => line.open && (editing || line.label));
  if (!visible.length) return null;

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
    const up = (upEvent: globalThis.PointerEvent) => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      const start = dragStart.current;
      dragStart.current = null;
      setDrag(null);
      if (!start?.moved) return;
      suppressClick.current = true;
      const hit = document.elementFromPoint(upEvent.clientX, upEvent.clientY)?.closest('.react-flow__node');
      const targetId = hit?.getAttribute('data-id');
      if (targetId) onConnect(start.line, targetId);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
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
                  if (suppressClick.current) {
                    suppressClick.current = false;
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
