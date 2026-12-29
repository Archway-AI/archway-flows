import { expect, it } from 'vitest';
import { recentRuns } from '../recent-runs';

it('counts only the last thirty days when timestamps are available and flags incomplete history', () => {
  const now = Date.parse('2026-12-21');
  const one = { startedAt: '2026-12-20' };
  expect(recentRuns([one, { startedAt: '2026-01-01' }], now)).toEqual({ rows: [one], countsKnown: true, windowKnown: true, capped: false });
  expect(recentRuns([one, {}], now).windowKnown).toBe(false);
  expect(recentRuns(Array(50).fill(one), now).capped).toBe(true);
});

it('does not report zero live runs when tests fill the entire window', () => {
  expect(recentRuns(Array(50).fill({ dryRun: true })).countsKnown).toBe(false);
  expect(recentRuns([]).countsKnown).toBe(true);
});
