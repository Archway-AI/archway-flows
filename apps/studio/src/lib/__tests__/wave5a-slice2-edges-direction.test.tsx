import { readFileSync } from 'node:fs';
import { flowDefinitionSchema } from '@archwayai/flows-config';
import { listFlowTemplates } from '@archwayai/flows-extensions';
import { ReactFlowProvider, type Node, type NodeProps } from '@xyflow/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyCanvasDelete,
  CANVAS_SNAP_GRID,
  createInspectorFieldEscape,
  createLineActions,
  edgesOnSameLine,
  isCanvasDeleteTarget,
  resolveDeleteKeyCode,
  resolveFitPadding,
  resolveFitViewport,
  TOAST_CLEARANCE,
  TOAST_HEIGHT,
  TOAST_TOP_OFFSET,
  describeDirectionSwitch,
  DIRECTION_CHOICES,
  mapEdgesToLines,
  nextFocusEntry,
  openExitConnection,
  shouldCloseFromInspectorField,
} from '../../components/FlowCanvas';
import {
  buildInsertAfterLabel,
  buildPlusAriaLabel,
  EdgeLabelPill,
  EdgePlusButton,
  EdgeRemoveButton,
  REMOVE_LINE_LABEL,
  removeButtonSpot,
  fallbackOrthogonalPoints,
  OpenExitsView,
  PLUS_MIN_ZOOM,
  resolveEdgePoints,
  selfLoopPoints,
} from '../../components/FlowEdge';
import { NodePalette, resolvePickerHeading } from '../../components/NodePalette';
import {
  buildCanvasFocusOrder,
  flowRevisionKey,
  focusKeySelector,
  isDirectionToastCurrent,
  plusFocusKey,
  returnFocusToKey,
  shouldReturnPickerFocus,
  resolveCanvasEntry,
  resolveCanvasTab,
  resolveLeaveTarget,
  shouldRedirectCanvasEntry,
  type TabIntent,
} from '../canvas-focus';
import { describeFlowStep, FlowNodeCard } from '../../components/FlowNodeCard';
import {
  buildRoundedPath,
  computeFitBounds,
  computeFlowGeometry,
  CORNER_RADIUS,
  DIRECTION_METRICS,
  describeExitPort,
  indexFlow,
  joinExitLabels,
  LABEL_HEIGHT,
  layoutFlow,
  LINE_WIDTH,
  listStepExits,
  measureLabelWidth,
  normalizeFlowDirection,
  openEndRect,
  openEndWordsRect,
  openExitLane,
  PLUS_HIT_SIZE,
  PLUS_SIZE,
  readPreferredFlowDirection,
  rectsOverlap,
  resolveFlowDirection,
  segmentHitsRect,
  SNAP_GRID,
  STEP_SIZE,
  stepGapAfter,
  stepIconRect,
  stepObstacles,
  stepWordsRect,
  type FlowDirection,
  type FlowGeometry,
  type FlowLine,
  type FlowPoint,
  type FlowRect,
  type FocusEntry,
} from '../edge-layout';
import { exportStudioConfig, planStudioConfig } from '../gitops';
import {
  applyAutoLayoutToFlow,
  computeAutoLayout,
  flowToReactFlow,
  insertNodeIntoFlow,
  isValidPortConnection,
  reactFlowToFlow,
  stampNewFlowDirection,
  switchFlowDirection,
  type StudioGraphEdge,
  type StudioGraphNode,
} from '../graph';
import { createStandaloneDataSource } from '../standalone-catalog';
import { createHistory, pushHistory, undoHistory } from '../history';
import { resolvePickerItems } from '../palette';
import type { PaletteItem, StudioFlow, StudioNode } from '../types';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../../studio.css');
const canvasSource = read('../../components/FlowCanvas.tsx');
const edgeSource = read('../../components/FlowEdge.tsx');
const edgeLayoutSource = read('../edge-layout.ts');
const cardSource = read('../../components/FlowNodeCard.tsx');
const workspaceSource = read('../../components/FlowsStudioWorkspace.tsx');
const apiClientSource = read('../api-client.ts');
const designDoc = read('../../../../../DESIGN.md');

const DIRECTIONS: readonly FlowDirection[] = ['right', 'down'];

function cssRule(selector: string): string {
  const found = css.indexOf(`\n${selector} {`);
  expect(found, selector).toBeGreaterThanOrEqual(0);
  const start = found + 1;
  return css.slice(start, css.indexOf('}', start));
}

function flowOf(nodes: StudioNode[], edges: [string, string, string][], extra: Partial<StudioFlow> = {}): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'sample-flow',
    title: 'Sample flow',
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges: edges.map(([from, port, to]) => ({ from, port, to })),
    ...extra,
  };
}

const fiveWaySwitch = flowOf(
  [
    { id: 'route_tier', type: 'switch', cases: ['Gold', 'Silver', 'Bronze', 'New'] },
    { id: 'confirm_gold', type: 'approval' },
    { id: 'gift_gold', type: 'connect_tool', tool: 'commerce.tag_customer' },
    { id: 'gift_silver', type: 'connect_tool', tool: 'commerce.tag_customer' },
    { id: 'gift_bronze', type: 'connect_tool', tool: 'commerce.tag_customer' },
    { id: 'welcome_new', type: 'connect_tool', tool: 'commerce.tag_customer' },
    { id: 'tag_other', type: 'connect_tool', tool: 'commerce.tag_customer' },
    { id: 'log_result', type: 'connect_tool', tool: 'slack.post_message' },
  ],
  [
    ['start', 'out', 'route_tier'],
    ['route_tier', 'Gold', 'confirm_gold'],
    ['confirm_gold', 'approved', 'gift_gold'],
    ['confirm_gold', 'rejected', 'log_result'],
    ['route_tier', 'Silver', 'gift_silver'],
    ['route_tier', 'Bronze', 'gift_bronze'],
    ['route_tier', 'New', 'welcome_new'],
    ['route_tier', 'default', 'tag_other'],
    ['gift_gold', 'out', 'log_result'],
    ['gift_silver', 'out', 'log_result'],
    ['gift_bronze', 'out', 'log_result'],
    ['welcome_new', 'out', 'log_result'],
    ['tag_other', 'out', 'log_result'],
  ],
  { slug: 'five-way-switch', title: 'Five way switch' },
);

const approvalFlow = flowOf(
  [
    { id: 'check_total', type: 'branch', condition: { op: 'gt', path: 'trigger.total', value: 500 } },
    { id: 'ask_owner', type: 'approval' },
    { id: 'release_order', type: 'connect_tool', tool: 'commerce.release_order' },
    { id: 'notify_team', type: 'connect_tool', tool: 'slack.post_message' },
  ],
  [
    ['start', 'out', 'check_total'],
    ['check_total', 'true', 'ask_owner'],
    ['ask_owner', 'approved', 'release_order'],
    ['ask_owner', 'rejected', 'notify_team'],
    ['ask_owner', 'expired', 'notify_team'],
  ],
);

const templates = listFlowTemplates().map(template => ({
  slug: template.slug,
  flow: structuredClone(template.definition) as unknown as StudioFlow,
}));
const fixtures = [...templates, { slug: fiveWaySwitch.slug, flow: fiveWaySwitch }];

function geometryFor(flow: StudioFlow, direction: FlowDirection): { positions: Record<string, FlowPoint>; geometry: FlowGeometry } {
  const positions = layoutFlow(flow, direction);
  return { positions, geometry: computeFlowGeometry(flow, positions, direction) };
}

function labelBox(line: FlowLine): FlowRect {
  return { x: line.labelAt!.x - line.labelWidth / 2, y: line.labelAt!.y - LABEL_HEIGHT / 2, width: line.labelWidth, height: LABEL_HEIGHT };
}

function segmentsTouch(a: FlowPoint, b: FlowPoint, c: FlowPoint, d: FlowPoint): boolean {
  const left = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) };
  const right = { x: Math.min(c.x, d.x), y: Math.min(c.y, d.y), right: Math.max(c.x, d.x), bottom: Math.max(c.y, d.y) };
  return left.x <= right.right && right.x <= left.right && left.y <= right.bottom && right.y <= left.bottom;
}

function linesTouch(a: FlowLine, b: FlowLine): boolean {
  for (let i = 1; i < a.points.length; i++) for (let j = 1; j < b.points.length; j++) if (segmentsTouch(a.points[i - 1]!, a.points[i]!, b.points[j - 1]!, b.points[j]!)) return true;
  return false;
}

function collisionReportAt(flow: StudioFlow, positions: Record<string, FlowPoint>, direction: FlowDirection): string[] {
  const geometry = computeFlowGeometry(flow, positions, direction);
  const ids = Object.keys(positions);
  const problems: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = stepObstacles(positions[ids[i]!]!, direction);
      const b = stepObstacles(positions[ids[j]!]!, direction);
      if (a.some(left => b.some(right => rectsOverlap(left, right)))) problems.push(`step ${ids[i]} over ${ids[j]}`);
    }
  }
  const labeled = geometry.lines.filter(line => line.label && line.labelAt && !line.labelShared);
  for (const line of geometry.lines) {
    for (let k = 1; k < line.points.length; k++) {
      for (const id of ids) {
        for (const rect of stepObstacles(positions[id]!, direction)) {
          if (segmentHitsRect(line.points[k - 1]!, line.points[k]!, rect)) problems.push(`line ${line.id} through ${id}`);
        }
      }
    }
    if (labeled.includes(line)) {
      const box = labelBox(line);
      for (const id of ids) for (const rect of stepObstacles(positions[id]!, direction)) if (rectsOverlap(box, rect)) problems.push(`label ${line.id} over ${id}`);
      for (const other of geometry.lines) {
        if (other === line) continue;
        const twin = other.label === line.label && other.to !== undefined && other.to === line.to;
        if (!twin) for (let k = 1; k < other.points.length; k++) if (segmentHitsRect(other.points[k - 1]!, other.points[k]!, box)) problems.push(`label ${line.id} crossed by line ${other.id}`);
        if (labeled.includes(other) && rectsOverlap(box, labelBox(other))) problems.push(`label ${line.id} over label ${other.id}`);
      }
    }
    if (line.open) {
      for (const other of geometry.lines) if (other !== line && other.from !== line.from && linesTouch(line, other)) problems.push(`open exit ${line.id} crosses ${other.id}`);
    }
  }
  return [...new Set(problems)];
}

function collisionReport(flow: StudioFlow, direction: FlowDirection): string[] {
  return collisionReportAt(flow, layoutFlow(flow, direction), direction);
}

type CardData = Record<string, unknown> & { definition: Record<string, unknown>; kind: string; ports: string[] };

function renderStep(definition: Record<string, unknown>, extra: Partial<CardData> = {}): string {
  const data: CardData = { definition, kind: extra.kind ?? 'node', ports: extra.ports ?? ['out'], isTerminal: true, ...extra };
  const props = { id: String(definition.id), data, selected: false } as unknown as NodeProps<Node<CardData>>;
  return renderToStaticMarkup(
    <ReactFlowProvider>
      <FlowNodeCard {...props} />
    </ReactFlowProvider>,
  );
}

