import { readFileSync } from 'node:fs';
import { listFlowTemplates } from '@archwayai/flows-extensions';
import { ReactFlowProvider, type Node, type NodeProps } from '@xyflow/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FIT_VIEW_OPTIONS } from '../../components/FlowCanvas';
import {
  classifyFlowStep,
  describeCondition,
  describeFlowStep,
  detectMessageChannel,
  EXTERNAL_SERVICE_PREFIXES,
  buildStepAriaLabel,
  buildStepDetail,
  FlowNodeCard,
  formatWaitDuration,
  resolveStepState,
  STEP_ICON_SIZE,
  type StepStateInput,
} from '../../components/FlowNodeCard';
import {
  computeAutoLayout,
  flowToReactFlow,
  LAYER_SPACING_X,
  reactFlowToFlow,
  STEP_FOOTPRINT_HEIGHT,
  STEP_FOOTPRINT_WIDTH,
  STEP_LABEL_GAP,
  STEP_LABEL_WIDTH,
} from '../graph';
import type { StudioFlow } from '../types';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../../studio.css');
const cardSource = read('../../components/FlowNodeCard.tsx');
const canvasSource = read('../../components/FlowCanvas.tsx');

function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('}', start));
}

type CardData = Record<string, unknown> & { definition: Record<string, unknown>; kind: string; ports: string[] };

function renderStep(definition: Record<string, unknown>, extra: Partial<CardData> = {}, selected = false): string {
  const data: CardData = {
    definition,
    kind: extra.kind ?? (definition.type === 'trigger' ? 'trigger' : 'node'),
    ports: extra.ports ?? ['out'],
    isTerminal: true,
    ...extra,
  };
  const props = { id: String(definition.id), data, selected } as unknown as NodeProps<Node<CardData>>;
  return renderToStaticMarkup(
    <ReactFlowProvider>
      <FlowNodeCard {...props} />
    </ReactFlowProvider>,
  );
}

const templates = listFlowTemplates();

