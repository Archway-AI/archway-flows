import { readFileSync } from 'node:fs';
import { flowDefinitionSchema } from '@archwayai/flows-config';
import { listFlowTemplates } from '@archwayai/flows-extensions';
import { ReactFlowProvider, type Node, type NodeProps } from '@xyflow/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CANVAS_SNAP_GRID,
  describeDirectionSwitch,
  DIRECTION_CHOICES,
  mapEdgesToLines,
  nextFocusEntry,
} from '../../components/FlowCanvas';
import {
  buildPlusAriaLabel,
  EdgeLabelPill,
  EdgePlusButton,
  OpenExitsView,
  PLUS_MIN_ZOOM,
} from '../../components/FlowEdge';
import { describeFlowStep, FlowNodeCard } from '../../components/FlowNodeCard';
import {
  buildRoundedPath,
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
  type FlowPoint,
} from '../edge-layout';
import { exportStudioConfig, planStudioConfig } from '../gitops';
import { applyAutoLayoutToFlow, flowToReactFlow, insertNodeIntoFlow, reactFlowToFlow, switchFlowDirection, type StudioGraphNode } from '../graph';
import { createHistory, pushHistory, undoHistory } from '../history';
import { resolvePickerItems } from '../palette';
import type { PaletteItem, StudioFlow, StudioNode } from '../types';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../../studio.css');
const canvasSource = read('../../components/FlowCanvas.tsx');
const edgeSource = read('../../components/FlowEdge.tsx');
const cardSource = read('../../components/FlowNodeCard.tsx');
const workspaceSource = read('../../components/FlowsStudioWorkspace.tsx');
const designDoc = read('../../../../../DESIGN.md');

const DIRECTIONS: readonly FlowDirection[] = ['right', 'down'];

function cssRule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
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

