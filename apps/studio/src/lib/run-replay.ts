import { sha256Hex } from '@archwayai/flows-config';
import { FlowsApiError, ReplayConflictError } from './api-client';
import { runAgainProblem, runState } from './run-words';
import type { StudioDataSource } from './types';
import { generateToken } from './wave5b-forms';

const UNCONFIRMED = 'We could not confirm whether the run started. Check the list or retry here.';

class UnconfirmedReplay extends Error {}
class ReplayStartFailed extends Error {}

function replayReceipt(response: unknown) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return undefined;
  const receipt = response as Record<string, unknown>;
  const { ok, status, deduplicated } = receipt;
  if (typeof status !== 'string' || typeof ok !== 'boolean' ||
      !readNonEmptyString(receipt.run_record_id) || !readNonEmptyString(receipt.run_id) ||
      !readNonEmptyString(receipt.workflow_id) || (deduplicated !== undefined && typeof deduplicated !== 'boolean')) {
    return undefined;
  }
  const { filter } = runState({ status });
  const expectedOk = filter !== 'failed' && filter !== 'cancelled';
  if (!filter || ok !== expectedOk) return undefined;
  return { status, filter, deduplicated };
}

export function replayMessage(response: unknown): string {
  const receipt = replayReceipt(response);
  if (!receipt) return UNCONFIRMED;
  const { status, filter, deduplicated } = receipt;
  if (status === 'start_failed') return 'The replay did not start.';
  if (status === 'timed_out') return 'The replay timed out.';
  if (filter === 'failed') return 'The replay failed.';
  if (filter === 'cancelled') return 'The replay was cancelled.';
  if (filter === 'succeeded') return 'The replay succeeded.';
  if (filter === 'waiting_approval') return 'The replay is waiting for approval.';
  if (status === 'waiting') return 'The replay is waiting.';
  if (status === 'pending' || status === 'queued') return 'The replay is waiting to start.';
  return deduplicated ? 'This run had already started. Check the list for its result.' : 'A new run started.';
}