describe('Wave 5A slice 1 tokens', () => {
  const lightBlock = css.slice(css.indexOf('.studio-canvas {\n  --studio-start'), css.indexOf('}', css.indexOf('.studio-canvas {\n  --studio-start')));
  const darkSelector = "[data-ds-mode='dark'] .studio-canvas,\n.studio-canvas[data-ds-mode='dark'] {";
  const darkBlock = css.slice(css.indexOf(darkSelector), css.indexOf('}', css.indexOf(darkSelector)));

  it('defines the seven studio tokens with the light and dark values from the spec', () => {
    const light: Record<string, string> = {
      'studio-start': '#1c1917',
      'studio-start-icon': '#ffffff',
      'studio-rule': 'color-mix(in srgb, var(--ds-line-strong) 16%, var(--ds-card))',
      'studio-ledger': '#1c1917',
      'studio-channel-email': 'var(--ds-app-campaigns)',
      'studio-channel-text': '#b75787',
      'studio-channel-push': '#d9ccf2',
    };
    const dark: Record<string, string> = {
      ...light,
      'studio-start': '#09090b',
      'studio-start-icon': '#fafaf9',
      'studio-ledger': '#52525b',
    };
    expect(Object.keys(light)).toHaveLength(7);
    for (const [token, value] of Object.entries(light)) expect(lightBlock).toContain(`--${token}: ${value};`);
    for (const [token, value] of Object.entries(dark)) expect(darkBlock).toContain(`--${token}: ${value};`);
  });

  it('borders Start in dark mode, push in both modes and every channel tile in dark mode', () => {
    expect(rule('.studio-flow-node.is-shape-message.is-channel-push .studio-node-tile')).toContain('border-color: var(--ds-line-strong);');
    const darkBorders = css.slice(0, css.indexOf('  border-color: var(--ds-line-strong);\n}', css.indexOf(":where([data-ds-mode='dark'] .studio-canvas")));
    const darkRule = darkBorders.slice(darkBorders.lastIndexOf('}') + 1);
    for (const shape of ['is-shape-start', 'is-shape-message.is-channel-email', 'is-shape-message.is-channel-text', 'is-shape-message.is-channel-push']) {
      expect(darkRule).toContain(`:where([data-ds-mode='dark'] .studio-canvas, .studio-canvas[data-ds-mode='dark']) .studio-flow-node.${shape} .studio-node-tile`);
    }
  });

  it('keeps hex colors out of the step and canvas components', () => {
    for (const source of [cardSource, canvasSource]) expect(source).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(cardSource).not.toMatch(/<img|\.svg['"]|\.png['"]/);
  });
});

describe('Wave 5A slice 1 step shapes', () => {
  it('renders Start as a 72 px tile round on the starting side with a 30 px icon', () => {
    const html = renderStep({ id: 'on_signup', type: 'connections_event', eventName: 'profile_created' }, { kind: 'trigger' });
    expect(html).toContain('data-step-shape="start"');
    expect(html).toContain('width="30"');
    expect(rule('.studio-flow-node.is-shape-start')).toContain('border-radius: 36px 16px 16px 36px;');
    const start = rule('.studio-flow-node.is-shape-start .studio-node-tile');
    expect(start).toContain('background-color: var(--studio-start);');
    expect(start).toContain('color: var(--studio-start-icon);');
  });

  it('renders Check as a hexagon outline with a 28 px icon and a selection ring that follows it', () => {
    const html = renderStep({ id: 'route_check', type: 'branch', condition: { op: 'gt', path: 'trigger.total', value: 500 } }, { ports: ['true', 'false'] }, true);
    expect(html).toContain('data-step-shape="check"');
    expect(html).toMatch(/<polygon class="studio-check-shape" points="[^"]+"/);
    expect(html).toMatch(/<polygon class="studio-check-ring" points="[^"]+"/);
    expect(html).toContain('width="28"');
    expect(rule('.studio-check-shape')).toMatch(/fill: var\(--ds-card\);\s*stroke: var\(--ds-line-strong\);\s*stroke-width: 1\.25;/);
    expect(rule('.studio-flow-node.is-shape-check.is-selected')).toContain('outline: none;');
    expect(rule('.studio-flow-node.is-shape-check.is-selected .studio-check-ring')).toContain('stroke: var(--studio-node-selected);');
  });

  it('renders Wait or rule as a circle in the rule color with the clock only for wait and hold_until', () => {
    const wait = renderStep({ id: 'pause', type: 'wait', durationSec: 3600 });
    const hold = renderStep({ id: 'hold', type: 'hold_until' });
    const sort = renderStep({ id: 'order_rows', type: 'sort' });
    for (const html of [wait, hold, sort]) {
      expect(html).toContain('data-step-shape="wait"');
      expect(html).toContain('width="30"');
    }
    expect(wait).toContain('lucide-clock');
    expect(hold).toContain('lucide-clock');
    expect(sort).not.toContain('lucide-clock');
    expect(rule('.studio-flow-node.is-shape-wait')).toContain('border-radius: 50%;');
    expect(rule('.studio-flow-node.is-shape-wait .studio-node-tile')).toContain('background-color: var(--studio-rule);');
  });

  it('renders Message tiles in the channel color with white icons and a dark icon on push', () => {
    expect(detectMessageChannel('campaigns_send_email')).toBe('email');
    expect(detectMessageChannel('campaigns_send_sms')).toBe('text');
    expect(detectMessageChannel('campaigns_send_push_notification')).toBe('push');
    expect(detectMessageChannel('campaigns_send_message')).toBeUndefined();
    const email = renderStep({ id: 'welcome_mail', type: 'connect_tool', tool: 'campaigns_send_email' });
    const text = renderStep({ id: 'welcome_text', type: 'connect_tool', tool: 'campaigns_send_sms' });
    const push = renderStep({ id: 'welcome_push', type: 'connect_tool', tool: 'campaigns_send_push' });
    const unclear = renderStep({ id: 'welcome_any', type: 'connect_tool', tool: 'campaigns_send_message' });
    expect(email).toContain('is-channel-email');
    expect(text).toContain('is-channel-text');
    expect(push).toContain('is-channel-push');
    expect(unclear).toContain('data-step-shape="message"');
    expect(unclear).not.toContain('is-channel-');
    expect(unclear).toContain('aui-app-icon');
    expect(rule('.studio-flow-node.is-shape-message .studio-node-tile')).toContain('color: var(--ds-app-glyph);');
    expect(rule('.studio-flow-node.is-shape-message.is-channel-email .studio-node-tile')).toContain('background-color: var(--studio-channel-email);');
    expect(rule('.studio-flow-node.is-shape-message.is-channel-text .studio-node-tile')).toContain('background-color: var(--studio-channel-text);');
    const pushRule = rule('.studio-flow-node.is-shape-message.is-channel-push .studio-node-tile');
    expect(pushRule).toContain('background-color: var(--studio-channel-push);');
    expect(pushRule).toContain('color: var(--studio-start);');
  });

  it('renders Action tiles with a 38 px app icon or a 22 px semibold two-letter mark for outside services', () => {
    const app = renderStep({ id: 'tag_buyer', type: 'connect_tool', tool: 'commerce_add_order_tag' });
    expect(app).toContain('data-step-shape="action"');
    expect(app).toContain('aui-app-icon');
    expect(rule('.studio-step-app-icon .aui-app-icon')).toMatch(/width: 38px;\s*height: 38px;/);
    for (const [prefix, , mark] of EXTERNAL_SERVICE_PREFIXES) {
      const html = renderStep({ id: `post_${prefix}`, type: 'connect_tool', tool: `${prefix}_do_thing` });
      expect(html).toContain(`<span class="studio-step-service-mark" aria-hidden="true">${mark}</span>`);
    }
    const mark = rule('.studio-step-service-mark');
    expect(mark).toContain('font-size: 22px;');
    expect(mark).toContain('font-weight: 600;');
    expect(rule('.studio-flow-node')).toContain('border-radius: 16px;');
    const tile = rule('.studio-node-tile');
    expect(tile).toContain('border: 1px solid var(--ds-line);');
    expect(tile).toContain('background-color: var(--ds-card);');
  });

  it('renders Approval as a white tile with a 44 px Action Ledger icon in the ledger color', () => {
    const html = renderStep({ id: 'review_gate', type: 'approval' }, { ports: ['approved', 'rejected', 'expired'] });
    expect(html).toContain('data-step-shape="approval"');
    expect(html).toContain('studio-step-app-icon is-ledger');
    const ledger = rule('.studio-step-app-icon.is-ledger .aui-app-icon');
    expect(ledger).toMatch(/width: 44px;\s*height: 44px;/);
    expect(ledger).toContain('background-color: var(--studio-ledger);');
  });

  it('renders End as an 8 px square and a word, filled for Done and outlined for Exit, with the target handle kept', () => {
    const done = renderStep({ id: 'finish', type: 'noop' }, { ports: [] });
    const exit = renderStep({ id: 'bail', type: 'stop_and_error' }, { ports: [] });
    expect(done).toContain('data-step-shape="end"');
    expect(done).toContain('class="studio-step-end-mark"');
    expect(done).toContain('<div class="studio-step-title">Done</div>');
    expect(exit).toContain('class="studio-step-end-mark is-exit"');
    expect(exit).toContain('<div class="studio-step-title">Exit</div>');
    for (const html of [done, exit]) expect(html).toContain('react-flow__handle-left');
    const mark = rule('.studio-step-end-mark');
    expect(mark).toMatch(/width: 8px;\s*height: 8px;/);
    expect(mark).toContain('background-color: var(--ds-muted);');
    expect(rule('.studio-step-end-mark.is-exit')).toContain('background-color: transparent;');
    expect(rule('.studio-flow-node.is-shape-end .studio-node-tile')).toContain('background-color: transparent;');
  });
});

describe('Wave 5A slice 1 step box and words', () => {
  it('sizes every step as an exact 72 by 72 box and places the words outside it', () => {
    expect(STEP_ICON_SIZE).toBe(72);
    const box = rule('.studio-flow-node');
    expect(box).toContain('box-sizing: border-box;');
    expect(box).toContain('width: 72px;');
    expect(box).toContain('height: 72px;');
    const words = rule('.studio-step-words');
    expect(words).toContain('position: absolute;');
    expect(words).toContain(`top: calc(100% + ${STEP_LABEL_GAP}px);`);
    expect(words).toContain(`width: ${STEP_LABEL_WIDTH}px;`);
    expect(words).toContain('background-color: var(--ds-subtle);');
    expect(words).toContain('text-align: center;');
    const title = rule('.studio-step-title');
    expect(title).toContain('font-size: 14px;');
    expect(title).toContain('line-height: 19px;');
    expect(title).toContain('font-weight: 600;');
    expect(title).toContain('-webkit-line-clamp: 2;');
    const subtitle = rule('.studio-step-subtitle');
    expect(subtitle).toContain('font-size: 12px;');
    expect(subtitle).toContain('line-height: 16px;');
    expect(subtitle).toContain('color: var(--ds-muted);');
  });

  it('puts the full title in the title attribute and never shows a raw id or tool slug', () => {
    const longTitle = 'Send the follow up note to the regional fulfilment desk after review';
    const html = renderStep({ id: 'still_waiting_check', type: 'connect_tool', tool: 'helpdesk_add_internal_note', title: longTitle });
    expect(html).toContain(`<div class="studio-step-words is-ltr" title="${longTitle}">`);
    expect(html).toContain(`<div class="studio-step-title">${longTitle}</div>`);
    expect(html).toContain('<div class="studio-step-subtitle">Help Desk</div>');
    const fallback = renderStep({ id: 'still_waiting_check', type: 'branch', condition: { op: 'eq', path: 'steps.lookup.output.parcel_state', value: 'in_transit' } }, { ports: ['true', 'false'] });
    expect(fallback).not.toContain('still_waiting_check');
    expect(fallback).toContain('<div class="studio-step-title">Parcel state is in transit</div>');
  });

  it('builds readable fallback titles and app names from the step', () => {
    expect(formatWaitDuration(172800)).toBe('2 days');
    expect(formatWaitDuration(5400)).toBe('90 minutes');
    expect(describeFlowStep('node', { id: 'pause', type: 'wait', durationSec: 172800 })).toEqual({ title: 'Wait 2 days', subtitle: 'Wait' });
    expect(describeCondition({ op: 'gt', path: 'trigger.properties.total', value: 500 })).toBe('Total is over 500');
    expect(describeFlowStep('node', { id: 'lookup', type: 'query', tool: 'commerce_get_order' })).toEqual({ title: 'Get order', subtitle: 'Commerce' });
    expect(describeFlowStep('node', { id: 'ping', type: 'connect_tool', tool: 'slack_postMessage' })).toEqual({ title: 'Post message', subtitle: 'Slack' });
    expect(describeFlowStep('node', { id: 'mail', type: 'connect_tool', tool: 'campaigns_send_email' }).subtitle).toBe('Email · Campaigns');
    expect(describeFlowStep('node', { id: 'journey', type: 'subflow', flowSlug: 'campaigns-send-welcome' }).subtitle).toBe('Flow in Campaigns');
    expect(describeFlowStep('node', { id: 'gate', type: 'approval' })).toEqual({ title: 'Ask for approval', subtitle: 'Action Ledger' });
    expect(describeFlowStep('trigger', { id: 'start', type: 'connections_event', eventName: 'order_paid' }).title).toBe('Order paid');
    expect(describeFlowStep('node', { id: 'x', type: 'wait', name: 'Cool off' }).title).toBe('Cool off');
    expect(describeFlowStep('node', { id: 'task', type: 'connect_tool', tool: 'crm_create_task' })).toEqual({ title: 'Create task', subtitle: 'CRM' });
    expect(describeCondition({ op: 'gte', path: 'steps.lookup.output.amount_cents', value: 25000 })).toBe('Amount is at least 250');
    expect(describeCondition({ op: 'in', path: 'trigger.region_code', values: ['NW'] })).toBe('Region code is NW');
    expect(describeCondition({ op: 'and', children: [{ op: 'exists', path: 'a' }, { op: 'exists', path: 'b' }] })).toBe('2 conditions match');
    expect(describeFlowStep('node', { id: 'tiers', type: 'switch', cases: [{ port: 'big', condition: { op: 'gte', path: 'trigger.total_cents', value: 1 } }] }).title).toBe('Route by total');
  });

  it('gives every step in all 18 shipped templates a readable title and app name', () => {
    expect(templates).toHaveLength(18);
    for (const template of templates) {
      const flow = template.definition as unknown as StudioFlow;
      const outgoing = new Set(flow.edges.map(edge => edge.from));
      for (const [index, node] of [flow.trigger, ...flow.nodes].entries()) {
        const kind = index === 0 ? 'trigger' : 'node';
        const words = describeFlowStep(kind, node as Record<string, unknown>, !outgoing.has(node.id));
        const label = `${template.slug}:${node.id}`;
        expect(words.title, label).not.toMatch(/_/);
        expect(words.title, label).not.toBe(node.id);
        expect(words.title.charAt(0), label).toBe(words.title.charAt(0).toUpperCase());
        expect(words.subtitle, label).not.toMatch(/_/);
        if (typeof node.tool === 'string') expect(words.subtitle, label).not.toContain(node.tool);
        expect(classifyFlowStep(kind, node as Record<string, unknown>, !outgoing.has(node.id)).shape, label).toMatch(/^(start|check|wait|approval|message|action|end)$/);
      }
    }
  });
});

describe('Wave 5A slice 1 state pill', () => {
  const all: StepStateInput = {
    runStatus: 'failed',
    pathState: 'failed',
    errorCount: 2,
    warningCount: 1,
    versionChanged: true,
    disabled: true,
    diffKind: 'output_changed',
  };

  it('shows at most one word in the order Failed, Canceled, Waiting, problem, Changed, Off, Done', () => {
    const order: [StepStateInput, string][] = [
      [all, 'Failed'],
      [{ ...all, runStatus: 'cancelled', pathState: 'cancelled' }, 'Canceled'],
      [{ ...all, runStatus: 'waiting_approval', pathState: 'on-path' }, 'Waiting'],
      [{ ...all, runStatus: undefined, pathState: undefined }, '3 problems'],
      [{ ...all, runStatus: undefined, pathState: undefined, errorCount: 0, warningCount: 1 }, '1 problem'],
      [{ ...all, runStatus: undefined, pathState: undefined, errorCount: 0, warningCount: 0 }, 'Changed'],
      [{ ...all, runStatus: undefined, pathState: undefined, errorCount: 0, warningCount: 0, versionChanged: false }, 'Off'],
      [{ runStatus: 'succeeded', pathState: 'on-path' }, 'Done'],
    ];
    for (const [input, label] of order) expect(resolveStepState(input)?.label).toBe(label);
    expect(resolveStepState({ ...all, runStatus: undefined, pathState: undefined, errorCount: 2, warningCount: 0 })?.tone).toBe('danger');
    expect(resolveStepState({ errorCount: 0, warningCount: 2 })?.tone).toBe('warning');
    expect(resolveStepState({})).toBeUndefined();
  });

  it('renders a single 18 px pill over the top right corner', () => {
    const html = renderStep({ id: 'flaky_call', type: 'http_request', disabled: true }, { runStatus: 'failed', errorCount: 3, versionChanged: true });
    expect(html.match(/studio-step-state-pill/g)).toHaveLength(1);
    expect(html).toContain('studio-step-state-pill is-failed is-tone-danger');
    expect(html).toContain('lucide-circle-x');
    expect(html).toContain('<span>Failed</span>');
    const pill = rule('.studio-step-state-pill');
    expect(pill).toContain('position: absolute;');
    expect(pill).toContain('height: 18px;');
    expect(pill).toContain('font-size: 11px;');
    expect(pill).toContain('font-weight: 600;');
    expect(rule('.studio-step-state-pill.is-tone-danger')).toContain('background-color: var(--ds-danger-soft);');
    expect(rule('.studio-step-state-pill.is-tone-warning')).toContain('background-color: var(--ds-warning-soft);');
  });

  it('draws Canceled with a solid warning border and keeps dashes for Changed only', () => {
    const canceled = rule('.studio-flow-node.is-state-canceled .studio-node-tile,\n.studio-flow-node.is-path-cancelled .studio-node-tile');
    expect(canceled).toContain('border-width: 2px;');
    expect(canceled).toContain('border-style: solid;');
    expect(canceled).toContain('border-color: var(--studio-status-warn);');
    expect(rule('.studio-flow-node.is-state-failed .studio-node-tile,\n.studio-flow-node.is-path-failed .studio-node-tile')).toContain('border-color: var(--studio-status-error);');
    expect(rule('.studio-flow-node.is-state-waiting .studio-node-tile')).toContain('border-color: var(--studio-status-waiting);');
    expect(rule('.studio-flow-node.is-state-done .studio-node-tile,\n.studio-flow-node.is-on-path .studio-node-tile')).toContain('border-color: var(--studio-accent);');
    expect(rule('.studio-flow-node.is-version-changed .studio-node-tile')).toContain('border-style: dashed;');
    expect(rule('.studio-flow-node.is-shape-check.is-version-changed .studio-check-shape')).toContain('stroke-dasharray');
    const stepRules = css.slice(css.indexOf('.studio-flow-node {'), css.indexOf('.studio-note {'));
    const dashed = [...stepRules.matchAll(/([^{}]+)\{[^}]*(?:dashed|dasharray)[^}]*\}/g)].map(match => match[1]!.trim());
    expect(dashed).toEqual([
      '.studio-flow-node.is-version-changed .studio-node-tile',
      '.studio-flow-node.is-shape-check.is-version-changed .studio-check-shape',
    ]);
    const selected = rule('.studio-flow-node.is-selected');
    expect(selected).toContain('outline: 2px solid var(--studio-node-selected);');
    expect(selected).toContain('outline-offset: 2px;');
  });

  it('keeps a keyboard focus ring and an accessible name on every step', () => {
    expect(css).toContain('.studio-canvas .react-flow__node-flow:focus-visible .studio-flow-node:not(.is-shape-check) {');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(canvasSource).toContain('buildStepAriaLabel(');
    expect(canvasSource).toContain('duration: prefersReducedMotion() ? 0 : 220');
  });
});