describe('Wave 5A slice 2 layout metrics', () => {
  it('uses the Section 4 lane, gap and turn distances in both directions', () => {
    expect(DIRECTION_METRICS.right).toEqual({ lane: 184, plainGap: 98, split: 48 });
    expect(DIRECTION_METRICS.down).toEqual({ lane: 304, plainGap: 48, split: 24 });
    for (const metrics of Object.values(DIRECTION_METRICS)) expect(metrics.lane % 8).toBe(0);
    expect(designDoc).toContain('| From one lane to the next | 184 px | 304 px |');
    expect(STEP_SIZE).toBe(72);
  });

  it('sizes the gap after a labeled step from its longest label left to right and from the pill height top to bottom', () => {
    const index = indexFlow(approvalFlow);
    const approval = index.byId.get('ask_owner')!;
    const longest = Math.max(measureLabelWidth('Approved'), measureLabelWidth('Declined or no answer'));
    expect(stepGapAfter(approval, index, 'right')).toBe(48 + 10 + longest + 10 + 24 + 10);
    expect(stepGapAfter(approval, index, 'down')).toBe(24 + 10 + 22 + 10 + 24 + 10);
    expect(stepGapAfter(index.byId.get('start')!, index, 'right')).toBe(98);
    expect(stepGapAfter(index.byId.get('start')!, index, 'down')).toBe(48);
  });

  it('keeps the main path in lane 0 and sends side exits further across', () => {
    for (const direction of DIRECTIONS) {
      const positions = layoutFlow(approvalFlow, direction);
      const cross = (id: string) => (direction === 'right' ? positions[id]!.y : positions[id]!.x);
      const along = (id: string) => (direction === 'right' ? positions[id]!.x : positions[id]!.y);
      for (const id of ['start', 'check_total', 'ask_owner', 'release_order']) expect(cross(id), `${direction} ${id}`).toBe(0);
      expect(cross('notify_team')).toBe(DIRECTION_METRICS[direction].lane);
      expect(along('check_total')).toBe(STEP_SIZE + DIRECTION_METRICS[direction].plainGap);
    }
  });

  it('treats a missing or unknown ui.direction as top to bottom for every saved flow', () => {
    expect(normalizeFlowDirection(undefined)).toBe('down');
    expect(normalizeFlowDirection('sideways')).toBe('down');
    expect(normalizeFlowDirection('down')).toBe('down');
    expect(resolveFlowDirection(flowOf([], [], { ui: { direction: 'right' } }))).toBe('right');
    expect(resolveFlowDirection(flowOf([], []))).toBe('down');
    expect(resolveFlowDirection(flowOf([], [], { ui: { direction: 'sideways' } }))).toBe('down');
    expect(resolveFlowDirection(flowOf([], [], { ui: { positions: { start: { x: 0, y: 0 } } } }))).toBe('down');
    expect(resolveFlowDirection(flowOf([], [], { ui: { direction: 'down', positions: { start: { x: 0, y: 0 } } } }))).toBe('down');
    expect(readPreferredFlowDirection()).toBe('down');
  });

  describe('with a remembered top to bottom preference', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const stubPreference = (value: string) => {
      vi.stubGlobal('window', { localStorage: { getItem: () => value, setItem: () => undefined } });
    };

    it('defaults to top to bottom on a brand-new flow only', () => {
      stubPreference('down');
      const fresh = flowOf([{ id: 'tag', type: 'transform' }], [['start', 'out', 'tag']]);
      expect(readPreferredFlowDirection()).toBe('down');
      expect(resolveFlowDirection(fresh)).toBe('down');
      expect(stampNewFlowDirection(fresh).ui?.direction).toBe('down');
      expect(stampNewFlowDirection(fresh, 'right').ui?.direction).toBe('right');
      const saved = flowOf([], [], { ui: { positions: { start: { x: 0, y: 0 } } } });
      expect(stampNewFlowDirection(saved)).toBe(saved);
      const chosen = flowOf([], [], { ui: { direction: 'right' } });
      expect(stampNewFlowDirection(chosen)).toBe(chosen);
    });

    it('never changes how a saved flow without ui.direction renders, inserts or tidies', () => {
      stubPreference('down');
      const saved = flowOf(
        [{ id: 'step_a', type: 'transform' }, { id: 'step_b', type: 'transform' }],
        [['start', 'out', 'step_a'], ['step_a', 'out', 'step_b']],
      );
      expect(resolveFlowDirection(saved)).toBe('down');
      expect(flowToReactFlow(saved).nodes.map(node => node.position)).toEqual(Object.values(layoutFlow(saved, 'down')));
      const tidied = applyAutoLayoutToFlow(saved);
      expect(tidied.ui?.positions).toEqual(layoutFlow(saved, 'down'));
      expect(tidied.ui?.direction).toBe('down');
      const inserted = insertNodeIntoFlow(saved, { id: 'step_c', type: 'transform' }, { source: { nodeId: 'step_b', port: 'out' } });
      expect(inserted.flow.ui?.direction).toBe('down');
      expect(inserted.flow.ui?.positions?.step_c).toEqual(layoutFlow(inserted.flow, 'down').step_c);
      for (const { slug, flow } of templates) expect(resolveFlowDirection(flow), slug).toBe('down');
    });

    it('stamps ui.direction when a data source creates a new flow, and not when it saves one', async () => {
      stubPreference('down');
      const source = createStandaloneDataSource();
      const draft = { ...flowOf([{ id: 'done', type: 'noop', title: 'Done' }], [['start', 'out', 'done']]), slug: 'brand-new-flow', tenant: { connectProfileSlug: 'default' } };
      stubPreference('right');
      const copy = await source.createFlowFromTemplate!(templates[0]!.slug, 'template-copy', 'Template copy');
      expect(copy.ui?.direction).toBe('down');
      const created = await source.createNewFlow!(draft);
      expect(created.ui?.direction).toBe('down');
      expect((await source.getFlow('brand-new-flow')).ui?.direction).toBe('down');
      const resaved = await source.saveDraft({ ...draft, slug: 'resaved-flow' });
      expect(resaved.ui?.direction).toBeUndefined();
      expect(apiClientSource).toContain('const flow = stampNewFlowDirection(draft);');
    });
  });
});

describe('Wave 5A slice 2 exits', () => {
  it('orders and names every exit as in the Section 4 table, error always last', () => {
    const cases: [StudioNode, string[], string[]][] = [
      [{ id: 'b', type: 'branch', onError: { strategy: 'route' } }, ['true', 'false', 'error'], ['Yes', 'No', 'If it fails']],
      [{ id: 'a', type: 'approval' }, ['approved', 'rejected', 'expired'], ['Approved', 'Declined', 'No answer']],
      [{ id: 'h', type: 'hold_until' }, ['matched', 'timeout'], ['It happened', 'Time ran out']],
      [{ id: 's', type: 'switch', cases: [{ port: 'Big spender' }, { port: 'gold_tier' }] }, ['Big spender', 'gold_tier', 'default'], ['Big spender', 'gold_tier', 'Anything else']],
      [{ id: 'p', type: 'parallel', branches: ['left', 'right'] }, ['left', 'right'], ['left', 'right']],
      [{ id: 'f', type: 'for_each' }, ['done', 'item'], ['When all are done', 'Each item']],
      [{ id: 'c', type: 'connect_tool', onError: { strategy: 'route' } }, ['out', 'error'], ['', 'If it fails']],
    ];
    for (const [node, ports, labels] of cases) {
      expect(listStepExits(node), node.type).toEqual(ports);
      expect(ports.map(port => describeExitPort(node, port)), node.type).toEqual(labels);
    }
  });

  it('shows the for_each exit the flow uses, or each of them when it uses both or the older out', () => {
    const loop: StudioNode = { id: 'f', type: 'for_each' };
    expect(listStepExits(loop, ['after_loop'])).toEqual(['after_loop', 'item']);
    expect(listStepExits(loop, ['done', 'after_loop'])).toEqual(['done', 'after_loop', 'item']);
    expect(listStepExits(loop, ['out'])).toEqual(['out', 'item']);
  });

  it('merges two exits into the same step into one line with one combined label', () => {
    for (const direction of DIRECTIONS) {
      const { geometry } = geometryFor(approvalFlow, direction);
      const merged = geometry.lines.filter(line => line.from === 'ask_owner' && line.to === 'notify_team');
      expect(merged).toHaveLength(1);
      expect(merged[0]!.label).toBe('Declined or no answer');
      expect(merged[0]!.ports).toEqual(['rejected', 'expired']);
      const edges = approvalFlow.edges.map((edge, index) => ({ id: `edge:${index}`, source: edge.from, target: edge.to }));
      const mapped = mapEdgesToLines(edges, geometry);
      expect(mapped.get('edge:3')).toEqual({ line: merged[0], primary: true });
      expect(mapped.get('edge:4')).toEqual({ line: merged[0], primary: false });
    }
    expect(joinExitLabels({ id: 's', type: 'switch' }, ['Gold', 'default'])).toBe('Gold or anything else');
  });

  it('finds eight shipped templates with a merged multi-exit line', () => {
    const withMerged = templates.filter(({ flow }) => geometryFor(flow, 'right').geometry.lines.some(line => line.ports.length > 1));
    expect(withMerged).toHaveLength(8);
    for (const { flow } of withMerged) {
      const labels = geometryFor(flow, 'right').geometry.lines.filter(line => line.ports.length > 1).map(line => line.label);
      expect(labels).toContain('Declined or no answer');
    }
  });
});

describe('Wave 5A slice 2 collisions in every shipped template', () => {
  it('ships 18 templates', () => {
    expect(templates).toHaveLength(18);
  });

  for (const direction of DIRECTIONS) {
    it.each(fixtures.map(fixture => [fixture.slug, fixture.flow] as const))(`has no step, line or label collision in %s (${direction})`, (_slug, flow) => {
      expect(collisionReport(flow, direction)).toEqual([]);
    });
  }

  it.each(templates.map(fixture => [fixture.slug, fixture.flow] as const))('has no step, line or label collision at the saved positions of %s (right)', (_slug, flow) => {
    expect(collisionReportAt(flow, computeAutoLayout(flow, { direction: 'right' }), 'right')).toEqual([]);
  });

  it('keeps the escalation label clear of the line that joins it in estate-negative-review-escalation', () => {
    const flow = templates.find(fixture => fixture.slug === 'estate-negative-review-escalation')!.flow;
    for (const direction of DIRECTIONS) {
      const { geometry } = geometryFor(flow, direction);
      const yes = geometry.lines.find(line => line.id === 'ticket_was_opened>log_account_risk')!;
      const joining = geometry.lines.find(line => line.id === 'route_escalation>log_account_risk')!;
      expect(yes.labelAt, direction).toBeDefined();
      expect(yes.labelBlocked, direction).toBeUndefined();
      const box = labelBox(yes);
      for (let k = 1; k < joining.points.length; k++) expect(segmentHitsRect(joining.points[k - 1]!, joining.points[k]!, box), `${direction} segment ${k}`).toBe(false);
      const open = geometry.lines.find(line => line.id === 'still_needs_recovery>open:false')!;
      for (const other of geometry.lines.filter(line => line.from !== open.from)) expect(linesTouch(open, other), `${direction} ${other.id}`).toBe(false);
    }
  });

  it('leaves every exit from the middle of the far edge and enters at the middle of the near edge with right angles', () => {
    for (const direction of DIRECTIONS) {
      for (const { flow } of fixtures) {
        const { positions, geometry } = geometryFor(flow, direction);
        for (const line of geometry.lines) {
          const from = positions[line.from]!;
          const exit = direction === 'right' ? { x: from.x + STEP_SIZE, y: from.y + STEP_SIZE / 2 } : { x: from.x + STEP_SIZE / 2, y: from.y + STEP_SIZE };
          expect(line.points[0], line.id).toEqual(exit);
          if (line.to) {
            const to = positions[line.to]!;
            const entry = direction === 'right' ? { x: to.x, y: to.y + STEP_SIZE / 2 } : { x: to.x + STEP_SIZE / 2, y: to.y };
            expect(line.points[line.points.length - 1], line.id).toEqual(entry);
          }
          for (let k = 1; k < line.points.length; k++) {
            const a = line.points[k - 1]!;
            const b = line.points[k]!;
            expect(a.x === b.x || a.y === b.y, `${line.id} segment ${k}`).toBe(true);
          }
        }
      }
    }
  });

  it('routes a same-lane skip around the target words and back in just before the target', () => {
    const skip = flowOf(
      [
        { id: 'check', type: 'branch' },
        { id: 'middle', type: 'connect_tool', tool: 'slack.post_message' },
        { id: 'last', type: 'connect_tool', tool: 'slack.post_message' },
      ],
      [['start', 'out', 'check'], ['check', 'true', 'middle'], ['middle', 'out', 'last'], ['check', 'false', 'last']],
    );
    for (const direction of DIRECTIONS) {
      const { positions, geometry } = geometryFor(skip, direction);
      const line = geometry.lines.find(entry => entry.from === 'check' && entry.to === 'last')!;
      expect(line.points.length).toBeGreaterThan(2);
      const words = stepWordsRect(positions.last!, direction);
      const beyondWords = direction === 'right' ? Math.max(...line.points.map(p => p.y)) : Math.max(...line.points.map(p => p.x));
      expect(beyondWords).toBeGreaterThan(direction === 'right' ? words.y + words.height : words.x + words.width);
      expect(collisionReport(skip, direction)).toEqual([]);
    }
  });

  it('places labels and the + on free spots, and omits the + only where no spot is free', () => {
    let missingRight = 0;
    let missingDown = 0;
    for (const { flow } of templates) {
      for (const direction of DIRECTIONS) {
        const { positions, geometry } = geometryFor(flow, direction);
        for (const line of geometry.lines) {
          if (!line.plusAt) {
            if (direction === 'right') missingRight++;
            else missingDown++;
            continue;
          }
          const plus = { x: line.plusAt.x - PLUS_SIZE / 2, y: line.plusAt.y - PLUS_SIZE / 2, width: PLUS_SIZE, height: PLUS_SIZE };
          for (const rect of Object.values(positions).flatMap(position => stepObstacles(position, direction))) {
            expect(rectsOverlap(plus, rect), `${flow.slug} ${line.id}`).toBe(false);
          }
        }
      }
    }
    expect(missingRight).toBeLessThanOrEqual(6);
    expect(missingDown).toBeLessThanOrEqual(5);
  });

  it('recomputes lines, labels and + spots after a step is moved by hand', () => {
    const before = geometryFor(approvalFlow, 'right');
    const moved = { ...before.positions, notify_team: { x: before.positions.notify_team!.x + 240, y: before.positions.notify_team!.y + 160 } };
    const after = computeFlowGeometry(approvalFlow, moved, 'right');
    const line = after.lines.find(entry => entry.to === 'notify_team')!;
    expect(line.points[line.points.length - 1]).toEqual({ x: moved.notify_team.x, y: moved.notify_team.y + STEP_SIZE / 2 });
    expect(line.labelAt).toBeDefined();
    const label = { x: line.labelAt!.x - line.labelWidth / 2, y: line.labelAt!.y - LABEL_HEIGHT / 2, width: line.labelWidth, height: LABEL_HEIGHT };
    for (const position of Object.values(moved)) for (const rect of stepObstacles(position, 'right')) expect(rectsOverlap(label, rect)).toBe(false);
  });
});

