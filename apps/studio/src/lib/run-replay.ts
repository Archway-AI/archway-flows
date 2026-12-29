import { FlowsApiError, ReplayConflictError } from './api-client';
import type { StudioDataSource } from './types';

export const UNCERTAIN_REPLAY = 'This run may have started. Check the list before you run it again.';

export function replayMayHaveStarted(error: unknown): boolean {
  return !(error instanceof FlowsApiError && error.status >= 400 && error.status < 500 && error.status !== 408);
}

export interface PendingReplayOverride {
  readonly runId: string;
  readonly fromNodeId: string;
  readonly blockedNodes: readonly string[];
  readonly reason?: string;
}

export type ReplayAttemptOutcome =
  | { readonly kind: 'uncertain' }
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
    if (replayMayHaveStarted(error)) return { kind: 'uncertain' };
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : 'Override replay failed',
    };
  }
}