describe('Wave 5A slice 1 canvas', () => {
  it('caps fitView at 100% with 15% padding and drops the dot grid', () => {
    expect(FIT_VIEW_OPTIONS).toEqual({ maxZoom: 1, padding: 0.15 });
    expect(canvasSource).toContain('fitViewOptions={FIT_VIEW_OPTIONS}\n        forceColorMode');
    expect(canvasSource).not.toMatch(/\bBackground\b/);
  });

  it('opens all 18 shipped templates with saved positions untouched and nothing to save', () => {
    for (const template of templates) {
      const flow = structuredClone(template.definition) as unknown as StudioFlow;
      const before = structuredClone(flow);
      const saved = flow.ui?.positions as Record<string, { x: number; y: number }>;
      expect(saved, template.slug).toBeDefined();
      const { nodes, edges } = flowToReactFlow(flow);
      for (const node of nodes.filter(entry => entry.data.kind !== 'note')) {
        expect(node.position, `${template.slug}:${node.id}`).toEqual(saved[node.id]);
      }
      expect(flow).toEqual(before);
      expect(reactFlowToFlow(nodes, edges, flow)).toEqual(before);
    }
  });

  it('lays every shipped template out left to right with no overlapping icons or words', () => {
    expect(LAYER_SPACING_X).toBeGreaterThanOrEqual(STEP_FOOTPRINT_WIDTH + 40);
    expect(STEP_FOOTPRINT_HEIGHT).toBe(STEP_ICON_SIZE + STEP_LABEL_GAP + 2 * 19 + 16);
    for (const template of templates) {
      const flow = template.definition as unknown as StudioFlow;
      const positions = computeAutoLayout(flow, { forceLayout: true });
      const offset = (STEP_FOOTPRINT_WIDTH - STEP_ICON_SIZE) / 2;
      const boxes = Object.entries(positions).map(([id, pos]) => ({ id, left: pos.x - offset, top: pos.y, right: pos.x - offset + STEP_FOOTPRINT_WIDTH, bottom: pos.y + STEP_FOOTPRINT_HEIGHT }));
      expect(boxes).toHaveLength(flow.nodes.length + 1);
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i]!;
          const b = boxes[j]!;
          const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
          expect(overlap, `${template.slug}: ${a.id} and ${b.id}`).toBe(false);
        }
      }
      const outgoing = new Map<string, string[]>();
      for (const edge of flow.edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
      for (const [from, targets] of outgoing) {
        for (const to of targets) {
          if (positions[from] && positions[to] && from !== to) expect(positions[to]!.x, `${template.slug}: ${from} to ${to}`).toBeGreaterThanOrEqual(positions[from]!.x);
        }
      }
    }
  });
});

