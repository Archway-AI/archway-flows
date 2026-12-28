import type { StatusTone } from '../components/list-parts';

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

// What the server writes on a run it gave up on before it began.
const NEVER_STARTED = 'Reaped stale pending run';

export function runState(run: { status: string; awaitingApproval?: boolean; errorSummary?: string }): RunState {
  if (run.awaitingApproval) return STATES.waiting_approval!;
  if (run.status === 'timed_out' && run.errorSummary === NEVER_STARTED) return STATES.start_failed!;
  return STATES[run.status] ?? { word: 'Unknown', tone: 'neutral', filter: '' };
}

/** The statuses the server is asked for under one filter, with commas between them. */
export function statusesFor(filter: RunState['filter']): string {
  return Object.keys(STATES).filter(status => STATES[status]!.filter === filter).join(',');
}

function sentence(words: string): string {
  const parts = words.split(/[\s_.-]+/).filter(Boolean).map(word => (/^[A-Z]{2,4}$/.test(word) ? word : word.toLowerCase()));
  const text = parts.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const NOT_SET_UP = 'A step is not set up correctly.';
const NOT_KNOWN = 'It is not known whether the action happened. Check before you run it again.';
const START_NOT_KNOWN = 'It is not known whether the run started. Check before you run it again.';
const BAD_DATA = 'A step got information it could not use.';
const BAD_ADDRESS = 'A step points to a web address that is not allowed.';
const UNREACHABLE = 'A web address in a step could not be reached.';
const SECRET_IN_REPLY = 'A reply held a password or a key, so the run stopped.';
const AI_LIMIT = 'The AI assistant reached its limit before it finished.';
const AI_NOT_ALLOWED = 'The AI assistant tried something it is not allowed to do.';
const NOT_APPROVED = 'The approval could not be used, so the step did not go ahead.';

const REASONS: Partial<Record<string, string>> = {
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
  DATA_ERROR: BAD_DATA,
  DUPLICATE_KEY: BAD_DATA,
  MISSING_PATH: BAD_DATA,
  ITEM_LIMIT_EXCEEDED: 'A step got more information than it can handle.',
  BYTE_LIMIT_EXCEEDED: 'A step got more information than it can handle.',
  RESPONSE_TOO_LARGE: 'A service sent back more than a step can take.',
  REQUEST_FAILED: UNREACHABLE,
  DNS_RESOLUTION_FAILED: UNREACHABLE,
  SSRF_BLOCKED: BAD_ADDRESS,
  REDIRECT_BLOCKED: BAD_ADDRESS,
  TOO_MANY_REDIRECTS: BAD_ADDRESS,
  INVALID_URL: NOT_SET_UP,
  MISSING_IDEMPOTENCY_KEY: NOT_SET_UP,
  INVALID_IDEMPOTENCY_KEY: NOT_SET_UP,
  MUTATING_TOOL_FORBIDDEN: NOT_SET_UP,
  POLL_MUTATING_TOOL_FORBIDDEN: NOT_SET_UP,
  CONNECT_SECRET_BROKER_UNSUPPORTED: NOT_SET_UP,
  FORBIDDEN_SECRET_PROFILE: 'A step asked for a saved key it may not use.',
  RAW_SECRET_IN_RESPONSE: SECRET_IN_REPLY,
  SANDBOX_OUTPUT_SECRET_DETECTED: SECRET_IN_REPLY,
  AGENT_SECRET_DETECTED: SECRET_IN_REPLY,
  SCHEMA_HASH_MISMATCH: 'A connected app has changed. Open the automation, check its steps and publish it again.',
  TOOL_NOT_FOUND: 'A connected app no longer offers what a step asks for.',
  BLOB_NOT_FOUND: 'A file that a step needs is no longer there.',
  QUOTA_EXCEEDED: 'Your organization reached its limit for runs.',
  RUN_REGISTER_FAILED: 'The run could not be started.',
  DUPLICATE_IDEMPOTENCY_KEY: 'This step was already tried for the same event, so it was not run again. Check whether it happened.',
  IDEMPOTENCY_WINDOW_EXCEEDED: 'It was too late to try this step again safely. Check whether it happened.',
  ACTION_MISMATCH: NOT_KNOWN,
  WARRANT_INVALID: NOT_APPROVED,
  WARRANT_ORG_MISMATCH: NOT_APPROVED,
  WARRANT_BINDING_MISMATCH: NOT_APPROVED,
  WARRANT_ALREADY_CONSUMED: 'This approval was already used.',
  AGENT_MODEL_ERROR: 'The AI assistant did not answer.',
  AGENT_EXECUTOR_UNCONFIGURED: 'The AI assistant is not set up.',
  AGENT_OUTPUT_SCHEMA_INVALID: 'The AI assistant gave an answer the step could not use.',
  AGENT_MAX_STEPS_EXCEEDED: AI_LIMIT,
  AGENT_TOKEN_BUDGET_EXCEEDED: AI_LIMIT,
  AGENT_RESPONSE_TOO_LARGE: AI_LIMIT,
  AGENT_TOOL_NOT_ALLOWED: AI_NOT_ALLOWED,
  AGENT_TOOL_NOT_READ_ONLY: AI_NOT_ALLOWED,
  AGENT_SELF_APPROVAL_BLOCKED: AI_NOT_ALLOWED,
  output_rejected: 'The reply did not pass its check.',
  output_validation_incomplete: 'The reply could not be checked in time.',
  uncertain_start: START_NOT_KNOWN,
  uncertain_in_flight: START_NOT_KNOWN,
  uncertain_reclaim: START_NOT_KNOWN,
  [NEVER_STARTED]: 'The run could not be started.',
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
  if (message === 'run_persistence_failed') return 'The run started, but its status could not be saved. Check the list or retry here.';
  if (message === 'workflow_start_failed') return 'The new run could not start. Try again in a moment.';
  return /^[A-Za-z]+(_[A-Za-z]+)+$/.test(message) ? 'This run cannot be run again from this step.' : message;
}

const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

export function whenText(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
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
