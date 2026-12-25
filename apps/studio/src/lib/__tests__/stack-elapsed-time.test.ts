import { describe, expect, it } from 'vitest';
import { computeElapsedLabels, formatElapsedSpan } from '../elapsed-time';
import type { StudioFlow } from '../types';

type Json = Record<string, unknown>;

function flowOf(nodes: Json[], edges: [string, string, string][]): StudioFlow {
  return {
    schema: 'flows/v1',
    slug: 'elapsed',
    title: 'Elapsed',
    trigger: { id: 'start', type: 'connections_event', eventName: 'order.created' },
    nodes,
    edges: edges.map(([from, port, to]) => ({ from, port, to })),
  } as unknown as StudioFlow;
}

const DAY = 86400;
const wait = (id: string, days: number, extra: Json = {}): Json => ({ id, type: 'wait', title: id, durationSec: days * DAY, ...extra });

describe('elapsed time stays quiet when the day is not certain', () => {
  it('shows a plain chain of waits', () => {
    const labels = computeElapsedLabels(flowOf([wait('a', 1), wait('b', 2)], [['start', 'out', 'a'], ['a', 'out', 'b']]));
    expect(labels.get('a')).toBe('Day 1 from the start');
    expect(labels.get('b')).toBe('Day 3 from the start');
  });

  it('gives nothing after a step that asks first', () => {
    const labels = computeElapsedLabels(
      flowOf([wait('a', 1), { id: 'ask', type: 'noop', title: 'Ask', runMode: 'manual' }, wait('b', 2)], [
        ['start', 'out', 'a'],
        ['a', 'out', 'ask'],
        ['ask', 'out', 'b'],
      ]),
    );
    expect(labels.get('a')).toBe('Day 1 from the start');
    expect(labels.has('b')).toBe(false);
  });

  it('gives nothing for a wait that asks first, nor after it', () => {
    const labels = computeElapsedLabels(
      flowOf([wait('a', 1, { runMode: 'manual' }), wait('b', 2)], [['start', 'out', 'a'], ['a', 'out', 'b']]),
    );
    expect(labels.has('a')).toBe(false);
    expect(labels.has('b')).toBe(false);
  });

  it('takes the slower path at a merge that waits for all lines', () => {
    const flow = flowOf(
      [
        { id: 'split', type: 'parallel', title: 'Split' },
        wait('one', 1),
        wait('three', 3),
        { id: 'join', type: 'merge', title: 'Join', mode: 'wait_all_reachable' },
        wait('after', 1),
      ],
      [
        ['start', 'out', 'split'],
        ['split', 'one', 'one'],
        ['split', 'three', 'three'],
        ['one', 'out', 'join'],
        ['three', 'out', 'join'],
        ['join', 'out', 'after'],
      ],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.get('one')).toBe('Day 1 from the start');
    expect(labels.get('three')).toBe('Day 3 from the start');
    expect(labels.get('after')).toBe('Day 4 from the start');
  });

  it('shows nothing after a merge that does not wait for all lines', () => {
    const flow = flowOf(
      [
        { id: 'split', type: 'parallel', title: 'Split' },
        wait('one', 1),
        wait('three', 3),
        { id: 'join', type: 'merge', title: 'Join', mode: 'first_completed' },
        wait('after', 1),
      ],
      [
        ['start', 'out', 'split'],
        ['split', 'one', 'one'],
        ['split', 'three', 'three'],
        ['one', 'out', 'join'],
        ['three', 'out', 'join'],
        ['join', 'out', 'after'],
      ],
    );
    expect(computeElapsedLabels(flow).has('after')).toBe(false);
  });

  it('gives nothing after a loop that holds a wait in its body', () => {
    const flow = flowOf(
      [
        wait('lead', 1),
        { id: 'loop', type: 'for_each', title: 'Each', items: '{{ trigger.items }}', body: { nodes: [wait('inner', 1)] } },
        wait('after', 1),
      ],
      [
        ['start', 'out', 'lead'],
        ['lead', 'out', 'loop'],
        ['loop', 'done', 'after'],
      ],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.get('lead')).toBe('Day 1 from the start');
    expect(labels.has('after')).toBe(false);
  });

  it('gives nothing after a loop that holds an approval on its item branch', () => {
    const flow = flowOf(
      [
        wait('lead', 1),
        { id: 'loop', type: 'for_each', title: 'Each', items: '{{ trigger.items }}' },
        { id: 'ok', type: 'approval', title: 'Approve' },
        wait('after', 1),
      ],
      [
        ['start', 'out', 'lead'],
        ['lead', 'out', 'loop'],
        ['loop', 'item', 'ok'],
        ['loop', 'done', 'after'],
      ],
    );
    expect(computeElapsedLabels(flow).has('after')).toBe(false);
  });

  it('gives nothing after a loop that holds a wait on its item branch built with the plus', () => {
    const flow = flowOf(
      [
        wait('lead', 1),
        { id: 'loop', type: 'for_each', title: 'Each', items: '{{ trigger.items }}' },
        wait('each-wait', 1),
        wait('after', 1),
      ],
      [
        ['start', 'out', 'lead'],
        ['lead', 'out', 'loop'],
        ['loop', 'item', 'each-wait'],
        ['loop', 'done', 'after'],
      ],
    );
    expect(computeElapsedLabels(flow).has('after')).toBe(false);
  });

  it('keeps counting after a loop with no wait in it', () => {
    const flow = flowOf(
      [
        wait('lead', 1),
        { id: 'loop', type: 'for_each', title: 'Each', items: '{{ trigger.items }}', body: { nodes: [{ id: 'tag', type: 'noop' }] } },
        wait('after', 1),
      ],
      [
        ['start', 'out', 'lead'],
        ['lead', 'out', 'loop'],
        ['loop', 'done', 'after'],
      ],
    );
    expect(computeElapsedLabels(flow).get('after')).toBe('Day 2 from the start');
  });

  it('gives nothing after a subflow', () => {
    const flow = flowOf(
      [wait('lead', 1), { id: 'sub', type: 'subflow', title: 'Sub' }, wait('after', 1)],
      [['start', 'out', 'lead'], ['lead', 'out', 'sub'], ['sub', 'out', 'after']],
    );
    expect(computeElapsedLabels(flow).has('after')).toBe(false);
  });

  it('gives nothing after two lines leave one exit', () => {
    const flow = flowOf(
      [wait('lead', 1), wait('two', 2), wait('three', 3)],
      [
        ['start', 'out', 'lead'],
        ['lead', 'out', 'two'],
        ['lead', 'out', 'three'],
      ],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.get('lead')).toBe('Day 1 from the start');
    expect(labels.has('two')).toBe(false);
    expect(labels.has('three')).toBe(false);
  });

  it('still counts two different exits that go to different waits', () => {
    const flow = flowOf(
      [wait('lead', 1), { id: 'check', type: 'branch', title: 'Check', condition: {} }, wait('yes', 2), wait('no', 3)],
      [
        ['start', 'out', 'lead'],
        ['lead', 'out', 'check'],
        ['check', 'true', 'yes'],
        ['check', 'false', 'no'],
      ],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.get('yes')).toBe('Day 3 from the start');
    expect(labels.get('no')).toBe('Day 4 from the start');
  });

  it('adds nothing for a skipped wait and gives it no label', () => {
    const flow = flowOf(
      [wait('anchor', 1), wait('skipped', 5, { runMode: 'draft' }), wait('after', 2)],
      [['start', 'out', 'anchor'], ['anchor', 'out', 'skipped'], ['skipped', 'out', 'after']],
    );
    const labels = computeElapsedLabels(flow);
    expect(labels.has('skipped')).toBe(false);
    expect(labels.get('after')).toBe('Day 3 from the start');
  });
});

describe('elapsed time words', () => {
  it('says up to when the range starts at the start', () => {
    expect(formatElapsedSpan([0, 5 * DAY])).toBe('Up to Day 5 from the start');
    expect(formatElapsedSpan([0, 4 * 3600])).toBe('Up to 4 hours from the start');
  });

  it('keeps ranges that do not start at zero', () => {
    expect(formatElapsedSpan([2 * DAY, 5 * DAY])).toBe('Day 2 to 5 from the start');
    expect(formatElapsedSpan([3600, 5 * DAY])).toBe('1 hour to Day 5 from the start');
  });

  it('labels a hold until as the first wait with up to', () => {
    const flow = flowOf(
      [{ id: 'hold', type: 'hold_until', title: 'Hold', timeoutSec: 5 * DAY }, wait('later', 1)],
      [['start', 'out', 'hold'], ['hold', 'matched', 'later']],
    );
    expect(computeElapsedLabels(flow).get('hold')).toBe('Up to Day 5 from the start');
  });
});