function collisionReport(flow: StudioFlow, direction: FlowDirection): string[] {
  const { positions, geometry } = geometryFor(flow, direction);
  const ids = Object.keys(positions);
  const problems: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = stepObstacles(positions[ids[i]!]!, direction);
      const b = stepObstacles(positions[ids[j]!]!, direction);
      if (a.some(left => b.some(right => rectsOverlap(left, right)))) problems.push(`step ${ids[i]} over ${ids[j]}`);
    }
  }
  for (const line of geometry.lines) {
    for (let k = 1; k < line.points.length; k++) {
      for (const id of ids) {
        for (const rect of stepObstacles(positions[id]!, direction)) {
          if (segmentHitsRect(line.points[k - 1]!, line.points[k]!, rect)) problems.push(`line ${line.id} through ${id}`);
        }
      }
    }
    if (line.label && line.labelAt && !line.labelShared) {
      const box = { x: line.labelAt.x - line.labelWidth / 2, y: line.labelAt.y - LABEL_HEIGHT / 2, width: line.labelWidth, height: LABEL_HEIGHT };
      for (const id of ids) for (const rect of stepObstacles(positions[id]!, direction)) if (rectsOverlap(box, rect)) problems.push(`label ${line.id} over ${id}`);
    }
  }
  return [...new Set(problems)];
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
    expect(DIRECTION_METRICS.down).toEqual({ lane: 300, plainGap: 48, split: 24 });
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

  it('treats missing or unknown directions as left to right and remembers new flows only', () => {
    expect(normalizeFlowDirection(undefined)).toBe('right');
    expect(normalizeFlowDirection('sideways')).toBe('right');
    expect(normalizeFlowDirection('down')).toBe('down');
    expect(resolveFlowDirection(flowOf([], []))).toBe('right');
    expect(resolveFlowDirection(flowOf([], []), 'down')).toBe('down');
    expect(resolveFlowDirection(flowOf([], [], { ui: { direction: 'sideways' } }), 'down')).toBe('down');
    expect(resolveFlowDirection(flowOf([], [], { ui: { positions: { start: { x: 0, y: 0 } } } }), 'down')).toBe('right');
    expect(resolveFlowDirection(flowOf([], [], { ui: { direction: 'down', positions: { start: { x: 0, y: 0 } } } }))).toBe('down');
    expect(readPreferredFlowDirection()).toBe('right');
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
      ui: { positions: { start: { x: 0, y: 0 }, step_a: { x: 200, y: 16 }, step_b: { x: 400, y: 0 }, step_c: { x: 600, y: 40 }, side_note: { x: 400, y: 400 } } },
    };
    const result = insertNodeIntoFlow(arranged, { id: 'new_step', type: 'transform' }, { source: { nodeId: 'step_a', port: 'out', target: 'step_b' } });
    const positions = result.flow.ui!.positions!;
    expect(positions.new_step).toEqual({ x: 400, y: 0 });
    const room = STEP_SIZE + DIRECTION_METRICS.right.plainGap;
    expect(positions.step_b).toEqual({ x: 400 + room, y: 0 });
    expect(positions.step_c).toEqual({ x: 600 + room, y: 40 });
    expect(positions.start).toEqual({ x: 0, y: 0 });
    expect(positions.step_a).toEqual({ x: 200, y: 16 });
    expect(positions.side_note).toEqual({ x: 400, y: 400 });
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
    expect(cssRule('.studio-step-words')).toContain('background-color: var(--ds-subtle)');
    expect(cssRule('.studio-flow-node')).toContain('width: 72px');
  });

  it('rounds the side of Start where the flow begins', () => {
    expect(cssRule('.studio-flow-node.is-shape-start')).toContain('border-radius: 36px 16px 16px 36px');
    expect(cssRule('.studio-flow-node.is-shape-start.is-dir-down')).toContain('border-radius: 36px 36px 16px 16px');
    const start = renderStep({ id: 'start', type: 'manual' }, { kind: 'trigger', direction: 'down' });
    expect(start).toContain('is-dir-down is-shape-start');
  });

  it('lets all exits leave from one handle point and drops the floating + beside the step', () => {
    const html = renderStep({ id: 'ask', type: 'approval' }, { ports: ['approved', 'rejected', 'expired'], direction: 'right' });
    expect(html.match(/react-flow__handle-right/g)).toHaveLength(3);
    expect(html).not.toMatch(/style="top:/);
    expect(cardSource).not.toContain('studio-node-add');
    expect(css).not.toContain('.studio-node-add');
  });

  it('measures the words box from Section 3 for collision checks', () => {
    expect(stepIconRect({ x: 0, y: 0 })).toEqual({ x: 0, y: 0, width: 72, height: 72 });
    expect(stepWordsRect({ x: 0, y: 0 }, 'right')).toEqual({ x: -39, y: 82, width: 150, height: 70 });
    expect(stepWordsRect({ x: 0, y: 0 }, 'down')).toEqual({ x: 84, y: 0, width: 190, height: 72 });
  });
});

describe('Wave 5A slice 2 direction switch, snap and Tidy up', () => {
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
    expect(canvasSource).toMatch(/\{editable &&\s*DIRECTION_CHOICES\.map/);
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

  it('opens saved positions untouched and unsaved-free in both directions', () => {
    for (const { slug, flow } of templates) {
      const before = structuredClone(flow);
      expect(resolveFlowDirection(flow, 'down'), slug).toBe('right');
      for (const direction of DIRECTIONS) {
        const { nodes, edges } = flowToReactFlow(flow, { direction });
        for (const node of nodes.filter(entry => entry.data.kind !== 'note')) expect(node.position, `${slug}:${node.id}`).toEqual(flow.ui!.positions![node.id]);
        expect(reactFlowToFlow(nodes, edges, flow)).toEqual(before);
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

  it('wires Tidy up to arrange the flow in its direction in one undo step', () => {
    const down = { ...arranged, ui: { ...arranged.ui, direction: 'down' } };
    const tidied = applyAutoLayoutToFlow(down);
    expect(tidied.ui?.positions).toEqual(layoutFlow(down, 'down'));
    expect(tidied.ui?.notes).toEqual(arranged.ui?.notes);
    expect(workspaceSource).toContain('aria-label="Tidy up"');
    expect(workspaceSource).toMatch(/function handleAutoLayout\(\) \{\s*if \(!editable\) return;\s*commitFlow\(applyAutoLayoutToFlow\(flow\)\);/);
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
    for (const phrase of ['ui.direction', 'Tidy up', 'Ends here', 'Declined or no answer', 'snapGrid', '8 px corner radius']) {
      expect(designDoc, phrase).toContain(phrase);
    }
  });
});