describe('Wave 5A slice 2 open exits and empty states', () => {
  const openFlow = flowOf(
    [
      { id: 'check_total', type: 'branch', title: 'Total is over 500' },
      { id: 'tag_order', type: 'connect_tool', tool: 'commerce.tag_order' },
    ],
    [['start', 'out', 'check_total'], ['check_total', 'true', 'tag_order']],
  );
  const titles = new Map([['start', 'Started by hand'], ['check_total', 'Total is over 500'], ['tag_order', 'Tag order']]);

  it('draws every unconnected exit with its label, turning off into a free side lane', () => {
    for (const direction of DIRECTIONS) {
      const { positions, geometry } = geometryFor(openFlow, direction);
      const open = geometry.lines.find(line => line.open && line.from === 'check_total')!;
      expect(open.label).toBe('No');
      expect(open.plusAt).toBeDefined();
      const end = open.points[open.points.length - 1]!;
      const cross = direction === 'right' ? end.y : end.x;
      const fromCross = direction === 'right' ? positions.check_total!.y + 36 : positions.check_total!.x + 36;
      expect(cross).toBeGreaterThan(fromCross);
      expect(collisionReport(openFlow, direction)).toEqual([]);
    }
  });

  it('offers a + while editing and a small square with "Ends here" while viewing', () => {
    const { geometry } = geometryFor(openFlow, 'right');
    const lines = geometry.lines.filter(line => line.open);
    const editing = renderToStaticMarkup(
      <OpenExitsView lines={lines} editing direction="right" titles={titles} emptyFlow={false} zoomVisible onInsert={() => undefined} />,
    );
    expect(editing).toContain('aria-label="Add a step after Total is over 500, No"');
    expect(editing).toContain('>No<');
    expect(editing).not.toContain('Ends here');
    const viewing = renderToStaticMarkup(<OpenExitsView lines={lines} editing={false} direction="right" titles={titles} emptyFlow={false} zoomVisible />);
    expect(viewing).toContain('Ends here');
    expect(viewing).toContain('studio-open-exit-end-mark');
    expect(viewing).toContain('>No<');
    expect(viewing).not.toContain('studio-edge-plus');
    const zoomedOut = renderToStaticMarkup(
      <OpenExitsView lines={lines} editing direction="right" titles={titles} emptyFlow={false} zoomVisible={false} onInsert={() => undefined} />,
    );
    expect(zoomedOut).not.toContain('studio-edge-plus');
    expect(PLUS_MIN_ZOOM).toBe(0.6);
  });

  it('shows every open exit while viewing, labeled or not, with the 8 px square and "Ends here"', () => {
    const unlabeled = flowOf([{ id: 'tag_order', type: 'connect_tool', tool: 'commerce.tag_order' }], [['start', 'out', 'tag_order']]);
    for (const direction of DIRECTIONS) {
      const lines = geometryFor(unlabeled, direction).geometry.lines.filter(line => line.open);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.label).toBe('');
      const viewing = renderToStaticMarkup(<OpenExitsView lines={lines} editing={false} direction={direction} titles={titles} emptyFlow={false} zoomVisible />);
      expect(viewing).toContain('studio-flow-line-path');
      expect(viewing).toContain('studio-open-exit-end-mark');
      expect(viewing).toContain('Ends here');
      expect(viewing).not.toContain('studio-edge-plus');
      const both = geometryFor(openFlow, direction).geometry.lines.filter(line => line.open);
      const html = renderToStaticMarkup(<OpenExitsView lines={both} editing={false} direction={direction} titles={titles} emptyFlow={false} zoomVisible />);
      expect(html.match(/Ends here/g)).toHaveLength(both.length);
    }
    expect(cssRule('.studio-open-exit-end-mark')).toContain('width: 8px');
    expect(cssRule('.studio-open-exit-end-mark')).toContain('border: 1.5px solid var(--ds-muted)');
  });

  it('shows the start, one line and "Ends here" for an empty flow while viewing', () => {
    for (const direction of DIRECTIONS) {
      const { geometry } = geometryFor(flowOf([], []), direction);
      const html = renderToStaticMarkup(
        <OpenExitsView lines={geometry.lines} editing={false} direction={direction} titles={new Map([['start', 'Started by hand']])} emptyFlow zoomVisible />,
      );
      expect(html).toContain('studio-flow-line-path');
      expect(html).toContain('Ends here');
      expect(html).not.toContain('Add the first step');
      expect(html).not.toContain('studio-edge-plus');
    }
  });

  it('suppresses only the click that ends a drag on that same +, and never connects on pointercancel', () => {
    expect(edgeSource).toContain("target.addEventListener('pointercancel', cancel);");
    expect(edgeSource).toMatch(/const cancel = \(\) => \{\s*finish\(\);\s*\};/);
    expect(edgeSource).toContain('suppressNextClick(start.line.id);');
    expect(edgeSource).toContain('if (suppressedLine.current === line.id) {');
    expect(edgeSource).toMatch(/window\.setTimeout\(\(\) => \{\s*if \(suppressedLine\.current === lineId\) suppressedLine\.current = null;\s*\}, SUPPRESS_CLICK_MS\);/);
    expect(edgeSource).not.toContain('suppressClick');
  });

  it('shows the start, one line, a + and "Add the first step" for an empty flow', () => {
    for (const direction of DIRECTIONS) {
      const empty = flowOf([], []);
      const { geometry } = geometryFor(empty, direction);
      expect(geometry.lines).toHaveLength(1);
      expect(geometry.lines[0]!.open).toBe(true);
      const html = renderToStaticMarkup(
        <OpenExitsView lines={geometry.lines} editing direction={direction} titles={new Map([['start', 'Started by hand']])} emptyFlow zoomVisible onInsert={() => undefined} />,
      );
      expect(html).toContain('Add the first step');
      expect(html).toContain('aria-label="Add a step after Started by hand"');
    }
  });

  it('shows "Choose what starts this" on a start without a chosen trigger', () => {
    expect(describeFlowStep('trigger', { id: 'start', type: '' }).title).toBe('Choose what starts this');
    expect(describeFlowStep('trigger', { id: 'start', type: 'manual' }).title).toBe('Started by hand');
  });

  it('gives no open exit to an end step', () => {
    const ended = flowOf([{ id: 'finish', type: 'noop' }, { id: 'halt', type: 'stop_and_error' }], [['start', 'out', 'finish']]);
    const { geometry } = geometryFor(ended, 'right');
    expect(geometry.lines.filter(line => line.open && (line.from === 'finish' || line.from === 'halt'))).toEqual([]);
  });
});

describe('Wave 5A slice 2 + insertion', () => {
  const chain = flowOf(
    [
      { id: 'step_a', type: 'connect_tool', tool: 'commerce.tag_order' },
      { id: 'step_b', type: 'connect_tool', tool: 'slack.post_message' },
      { id: 'step_c', type: 'connect_tool', tool: 'slack.post_message' },
    ],
    [['start', 'out', 'step_a'], ['step_a', 'out', 'step_b'], ['step_b', 'out', 'step_c']],
  );

  it('splices a new step into the line from A to B as one undo step', () => {
    const history = createHistory(chain);
    const result = insertNodeIntoFlow(chain, { id: 'new_step', type: 'transform' }, { source: { nodeId: 'step_a', port: 'out', target: 'step_b' } });
    expect(result.connected).toBe(true);
    expect(result.flow.edges).toEqual([
      { from: 'start', port: 'out', to: 'step_a' },
      { from: 'step_a', port: 'out', to: 'new_step' },
      { from: 'step_b', port: 'out', to: 'step_c' },
      { from: 'new_step', port: 'out', to: 'step_b' },
    ]);
    const after = pushHistory(history, result.flow);
    expect(after.past).toHaveLength(1);
    expect(undoHistory(after).present).toEqual(chain);
  });

  it('moves every exit of a merged line to the new step', () => {
    const result = insertNodeIntoFlow(approvalFlow, { id: 'log_decline', type: 'transform' }, {
      source: { nodeId: 'ask_owner', port: 'rejected', ports: ['rejected', 'expired'], target: 'notify_team' },
    });
    expect(result.flow.edges.filter(edge => edge.from === 'ask_owner' && edge.to === 'log_decline').map(edge => edge.port)).toEqual(['rejected', 'expired']);
    expect(result.flow.edges).toContainEqual({ from: 'log_decline', port: 'out', to: 'notify_team' });
    expect(result.flow.edges.some(edge => edge.from === 'ask_owner' && edge.to === 'notify_team')).toBe(false);
  });

  it('places the new step on the line and moves only the steps after it in a hand-arranged flow', () => {
    const arranged: StudioFlow = {
      ...chain,
      nodes: [...chain.nodes, { id: 'side_note', type: 'connect_tool', tool: 'slack.post_message' }],
      ui: { direction: 'right', positions: { start: { x: 0, y: 0 }, step_a: { x: 200, y: 16 }, step_b: { x: 400, y: 0 }, step_c: { x: 600, y: 40 }, side_note: { x: 400, y: 400 } } },
    };
    const result = insertNodeIntoFlow(arranged, { id: 'new_step', type: 'transform' }, { source: { nodeId: 'step_a', port: 'out', target: 'step_b' } });
    const positions = result.flow.ui!.positions!;
    const room = STEP_SIZE + DIRECTION_METRICS.right.plainGap;
    const newAlong = 200 + room;
    expect(positions.new_step).toEqual({ x: newAlong, y: 0 });
    const shift = newAlong + room - 400;
    expect(positions.step_b).toEqual({ x: 400 + shift, y: 0 });
    expect(positions.step_c).toEqual({ x: 600 + shift, y: 40 });
    expect(positions.start).toEqual({ x: 0, y: 0 });
    expect(positions.step_a).toEqual({ x: 200, y: 16 });
    expect(positions.side_note).toEqual({ x: 400, y: 400 });
  });

  it('fits the new step between A and B without moving anything when B already has room', () => {
    for (const direction of DIRECTIONS) {
      const room = STEP_SIZE + DIRECTION_METRICS[direction].plainGap;
      const at = (along: number, cross = 0) => (direction === 'right' ? { x: along, y: cross } : { x: cross, y: along });
      const roomy: StudioFlow = {
        ...chain,
        ui: { direction, positions: { start: at(0), step_a: at(room), step_b: at(room * 4), step_c: at(room * 5) } },
      };
      const result = insertNodeIntoFlow(roomy, { id: 'new_step', type: 'transform' }, { source: { nodeId: 'step_a', port: 'out', target: 'step_b' } });
      const positions = result.flow.ui!.positions!;
      expect(positions.step_b, direction).toEqual(at(room * 4));
      expect(positions.step_c, direction).toEqual(at(room * 5));
      const slack = room * 4 - (room * 2 + room);
      expect(positions.new_step, direction).toEqual(at(room * 2 + slack / 2));
      expect(collisionReportAt(result.flow, positions as Record<string, FlowPoint>, direction), direction).toEqual([]);
    }
  });

  it('pushes the steps after B only as far as needed and never onto an unrelated step', () => {
    const blocked: StudioFlow = {
      ...chain,
      nodes: [...chain.nodes, { id: 'blocker', type: 'connect_tool', tool: 'slack.post_message' }],
      ui: { direction: 'right', positions: { start: { x: 0, y: 0 }, step_a: { x: 200, y: 0 }, step_b: { x: 400, y: 0 }, step_c: { x: 600, y: 0 }, blocker: { x: 740, y: 0 } } },
    };
    const result = insertNodeIntoFlow(blocked, { id: 'new_step', type: 'transform' }, { source: { nodeId: 'step_a', port: 'out', target: 'step_b' } });
    const positions = result.flow.ui!.positions!;
    expect(positions.blocker).toEqual({ x: 740, y: 0 });
    expect(positions.step_a).toEqual({ x: 200, y: 0 });
    const ids = Object.keys(positions);
    for (const id of ids) {
      for (const other of ids) {
        if (id >= other) continue;
        const a = stepObstacles(positions[id]!, 'right');
        const b = stepObstacles(positions[other]!, 'right');
        expect(a.some(left => b.some(right => rectsOverlap(left, right))), `${id} over ${other}`).toBe(false);
      }
    }
    expect(positions.step_b!.x - 400).toBe(positions.step_c!.x - 600);
    expect(positions.new_step!.x).toBeLessThan(positions.step_b!.x);
  });

  it('arranges a tidy flow again after inserting, in its direction', () => {
    const tidy = applyAutoLayoutToFlow(chain, 'down');
    const result = insertNodeIntoFlow(tidy, { id: 'new_step', type: 'transform' }, { source: { nodeId: 'step_a', port: 'out', target: 'step_b' } });
    expect(result.flow.ui?.direction).toBe('down');
    expect(result.flow.ui?.positions).toEqual(layoutFlow(result.flow, 'down'));
  });

  it('leaves triggers and steps without an exit out of the picker on a line', () => {
    const items = [
      { id: 'manual', title: 'Manual', category: 'Triggers', type: 'manual' },
      { id: 'halt', title: 'Stop', category: 'Control flow', type: 'stop_and_error' },
      { id: 'shape', title: 'Shape', category: 'Data shaping', type: 'transform' },
    ] as PaletteItem[];
    expect(resolvePickerItems(items, true, true).map(item => item.id)).toEqual(['shape']);
    expect(resolvePickerItems(items, true).map(item => item.id)).toEqual(['halt', 'shape']);
    expect(workspaceSource).toContain('resolvePickerItems(palette, pendingSource !== null, Boolean(pendingSource?.target))');
  });

  it('names the + for screen readers and keeps its 24 px disc inside a 32 px click area', () => {
    expect(buildPlusAriaLabel('Total is over 500', 'Yes')).toBe('Add a step after Total is over 500, Yes');
    expect(PLUS_SIZE).toBe(24);
    expect(PLUS_HIT_SIZE).toBe(32);
    const { geometry } = geometryFor(approvalFlow, 'right');
    const line = geometry.lines.find(entry => entry.from === 'check_total')!;
    const html = renderToStaticMarkup(<EdgePlusButton line={line} fromTitle="Total is over 500" onClick={() => undefined} />);
    expect(html).toContain('class="studio-edge-plus nodrag nopan nokey"');
    expect(html).toContain('aria-label="Add a step after Total is over 500, Yes"');
    expect(html).toContain('width:32px;height:32px');
    expect(cssRule('.studio-edge-plus-disc')).toContain('width: 24px');
    expect(cssRule('.studio-edge-plus-disc')).toContain('border: 1px solid var(--ds-line-strong)');
    expect(cssRule('.studio-edge-plus-disc')).toContain('background-color: var(--ds-card)');
    expect(css).toMatch(/\.studio-edge-plus:hover \.studio-edge-plus-disc,\n\.studio-edge-plus:focus-visible \.studio-edge-plus-disc \{\n {2}border-color: var\(--ds-brand\);\n {2}background-color: var\(--ds-brand\);/);
  });
});

describe('Wave 5A slice 2 lines and labels', () => {
  it('draws right angles with an 8 px corner radius and no arrowheads or dashes', () => {
    expect(CORNER_RADIUS).toBe(8);
    expect(LINE_WIDTH).toBe(1.25);
    expect(buildRoundedPath([{ x: 0, y: 0 }, { x: 48, y: 0 }, { x: 48, y: 100 }])).toBe('M 0 0 L 40 0 Q 48 0 48 8 L 48 100');
    expect(buildRoundedPath([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 6 }])).toBe('M 0 0 L 7 0 Q 10 0 10 3 L 10 6');
    const lineRule = cssRule('.studio-canvas .react-flow__edge-path.studio-flow-line,\n.studio-flow-line-path');
    expect(lineRule).toContain('stroke: var(--ds-line-strong)');
    expect(lineRule).toContain('stroke-width: 1.25');
    expect(edgeSource).not.toMatch(/markerEnd=|markerStart=|MarkerType/);
    expect(canvasSource).not.toMatch(/MarkerType|markerEnd/);
    const slice2Css = css.slice(css.indexOf('.studio-canvas .react-flow__edge-path.studio-flow-line'));
    expect(slice2Css).not.toContain('dash');
  });

  it('renders the label pill on the card color with the real port names in title and red text for the error route', () => {
    const { geometry } = geometryFor(approvalFlow, 'right');
    const merged = geometry.lines.find(line => line.label === 'Declined or no answer')!;
    const html = renderToStaticMarkup(<EdgeLabelPill line={merged} />);
    expect(html).toContain('title="rejected, expired"');
    expect(html).toContain('Declined or no answer');
    expect(html).toContain('height:22px');
    const pill = cssRule('.studio-edge-label');
    expect(pill).toContain('background-color: var(--ds-card)');
    expect(pill).toContain('border: 1px solid var(--ds-line)');
    expect(pill).toContain('font-size: 12px');
    expect(cssRule('.studio-edge-label.is-danger')).toContain('color: var(--ds-danger)');
    const failing = flowOf([{ id: 'call', type: 'connect_tool', tool: 'slack.post_message', onError: { strategy: 'route' } }, { id: 'alert', type: 'connect_tool', tool: 'slack.post_message' }], [['start', 'out', 'call'], ['call', 'error', 'alert']]);
    const errorLine = geometryFor(failing, 'right').geometry.lines.find(line => line.to === 'alert')!;
    expect(errorLine.danger).toBe(true);
    expect(renderToStaticMarkup(<EdgeLabelPill line={errorLine} />)).toContain('studio-edge-label nodrag nopan is-danger');
  });

  it('uses a custom FlowEdge with EdgeLabelRenderer and no + while viewing or below 60%', () => {
    expect(edgeSource).toContain('EdgeLabelRenderer');
    expect(edgeSource).toContain('<BaseEdge');
    expect(edgeSource).toMatch(/const showPlus = Boolean\(primary && line\?\.plusAt && data\?\.editing && zoomVisible && data\?\.onInsert\);/);
    expect(edgeSource).toContain('state.transform[2] >= PLUS_MIN_ZOOM');
    expect(canvasSource).toContain('const edgeTypes = { flow: FlowEdge };');
    expect(canvasSource).toContain('edgeTypes={edgeTypes}');
    expect(flowToReactFlow(approvalFlow).edges.every(edge => edge.type === 'flow')).toBe(true);
  });
});

