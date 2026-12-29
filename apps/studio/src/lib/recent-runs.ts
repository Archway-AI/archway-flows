/** listRuns returns at most 50 records, including tests. */
export function recentRuns<T extends { startedAt?: string; dryRun?: boolean }>(runs: T[], now = Date.now()) {
  const live = runs.filter(run => !run.dryRun);
  const windowKnown = live.every(run => Number.isFinite(Date.parse(run.startedAt ?? '')));
  const cutoff = now - 30 * 86400000;
  const rows = windowKnown ? live.filter(run => Date.parse(run.startedAt!) >= cutoff) : live;
  const capped = runs.length >= 50;
  return { rows, windowKnown, capped, countsKnown: !capped || rows.length > 0 };
}
