import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildCheckReport, publishBlocked, withoutUnfinishedRuleFindings } from '../check-findings';
import { createBackGuard, type BackGuardHistory } from '../back-guard';
import { createEditPublishGuard, PUBLISH_AFTER_EDIT_QUIET_MS } from '../editor-actions';
import {
  buildPanelMetrics,
  buildStepMetrics,
  failurePercentText,
  noRunsText,
} from '../flow-analytics';
import { createLeaveLinkHandler } from '../workspace-guards';
import { friendlyStepText } from '../friendly-text';
import { buildGoesToRows, removeLineTo } from '../goes-to';
import {
  cooldownSeconds,
  derivePendingReentryErrors,
  describeCooldown,
  offersReentryPolicy,
  resolveReentryView,
  splitCooldown,
} from '../reentry-policy';
import { loopPassLabel } from '../test-results';
import type { StudioFlow, StudioRunStep } from '../types';

const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

function flowWith(nodes: Record<string, unknown>[], edges: Record<string, unknown>[]): StudioFlow {
  return {
    schema: 'flows/v1',
    slug: 'f',
    title: 'F',
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges,
  } as unknown as StudioFlow;
}

describe('stack item 1: the Edit to Publish guard', () => {
  it('ignores Publish for 600 ms after Edit and allows it afterwards', () => {
    let clock = 1000;
    const guard = createEditPublishGuard(() => clock);
    expect(guard.allowsPublish()).toBe(true);
    guard.markEdit();
    clock += 250;
    expect(guard.allowsPublish()).toBe(false);
    clock += 650;
    expect(guard.allowsPublish()).toBe(true);
    expect(PUBLISH_AFTER_EDIT_QUIET_MS).toBe(600);
  });

  it('does not restart the 600 ms window at a blocked try but does at each marked edit', () => {
    let clock = 0;
    const guard = createEditPublishGuard(() => clock);
    guard.markEdit();
    clock += 450;
    expect(guard.allowsPublish()).toBe(false);
    clock += 200;
    expect(guard.allowsPublish()).toBe(true);
    guard.markEdit();
    clock += 450;
    guard.markEdit();
    clock += 450;
    expect(guard.allowsPublish()).toBe(false);
    clock += 200;
    expect(guard.allowsPublish()).toBe(true);
  });
});

describe('stack item 2: the + layer sits above the edges', () => {
  it('lifts the edge label and plus above the edge layers', () => {
    const css = read('../../studio.css');
    for (const selector of ['.studio-edge-label', '.studio-edge-plus']) {
      const block = css.match(new RegExp(`${selector.replace('.', '\\.')} \\{[^}]*\\}`));
      const z = Number(block?.[0].match(/z-index: (\d+)/)?.[1]);
      expect(z).toBeGreaterThanOrEqual(1002);
    }
  });
});

describe('stack item 4 and 5: re-entry', () => {
  it('turns an invalid cooldown draft into a pending error and clears it when the stored policy changes', () => {
    const valid = { id: 'start', type: 'manual', reentryPolicy: { kind: 'cooldown', seconds: 3600 } };
    const entry = { amount: '400', unit: 'days' as const, syncedFrom: 'cooldown:3600', error: 'The longest wait is 365 days.' };
    expect(derivePendingReentryErrors(valid as never, { start: entry })).toEqual({ start: entry.error });
    expect(derivePendingReentryErrors({ ...valid, reentryPolicy: { kind: 'cooldown', seconds: 7200 } } as never, { start: entry })).toEqual({});
  });

  it('shows exact seconds, singular and plural labels and the 7 day default', () => {
    expect(splitCooldown(90)).toEqual({ amount: 90, unit: 'seconds' });
    expect(describeCooldown(86400)).toBe('1 day');
    expect(describeCooldown(3600)).toBe('1 hour');
    expect(describeCooldown(7200)).toBe('2 hours');
    expect(resolveReentryView('always', undefined)).toMatchObject({ amount: '7', unit: 'days' });
  });

  it('rejects empty, short and long amounts', () => {
    expect(cooldownSeconds('', 'days').ok).toBe(false);
    expect(cooldownSeconds('30', 'seconds').ok).toBe(false);
    expect(cooldownSeconds('400', 'days').ok).toBe(false);
    expect(cooldownSeconds('90', 'seconds')).toEqual({ ok: true, seconds: 90 });
  });

  it('is not offered on schedule and poll starts', () => {
    expect(offersReentryPolicy('schedule')).toBe(false);
    expect(offersReentryPolicy('poll')).toBe(false);
    expect(offersReentryPolicy('webhook')).toBe(true);
  });
});

