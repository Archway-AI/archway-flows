import { runState, statusesFor, type RunState } from './run-words';
import type { StudioDataSource, StudioRun } from './types';

/** How many runs the server sends at most. */
export const RUN_PAGE = 50;

/** The newest runs of one automation or of all, and the newest with one result. */
export interface RunList {
  readonly flow: string;
  readonly filter: RunState['filter'];
  readonly newest: readonly StudioRun[];
  /** Asked for only when `newest` is not every run there is. */
  readonly matching?: readonly StudioRun[];
}

export async function loadRuns(dataSource: Pick<StudioDataSource, 'listRuns'>, flow: string, filter: RunState['filter']): Promise<RunList> {
  const scope = flow ? { flow } : {};
  const newest = await dataSource.listRuns(scope);
  if (!filter || newest.length < RUN_PAGE) return { flow, filter, newest };
  return { flow, filter, newest, matching: await dataSource.listRuns({ ...scope, status: statusesFor(filter) }) };
}

const runCount = (count: number) => `${count} ${count === 1 ? 'run' : 'runs'}`;

/**
 * What the page can show for the chosen filters from the list it has, which may be the answer to the
 * filters chosen before: the rows, the words about how many there are, and the numbers that are true.
 */
export function readRuns(list: RunList | undefined, flow: string, filter: RunState['filter'], opened?: StudioRun) {
  const here = list?.flow === flow ? list : undefined;
  const complete = here !== undefined && here.newest.length < RUN_PAGE;
  const inFilter = (value: string) => (run: StudioRun) => !value || runState(run).filter === value;
  const found = !filter
    ? here?.newest
    : complete
      ? here.newest.filter(inFilter(filter))
      : here?.filter === filter
        ? here.matching?.filter(inFilter(filter))
        : undefined;
  // A run opened from a link can be older than the list reaches.
  const older = found && opened && !found.some(run => run.id === opened.id) ? opened : undefined;

  let said = 'Loading…';
  if (found && here) {
    const capped = !complete && (!filter || (here.matching?.length ?? 0) >= RUN_PAGE);
    if (capped) said = `Newest ${runCount(found.length)}${filter ? ' that match' : ''}`;
    else said = complete && filter ? `${found.length} of ${runCount(here.newest.length)}` : runCount(found.length);
    if (older) said += ', and the one you opened';
  }

  return {
    rows: found && (older ? [...found, older] : found),
    said,
    /** Undefined unless every run is here to be counted. */
    count: (value: string) => (complete ? here.newest.filter(inFilter(value)).length : undefined),
    /** True when this automation, or the organization, has no run at all. */
    none: here !== undefined && !here.newest.length && !opened,
  };
}