// Store only the random request key. The server owns the run, the pinned
// version and the policy decision. Never save an override or submit on load.
function rememberedKey(slot: string) {
  try {
    const key = sessionStorage.getItem(slot);
    return key && /^[a-f0-9]{32}$/.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

function forgetKey(slot: string, key: string) {
  try {
    // A receipt can arrive after the operator has moved to a different view.
    if (sessionStorage.getItem(slot) === key) sessionStorage.removeItem(slot);
  } catch {
    // The tab can lose storage access while the request is in flight.
  }
}

export function createReplayAttempt(source: Pick<StudioDataSource, 'replayRun'>, scope?: string) {
  const attempts = new Map<string, { key: string; uncertain: boolean }>();
  const slotFor = (runId: string, nodeId: string) =>
    'flows.replay.v1.' + sha256Hex(JSON.stringify([scope, runId, nodeId]));

  function pendingKey(runId: string, nodeId: string) {
    if (!scope) return undefined;
    const slot = slotFor(runId, nodeId);
    const attempt = attempts.get(slot);
    return attempt?.uncertain ? attempt.key : rememberedKey(slot);
  }

  return {
    // Closing dismisses the prompt. It cannot undo an unconfirmed start.
    cancel() {
      for (const [slot, attempt] of attempts) {
        if (!scope || !attempt.uncertain) attempts.delete(slot);
      }
    },
    pendingKey,
    resume(runId: string, nodeId: string, key = pendingKey(runId, nodeId)) {
      if (!key) return false;
      attempts.set(slotFor(runId, nodeId), { key, uncertain: true });
      return true;
    },
    async replayRun(runId: string, fromNodeId: string, overridePolicy = false) {
      const slot = slotFor(runId, fromNodeId);
      const prior = attempts.get(slot);
      const saved = !prior && scope ? rememberedKey(slot) : undefined;
      const attempt = prior ?? { key: saved ?? generateToken(), uncertain: Boolean(saved) };
      const { key } = attempt;
      attempts.set(slot, attempt);
      if (scope) {
        // Write before sending so a reload during the request is covered too.
        try { sessionStorage.setItem(slot, key); } catch { /* Keep the in-view key. */ }
      }
      const uncertain = (message = UNCONFIRMED) => {
        attempt.uncertain = true;
        return new UnconfirmedReplay(scope && rememberedKey(slot) !== key
          ? message + ' This tab could not save the request. Stay on this page until you have a result.'
          : message);
      };
      const result = await source.replayRun(runId, fromNodeId, overridePolicy, key).catch(error => {
        if (error instanceof FlowsApiError) {
          const refused = error.status >= 400 && error.status < 500 && error.status !== 408;
          if (refused || error.message === 'workflow_start_failed') {
            // A refusal to retry cannot settle a previous, uncertain start.
            if (scope && !attempt.uncertain) forgetKey(slot, key);
            if (error.message === 'workflow_start_failed') throw new ReplayStartFailed(runAgainProblem(error.message));
            throw error;
          }
          if (error.message === 'run_persistence_failed' || error.message === 'workflow_start_uncertain') {
            throw uncertain(runAgainProblem(error.message));
          }
        }
        throw uncertain();
      });
      if (!replayReceipt(result)) throw uncertain();
      if (scope) forgetKey(slot, key);
      if (attempts.get(slot) === attempt) attempts.delete(slot);
      return result;
    },
  };
}

export const UNCERTAIN_REPLAY = 'This run may have started. Check the list before you run it again.';

export function replayMayHaveStarted(error: unknown): boolean {
  return !(error instanceof ReplayStartFailed) && !(error instanceof FlowsApiError && error.status >= 400 && error.status < 500 && error.status !== 408);
}

export interface PendingReplayOverride {
  readonly runId: string;
  readonly fromNodeId: string;
  readonly blockedNodes: readonly string[];
  readonly reason?: string;
}

export type ReplayAttemptOutcome =
  | { readonly kind: 'uncertain'; readonly message?: string }
  | {
      readonly kind: 'replayed';
      readonly fromNodeId: string;
      readonly newRunId?: string;
      readonly response: unknown;
    }
  | {
      readonly kind: 'override_required';
      readonly pending: PendingReplayOverride;
    }
  | {
      readonly kind: 'error';
      readonly message: string;
    };

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function extractReplayedRunId(response: unknown): string | undefined {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return undefined;
  const record = response as Record<string, unknown>;
  return (
    readNonEmptyString(record.run_record_id) ??
    readNonEmptyString(record.runRecordId) ??
    readNonEmptyString(record.run_id) ??
    readNonEmptyString(record.runId) ??
    readNonEmptyString(record.id)
  );
}

export function extractReplayConflict(
  error: unknown,
): { readonly blockedNodes: string[]; readonly reason?: string } | null {
  if (error instanceof ReplayConflictError) {
    return {
      blockedNodes: [...error.blockedNodes],
      ...(error.reason ? { reason: error.reason } : {}),
    };
  }
  if (error instanceof FlowsApiError && error.status === 409 && error.body && typeof error.body === 'object' && !Array.isArray(error.body)) {
    const body = error.body as Record<string, unknown>;
    if (body.code === 'REPLAY_NON_IDEMPOTENT_REFUSED' || body.error === 'REPLAY_NON_IDEMPOTENT_REFUSED' || Array.isArray(body.blockedNodes)) {
      const blockedNodes = Array.isArray(body.blockedNodes)
        ? body.blockedNodes.filter((item): item is string => typeof item === 'string')
        : [];
      const reason = readNonEmptyString(body.reason) ?? readNonEmptyString(body.message) ?? readNonEmptyString(body.error);
      return {
        blockedNodes,
        ...(reason ? { reason } : {}),
      };
    }
  }
  return null;
}

export async function requestNodeReplay(
  dataSource: Pick<StudioDataSource, 'replayRun'>,
  runId: string,
  fromNodeId: string,
): Promise<ReplayAttemptOutcome> {
  try {
    const response = await dataSource.replayRun(runId, fromNodeId, false);
    const newRunId = extractReplayedRunId(response);
    return {
      kind: 'replayed',
      fromNodeId,
      ...(newRunId ? { newRunId } : {}),
      response,
    };
  } catch (error) {
    const conflict = extractReplayConflict(error);
    if (conflict) {
      return {
        kind: 'override_required',
        pending: {
          runId,
          fromNodeId,
          blockedNodes: conflict.blockedNodes,
          ...(conflict.reason ? { reason: conflict.reason } : {}),
        },
      };
    }
    if (error instanceof UnconfirmedReplay) return { kind: 'uncertain', message: error.message };
    if (replayMayHaveStarted(error)) return { kind: 'uncertain' };
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : 'Replay failed',
    };
  }
}

export async function confirmOverrideReplay(
  dataSource: Pick<StudioDataSource, 'replayRun'>,
  pending: PendingReplayOverride,
): Promise<ReplayAttemptOutcome> {
  try {
    const response = await dataSource.replayRun(pending.runId, pending.fromNodeId, true);
    const newRunId = extractReplayedRunId(response);
    return {
      kind: 'replayed',
      fromNodeId: pending.fromNodeId,
      ...(newRunId ? { newRunId } : {}),
      response,
    };
  } catch (error) {
    if (error instanceof UnconfirmedReplay) return { kind: 'uncertain', message: error.message };
    if (replayMayHaveStarted(error)) return { kind: 'uncertain' };
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : 'Override replay failed',
    };
  }
}
