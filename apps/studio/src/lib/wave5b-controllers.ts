import { buildBackfillRequest, validateBackfillDraft, type BackfillDraft, type BackfillResult } from './bulk-runs';
import { validateBindingDraft, type BindingDraft, type BindingTestResult, type ConnectBinding } from './connect-bindings';
import { buildSubmission, validateFormValues, type FormValues, type PublicFormField } from './wave5b-forms';
import {
  markApproval,
  Wave5bApiError,
  type AgentApproval,
  type ApprovalDecision,
  type Wave5bClient,
} from './wave5b-api';

export type FormSubmitOutcome = { ok: true; duplicate: boolean } | { ok: false; fieldErrors: Record<string, string>; message?: string };

export async function submitFormFlow(
  client: Pick<Wave5bClient, 'submitPublicForm'>,
  token: string,
  fields: readonly PublicFormField[],
  values: FormValues,
  submissionId: string,
): Promise<FormSubmitOutcome> {
  const fieldErrors = validateFormValues(fields, values);
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  try {
    const result = await client.submitPublicForm(token, buildSubmission(fields, values), submissionId);
    return { ok: true, duplicate: result.duplicate };
  } catch (error) {
    const message = error instanceof Wave5bApiError ? error.message : 'Something went wrong. Please try again.';
    return { ok: false, fieldErrors: {}, message };
  }
}

export type BindingSaveOutcome = { ok: true; binding: ConnectBinding } | { ok: false; errors: Record<string, string>; message?: string };

export async function saveBindingFlow(
  client: Pick<Wave5bClient, 'putBinding'>,
  draft: BindingDraft,
  enabled: boolean,
): Promise<BindingSaveOutcome> {
  const errors = validateBindingDraft(draft);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  try {
    return { ok: true, binding: await client.putBinding(draft, enabled) };
  } catch (error) {
    return { ok: false, errors: {}, message: error instanceof Wave5bApiError ? error.message : 'Could not save the binding.' };
  }
}

export async function testBindingFlow(client: Pick<Wave5bClient, 'testBinding'>, profileSlug: string): Promise<BindingTestResult> {
  try {
    return await client.testBinding(profileSlug);
  } catch (error) {
    return { status: error instanceof Wave5bApiError && (error.status === 401 || error.status === 403) ? 'unauthorized' : 'unreachable', message: error instanceof Wave5bApiError ? error.message : 'Test failed.' };
  }
}

export type DecisionOutcome =
  | { ok: true; apply: (approvals: readonly AgentApproval[]) => AgentApproval[] }
  | { ok: false; apply: (approvals: readonly AgentApproval[]) => AgentApproval[]; message: string };

export async function decideApprovalFlow(
  client: Pick<Wave5bClient, 'decideApproval'>,
  approval: Pick<AgentApproval, 'runId' | 'nodeId' | 'decidable'>,
  decision: ApprovalDecision,
  reason: string | undefined,
  update: (apply: (approvals: readonly AgentApproval[]) => AgentApproval[]) => void,
): Promise<DecisionOutcome> {
  const { runId } = approval;
  if (!approval.decidable) return { ok: false, apply: approvals => [...approvals], message: 'This approval cannot be decided from here.' };
  update(approvals => markApproval(approvals, runId, decision === 'approved' ? 'approving' : 'rejecting'));
  try {
    await client.decideApproval(runId, decision, approval.nodeId, reason);
    const apply = (approvals: readonly AgentApproval[]): AgentApproval[] => markApproval(approvals, runId, decision === 'approved' ? 'approved' : 'rejected');
    update(apply);
    return { ok: true, apply };
  } catch (error) {
    const apply = (approvals: readonly AgentApproval[]): AgentApproval[] => markApproval(approvals, runId, 'pending');
    update(apply);
    return { ok: false, apply, message: error instanceof Wave5bApiError ? error.message : 'Could not record the decision.' };
  }
}

export type BackfillOutcome = { ok: true; result: BackfillResult } | { ok: false; errors: Record<string, string>; message?: string };

export async function backfillFlow(client: Pick<Wave5bClient, 'backfill'>, draft: BackfillDraft): Promise<BackfillOutcome> {
  const errors = validateBackfillDraft(draft);
  const request = buildBackfillRequest(draft);
  if (Object.keys(errors).length > 0 || !request) return { ok: false, errors };
  try {
    return { ok: true, result: await client.backfill(draft.flowSlug, request) };
  } catch (error) {
    return { ok: false, errors: {}, message: error instanceof Wave5bApiError ? error.message : 'Backfill failed.' };
  }
}