describe('Wave 5A slice 1 design review fixes', () => {
  it('applies the 100% fit cap to the Fit button as well as the first paint', () => {
    expect(canvasSource).toContain('<Controls className="nokey" fitViewOptions={FIT_VIEW_OPTIONS} />');
  });

  it('draws Check states on the hexagon stroke with no outer border box', () => {
    const reset = css.match(/\.studio-flow-node\.is-shape-check:is\(([^)]*)\) \.studio-node-tile \{[^}]*border: 0;/);
    expect(reset).not.toBeNull();
    for (const cls of ['.is-state-done', '.is-state-waiting', '.is-state-canceled', '.is-state-failed', '.is-state-changed', '.is-on-path', '.is-path-failed', '.is-path-cancelled', '.is-diff-diverged', '.is-version-changed']) {
      expect(reset![1]).toContain(cls);
    }
    expect(rule('.studio-flow-node.is-shape-check .studio-node-tile')).toContain('border: 0;');
    expect(rule('.studio-flow-node.is-shape-check:is(.is-state-done, .is-on-path) .studio-check-shape')).toContain('stroke: var(--ds-brand);');
    expect(rule('.studio-flow-node.is-shape-check:is(.is-state-failed, .is-path-failed) .studio-check-shape')).toContain('stroke: var(--ds-danger);');
    expect(rule('.studio-flow-node.is-shape-check:is(.is-diff-status_changed, .is-diff-error_changed) .studio-check-shape')).toContain('stroke: var(--ds-danger);');
    expect(rule('.studio-flow-node.is-shape-check:is(.is-state-waiting, .is-state-canceled, .is-path-cancelled) .studio-check-shape')).toContain('stroke: var(--ds-warning);');
    expect(rule('.studio-flow-node.is-shape-check.is-version-changed .studio-check-shape')).toContain('stroke-dasharray: 5 3;');
    const html = renderStep({ id: 'gate', type: 'branch' }, { ports: ['true', 'false'], runStatus: 'failed', versionChanged: true });
    expect(html).toContain('is-state-failed');
    expect(html).toContain('is-version-changed');
    expect(html).toMatch(/<polygon class="studio-check-shape"/);
  });

  it('keeps the state border visible on every channel Message tile in both modes', () => {
    const channels = '.is-channel-email, .is-channel-text, .is-channel-push';
    const channelStart = css.indexOf('.studio-flow-node.is-shape-message.is-channel-email .studio-node-tile {');
    const darkStart = css.lastIndexOf(":where([data-ds-mode='dark'] [data-ds-mode='light'] .studio-canvas");
    const states: [string, string][] = [
      ['.is-state-failed', 'var(--studio-status-error)'],
      ['.is-state-waiting', 'var(--studio-status-waiting)'],
      ['.is-state-canceled', 'var(--studio-status-warn)'],
      ['.is-state-done', 'var(--studio-accent)'],
    ];
    for (const [state, color] of states) {
      const selector = `.studio-flow-node.is-shape-message:is(${channels})${state} .studio-node-tile`;
      const at = css.indexOf(selector);
      expect(at, selector).toBeGreaterThan(darkStart);
      expect(at).toBeGreaterThan(channelStart);
      const block = css.slice(css.lastIndexOf('}', at) + 1, css.indexOf('}', at));
      expect(block).toContain(`border-color: ${color};`);
    }
    for (const channel of ['email', 'text', 'push']) {
      const html = renderStep({ id: `msg_${channel}`, type: 'connect_tool', tool: `campaigns_send_${channel === 'text' ? 'sms' : channel === 'push' ? 'push_notification' : 'email'}` }, { runStatus: 'failed' });
      expect(html).toContain(`is-channel-${channel}`);
      expect(html).toContain('is-state-failed');
    }
  });

  it('anchors every exit at the middle of the far edge and stacks open exits without overlap', () => {
    const ports = ['a', 'b', 'c', 'd', 'e', 'default'];
    const html = renderStep({ id: 'route', type: 'switch' }, { ports, addNextPorts: ports, onAddNext: () => undefined });
    expect(html.match(/class="studio-node-add /g)).toHaveLength(6);
    expect(html.match(/class="studio-node-exits"/g)).toHaveLength(1);
    expect(html).not.toMatch(/style="[^"]*top:/);
    expect(html.match(/react-flow__handle-right/g)).toHaveLength(6);
    expect(rule('.studio-node-ports .studio-handle')).toMatch(/top: 50%;\s*right: 0;/);
    const exits = rule('.studio-node-exits');
    expect(exits).toContain('top: 50%;');
    expect(exits).toContain('flex-direction: column;');
    expect(exits).toMatch(/gap: ([4-9]|\d{2})px;/);
    expect(rule('.studio-node-add')).not.toContain('position: absolute;');
    const approval = renderStep({ id: 'gate', type: 'approval' }, { ports: ['approved', 'rejected', 'expired'], addNextPorts: ['approved', 'rejected', 'expired'], onAddNext: () => undefined });
    expect(approval.match(/class="studio-node-add /g)).toHaveLength(3);
    expect(approval).not.toMatch(/style="[^"]*top:/);
  });

  it('labels Skipped and Running honestly and never gives Skipped the Done border', () => {
    expect(resolveStepState({ runStatus: 'skipped' })).toEqual({ kind: 'skipped', label: 'Skipped', tone: 'subtle' });
    expect(resolveStepState({ runStatus: 'running' })).toMatchObject({ kind: 'running', label: 'Running' });
    expect(resolveStepState({ runStatus: 'waiting_approval' })).toMatchObject({ kind: 'waiting', label: 'Waiting' });
    expect(resolveStepState({ runStatus: 'succeeded' })).toMatchObject({ kind: 'done', label: 'Done' });
    const html = renderStep({ id: 'maybe', type: 'http_request' }, { runStatus: 'skipped' });
    expect(html).toContain('<span>Skipped</span>');
    expect(html).toContain('is-tone-subtle');
    expect(html).not.toContain('is-state-done');
    expect(rule('.studio-step-state-pill.is-tone-subtle')).toContain('background-color: var(--ds-subtle);');
  });

  it('does not mark a Skipped step on-path even when the path says on-path', () => {
    for (const definition of [{ id: 'maybe', type: 'http_request' }, { id: 'gate', type: 'branch' }]) {
      const html = renderStep(definition, { runStatus: 'skipped', pathState: 'on-path' });
      expect(html).toContain('<span>Skipped</span>');
      expect(html).not.toContain('is-on-path');
      expect(html).not.toContain('is-state-done');
    }
    expect(renderStep({ id: 'ok', type: 'http_request' }, { pathState: 'on-path' })).toContain('is-on-path');
  });

  it('offsets open exits below the connected line on a partly connected branch', () => {
    const partly = renderStep({ id: 'gate', type: 'branch' }, { ports: ['true', 'false'], addNextPorts: ['false'], onAddNext: () => undefined });
    expect(partly).toContain('has-connected-exit');
    expect(partly.match(/class="studio-node-add /g)).toHaveLength(1);
    const open = renderStep({ id: 'gate', type: 'branch' }, { ports: ['true', 'false'], addNextPorts: ['true', 'false'], onAddNext: () => undefined });
    expect(open).not.toContain('has-connected-exit');
    const connected = renderStep({ id: 'gate', type: 'branch' }, { ports: ['true', 'false'], addNextPorts: [], onAddNext: () => undefined });
    expect(connected).not.toContain('has-connected-exit');
    const shifted = rule('.studio-flow-node.has-connected-exit .studio-node-exits');
    expect(shifted).toContain('top: calc(50% + 18px);');
    expect(shifted).toContain('transform: none;');
    expect(css.indexOf('.studio-flow-node.has-connected-exit .studio-node-exits {')).toBeGreaterThan(css.indexOf('.studio-node-exits {'));
  });

  it('orders channel Message diff rules before state rules so canceled and failed win', () => {
    const channels = '.studio-flow-node.is-shape-message:is(.is-channel-email, .is-channel-text, .is-channel-push)';
    const at = (suffix: string) => {
      const index = css.indexOf(`${channels}${suffix} .studio-node-tile`);
      expect(index, suffix).toBeGreaterThanOrEqual(0);
      return index;
    };
    const diffs = ['.is-diff-diverged', '.is-diff-status_changed', '.is-diff-error_changed', '.is-diff-only_in_compare'].map(at);
    const states = ['.is-state-done', '.is-state-changed', '.is-state-running', '.is-state-waiting', '.is-state-canceled', '.is-state-failed'].map(at);
    expect(Math.max(...diffs)).toBeLessThan(at('.is-state-changed'));
    expect(Math.max(...diffs)).toBeLessThan(at('.is-state-running'));
    expect(Math.max(...diffs)).toBeLessThan(at('.is-state-waiting'));
    expect(Math.max(...diffs)).toBeLessThan(at('.is-state-canceled'));
    expect(Math.max(...diffs)).toBeLessThan(at('.is-state-failed'));
    expect(states).toHaveLength(6);
  });

  it('keeps the dashed Changed outline independent of the higher-priority pill', () => {
    const html = renderStep({ id: 'edited', type: 'http_request' }, { errorCount: 1, versionChanged: true });
    expect(html).toContain('is-state-problem');
    expect(html).toContain('is-version-changed');
    const dashed = rule('.studio-flow-node.is-version-changed .studio-node-tile');
    expect(dashed).toContain('border-style: dashed;');
    expect(css.indexOf('.studio-flow-node.is-version-changed .studio-node-tile {')).toBeGreaterThan(css.indexOf('.studio-flow-node.is-state-failed .studio-node-tile'));
    expect(read('../../../../../DESIGN.md')).toContain('is-version-changed');
  });

  it('dims only the icon tile when a step is off', () => {
    expect(css).not.toMatch(/\.studio-flow-node\.is-disabled \{/);
    expect(rule('.studio-flow-node.is-disabled:not(.is-shape-check) .studio-node-tile')).toContain('opacity: 0.55;');
    expect(rule('.studio-flow-node.is-disabled.is-shape-check :is(.studio-check-shape, .studio-step-glyph)')).toContain('opacity: 0.55;');
    for (const selector of ['.studio-step-words', '.studio-step-state-pill', '.studio-step-title', '.studio-step-subtitle']) {
      expect(css).not.toMatch(new RegExp(`is-disabled[^{]*${selector.replace('.', '\\.')}[^{]*\\{`));
    }
    const html = renderStep({ id: 'paused', type: 'http_request', disabled: true });
    expect(html).toContain('is-disabled');
    expect(html).toContain('<span>Off</span>');
    expect(rule('.studio-step-state-pill.is-tone-neutral')).toContain('background-color: var(--ds-card);');
  });

  it('carries pinned data, duration and receipt in the name and title without a pill', () => {
    const detail = buildStepDetail({ durationMs: 120, pinned: true, receiptId: 'rcpt_1' });
    expect(detail).toEqual(['120 ms', 'Pinned test data', 'Action Ledger receipt rcpt_1']);
    const words = describeFlowStep('node', { id: 'lookup', type: 'http_request' });
    expect(buildStepAriaLabel(words, undefined, detail)).toContain('Pinned test data');
    const html = renderStep({ id: 'lookup', type: 'http_request' }, { pinned: true, durationMs: 120, receiptId: 'rcpt_1' });
    expect(html).not.toContain('studio-step-state-pill');
    expect(html).toMatch(/<div class="studio-flow-node[^"]*" title="[^"]*Pinned test data[^"]*120 ms|<div class="studio-flow-node[^"]*" title="[^"]*120 ms[^"]*Pinned test data/);
    expect(html).toContain('Action Ledger receipt rcpt_1');
    expect(canvasSource).toContain('buildStepDetail(');
  });

  it('shows End as one word and a bare Wait as Wait over Control flow', () => {
    for (const [def, word] of [[{ id: 'finish', type: 'noop' }, 'Done'], [{ id: 'bail', type: 'stop_and_error' }, 'Exit']] as const) {
      expect(describeFlowStep('node', def, true)).toEqual({ title: word, subtitle: '' });
      const html = renderStep(def, { ports: [] });
      expect(html).toContain(`<div class="studio-step-title">${word}</div>`);
      expect(html).not.toContain('studio-step-subtitle');
    }
    expect(describeFlowStep('node', { id: 'pause', type: 'wait' })).toEqual({ title: 'Wait', subtitle: 'Control flow' });
    expect(describeFlowStep('node', { id: 'pause', type: 'wait', durationSec: 172800 })).toEqual({ title: 'Wait 2 days', subtitle: 'Wait' });
  });

  it('colors a Message tile only when the tool names its channel', () => {
    expect(detectMessageChannel('campaigns_send_email')).toBe('email');
    expect(detectMessageChannel('campaigns.send_mail')).toBe('email');
    expect(detectMessageChannel('campaigns_send_sms')).toBe('text');
    expect(detectMessageChannel('campaigns_send_text_message')).toBe('text');
    expect(detectMessageChannel('campaigns_send_text')).toBe('text');
    expect(detectMessageChannel('campaigns_push_notification')).toBe('push');
    expect(detectMessageChannel('campaigns_send_push')).toBe('push');
    expect(detectMessageChannel('campaigns_trigger_transactional')).toBeUndefined();
    expect(detectMessageChannel('campaigns_send_notification')).toBeUndefined();
    expect(detectMessageChannel('campaigns_send_email_notification')).toBe('email');
    expect(detectMessageChannel('campaigns_email_or_sms')).toBeUndefined();
    expect(detectMessageChannel('campaigns_update_context')).toBeUndefined();
    const unclear = renderStep({ id: 'tx', type: 'connect_tool', tool: 'campaigns_trigger_transactional' });
    expect(unclear).toContain('data-step-shape="message"');
    expect(unclear).not.toContain('is-channel-');
    expect(classifyFlowStep('node', { type: 'subflow', flowSlug: 'campaigns_send_sms' }).channel).toBe('text');
  });

  it('places unsaved steps to the right of their saved predecessors', () => {
    const flow = {
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'saved_a', type: 'http_request' },
        { id: 'fresh_b', type: 'http_request' },
        { id: 'fresh_c', type: 'http_request' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'saved_a' },
        { from: 'saved_a', port: 'out', to: 'fresh_b' },
        { from: 'fresh_b', port: 'out', to: 'fresh_c' },
      ],
      ui: { positions: { start: { x: 0, y: 0 }, saved_a: { x: 960, y: 300 } } },
    } as unknown as StudioFlow;
    const positions = computeAutoLayout(flow);
    expect(positions.saved_a).toEqual({ x: 960, y: 300 });
    expect(positions.fresh_b!.x).toBeGreaterThanOrEqual(positions.saved_a!.x + LAYER_SPACING_X);
    expect(positions.fresh_c!.x).toBeGreaterThanOrEqual(positions.fresh_b!.x + LAYER_SPACING_X);
    expect(positions.fresh_b!.y).toBe(300);
  });
});
