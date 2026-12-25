import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createBackGuard, type BackGuardHistory } from '../back-guard';
import { createEditPublishGuard, PUBLISH_WAIT_MESSAGE } from '../editor-actions';
import { buildGoesToRows, removeLineTo } from '../goes-to';
import { focusLiveControl, focusStrandedOnHistoryStep } from '../panel-focus';
import type { StudioFlow } from '../types';
import { createHashLinkHandler, type LinkClickEvent } from '../workspace-guards';

const css = readFileSync(resolve(__dirname, '../../studio.css'), 'utf8');

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)${escaped} \\{[^}]*\\}`));
  return match?.[0] ?? '';
}

function flowWith(nodes: Record<string, unknown>[], edges: Record<string, unknown>[]): StudioFlow {
  return {
    schema: 'flows/v1',
    slug: 'later-flow',
    title: 'Later flow',
    trigger: { id: 'start', type: 'connections_event', eventName: 'order.created' },
    nodes,
    edges,
  } as unknown as StudioFlow;
}

function fakeHistory(length: number) {
  const entries: unknown[] = Array.from({ length }, () => null);
  let index = length - 1;
  const urls: Array<string | undefined> = entries.map(() => undefined);
  const history: BackGuardHistory = {
    get state() {
      return entries[index];
    },
    get length() {
      return entries.length;
    },
    pushState: vi.fn(() => {
      entries.splice(index + 1);
      entries.push(null);
      urls.splice(index + 1);
      urls.push(undefined);
      index += 1;
    }),
    replaceState: vi.fn((_state: unknown, _unused: string, url?: string | null) => {
      urls[index] = url ?? urls[index];
    }),
    go: vi.fn((delta: number) => {
      index += delta;
    }),
  };
  const back = () => {
    index -= 1;
  };
  return { history, urls, position: () => index, back };
}

describe('item 1: the chosen view stays in the address after a disarm', () => {
  it('writes the current address into the entry the disarm lands on', () => {
    const { history, urls } = fakeHistory(2);
    let href = '/flow';
    const guard = createBackGuard({ history, href: () => href, isUnsaved: () => true, request: () => true });
    guard.arm();
    href = '/flow?view=json';
    guard.disarm();
    guard.onPopState();
    expect(urls[1]).toBe('/flow?view=json');
    expect(history.go).toHaveBeenCalledTimes(1);
  });
});

describe('item 2: a tab with no earlier page', () => {
  function leave(length: number, onNoEarlierPage?: () => void) {
    const { history, position, back } = fakeHistory(length);
    let proceed: () => void = () => undefined;
    const guard = createBackGuard({
      history,
      href: () => '/flow',
      isUnsaved: () => true,
      request: next => {
        proceed = next;
        return false;
      },
      ...(onNoEarlierPage ? { onNoEarlierPage } : {}),
    });
    guard.arm();
    back();
    guard.onPopState();
    proceed();
    return { history, position };
  }

  it('goes to the fallback instead of stepping back when only the flow and the guard entry exist', () => {
    const fallback = vi.fn();
    const { history } = leave(1, fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(history.go).not.toHaveBeenCalled();
  });

  it('steps back two entries when an earlier page exists', () => {
    const fallback = vi.fn();
    const { history } = leave(2, fallback);
    expect(fallback).not.toHaveBeenCalled();
    expect(history.go).toHaveBeenCalledWith(-2);
  });

  it('still steps back when no fallback is supplied', () => {
    const { history } = leave(1);
    expect(history.go).toHaveBeenCalledWith(-2);
  });
});

describe('item 3: selected and moving steps sit above labels and plus buttons', () => {
  it('lifts a selected or dragged step to the label layer, after the labels in the page', () => {
    const block = css.match(/\.studio-canvas \.react-flow__node\.selected,\s*\.studio-canvas \.react-flow__node\.dragging \{[^}]*\}/)?.[0] ?? '';
    const z = Number(block.match(/z-index: (\d+)/)?.[1]);
    const label = Number(rule('.studio-edge-label').match(/z-index: (\d+)/)?.[1]);
    const plus = Number(rule('.studio-edge-plus').match(/z-index: (\d+)/)?.[1]);
    expect(z).toBeGreaterThanOrEqual(label);
    expect(z).toBeGreaterThanOrEqual(plus);
    expect(block).toContain('!important');
  });

  it('keeps the remove button above a selected step', () => {
    const remove = Number(rule('.studio-edge-remove').match(/z-index: (\d+)/)?.[1]);
    expect(remove).toBeGreaterThan(1002);
  });
});

describe('item 4: Goes to', () => {
  const sameTarget = flowWith(
    [
      { id: 'route', type: 'branch', title: 'Route', condition: { op: 'in', path: 'a', values: [1] } },
      { id: 'tag', type: 'noop', title: 'Tag order' },
    ],
    [
      { from: 'start', port: 'out', to: 'route' },
      { from: 'route', port: 'true', to: 'tag' },
      { from: 'route', port: 'false', to: 'tag' },
    ],
  );

  it('lists one row per exit even when two exits reach the same step', () => {
    const rows = buildGoesToRows(sameTarget, 'route');
    expect(rows.map(row => row.port).sort()).toEqual(['false', 'true']);
    expect(new Set(rows.map(row => row.key)).size).toBe(2);
  });

  it('removes only the exit that was chosen', () => {
    const next = removeLineTo(sameTarget, 'route', 'tag', 'false');
    expect(next.edges.filter(edge => edge.from === 'route')).toEqual([{ from: 'route', port: 'true', to: 'tag' }]);
    expect(removeLineTo(sameTarget, 'route', 'tag', 'missing')).toBe(sameTarget);
  });

  const loop = flowWith(
    [
      { id: 'each', type: 'for_each', title: 'Each order', items: '{{ trigger.properties.items }}', body: { nodes: [] } },
      { id: 'a', type: 'noop', title: 'A' },
      { id: 'b', type: 'noop', title: 'B' },
    ],
    [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'item', to: 'a' },
      { from: 'each', port: 'done', to: 'b' },
    ],
  );

  it('keeps the loop rows in the same order after a line is removed', () => {
    const before = buildGoesToRows(loop, 'each').map(row => row.port);
    expect(before).toEqual(['done', 'item']);
    const afterDone = buildGoesToRows(removeLineTo(loop, 'each', 'b', 'done'), 'each').map(row => row.port);
    expect(afterDone).toEqual(['done', 'item']);
    const afterItem = buildGoesToRows(removeLineTo(loop, 'each', 'a', 'item'), 'each').map(row => row.port);
    expect(afterItem[0]).toBe('done');
  });

  it('shows a removed exit as open at the same place', () => {
    const rows = buildGoesToRows(removeLineTo(loop, 'each', 'b', 'done'), 'each');
    expect(rows[0]).toMatchObject({ port: 'done', targetId: null });
  });
});

describe('item 4: focus after the last undo or redo', () => {
  const target = (disabled: boolean) => ({ isConnected: true, disabled, focus: vi.fn() });

  it('focuses the first enabled control in the list', () => {
    const redo = target(false);
    const canvas = target(false);
    const root = { querySelector: (selector: string) => (selector === 'redo' ? redo : canvas) };
    expect(focusLiveControl(root, ['redo', 'canvas'])).toBe(true);
    expect(redo.focus).toHaveBeenCalled();
    expect(canvas.focus).not.toHaveBeenCalled();
  });

  it('skips a disabled control and falls back to the canvas', () => {
    const redo = target(true);
    const canvas = target(false);
    const root = { querySelector: (selector: string) => (selector === 'redo' ? redo : canvas) };
    expect(focusLiveControl(root, ['redo', 'canvas'])).toBe(true);
    expect(redo.focus).not.toHaveBeenCalled();
    expect(canvas.focus).toHaveBeenCalled();
  });

  it('only moves focus when it was stranded on a disabled control or dropped', () => {
    const canvas = target(false);
    const root = { querySelector: () => canvas };
    const body = {};
    expect(focusStrandedOnHistoryStep({ root, active: target(false), body, selectors: ['x'] })).toBe(false);
    expect(focusStrandedOnHistoryStep({ root, active: target(true), body, selectors: ['x'] })).toBe(true);
    expect(focusStrandedOnHistoryStep({ root, active: null, body, selectors: ['x'] })).toBe(true);
  });
});

describe('item 5: step times line up', () => {
  it('right-aligns the time column with tabular numerals', () => {
    const block = rule('.studio-test-step-duration');
    expect(block).toContain('font-variant-numeric: tabular-nums;');
    expect(block).toContain('text-align: right;');
    expect(block).toMatch(/min-width: [\d.]+ch;/);
    expect(rule('.studio-test-step-name')).toContain('flex: 1 1 auto;');
  });
});

describe('item 7: the step panel on a phone', () => {
  it('pins the panel inside the visible viewport', () => {
    const start = css.lastIndexOf('@media (max-width: 767px) {\n  .studio-workbench > .studio-inspector');
    expect(start).toBeGreaterThan(0);
    const block = css.slice(start, css.indexOf('\n}\n', start));
    expect(block).toContain('position: fixed;');
    expect(block).toContain('bottom: 0;');
    expect(block).toContain('max-height: 70dvh;');
    expect(block).toContain('overflow-y: auto;');
  });
});

describe('item 8: an ignored Publish press', () => {
  it('has a plain message and does not restart the wait on separate presses', () => {
    expect(PUBLISH_WAIT_MESSAGE).toBe('Wait a moment, then press Publish again.');
    let clock = 0;
    const guard = createEditPublishGuard(() => clock);
    guard.markEdit();
    clock += 300;
    expect(guard.allowsPublish()).toBe(false);
    clock += 300;
    expect(guard.allowsPublish()).toBe(true);
  });

  it('restarts the wait while a key keeps repeating', () => {
    let clock = 0;
    const guard = createEditPublishGuard(() => clock);
    for (let tick = 0; tick < 5; tick += 1) {
      guard.markEdit();
      clock += 300;
      expect(guard.allowsPublish()).toBe(false);
    }
    clock += 300;
    expect(guard.allowsPublish()).toBe(true);
  });
});

describe('item 10: same-page links', () => {
  function anchor(href: string | null, extra: { target?: string; download?: boolean } = {}) {
    return {
      getAttribute: (name: string) => (name === 'href' ? href : name === 'target' ? (extra.target ?? null) : null),
      hasAttribute: (name: string) => name === 'download' && Boolean(extra.download),
    };
  }

  function click(href: string | null, overrides: Partial<LinkClickEvent> = {}, extra: { target?: string; download?: boolean } = {}) {
    const preventDefault = vi.fn();
    const event: LinkClickEvent = {
      target: { closest: () => (href === null ? null : anchor(href, extra)) },
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault,
      stopImmediatePropagation: vi.fn(),
      ...overrides,
    };
    return { event, preventDefault };
  }

  function handler(ids: string[]) {
    const replaceUrl = vi.fn();
    const reveal = vi.fn();
    const handle = createHashLinkHandler({
      find: id => (ids.includes(id) ? { hasAttribute: () => true } : null),
      location: { pathname: '/flows/a', search: '?mode=edit' },
      replaceUrl,
      reveal,
    });
    return { handle, replaceUrl, reveal };
  }

  it('replaces the current entry instead of adding one, so a second press never reaches the leave prompt', () => {
    const { handle, replaceUrl, reveal } = handler(['main-content']);
    const first = click('#main-content');
    expect(handle(first.event)).toBe(true);
    expect(first.preventDefault).toHaveBeenCalled();
    expect(handle(click('#main-content').event)).toBe(true);
    expect(replaceUrl).toHaveBeenCalledTimes(2);
    expect(replaceUrl).toHaveBeenLastCalledWith('/flows/a?mode=edit#main-content');
    expect(reveal).toHaveBeenCalledTimes(2);
  });

  it('leaves links with no matching target to the browser', () => {
    const { handle, replaceUrl } = handler([]);
    const event = click('#missing');
    expect(handle(event.event)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(replaceUrl).not.toHaveBeenCalled();
  });

  it('ignores modified clicks, other buttons, new tabs, downloads, plain paths and bare hashes', () => {
    const { handle } = handler(['main-content']);
    expect(handle(click('#main-content', { metaKey: true }).event)).toBe(false);
    expect(handle(click('#main-content', { button: 1 }).event)).toBe(false);
    expect(handle(click('#main-content', { defaultPrevented: true }).event)).toBe(false);
    expect(handle(click('#main-content', {}, { target: '_blank' }).event)).toBe(false);
    expect(handle(click('#main-content', {}, { download: true }).event)).toBe(false);
    expect(handle(click('/runs').event)).toBe(false);
    expect(handle(click('#').event)).toBe(false);
    expect(handle(click(null).event)).toBe(false);
  });

  it('after a same-page link made before typing, one Back step leaves', () => {
    const { history, position, back } = fakeHistory(2);
    let proceed: () => void = () => undefined;
    const guard = createBackGuard({
      history,
      href: () => '/flow#main-content',
      isUnsaved: () => true,
      request: next => {
        proceed = next;
        return false;
      },
    });
    guard.arm();
    back();
    guard.onPopState();
    proceed();
    expect(history.go).toHaveBeenCalledTimes(1);
    expect(history.go).toHaveBeenCalledWith(-2);
    expect(position()).toBe(0);
  });
});