describe('Wave 5A slice 2 steps in both directions', () => {
  it('keeps the 72 px icon and moves the words beside it top to bottom', () => {
    const down = renderStep({ id: 'tag', type: 'connect_tool', tool: 'commerce.tag_order' }, { direction: 'down' });
    expect(down).toContain('studio-step-words is-ttb');
    expect(down).toContain('react-flow__handle-top');
    expect(down).toContain('react-flow__handle-bottom');
    expect(down).toContain('data-direction="down"');
    const right = renderStep({ id: 'tag', type: 'connect_tool', tool: 'commerce.tag_order' }, { direction: 'right' });
    expect(right).toContain('studio-step-words is-ltr');
    expect(right).toContain('react-flow__handle-left');
    expect(right).toContain('react-flow__handle-right');
    const words = cssRule('.studio-step-words.is-ttb');
    expect(words).toContain('left: calc(100% + 12px)');
    expect(words).toContain('width: 190px');
    expect(words).toContain('top: 50%');
    expect(words).toContain('transform: translateY(-50%)');
    expect(cssRule('.studio-step-words')).toContain('background-color: var(--ds-card)');
    expect(cssRule('.studio-flow-node')).toContain('width: 72px');
  });

  it('ends the line flush at the End square in both directions, with the word right beside it', () => {
    const right = renderStep({ id: 'finish', type: 'noop' }, { ports: [], direction: 'right' });
    expect(right).toContain('react-flow__handle-left');
    const down = renderStep({ id: 'finish', type: 'noop' }, { ports: [], direction: 'down' });
    expect(down).toContain('react-flow__handle-top');
    expect(down).toContain('is-dir-down is-shape-end');
    expect(cssRule('.studio-flow-node.is-shape-end .studio-node-tile')).toContain('justify-content: flex-start;');
    const tile = cssRule('.studio-flow-node.is-shape-end.is-dir-down .studio-node-tile');
    expect(tile).toContain('align-items: flex-start;');
    expect(tile).toContain('justify-content: center;');
    const words = cssRule('.studio-flow-node.is-shape-end.is-dir-down .studio-step-words');
    expect(words).toContain('top: 4px;');
    expect(words).toContain('left: calc(50% + 10px);');
  });

  it('rounds the side of Start where the flow begins', () => {
    expect(cssRule('.studio-flow-node.is-shape-start')).toContain('border-radius: 36px 16px 16px 36px');
    expect(cssRule('.studio-flow-node.is-shape-start.is-dir-down')).toContain('border-radius: 36px 36px 16px 16px');
    const start = renderStep({ id: 'start', type: 'manual' }, { kind: 'trigger', direction: 'down' });
    expect(start).toContain('is-dir-down is-shape-start');
  });

  it('keeps the invisible anchor handles centered on the far and near edge in both directions with no dot on the step', () => {
    const cases: [Record<string, unknown>, string[]][] = [
      [{ id: 'gate', type: 'branch' }, ['true', 'false']],
      [{ id: 'ask', type: 'approval' }, ['approved', 'rejected', 'expired']],
      [{ id: 'call', type: 'http_request', onError: 'route' }, ['out', 'error']],
      [{ id: 'route', type: 'switch' }, [...Array.from({ length: 10 }, (_, index) => `case_${index}`), 'default']],
    ];
    for (const [definition, ports] of cases) {
      for (const direction of DIRECTIONS) {
        const html = renderStep(definition, { ports, direction });
        const side = direction === 'right' ? 'right' : 'bottom';
        const sources = [...html.matchAll(new RegExp(`<div data-handleid="([^"]+)" data-handlepos="${side}"[^>]*>`, 'g'))];
        expect(sources.map(match => match[1]), `${String(definition.type)} ${direction}`).toEqual(ports);
        for (const match of sources) {
          expect(match[0]).toContain('studio-anchor-handle');
          expect(match[0]).not.toContain('style=');
        }
        const target = html.match(new RegExp(`<div data-handlepos="${direction === 'right' ? 'left' : 'top'}"[^>]*>`))?.[0] ?? '';
        expect(target).toContain('studio-anchor-handle');
      }
    }
    expect(cardSource).not.toContain('exitHandleStyle');
    expect(cardSource).not.toContain('studio-node-add');
    expect(css).not.toContain('.studio-node-add');
  });

  it('connects a drag from an open exit + with that exact exit as the source handle', () => {
    const steps: [StudioNode, string[]][] = [
      [{ id: 'gate', type: 'branch' }, ['true', 'false']],
      [{ id: 'ask', type: 'approval' }, ['approved', 'rejected', 'expired']],
      [{ id: 'call', type: 'http_request', onError: { strategy: 'route' } } as StudioNode, ['out', 'error']],
      [{ id: 'route', type: 'switch', cases: [{ port: 'case_0' }, { port: 'case_1' }, { port: 'case_2' }] } as StudioNode, ['case_0', 'case_1', 'case_2', 'default']],
    ];
    for (const [step, ports] of steps) {
      const flow = flowOf([step, { id: 'target', type: 'connect_tool', tool: 'slack.post_message' }], [['start', 'out', step.id]]);
      for (const direction of DIRECTIONS) {
        const { geometry } = geometryFor(flow, direction);
        const open = geometry.lines.filter(line => line.open && line.from === step.id);
        for (const port of ports) {
          const line = open.find(entry => entry.ports.length === 1 && entry.ports[0] === port);
          expect(line, `${step.type} ${port} ${direction}`).toBeDefined();
          const connection = openExitConnection(line!, 'target');
          expect(connection).toEqual({ source: step.id, sourceHandle: port, target: 'target', targetHandle: null });
          expect(isValidPortConnection(connection!, flow), `${step.type} ${port}`).toBe(true);
        }
      }
    }
    expect(openExitConnection({ from: 'gate', ports: ['false'] }, 'gate')).toBeNull();
    expect(openExitConnection({ from: 'gate', ports: [] }, 'target')).toBeNull();
    expect(canvasSource).toContain('const connection = openExitConnection(line, targetId);');
  });

  it('keeps every open exit stub, label, + and "Ends here" clear of every step and its words in all shipped templates in both directions', () => {
    for (const { slug, flow } of templates) {
      for (const direction of DIRECTIONS) {
        const { positions, geometry } = geometryFor(flow, direction);
        const steps = Object.values(positions).flatMap(position => stepObstacles(position, direction));
        const open = geometry.lines.filter(line => line.open);
        for (const line of open) {
          const boxes: [string, FlowRect][] = [];
          if (line.label && line.labelAt) boxes.push(['label', labelBox(line)]);
          if (line.plusAt) boxes.push(['plus', { x: line.plusAt.x - PLUS_HIT_SIZE / 2, y: line.plusAt.y - PLUS_HIT_SIZE / 2, width: PLUS_HIT_SIZE, height: PLUS_HIT_SIZE }]);
          if (line.endAt) boxes.push(['end', openEndRect(direction, line.endAt)]);
          for (const [kind, box] of boxes) {
            for (const rect of steps) expect(rectsOverlap(box, rect), `${slug} ${direction} ${line.id} ${kind}`).toBe(false);
          }
          for (let k = 1; k < line.points.length; k++) {
            for (const rect of steps) expect(segmentHitsRect(line.points[k - 1]!, line.points[k]!, rect), `${slug} ${direction} ${line.id} segment ${k}`).toBe(false);
          }
          for (const other of open) {
            if (other === line || !other.labelAt || !line.labelAt) continue;
            expect(rectsOverlap(labelBox(line), labelBox(other)), `${slug} ${direction} ${line.id} label over ${other.id}`).toBe(false);
          }
        }
      }
    }
  });

  it('measures the words box from Section 3 for collision checks', () => {
    expect(stepIconRect({ x: 0, y: 0 })).toEqual({ x: 0, y: 0, width: 72, height: 72 });
    expect(stepWordsRect({ x: 0, y: 0 }, 'right')).toEqual({ x: -39, y: 82, width: 150, height: 70 });
    expect(stepWordsRect({ x: 0, y: 0 }, 'down')).toEqual({ x: 84, y: 0, width: 190, height: 72 });
  });
});

