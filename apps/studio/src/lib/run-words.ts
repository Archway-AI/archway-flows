import { BUILTIN_ESTATE_MANIFESTS } from '@archwayai/flows-extensions';
import type { StatusTone } from '../components/list-parts';
import { appName } from './app-names';
import type { StudioTriggerSummary } from './types';

/** The filter values are the ones the address has always carried. */
export const RUN_FILTERS = [
  { value: 'waiting_approval', label: 'Needs approval' },
  { value: 'failed', label: 'Failed' },
  { value: 'running', label: 'Running' },
  { value: 'succeeded', label: 'Succeeded' },
  { value: 'cancelled', label: 'Cancelled' },
] as const;

export interface RunState {
  readonly word: string;
  readonly tone: StatusTone;
  readonly filter: (typeof RUN_FILTERS)[number]['value'] | '';
}

const STATES: Record<string, RunState> = {
  pending: { word: 'Starting', tone: 'running', filter: 'running' },
  queued: { word: 'Waiting to start', tone: 'running', filter: 'running' },
  running: { word: 'Running', tone: 'running', filter: 'running' },
  waiting: { word: 'Waiting', tone: 'running', filter: 'running' },
  waiting_approval: { word: 'Waiting for approval', tone: 'waiting', filter: 'waiting_approval' },
  succeeded: { word: 'Succeeded', tone: 'ok', filter: 'succeeded' },
  failed: { word: 'Failed', tone: 'failed', filter: 'failed' },
  cancelled: { word: 'Cancelled', tone: 'neutral', filter: 'cancelled' },
  timed_out: { word: 'Took too long', tone: 'failed', filter: 'failed' },
  start_failed: { word: 'Did not start', tone: 'failed', filter: 'failed' },
};

export function runState(status: string, pendingActionId?: string): RunState {
  if (pendingActionId) return STATES.waiting_approval!;
  return STATES[status] ?? { word: 'Unknown', tone: 'neutral', filter: '' };
}

function sentence(words: string): string {
  const parts = words.split(/[\s_.-]+/).filter(Boolean).map(word => (/^[A-Z]{2,4}$/.test(word) ? word : word.toLowerCase()));
  const text = parts.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const EVENTS = new Map(
  BUILTIN_ESTATE_MANIFESTS.flatMap(manifest =>
    manifest.triggers.map(trigger => [trigger.eventName, { app: manifest.appSlug, title: trigger.title }] as const),
  ),
);

const STARTS: Record<string, string> = {
  manual: 'Started by a person',
  schedule: 'On a schedule',
  poll: 'A regular check for new items',
  form: 'A form was sent',
  chat: 'A chat message',
  email: 'An email',
  mcp_tool: 'Started by an assistant',
  subflow: 'Started by another automation',
};

/** What started a run, and the app whose icon stands beside it. */
export function startedBy(trigger: StudioTriggerSummary | undefined): { words: string; app: string } {
  const event = trigger?.eventName ? EVENTS.get(trigger.eventName) : undefined;
  const provider = trigger?.provider === 'archway' ? undefined : trigger?.provider;
  const app = event?.app ?? provider ?? 'flows';
  if (trigger?.type === 'connections_event') {
    if (event) return { words: `${sentence(event.title)} in ${appName(event.app)}`, app };
    return { words: trigger.eventName ? sentence(trigger.eventName) : 'Something happened in a connected app', app };
  }
  if (trigger?.type === 'webhook') {
    const name = provider && (appName(provider) === provider ? sentence(provider) : appName(provider));
    return { words: `A message from ${name ?? 'another system'}`, app };
  }
  return { words: STARTS[trigger?.type ?? ''] ?? '', app };
}

const NOT_SET_UP = 'A step is not set up correctly.';
const NOT_KNOWN = 'It is not known whether the action happened. Check before you run it again.';

const REASONS: Record<string, string> = {
  CONNECT_TRANSPORT: 'The connected service could not be reached.',
  CONNECT_TIMEOUT: 'The connected service did not answer in time.',
  CONNECT_TOOL_ERROR: 'The connected service answered with an error.',
  CONNECT_PROFILE_UNCONFIGURED: 'The connected account is not set up.',
  CONNECTOR_RATE_LIMITED: 'The connected service was asked too often.',
  TIMEOUT: 'A step took too long.',
  AGENT_TIMEOUT: 'A step took too long.',
  STOP_AND_ERROR: 'The automation is set to stop here.',
  CONSENT_WITHDRAWN: 'The person withdrew their consent.',
  LEDGER_ERROR: 'There was a problem with Action Ledger.',
  LEDGER_POLL_FAILED: 'There was a problem with Action Ledger.',
  LEDGER_COMPLETION_UNCONFIRMED: NOT_KNOWN,
  GOVERNED_OUTCOME_UNKNOWN: NOT_KNOWN,
  CHILD_START_FAILED: 'A follow-up automation could not start.',
  TENANT_CONCURRENCY_LIMITED: 'Too many automations were running at once.',
  SECRET_RESOLUTION_FAILED: 'A saved key could not be read.',
  SECRET_RESOLUTION_UNAVAILABLE: 'A saved key could not be read.',
  INVALID_CONFIG: NOT_SET_UP,
  INVALID_DEFINITION: NOT_SET_UP,
  INVALID_ARGS: NOT_SET_UP,
  INVALID_EXPRESSION: NOT_SET_UP,
  UNSUPPORTED_NODE: NOT_SET_UP,
  DATA_ERROR: 'A step got information it could not use.',
  output_rejected: 'The reply did not pass its check.',
  output_validation_incomplete: 'The reply could not be checked in time.',
};

export function stoppedBecause(code: string | undefined, runStatus?: string): string {
  if (runStatus === 'start_failed') return 'The run could not be started.';
  return REASONS[code ?? ''] ?? (runStatus === 'timed_out' ? 'The run took too long.' : 'Something went wrong in a step.');
}

const STEP_STATES: Record<string, string> = {
  succeeded: 'Done',
  failed: 'Failed',
  running: 'Running',
  waiting: 'Waiting',
  waiting_approval: 'Waiting for approval',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
  timed_out: 'Took too long',
};

export function stepState(status: string): string {
  return STEP_STATES[status] ?? sentence(status);
}

export function stepName(nodeId: string): string {
  return sentence(nodeId);
}

/** The server answers a refused "run again" with a code. A person gets a sentence. */
export function runAgainProblem(message: string): string {
  if (message === 'workflow_start_uncertain') return 'It is not known whether the new run started. Look at the list before you try again.';
  if (message === 'workflow_start_failed' || message === 'run_persistence_failed') return 'The new run could not start. Try again in a moment.';
  return /^[A-Za-z]+(_[A-Za-z]+)+$/.test(message) ? 'This run cannot be run again from this step.' : message;
}

const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export function whenText(iso: string, now: Date): string {
  const at = new Date(iso);
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  const clock = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((dayStart(now) - dayStart(at)) / 86_400_000);
  if (days === 0) return `Today, ${clock}`;
  if (days === 1) return `Yesterday, ${clock}`;
  const date = at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  return `${date}, ${clock}`;
}

export function durationText(ms: number): string {
  if (ms < 100) return 'under 0.1 s';
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 172_800_000) return `${Math.round(ms / 3_600_000)} h`;
  return `${Math.round(ms / 86_400_000)} days`;
}
