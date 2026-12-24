import type { LocalTimeOptions } from './local-time';
import { summarizeRecentEvent, type RecentEventSummary } from './trigger-tester';
import { SHADOW_REPLAY_RUN_LIMIT, type RecentEventsResult } from './wave5c-api';

export type TestDataSource = 'sample' | 'recent' | 'own' | 'past_runs';

export interface TestDataMenuEntry {
  readonly source: TestDataSource;
  readonly label: string;
  readonly disabled: boolean;
  readonly hint?: string;
}

export interface TestDataMenuInput {
  readonly recentEvents?: RecentEventsResult | null;
  readonly pastRunCount?: number | null;
}

export const PAST_RUNS_LABEL = `The last ${SHADOW_REPLAY_RUN_LIMIT} runs`;
export const NO_RUNS_YET = 'No runs yet';

export function buildTestDataMenu(input: TestDataMenuInput = {}): TestDataMenuEntry[] {
  const recent = input.recentEvents;
  const recentEntry: TestDataMenuEntry =
    recent?.status === 'unavailable'
      ? { source: 'recent', label: 'Recent events', disabled: true, hint: recent.reason }
      : recent?.status === 'ok' && recent.events.length === 0
        ? { source: 'recent', label: 'Recent events', disabled: true, hint: 'No events yet' }
        : { source: 'recent', label: 'Recent events', disabled: false };
  const noRuns = input.pastRunCount === 0;
  return [
    { source: 'sample', label: 'Sample event', disabled: false },
    recentEntry,
    { source: 'own', label: 'Your own data', disabled: false },
    { source: 'past_runs', label: PAST_RUNS_LABEL, disabled: noRuns, ...(noRuns ? { hint: NO_RUNS_YET } : {}) },
  ];
}

export function recentEventMenuItems(recent: RecentEventsResult | null | undefined, options: LocalTimeOptions = {}): RecentEventSummary[] {
  if (!recent || recent.status !== 'ok') return [];
  return recent.events.map(event => summarizeRecentEvent(event, options));
}