describe('stack item 6: no runs yet', () => {
  const analytics = { totalRuns: 0, windowDays: 30, nodes: [] } as never;
  it('says no runs on the start and shows no zero counts', () => {
    expect(noRunsText(30)).toBe('No runs in the last 30 days');
    const start = buildStepMetrics({ shape: 'start', nodeType: 'manual', nodeId: 'start', analytics });
    expect(start?.parts[0]?.text).toBe('No runs in the last 30 days');
    for (const shape of ['check', 'action', 'approval', 'wait'] as const) {
      expect(buildStepMetrics({ shape, nodeType: 'noop', nodeId: 'x', analytics })).toBeNull();
    }
  });
});

describe('stack item 17: numbers polish', () => {
  const base = { nodeId: 'x', waiting: 0, succeeded: 5, failed: 1, skipped: 0, avgDurationMs: 10, p95DurationMs: 20 } as never;
  it('hides average and p95 under 20 finished and labels waiting now', () => {
    const rows = buildPanelMetrics(base).map(row => row.label);
    expect(rows[0]).toBe('Waiting now');
    expect(rows).not.toContain('Average time');
    expect(rows).not.toContain('95 of 100 finish within');
    const many = buildPanelMetrics({ ...(base as object), succeeded: 40 } as never).map(row => row.label);
    expect(many).toContain('Average time');
  });
  it('uses under 0.1% and over 99.9%', () => {
    expect(failurePercentText({ succeeded: 5000, failed: 1 })).toBe('under 0.1%');
    expect(failurePercentText({ succeeded: 1, failed: 5000 })).toBe('over 99.9%');
  });
  it('shows no warning on an approval with nothing waiting', () => {
    const analytics = { totalRuns: 10, windowDays: 30, nodes: [{ nodeId: 'a', waiting: 0, succeeded: 3, failed: 0, skipped: 0, avgDurationMs: 0, p95DurationMs: 0 }] } as never;
    const metrics = buildStepMetrics({ shape: 'approval', nodeType: 'approval', nodeId: 'a', analytics });
    expect(metrics?.parts.some(part => part.tone === 'warning')).toBe(false);
    expect(metrics?.parts.map(part => part.text).join(' ')).not.toContain('0 waiting');
  });
});

describe('stack item 12: friendly titles', () => {
  it('replaces raw ids and rule codes with step titles', () => {
    const flow = flowWith([{ id: 'check_big_order', type: 'branch', title: 'Big order?', condition: { op: 'in', path: 'a', values: [1] } }], []);
    const text = friendlyStepText(flow, 'R04_FILTER_AST check_big_order: pick a field');
    expect(text).not.toContain('R04_');
    expect(text).not.toContain('check_big_order');
    expect(text).toContain('Big order?');
  });
});

describe('stack item 15: pass labels', () => {
  const step = (nodeId: string): StudioRunStep => ({ nodeId, status: 'succeeded' }) as StudioRunStep;
  it('labels any step that ran more than once', () => {
    const steps = [step('a'), step('a'), step('b')];
    expect(loopPassLabel(steps, 0)).toBe('Pass 1 of 2');
    expect(loopPassLabel(steps, 1)).toBe('Pass 2 of 2');
    expect(loopPassLabel(steps, 2)).toBeNull();
  });
});