describe('Wave 5A slice 2 direction switch, snap and Arrange', () => {
  const arranged: StudioFlow = {
    ...approvalFlow,
    ui: {
      positions: { start: { x: 8, y: 8 }, check_total: { x: 200, y: 40 }, ask_owner: { x: 400, y: 8 }, release_order: { x: 640, y: 16 }, notify_team: { x: 640, y: 320 } },
      notes: [{ id: 'n1', text: 'Remember the weekend rule', x: 24, y: 400 }],
    },
  };

  it('stores ui.direction and arranges the steps again, keeping sticky notes where they are', () => {
    const switched = switchFlowDirection(arranged, 'down');
    expect(switched.ui?.direction).toBe('down');
    expect(switched.ui?.positions).toEqual(layoutFlow(arranged, 'down'));
    expect(switched.ui?.notes).toEqual(arranged.ui?.notes);
    expect(arranged.ui?.direction).toBeUndefined();
  });

  it('keeps the direction through serialize, parse, export and import', () => {
    const template = templates.find(entry => entry.flow.nodes.some(node => node.type === 'approval'))!.flow;
    const switched = switchFlowDirection(template, 'down');
    const parsed = JSON.parse(JSON.stringify(switched)) as StudioFlow;
    expect(parsed.ui?.direction).toBe('down');
    expect(flowDefinitionSchema.parse(parsed).ui?.direction).toBe('down');
    const { envelope } = exportStudioConfig(parsed);
    const imported = planStudioConfig([], JSON.parse(JSON.stringify(envelope)));
    expect(imported.ok).toBe(true);
    const flow = (imported as { effective_resources: { flows: StudioFlow[] } }).effective_resources.flows[0]!;
    expect(flow.ui?.direction).toBe('down');
    expect(flow.ui?.positions).toEqual(switched.ui?.positions);
    expect(resolveFlowDirection(flow)).toBe('down');
    const { nodes } = flowToReactFlow(flow);
    for (const node of nodes.filter(entry => entry.data.kind !== 'note')) expect(node.position).toEqual(switched.ui!.positions![node.id]);
  });

  it('brings back every hand-placed step with one undo', () => {
    const history = pushHistory(createHistory(arranged), switchFlowDirection(arranged, 'down'));
    const undone = undoHistory(history).present;
    expect(undone.ui?.positions).toEqual(arranged.ui?.positions);
    expect(undone.ui?.direction).toBeUndefined();
  });

  it('announces the switch with an Undo and offers both buttons only while editing', () => {
    expect(DIRECTION_CHOICES.map(choice => choice.label)).toEqual(['Left to right', 'Top to bottom']);
    expect(describeDirectionSwitch('down')).toBe('Steps arranged top to bottom');
    expect(describeDirectionSwitch('right')).toBe('Steps arranged left to right');
    expect(canvasSource).toMatch(/onSwitchDirection &&\s*DIRECTION_CHOICES\.map/);
    expect(canvasSource).toContain('aria-label={choice.label}');
    expect(canvasSource).toContain('className="studio-canvas-toast-action"');
    expect(canvasSource).toMatch(/onUndoRef\.current\?\.\(\);/);
    expect(canvasSource).toContain('writePreferredFlowDirection(next);');
    expect(canvasSource).not.toMatch(/window\.confirm|confirm\(/);
    expect(workspaceSource).toContain('onUndo={handleUndo}');
  });

  it('updates node internals for every step when the handles move', () => {
    expect(canvasSource).toContain('useUpdateNodeInternals');
    expect(canvasSource).toMatch(/updateNodeInternals\(stepIdsKey\.split/);
  });

  it('snaps to an 8 px grid', () => {
    expect(SNAP_GRID).toEqual([8, 8]);
    expect(CANVAS_SNAP_GRID).toEqual([8, 8]);
    expect(canvasSource).toMatch(/snapToGrid\n\s*snapGrid=\{CANVAS_SNAP_GRID\}/);
  });

  it('keeps legacy coordinates on open and when saving a single drag', () => {
    const original = flowOf([{ id: 'end', type: 'noop' }], [['start', 'out', 'end']], {
      ui: { positions: { start: { x: 300.25, y: 40 }, end: { x: 1200, y: 40 } } },
    });
    const before = structuredClone(original);
    const { nodes, edges } = flowToReactFlow(original);
    expect(nodes.map(node => node.position)).toEqual([{ x: 300.25, y: 40 }, { x: 1200, y: 40 }]);
    nodes[1]!.position = { x: 900, y: 88 };
    const saved = reactFlowToFlow(nodes, edges, original, { persistPositions: true, direction: resolveFlowDirection(original) });
    expect(saved.ui?.direction).toBeUndefined();
    expect(saved.ui?.positions).toEqual({ start: { x: 300.25, y: 40 }, end: { x: 900, y: 88 } });
    expect(applyAutoLayoutToFlow(original).ui?.positions).toEqual(layoutFlow(original, 'down'));
    expect(original).toEqual(before);
    const horizontal = { ...original, ui: { ...original.ui, direction: 'right' as const } };
    expect(flowToReactFlow(horizontal).nodes[1]!.position).toEqual(original.ui!.positions!.end);
  });

  it('opens saved positions untouched and unsaved-free in both directions', () => {
    for (const { slug, flow } of templates) {
      const before = structuredClone(flow);
      expect(resolveFlowDirection(flow), slug).toBe('down');
      for (const direction of DIRECTIONS) {
        const directed = { ...flow, ui: { ...flow.ui, direction } };
        const { nodes, edges } = flowToReactFlow(directed, { direction });
        for (const node of nodes.filter(entry => entry.data.kind !== 'note')) expect(node.position, `${slug}:${node.id}`).toEqual(flow.ui!.positions![node.id]);
        expect(reactFlowToFlow(nodes, edges, directed)).toEqual(directed);
      }
      expect(flow).toEqual(before);
    }
  });

  it('persists the active direction with dragged positions', () => {
    const fresh = flowOf([{ id: 'only', type: 'transform' }], [['start', 'out', 'only']]);
    const { nodes, edges } = flowToReactFlow(fresh, { direction: 'down' });
    const persisted = reactFlowToFlow(nodes as StudioGraphNode[], edges, fresh, { persistPositions: true, direction: 'down' });
    expect(persisted.ui?.direction).toBe('down');
    expect(resolveFlowDirection(persisted)).toBe('down');
    expect(canvasSource).toContain('reactFlowToFlow(nextNodes, edges, flow, { persistPositions: true, direction })');
  });

  it('wires Arrange to arrange the flow in its direction in one undo step', () => {
    const down = { ...arranged, ui: { ...arranged.ui, direction: 'down' } };
    const tidied = applyAutoLayoutToFlow(down);
    expect(tidied.ui?.positions).toEqual(layoutFlow(down, 'down'));
    expect(tidied.ui?.notes).toEqual(arranged.ui?.notes);
    expect(workspaceSource).toContain("{ label: 'Arrange', onSelect: handleAutoLayout, disabled: controls.tidyUp.disabled,");
    expect(workspaceSource).toMatch(/function handleAutoLayout\(\) \{\s*if \(!editable\) return;\s*if \(jsonDirtyRef\.current\) \{\s*setErrorMessage\(JSON_BLOCK_MESSAGE\);\s*return;\s*\}\s*commitFlow\(applyAutoLayoutToFlow\(flow\)\);/);
  });
});

describe('Wave 5A slice 2 keyboard order', () => {
  it('walks steps and + buttons in flow order in both directions', () => {
    for (const direction of DIRECTIONS) {
      const { geometry } = geometryFor(approvalFlow, direction);
      const order = geometry.focusOrder.map(entry => `${entry.kind}:${entry.id}`);
      expect(order.slice(0, 4)).toEqual(['step:start', 'plus:start>check_total', 'step:check_total', 'plus:check_total>ask_owner']);
      expect(order.indexOf('step:ask_owner')).toBeLessThan(order.indexOf('step:release_order'));
      expect(order.indexOf('step:release_order')).toBeLessThan(order.indexOf('step:notify_team'));
      const present = () => true;
      expect(nextFocusEntry(geometry.focusOrder, { kind: 'step', id: 'start' }, false, present)).toEqual({ kind: 'plus', id: 'start>check_total' });
      expect(nextFocusEntry(geometry.focusOrder, { kind: 'step', id: 'check_total' }, true, present)).toEqual({ kind: 'plus', id: 'start>check_total' });
      expect(nextFocusEntry(geometry.focusOrder, { kind: 'step', id: 'start' }, false, entry => entry.kind === 'step')).toEqual({ kind: 'step', id: 'check_total' });
    }
  });

  it('handles Tab, Enter and Escape on the canvas', () => {
    expect(canvasSource).toContain("if (event.key === 'Tab' && (nodeId || plusKey?.startsWith('plus:')))");
    expect(canvasSource).toContain("if (event.key === 'Enter' && nodeId && !nodeId.startsWith('__note__:'))");
    expect(canvasSource).toContain("if (event.key !== 'Escape' || event.defaultPrevented) return;");
    expect(canvasSource).toContain("focusEntryRef.current({ kind: 'step', id })?.focus()");
    expect(canvasSource).toMatch(/if \(inCanvas && target\.classList\.contains\('react-flow__node'\)\) \{\s*event\.stopPropagation\(\);/);
    expect(canvasSource).toContain("document.addEventListener('keydown', onKeyDown, true);");
  });
});

describe('Wave 5A slice 2 design notes', () => {
  it('documents the slice in DESIGN.md', () => {
    for (const phrase of ['ui.direction', 'Arrange', 'Ends here', 'Declined or no answer', 'snapGrid', '8 px corner radius', 'Remove line', 'No dots stand along the edge of a step', 'never up or to the left', '"Anything else" comes last', 'every open end with its "Ends here"', 'returns the focus to that `+`', 'never covers Start']) {
      expect(designDoc, phrase).toContain(phrase);
    }
  });
});

interface TabStop {
  readonly key: string;
  readonly kind: 'outside' | 'item' | 'chrome';
  readonly entry?: FocusEntry;
}

function entryKey(entry: FocusEntry): string {
  return `${entry.kind}:${entry.id}`;
}

function buildCanvasModel(flow: StudioFlow, editing: boolean, direction: FlowDirection, shuffle: (items: TabStop[]) => TabStop[]) {
  const { nodes, edges } = flowToReactFlow(flow, { direction });
  const positions: Record<string, FlowPoint> = Object.create(null);
  for (const node of nodes) if (node.data.kind !== 'note') positions[node.id] = node.position;
  const geometry = computeFlowGeometry(flow, positions, direction);
  const order = buildCanvasFocusOrder(geometry.focusOrder, nodes.map(node => node.id));
  const primary = new Set([...mapEdgesToLines(edges, geometry).values()].filter(match => match.primary).map(match => match.line.id));
  const pluses = editing ? geometry.lines.filter(line => line.plusAt && (line.open || primary.has(line.id))).map(line => line.id) : [];
  const items: TabStop[] = [
    ...pluses.map(id => ({ key: `plus:${id}`, kind: 'item' as const, entry: { kind: 'plus' as const, id } })),
    ...nodes.map(node => ({ key: `step:${node.id}`, kind: 'item' as const, entry: { kind: 'step' as const, id: node.id } })),
  ];
  const chrome: TabStop[] = ['zoom-in', 'zoom-out', 'fit-view', ...(editing ? ['left-to-right', 'top-to-bottom', 'test-workflow'] : [])].map(key => ({ key, kind: 'chrome' }));
  const before: TabStop = { key: 'before', kind: 'outside' };
  const after: TabStop = { key: 'after', kind: 'outside' };
  const dom = [before, ...shuffle(items), ...chrome, after];
  const rendered = new Set(items.map(item => item.key));
  const exists = (entry: FocusEntry) => rendered.has(entryKey(entry));
  return { dom, order, exists, chrome, before, after };
}

function simulateTabs(model: ReturnType<typeof buildCanvasModel>, startKey: 'before' | 'after', backwards: boolean): string[] {
  const { dom, order, exists } = model;
  const byKey = new Map(dom.map(stop => [stop.key, stop]));
  const surfaceStart = dom.findIndex(stop => stop.kind === 'item');
  let active = byKey.get(startKey)!;
  const visited: string[] = [];
  const focus = (stop: TabStop, previous: TabStop, intent: TabIntent) => {
    active = stop;
    if (shouldRedirectCanvasEntry({ intent, targetIsItem: stop.kind === 'item', previousIsItem: previous.kind === 'item' })) {
      const entry = resolveCanvasEntry(order, intent === 'backward', exists);
      if (entry) active = byKey.get(entryKey(entry))!;
    }
    visited.push(active.key);
  };
  for (let press = 0; press < dom.length * 3; press++) {
    const previous = active;
    if (active.kind === 'item') {
      const move = resolveCanvasTab(order, active.entry!, backwards, exists);
      if (move.kind === 'focus') focus(byKey.get(entryKey(move.entry))!, previous, null);
      else {
        const outside = dom.filter(stop => stop.kind !== 'item');
        const target = resolveLeaveTarget(move.backwards, {
          before: outside.filter(stop => dom.indexOf(stop) < surfaceStart),
          after: outside.filter(stop => dom.indexOf(stop) > surfaceStart),
        });
        if (!target) break;
        focus(target, previous, null);
      }
    } else {
      const index = dom.indexOf(active) + (backwards ? -1 : 1);
      if (index < 0 || index >= dom.length) break;
      focus(dom[index]!, previous, backwards ? 'backward' : 'forward');
    }
    if (active.key === (backwards ? 'before' : 'after')) return visited;
  }
  throw new Error(`focus trapped after ${visited.join(' > ')}`);
}

const DOM_ORDERS: readonly [string, (items: TabStop[]) => TabStop[]][] = [
  ['React Flow order', items => items],
  ['reversed order', items => [...items].reverse()],
  ['interleaved order', items => [...items.filter((_, i) => i % 2 === 1), ...items.filter((_, i) => i % 2 === 0)]],
];

const chainFlow = flowOf(
  [{ id: 'a', type: 'transform' }, { id: 'z', type: 'transform' }],
  [['start', 'out', 'a'], ['a', 'out', 'z']],
);
const splicedFlow = insertNodeIntoFlow(chainFlow, { id: 'n', type: 'transform' }, { source: { nodeId: 'a', port: 'out', target: 'z' } }).flow;
const keyboardFixtures = [...templates, { slug: 'spliced start > a > n > z', flow: splicedFlow }];

describe('Wave 5A slice 2 canvas Tab order', () => {
  it('builds the spliced flow start > a > n > z', () => {
    expect(splicedFlow.edges).toEqual([
      { from: 'start', port: 'out', to: 'a' },
      { from: 'a', port: 'out', to: 'n' },
      { from: 'n', port: 'out', to: 'z' },
    ]);
    const order = buildCanvasFocusOrder(geometryFor(splicedFlow, 'right').geometry.focusOrder, ['start', 'a', 'z', 'n']);
    expect(order.filter(entry => entry.kind === 'step').map(entry => entry.id)).toEqual(['start', 'a', 'n', 'z']);
  });

  for (const editing of [true, false]) {
    for (const [domLabel, shuffle] of DOM_ORDERS) {
      it.each(keyboardFixtures.map(fixture => [fixture.slug, fixture.flow] as const))(
        `enters at Start, walks the flow order and leaves with Tab and Shift+Tab in %s (${editing ? 'editing' : 'viewing'}, ${domLabel})`,
        (_slug, flow) => {
          const model = buildCanvasModel(flow, editing, resolveFlowDirection(flow), shuffle);
          const expected = model.order.filter(model.exists).map(entryKey);
          expect(expected[0]).toBe(`step:${flow.trigger.id}`);
          expect(new Set(expected).size).toBe(expected.length);
          const forward = simulateTabs(model, 'before', false);
          expect(forward[0]).toBe(`step:${flow.trigger.id}`);
          expect(forward).toEqual([...expected, ...model.chrome.map(stop => stop.key), 'after']);
          const backward = simulateTabs(model, 'after', true);
          expect(backward).toEqual([...model.chrome.map(stop => stop.key).reverse(), ...[...expected].reverse(), 'before']);
          expect(backward[model.chrome.length]).toBe(expected[expected.length - 1]);
          expect(backward[backward.length - 2]).toBe(`step:${flow.trigger.id}`);
        },
      );
    }
  }

  it('walks the flow order in both directions after a direction switch', () => {
    for (const { slug, flow } of keyboardFixtures) {
      const model = buildCanvasModel(switchFlowDirection(flow, 'down'), true, 'down', items => items);
      const expected = model.order.filter(model.exists).map(entryKey);
      expect(simulateTabs(model, 'before', false).slice(0, expected.length), slug).toEqual(expected);
      expect(simulateTabs(model, 'after', true).slice(model.chrome.length, model.chrome.length + expected.length), slug).toEqual([...expected].reverse());
    }
  });

  it('never loops at either end of the flow order', () => {
    const order = geometryFor(approvalFlow, 'right').geometry.focusOrder;
    const present = () => true;
    expect(resolveCanvasTab(order, order[order.length - 1]!, false, present)).toEqual({ kind: 'leave', backwards: false });
    expect(resolveCanvasTab(order, order[0]!, true, present)).toEqual({ kind: 'leave', backwards: true });
    expect(resolveCanvasTab(order, order[0]!, false, present)).toEqual({ kind: 'focus', entry: order[1] });
    expect(resolveCanvasEntry(order, false, present)).toEqual({ kind: 'step', id: 'start' });
    expect(resolveCanvasEntry(order, true, present)).toEqual(order[order.length - 1]);
    expect(shouldRedirectCanvasEntry({ intent: null, targetIsItem: true, previousIsItem: false })).toBe(false);
    expect(shouldRedirectCanvasEntry({ intent: 'forward', targetIsItem: true, previousIsItem: true })).toBe(false);
    expect(shouldRedirectCanvasEntry({ intent: 'backward', targetIsItem: true, previousIsItem: false })).toBe(true);
    expect(resolveLeaveTarget(true, { before: ['a', 'b'], after: ['c'] })).toBe('b');
    expect(resolveLeaveTarget(false, { before: ['a'], after: ['c', 'd'] })).toBe('c');
    expect(resolveLeaveTarget(false, { before: ['a'], after: [] })).toBeNull();
  });

  it('takes edges out of the Tab order and wires the canvas to the flow-order handlers', () => {
    expect(canvasSource).toContain('edgesFocusable={false}');
    expect(canvasSource).toContain('onFocus={handleCanvasFocus}');
    expect(canvasSource).toContain('const move = resolveCanvasTab(focusOrder, current, event.shiftKey, entry => focusEntry(entry) !== null);');
    expect(canvasSource).toContain('const outside = findLeaveTarget(event.currentTarget, move.backwards);');
    expect(canvasSource).toContain("const entry = resolveCanvasEntry(focusOrderRef.current, intent === 'backward', candidate => focusEntry(candidate) !== null);");
  });
});

describe('Wave 5A slice 2 direction toast revision', () => {
  const switched = switchFlowDirection(approvalFlow, 'down');
  const toast = { message: describeDirectionSwitch('down'), seq: 1, revision: flowRevisionKey(switched) };

  it('stays only while the flow is the one it announced and the canvas is editable', () => {
    expect(isDirectionToastCurrent(toast, switched, true)).toBe(true);
    expect(isDirectionToastCurrent(toast, structuredClone(switched), true)).toBe(true);
    expect(isDirectionToastCurrent(null, switched, true)).toBe(false);
    expect(isDirectionToastCurrent(toast, switched, false)).toBe(false);
    const moved = { ...switched, ui: { ...switched.ui, positions: { ...switched.ui!.positions, notify_team: { x: 999, y: 999 } } } };
    expect(isDirectionToastCurrent(toast, moved, true)).toBe(false);
    const edited = { ...switched, nodes: switched.nodes.map(node => (node.id === 'notify_team' ? { ...node, title: 'Tell the team' } : node)) };
    expect(isDirectionToastCurrent(toast, edited, true)).toBe(false);
    const undone = undoHistory(pushHistory(createHistory(approvalFlow), switched)).present;
    expect(isDirectionToastCurrent(toast, undone, true)).toBe(false);
  });

  it('clears on title, description, tenant, error flow and pin data edits so Undo never reverts them', () => {
    expect(isDirectionToastCurrent(toast, { ...switched, title: 'Renamed flow' }, true)).toBe(false);
    expect(isDirectionToastCurrent(toast, { ...switched, description: 'New description' }, true)).toBe(false);
    expect(isDirectionToastCurrent(toast, { ...switched, tenant: { connectProfileSlug: 'other-profile' } }, true)).toBe(false);
    expect(isDirectionToastCurrent(toast, { ...switched, errorFlowSlug: 'on-error' }, true)).toBe(false);
    expect(isDirectionToastCurrent(toast, { ...switched, pinData: { check_total: { ok: true } } }, true)).toBe(false);
  });

  it('clears the toast when the flow or edit mode changes and guards Undo by revision and edit mode', () => {
    expect(canvasSource).toContain('const toastCurrent = isDirectionToastCurrent(toast, flow, editable);');
    expect(canvasSource).toMatch(/useEffect\(\(\) => \{\s*if \(toast && !toastCurrent\) setToast\(null\);\s*\}, \[toast, toastCurrent\]\);/);
    expect(canvasSource).toContain('{toastCurrent && (');
    expect(canvasSource).toContain('const current = isDirectionToastCurrent(toast, flowRef.current, editableRef.current);');
    expect(canvasSource).toContain('if (current) onUndoRef.current?.();');
    expect(canvasSource).toContain('revision: flowRevisionKey(switched)');
  });
});

describe('Wave 5A slice 2 Escape from the step panel', () => {
  const base = { defaultPrevented: false, isComposing: false, inInspector: true, isFormField: true, popupOpen: false };

  it('closes from an inspector input, select or textarea unless a popup handled Escape', () => {
    expect(shouldCloseFromInspectorField(base)).toBe(true);
    expect(shouldCloseFromInspectorField({ ...base, defaultPrevented: true })).toBe(false);
    expect(shouldCloseFromInspectorField({ ...base, popupOpen: true })).toBe(false);
    expect(shouldCloseFromInspectorField({ ...base, isComposing: true })).toBe(false);
    expect(shouldCloseFromInspectorField({ ...base, inInspector: false })).toBe(false);
    expect(shouldCloseFromInspectorField({ ...base, isFormField: false })).toBe(false);
  });

  it('records open popups in the capture phase and closes after the field handlers run', () => {
    expect(canvasSource).toContain("document.addEventListener('keydown', onFieldKeyDownCapture, true);");
    expect(canvasSource).toContain("document.addEventListener('keydown', onFieldKeyDown);");
    expect(canvasSource).toMatch(/if \(!close \|\| !id\) return;\s*event\.preventDefault\(\);\s*input\.close\(id\);/);
  });

  class EscapeEvent extends Event {
    readonly key = 'Escape';
    readonly isComposing = false;
    constructor() {
      super('keydown', { cancelable: true });
    }
  }

  class SuggestionField extends EventTarget {
    expanded = true;
    closest(selector: string): SuggestionField | null {
      if (selector === '[aria-expanded="true"]') return this.expanded ? this : null;
      if (selector === '[role="dialog"], .studio-picker') return null;
      return this;
    }
  }

  function dispatchEscape(field: SuggestionField, withCapture: boolean) {
    const close = vi.fn();
    const { onFieldKeyDownCapture, onFieldKeyDown } = createInspectorFieldEscape({ selected: () => 'notify_team', close });
    if (withCapture) field.addEventListener('keydown', event => onFieldKeyDownCapture(event as KeyboardEvent));
    field.addEventListener('keydown', () => {
      field.expanded = false;
    });
    field.addEventListener('keydown', event => onFieldKeyDown(event as KeyboardEvent));
    const event = new EscapeEvent();
    field.dispatchEvent(event);
    return { close, event };
  }

  it('keeps the panel open when Escape dismisses an open suggestion list that the field collapses first', () => {
    const { close, event } = dispatchEscape(new SuggestionField(), true);
    expect(close).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(dispatchEscape(new SuggestionField(), false).close).toHaveBeenCalledWith('notify_team');
  });

  it('closes the panel on Escape when no suggestion list was open', () => {
    const field = new SuggestionField();
    field.expanded = false;
    const { close, event } = dispatchEscape(field, true);
    expect(close).toHaveBeenCalledWith('notify_team');
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('Wave 5A slice 2 picker heading', () => {
  const titled = flowOf(
    [{ id: 'check_total', type: 'branch', title: 'Total is over 500' }, { id: 'ask_owner', type: 'approval', title: 'Ask the owner' }],
    [['start', 'out', 'check_total'], ['check_total', 'true', 'ask_owner']],
  );

  it('names where the step goes in the heading', () => {
    expect(buildInsertAfterLabel(titled, { nodeId: 'removed_step_123', port: 'out' })).toBe('After removed step');
    expect(buildInsertAfterLabel(titled, { nodeId: 'check_total', port: 'true' })).toBe('After Total is over 500, Yes');
    expect(buildInsertAfterLabel(titled, { nodeId: 'ask_owner', port: 'rejected', ports: ['rejected', 'expired'] })).toBe('After Ask the owner, Declined or no answer');
    expect(buildInsertAfterLabel(titled, { nodeId: 'start', port: 'out' })).toBe('After Started by hand');
    expect(resolvePickerHeading({ searching: false, insertAfterLabel: 'After Total is over 500, Yes' })).toBe('After Total is over 500, Yes');
    expect(resolvePickerHeading({ searching: false })).toBe('What happens next?');
    expect(resolvePickerHeading({ searching: true, insertAfterLabel: 'After X' })).toBe('Search results');
    expect(resolvePickerHeading({ searching: false, categoryTitle: 'Flow', insertAfterLabel: 'After X' })).toBe('Flow');
    const html = renderToStaticMarkup(<NodePalette items={[]} onAdd={() => undefined} onClose={() => undefined} insertAfterLabel="After Total is over 500, Yes" />);
    expect(html).toContain('<h2>What happens next?</h2>');
    expect(html).toContain('After Total is over 500, Yes');
    expect(workspaceSource).toContain('const pendingSourceLabel = pendingSource ? buildInsertAfterLabel(flow, pendingSource) : undefined;');
  });
});

describe('Wave 5A slice 2 fallback lines', () => {
  it('draws a fallback line in the active direction', () => {
    const source = { x: 100, y: 50 };
    const target = { x: 160, y: 300 };
    expect(resolveEdgePoints({ line: undefined, source: 'a', target: 'b', sourcePoint: source, targetPoint: target, direction: 'down' })).toEqual(fallbackOrthogonalPoints(source, target, 'down'));
    expect(fallbackOrthogonalPoints(source, target, 'down')[1]).toEqual({ x: 100, y: 175 });
    expect(edgeSource).toContain("direction: data?.direction ?? 'right',");
    expect(canvasSource).toMatch(/fromTitle: titles\.get\(edge\.source\) \?\? edge\.source,\s*direction,/);
  });

  it('routes a self-loop around its step instead of through it', () => {
    for (const direction of DIRECTIONS) {
      const step = { x: 400, y: 200 };
      const source = direction === 'right' ? { x: step.x + STEP_SIZE, y: step.y + STEP_SIZE / 2 } : { x: step.x + STEP_SIZE / 2, y: step.y + STEP_SIZE };
      const target = direction === 'right' ? { x: step.x, y: step.y + STEP_SIZE / 2 } : { x: step.x + STEP_SIZE / 2, y: step.y };
      const points = resolveEdgePoints({ line: undefined, source: 'loop', target: 'loop', sourcePoint: source, targetPoint: target, direction });
      expect(points).toEqual(selfLoopPoints(source, target, direction));
      expect(points[0]).toEqual(source);
      expect(points[points.length - 1]).toEqual(target);
      for (let k = 1; k < points.length; k++) {
        expect(points[k - 1]!.x === points[k]!.x || points[k - 1]!.y === points[k]!.y).toBe(true);
        for (const rect of stepObstacles(step, direction)) expect(segmentHitsRect(points[k - 1]!, points[k]!, rect), `${direction} ${k}`).toBe(false);
      }
    }
  });
});

function fakeCanvasElement() {
  const focus = vi.fn();
  const element = {
    focus,
    contains: () => true,
    closest: () => null,
  };
  return { element, focus };
}

function lineSetup(flow: StudioFlow, direction: FlowDirection = 'right') {
  const converted = flowToReactFlow(flow, { direction });
  let edges: StudioGraphEdge[] = converted.edges;
  const positions: Record<string, FlowPoint> = Object.create(null);
  for (const node of converted.nodes) if (node.data.kind !== 'note') positions[node.id] = node.position;
  const lineByEdge = mapEdgesToLines(edges, computeFlowGeometry(flow, positions, direction));
  const canvas = fakeCanvasElement();
  const commit = vi.fn();
  const actions = createLineActions({
    edges: () => edges,
    nodes: () => converted.nodes,
    flow: () => flow,
    lineByEdge: () => lineByEdge,
    setEdges: next => {
      edges = next;
    },
    commit,
    canvas: () => canvas.element,
    editable: () => true,
  });
  return { actions, canvas, commit, nodes: converted.nodes, lineByEdge, edges: () => edges };
}

describe('Wave 5A slice 2 removing a line', () => {
  const declined = (edges: readonly StudioGraphEdge[]) => edges.find(edge => edge.source === 'ask_owner' && edge.sourceHandle === 'rejected')!;

  it('selects every exit on a clicked line and moves the focus into the canvas so Backspace and Delete turn on', () => {
    const { actions, canvas, edges } = lineSetup(approvalFlow);
    const clicked = declined(edges());
    expect(resolveDeleteKeyCode({ editable: true, interactiveDelete: true, canvasFocused: false })).toBeNull();
    actions.select(clicked.id);
    expect(canvas.focus).toHaveBeenCalledTimes(1);
    expect(canvas.focus).toHaveBeenCalledWith({ preventScroll: true });
    const selected = edges().filter(edge => edge.selected);
    expect(selected.map(edge => edge.sourceHandle).sort()).toEqual(['expired', 'rejected']);
    const canvasFocused = isCanvasDeleteTarget(canvas.element as unknown as Element, canvas.element);
    expect(resolveDeleteKeyCode({ editable: true, interactiveDelete: true, canvasFocused })).toEqual(['Backspace', 'Delete']);
    expect(canvasSource).toContain('tabIndex={-1}');
    expect(canvasSource).toContain('onEdgeClick={(_, edge) => lineActions.select(edge.id)}');
  });

  it('removes the selected line with Delete in one undo step', () => {
    const { actions, edges, nodes } = lineSetup(approvalFlow);
    actions.select(declined(edges()).id);
    const pressed = edges().filter(edge => edge.selected).slice(0, 1).map(edge => edge.id);
    const next = applyCanvasDelete({ nodes, edges: edges(), flow: approvalFlow, deletedNodeIds: new Set(), deletedEdgeIds: actions.expand(pressed) })!;
    expect(next.edges.some(edge => edge.from === 'ask_owner' && edge.to === 'notify_team')).toBe(false);
    expect(next.edges).toHaveLength(approvalFlow.edges.length - 2);
    expect(next.nodes.map(node => node.id)).toEqual(approvalFlow.nodes.map(node => node.id));
    const history = pushHistory(createHistory(approvalFlow), next);
    expect(history.past).toHaveLength(1);
    expect(undoHistory(history).present).toEqual(approvalFlow);
    expect(canvasSource).toContain('deletedEdgeIds: lineActions.expand(deletedEdges.map(edge => edge.id))');
  });

  it('removes the line with the "Remove line" button in one undo step and keeps the focus in the canvas', () => {
    const { actions, canvas, commit, edges } = lineSetup(approvalFlow);
    const clicked = declined(edges());
    actions.select(clicked.id);
    const onRemove = vi.fn((edgeId: string) => actions.remove(edgeId));
    const button = EdgeRemoveButton({ at: { x: 10, y: 20 }, onRemove: () => onRemove(clicked.id) });
    expect(button.props['aria-label']).toBe(REMOVE_LINE_LABEL);
    expect(REMOVE_LINE_LABEL).toBe('Remove line');
    expect(button.props.className).toContain('nodrag');
    expect(button.props.className).toContain('nopan');
    const stopPropagation = vi.fn();
    button.props.onClick({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    const next = commit.mock.calls[0]![0] as StudioFlow;
    expect(next.edges.filter(edge => edge.from === 'ask_owner').map(edge => edge.port)).toEqual(['approved']);
    expect(edges().some(edge => edge.source === 'ask_owner' && edge.target === 'notify_team')).toBe(false);
    expect(undoHistory(pushHistory(createHistory(approvalFlow), next)).present).toEqual(approvalFlow);
    expect(canvas.focus).toHaveBeenCalledTimes(2);
  });

  it('shows "Remove line" only on a selected line while editing, right beside its +', () => {
    expect(edgeSource).toContain('const showRemove = Boolean(primary && selected && data?.editing && onRemove);');
    expect(canvasSource).toContain('...(deleteEnabled ? { onRemove: removeLine } : {})');
    const horizontal = removeButtonSpot([{ x: 0, y: 36 }, { x: 200, y: 36 }], { x: 120, y: 36 });
    expect(horizontal).toEqual({ x: 120, y: 36 - PLUS_HIT_SIZE });
    const vertical = removeButtonSpot([{ x: 36, y: 0 }, { x: 36, y: 200 }], { x: 36, y: 120 });
    expect(vertical).toEqual({ x: 36 + PLUS_HIT_SIZE, y: 120 });
    expect(removeButtonSpot([{ x: 0, y: 0 }, { x: 100, y: 0 }], undefined)).toEqual({ x: 50, y: 0 });
    expect(Math.hypot(horizontal.x - 120, horizontal.y - 36)).toBe(PLUS_HIT_SIZE);
    expect(css).toContain('.studio-edge-remove {');
  });

  it('treats every exit of a merged line as one line', () => {
    const { lineByEdge, edges } = lineSetup(approvalFlow);
    const ids = edges().map(edge => edge.id);
    const same = edgesOnSameLine(declined(edges()).id, ids, lineByEdge);
    expect([...same].map(id => edges().find(edge => edge.id === id)!.sourceHandle).sort()).toEqual(['expired', 'rejected']);
    expect(edgesOnSameLine('missing', ids, lineByEdge)).toEqual(new Set(['missing']));
  });
});

const SWITCH_CASES = ['Gold', 'Silver', 'Bronze', 'New'];

function switchFlow(cases: readonly string[], connected: readonly string[]): StudioFlow {
  const targets = connected.map(port => ({ id: `to_${port.toLowerCase()}`, type: 'connect_tool', tool: 'commerce.tag_customer' }));
  return flowOf(
    [{ id: 'route', type: 'switch', cases: [...cases] }, ...targets],
    [['start', 'out', 'route'], ...connected.map((port, i) => ['route', port, targets[i]!.id] as [string, string, string])],
  );
}

function subsets<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let mask = 1; mask < (1 << items.length) - 1; mask++) out.push(items.filter((_, i) => mask & (1 << i)));
  return out;
}

function partlyConnectedSteps(): { name: string; flow: StudioFlow }[] {
  const route = { strategy: 'route' };
  const steps: { step: StudioNode; ports: string[] }[] = [
    { step: { id: 'route', type: 'switch', cases: [...SWITCH_CASES] }, ports: [...SWITCH_CASES, 'default'] },
    { step: { id: 'route', type: 'switch', cases: SWITCH_CASES.slice(0, 3) }, ports: [...SWITCH_CASES.slice(0, 3), 'default'] },
    { step: { id: 'route', type: 'switch', cases: SWITCH_CASES.slice(0, 2) }, ports: [...SWITCH_CASES.slice(0, 2), 'default'] },
    { step: { id: 'route', type: 'approval', onError: route } as StudioNode, ports: ['approved', 'rejected', 'expired', 'error'] },
    { step: { id: 'route', type: 'approval' }, ports: ['approved', 'rejected', 'expired'] },
    { step: { id: 'route', type: 'branch', onError: route } as StudioNode, ports: ['true', 'false', 'error'] },
    { step: { id: 'route', type: 'hold_until', onError: route } as StudioNode, ports: ['matched', 'timeout', 'error'] },
  ];
  return steps.flatMap(({ step, ports }) =>
    subsets(ports).map(connected => {
      const targets = connected.map(port => ({ id: `to_${port.toLowerCase()}`, type: 'connect_tool', tool: 'commerce.tag_customer' }));
      return {
        name: `${step.type}${step.onError ? '+error' : ''}(${ports.length}) connected ${connected.join(',')}`,
        flow: flowOf([step, ...targets], [['start', 'out', 'route'], ...connected.map((port, i) => ['route', port, targets[i]!.id] as [string, string, string])]),
      };
    }),
  );
}

function boxAround(point: FlowPoint, width: number, height: number): FlowRect {
  return { x: point.x - width / 2, y: point.y - height / 2, width, height };
}

function siblingProblems(geometry: FlowGeometry): string[] {
  const problems: string[] = [];
  for (const open of geometry.lines.filter(line => line.open)) {
    const boxes: [string, FlowRect][] = [];
    if (open.plusAt) boxes.push(['+', boxAround(open.plusAt, PLUS_HIT_SIZE, PLUS_HIT_SIZE)]);
    if (open.labelAt && open.label) boxes.push(['label', boxAround(open.labelAt, open.labelWidth, LABEL_HEIGHT)]);
    for (const other of geometry.lines) {
      if (other === open || other.from !== open.from) continue;
      for (let k = 1; k < other.points.length; k++) {
        for (const [what, box] of boxes) if (segmentHitsRect(other.points[k - 1]!, other.points[k]!, box)) problems.push(`${what} of ${open.id} on ${other.id}`);
      }
      if (other.open && other.plusAt && open.plusAt && rectsOverlap(boxAround(open.plusAt, PLUS_HIT_SIZE, PLUS_HIT_SIZE), boxAround(other.plusAt, PLUS_HIT_SIZE, PLUS_HIT_SIZE))) problems.push(`+ of ${open.id} over + of ${other.id}`);
    }
  }
  return problems;
}

function nearestPlusOwner(geometry: FlowGeometry, line: FlowLine): string | undefined {
  let best: FlowLine | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const other of geometry.lines) {
    if (!other.plusAt) continue;
    const distance = Math.hypot(other.plusAt.x - line.labelAt!.x, other.plusAt.y - line.labelAt!.y);
    if (distance < bestDistance) {
      best = other;
      bestDistance = distance;
    }
  }
  return best?.id;
}

describe('Wave 5A slice 2 open exits of a partly connected switch', () => {
  it('keeps the + under "Bronze" on Bronze alone with two exits connected, top to bottom and left to right', () => {
    for (const direction of DIRECTIONS) {
      for (const connected of subsets([...SWITCH_CASES, 'default']).filter(set => set.length === 2)) {
        const flow = switchFlow(SWITCH_CASES, connected);
        const { geometry } = geometryFor(flow, direction);
        const context = `${direction} connected ${connected.join(',')}`;
        expect(siblingProblems(geometry), context).toEqual([]);
        expect(collisionReport(flow, direction), context).toEqual([]);
        for (const open of geometry.lines.filter(line => line.open && line.label)) {
          expect(open.ports, context).toHaveLength(1);
          expect(nearestPlusOwner(geometry, open), `${context} ${open.label}`).toBe(open.id);
        }
        if (connected.includes('Bronze')) continue;
        const bronze = geometry.lines.find(line => line.open && line.ports[0] === 'Bronze')!;
        expect(bronze.label).toBe('Bronze');
        expect(bronze.plusAt, context).toBeDefined();
        const plus = boxAround(bronze.plusAt!, PLUS_HIT_SIZE, PLUS_HIT_SIZE);
        for (const other of geometry.lines.filter(line => line !== bronze)) {
          for (let k = 1; k < other.points.length; k++) expect(segmentHitsRect(other.points[k - 1]!, other.points[k]!, plus), `${context} + under Bronze on ${other.id}`).toBe(false);
        }
      }
    }
    const mixed = switchFlow(SWITCH_CASES, ['Gold', 'default']);
    const { geometry } = geometryFor(mixed, 'down');
    const bronze = geometry.lines.find(line => line.open && line.ports[0] === 'Bronze')!;
    const anythingElse = geometry.lines.find(line => line.ports.includes('default'))!;
    expect(anythingElse.open).toBe(false);
    expect(nearestPlusOwner(geometry, bronze)).toBe(bronze.id);
  });

  it('finds zero collisions in all 82 partly connected step combinations in both directions', () => {
    const combos = partlyConnectedSteps();
    expect(combos).toHaveLength(82);
    const failures: string[] = [];
    for (const { name, flow } of combos) {
      for (const direction of DIRECTIONS) {
        const { geometry } = geometryFor(flow, direction);
        for (const problem of [...collisionReport(flow, direction), ...siblingProblems(geometry)]) failures.push(`${name} ${direction}: ${problem}`);
        for (const open of geometry.lines.filter(line => line.open && line.label)) {
          if (nearestPlusOwner(geometry, open) !== open.id) failures.push(`${name} ${direction}: + nearest ${open.label} belongs to another exit`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('Wave 5A slice 2 open exits go further across only', () => {
  it('puts every open exit of a five-exit switch on a positive lane in table order with "Anything else" last', () => {
    const flow = switchFlow(SWITCH_CASES, []);
    for (const direction of DIRECTIONS) {
      const { positions, geometry } = geometryFor(flow, direction);
      const fromCross = (direction === 'right' ? positions.route!.y : positions.route!.x) + STEP_SIZE / 2;
      const open = geometry.lines.filter(line => line.open && line.from === 'route');
      expect(open.map(line => line.ports[0]), direction).toEqual([...SWITCH_CASES, 'default']);
      const lanes = open.map(line => openExitLane(line, fromCross, direction));
      expect(lanes[0], direction).toBe(0);
      for (let i = 1; i < lanes.length; i++) {
        expect(lanes[i]!, `${direction} ${open[i]!.label}`).toBeGreaterThan(0);
        expect(lanes[i]!, `${direction} ${open[i]!.label}`).toBeGreaterThan(lanes[i - 1]!);
      }
      expect(open[open.length - 1]!.label).toBe('Anything else');
      expect(Math.max(...lanes)).toBe(lanes[lanes.length - 1]);
      for (const line of open) {
        const end = line.points[line.points.length - 1]!;
        if (direction === 'right') expect(end.y, `${direction} ${line.label}`).toBeGreaterThanOrEqual(fromCross);
        else expect(end.x, `${direction} ${line.label}`).toBeGreaterThanOrEqual(fromCross);
      }
      expect(siblingProblems(geometry), direction).toEqual([]);
      expect(collisionReport(flow, direction), direction).toEqual([]);
    }
    expect(edgeLayoutSource).not.toContain('lanes.push(k, -k)');
  });

  it('never sends an open exit up or to the left in any shipped template', () => {
    for (const { slug, flow } of fixtures) {
      for (const direction of DIRECTIONS) {
        const { positions, geometry } = geometryFor(flow, direction);
        for (const line of geometry.lines.filter(entry => entry.open)) {
          const from = positions[line.from]!;
          const fromCross = (direction === 'right' ? from.y : from.x) + STEP_SIZE / 2;
          expect(openExitLane(line, fromCross, direction), `${slug} ${direction} ${line.id}`).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});

function openingPositions(flow: StudioFlow, direction: FlowDirection): Record<string, FlowPoint> {
  const source = direction === 'right' ? flow : switchFlowDirection(flow, direction);
  const positions: Record<string, FlowPoint> = Object.create(null);
  for (const node of flowToReactFlow(source, { direction }).nodes) if (node.data.kind !== 'note') positions[node.id] = node.position;
  return positions;
}

function onScreen(rect: FlowRect, viewport: { x: number; y: number; zoom: number }, size: { width: number; height: number }): boolean {
  const left = viewport.x + rect.x * viewport.zoom;
  const top = viewport.y + rect.y * viewport.zoom;
  const right = left + rect.width * viewport.zoom;
  const bottom = top + rect.height * viewport.zoom;
  return left >= -0.5 && top >= -0.5 && right <= size.width + 0.5 && bottom <= size.height + 0.5;
}

describe('Wave 5A slice 2 Fit counts open ends and "Ends here"', () => {
  const sizes = [
    { width: 1440, height: 900 },
    { width: 1200, height: 800 },
  ];

  it('includes every open stub, label, + and "Ends here" in the fitted bounds', () => {
    const { positions, geometry } = geometryFor(switchFlow(SWITCH_CASES, []), 'right');
    const bounds = computeFitBounds(geometry, positions)!;
    for (const line of geometry.lines.filter(entry => entry.open)) {
      const words = openEndWordsRect('right', line.endAt!);
      expect(words.x + words.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(words.y + words.height).toBeLessThanOrEqual(bounds.y + bounds.height);
      expect(words.y).toBeGreaterThanOrEqual(bounds.y);
    }
  });

  it('never clips "Ends here" when any of the 18 shipped templates opens, in both directions at 1440 x 900', () => {
    expect(templates).toHaveLength(18);
    for (const { slug, flow } of templates) {
      for (const direction of DIRECTIONS) {
        const positions = openingPositions(flow, direction);
        const geometry = computeFlowGeometry(flow, positions, direction);
        for (const size of sizes) {
          const viewport = resolveFitViewport(computeFitBounds(geometry, positions), size, false)!;
          expect(viewport.zoom).toBeLessThanOrEqual(1);
          for (const line of geometry.lines.filter(entry => entry.open && entry.endAt)) {
            const context = `${slug} ${direction} ${size.width}x${size.height} ${line.id}`;
            expect(onScreen(openEndWordsRect(direction, line.endAt!), viewport, size), context).toBe(true);
            expect(onScreen(openEndRect(direction, line.endAt!), viewport, size), context).toBe(true);
            if (line.labelAt && line.label) expect(onScreen(boxAround(line.labelAt, line.labelWidth, LABEL_HEIGHT), viewport, size), context).toBe(true);
          }
          for (const position of Object.values(positions)) for (const rect of stepObstacles(position, direction)) expect(onScreen(rect, viewport, size), `${slug} ${direction}`).toBe(true);
        }
      }
    }
    expect(canvasSource).not.toMatch(/\n\s+fitView\n/);
    expect(canvasSource).toContain('onFit={() => fitFlow({ animate: true, withToast: toastCurrent })}');
  });
});

describe('Wave 5A slice 2 Escape from the picker after a +', () => {
  it('returns the focus to the + that opened the picker when Escape closes it without adding', () => {
    const line = geometryFor(approvalFlow, 'right').geometry.lines.find(entry => entry.to === 'release_order')!;
    const key = plusFocusKey(line.id);
    const button = EdgePlusButton({ line, fromTitle: 'Ask owner', onClick: () => undefined })!;
    expect(button.props['data-focus-key']).toBe(key);
    const plus = { focus: vi.fn() };
    const root = { querySelector: vi.fn((selector: string) => (selector === focusKeySelector(key) ? plus : null)) };
    expect(shouldReturnPickerFocus({ returnKey: key, added: false, activeIsLost: true })).toBe(true);
    expect(returnFocusToKey(root, key)).toBe(true);
    expect(plus.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(shouldReturnPickerFocus({ returnKey: key, added: true, activeIsLost: true })).toBe(false);
    expect(shouldReturnPickerFocus({ returnKey: key, added: false, activeIsLost: false })).toBe(false);
    expect(shouldReturnPickerFocus({ returnKey: null, added: false, activeIsLost: true })).toBe(false);
    expect(returnFocusToKey(root, 'plus:missing')).toBe(false);
    expect(focusKeySelector('plus:a>"b"')).toBe('[data-focus-key="plus:a>\\"b\\""]');
    expect(canvasSource).toContain('const returnFocusKey = plusFocusKey(line.id);');
    expect(workspaceSource).toContain('onClose={dismissPicker}');
    expect(workspaceSource).toContain('if (shouldReturnPickerFocus({ returnKey, added: false, activeIsLost })) returnFocusToKey(document, returnKey);');
  });
});

describe('Wave 5A slice 2 direction message placement', () => {
  it('sits at the top center edge and the fit after a switch leaves room so it never covers Start', () => {
    expect(TOAST_CLEARANCE).toBeGreaterThanOrEqual(TOAST_TOP_OFFSET + TOAST_HEIGHT);
    expect(canvasSource).toContain('<Panel position="top-center" className="studio-canvas-toast nokey" role="status" aria-live="polite" style={{ marginTop: TOAST_TOP_OFFSET }}>');
    expect(canvasSource).toContain('fitViewport({ animate: true, withToast: true });');
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 640 }]) {
      expect(resolveFitPadding(size, true).top).toBeGreaterThanOrEqual(TOAST_CLEARANCE);
      for (const { slug, flow } of templates) {
        for (const direction of DIRECTIONS) {
          const switched = switchFlowDirection(flow, direction);
          const positions = layoutFlow(switched, direction);
          const viewport = resolveFitViewport(computeFitBounds(computeFlowGeometry(switched, positions, direction), positions), size, true)!;
          const start = positions[switched.trigger.id]!;
          expect(viewport.y + start.y * viewport.zoom, `${slug} ${direction}`).toBeGreaterThanOrEqual(TOAST_TOP_OFFSET + TOAST_HEIGHT);
        }
      }
    }
  });
});

it('draws legacy lines along the majority of connected steps without storing a direction', async () => {
  const { canvasDirection } = await import('../edge-layout');
  const template = templates[0]!.flow;
  const before = structuredClone(template);
  expect(canvasDirection(template)).toBe('right');
  expect(template).toEqual(before);
  const flow = flowOf([{ id: 'fork', type: 'branch' }, { id: 'yes', type: 'noop' }, { id: 'no', type: 'noop' }],
    [['start', 'out', 'fork'], ['fork', 'true', 'yes'], ['fork', 'false', 'no']]);
  flow.ui = { positions: { start: { x: 0, y: 0 }, fork: { x: 0, y: 300 }, yes: { x: 80, y: 600 }, no: { x: -80, y: 600 } } };
  expect(canvasDirection(flow)).toBe('down');
  flow.ui.positions = { ...flow.ui.positions, yes: { x: 300, y: 420 }, no: { x: 300, y: 180 } };
  expect(canvasDirection(flow)).toBe('right');
  expect(flow.ui.direction).toBeUndefined();
  flow.ui.direction = 'down';
  expect(canvasDirection(flow)).toBe('down');
});