describe('stack item 16: Goes to', () => {
  const flow = flowWith(
    [
      { id: 'route', type: 'branch', title: 'Route', condition: { op: 'in', path: 'a', values: [1] } },
      { id: 'tag', type: 'noop', title: 'Tag order' },
      { id: 'hold', type: 'noop', title: 'Hold order' },
    ],
    [
      { from: 'start', port: 'out', to: 'route' },
      { from: 'route', port: 'true', to: 'tag' },
      { from: 'route', port: 'false', to: 'hold' },
    ],
  );
  it('lists each connection and removes one line only', () => {
    const rows = buildGoesToRows(flow, 'route');
    expect(rows.map(row => row.targetTitle)).toEqual(expect.arrayContaining(['Tag order', 'Hold order']));
    const next = removeLineTo(flow, 'route', 'tag');
    expect(next.edges.filter(edge => edge.from === 'route').map(edge => edge.to)).toEqual(['hold']);
    expect(next.nodes.length).toBe(3);
  });
});

describe('stack item 8: the back guard', () => {
  function fakeHistory() {
    const entries: unknown[] = [null, null];
    const urls: Array<string | undefined> = [undefined, undefined];
    let index = 1;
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
        index += 1;
      }),
      replaceState: vi.fn((state: unknown, _unused: string, url?: string | null) => {
        urls[index] = url ?? urls[index];
      }),
      go: vi.fn((delta: number) => {
        index += delta;
      }),
    };
    return { history, position: () => index, urls };
  }

  it('asks once on back with unsaved changes and stays put on Stay', () => {
    const { history, position } = fakeHistory();
    let proceed: (() => void) | null = null;
    const request = vi.fn((next: () => void) => {
      proceed = next;
      return true;
    });
    const guard = createBackGuard({ history, href: () => '/f', isUnsaved: () => true, request });
    guard.arm();
    expect(position()).toBe(2);
    history.go(-1);
    guard.onPopState();
    expect(request).toHaveBeenCalledTimes(1);
    expect(position()).toBe(2);
    expect(guard.isArmed()).toBe(true);
    expect(proceed).not.toBeNull();
  });

  it('leaves two entries back once the user agrees', () => {
    const { history, position } = fakeHistory();
    const onLeaving = vi.fn();
    let proceed: () => void = () => undefined;
    const guard = createBackGuard({
      history,
      href: () => '/f',
      isUnsaved: () => true,
      request: next => {
        proceed = next;
        return true;
      },
      onLeaving,
    });
    guard.arm();
    history.go(-1);
    guard.onPopState();
    proceed();
    guard.onPopState();
    expect(onLeaving).toHaveBeenCalledTimes(1);
    expect(position()).toBe(0);
  });

  it('steps once on the proceed after a save already disarmed the guard', () => {
    const { history } = fakeHistory();
    let proceed: () => void = () => undefined;
    const guard = createBackGuard({
      history,
      href: () => '/f',
      isUnsaved: () => true,
      request: next => {
        proceed = next;
        return true;
      },
    });
    guard.arm();
    history.go(-1);
    guard.onPopState();
    guard.disarm();
    vi.mocked(history.go).mockClear();
    proceed();
    expect(vi.mocked(history.go).mock.calls).toEqual([[-1]]);
  });

  it('keeps asking on repeated back after a stay', () => {
    const { history } = fakeHistory();
    const request = vi.fn(() => true);
    const guard = createBackGuard({ history, href: () => '/f', isUnsaved: () => true, request });
    guard.arm();
    history.go(-1);
    guard.onPopState();
    history.go(-1);
    guard.onPopState();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('ignores a step that changes only the hash', () => {
    const { history } = fakeHistory();
    let href = 'https://x.test/f?mode=edit';
    const request = vi.fn(() => true);
    const guard = createBackGuard({ history, href: () => href, isUnsaved: () => true, request });
    guard.arm();
    href = 'https://x.test/f?mode=edit#main-content';
    guard.onPopState();
    expect(request).not.toHaveBeenCalled();
    expect(history.go).not.toHaveBeenCalled();
    expect(guard.isArmed()).toBe(true);
  });

  it('does not intercept a link that changes only the hash', () => {
    const guard = { request: vi.fn(() => true) };
    const handle = createLeaveLinkHandler({
      guard,
      isUnsaved: () => true,
      location: { href: 'https://x.test/f?mode=edit', origin: 'https://x.test' },
      navigate: vi.fn(),
    });
    for (const href of ['#main-content', '/f?mode=edit#main-content', 'https://x.test/f?mode=edit#top']) {
      const anchor = { getAttribute: (name: string) => (name === 'href' ? href : null), hasAttribute: () => false };
      const handled = handle({
        target: { closest: () => anchor },
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      });
      expect(handled).toBe(false);
    }
    expect(guard.request).not.toHaveBeenCalled();
  });

  it('keeps the chosen view in the URL when disarming after a save (async popstate)', () => {
    const { history, urls, position } = fakeHistory();
    let href = '/f';
    const guard = createBackGuard({ history, href: () => href, isUnsaved: () => true, request: () => true });
    guard.arm();
    href = '/f?view=json';
    guard.disarm();
    expect(position()).toBe(1);
    expect(history.replaceState).not.toHaveBeenCalled();
    guard.onPopState();
    expect(history.replaceState).toHaveBeenCalledWith(null, '', '/f?view=json');
    expect(urls[1]).toBe('/f?view=json');
    guard.onPopState();
    expect(history.replaceState).toHaveBeenCalledTimes(1);
  });

  it('keeps the chosen view when popstate fires synchronously inside go()', () => {
    const { history, urls } = fakeHistory();
    let href = '/f';
    const guard = createBackGuard({ history, href: () => href, isUnsaved: () => true, request: () => true });
    const go = history.go;
    history.go = vi.fn((delta: number) => {
      go(delta);
      guard.onPopState();
    });
    guard.arm();
    href = '/f?view=json';
    guard.disarm();
    expect(urls[1]).toBe('/f?view=json');
    expect(history.replaceState).toHaveBeenCalledTimes(1);
  });

  it('goes straight back when nothing is unsaved', () => {
    const { history, position } = fakeHistory();
    const request = vi.fn(() => true);
    const guard = createBackGuard({ history, href: () => '/f', isUnsaved: () => false, request });
    guard.arm();
    history.go(-1);
    guard.onPopState();
    guard.onPopState();
    expect(request).not.toHaveBeenCalled();
    expect(position()).toBe(0);
  });
});

describe('stack item 7 and 11: Check parity and unfinished rows', () => {
  const flow = flowWith(
    [
      { id: 'skipme', type: 'noop', title: 'Skip me', runMode: 'draft' },
      { id: 'user', type: 'noop', title: 'Use it', input: '{{ steps.skipme.output.x }}' },
    ],
    [
      { from: 'start', port: 'out', to: 'skipme' },
      { from: 'skipme', port: 'out', to: 'user' },
    ],
  );
  const finding = (rule: string, extra: Record<string, unknown> = {}) => ({ rule, severity: 'error', path: '$.nodes[1]', message: `${rule} user broken`, ...extra });

  it('drops the server draft-reference error and keeps one local warning', () => {
    const report = buildCheckReport({
      flow,
      validation: { findings: [], findingsByNode: new Map(), errorCount: 0, warningCount: 0 } as never,
      audit: { findings: [{ code: 'DRAFT_NODE_REFERENCED', severity: 'error', nodeId: 'user', message: 'user reads a skipped step' }] as never },
    });
    const all = [...report.mustFix, ...report.worthALook, ...report.suggestions];
    expect(all.some(entry => entry.code === 'DRAFT_NODE_REFERENCED')).toBe(false);
    expect(publishBlocked(report)).toBe(false);
  });

  it('counts an unfinished row once and hides the R04 duplicate', () => {
    const duplicate = finding('R04_FILTER_AST');
    const validation = {
      findings: [duplicate],
      findingsByNode: new Map([['user', [duplicate]]]),
      errorCount: 1,
      warningCount: 0,
    } as never;
    const report = buildCheckReport({ flow, validation, pendingInspectorErrors: { user: 'Pick a field.' } });
    const mustFix = report.mustFix;
    expect(mustFix).toHaveLength(1);
    expect(mustFix[0]?.message).not.toContain('R04_');
    const stripped = withoutUnfinishedRuleFindings(flow, validation, { user: 'Pick a field.' });
    expect(stripped.errorCount).toBe(0);
  });
});
