import { validateBackfillDraft, type BackfillDraft, type BackfillResult } from './bulk-runs';
import { validateBindingDraft, type BindingDraft, type BindingTestResult, type ConnectBinding } from './connect-bindings';
import { buildSubmission, validateFormValues, type FormValues, type PublicFormField } from './wave5b-forms';
import {
  markApproval,
  Wave5bApiError,
  type AgentApproval,
  type ApprovalDecision,
  type Wave5bClient,
} from './wave5b-api';

export type FormSubmitOutcome = { ok: true } | { ok: false; fieldErrors: Record<string, string>; message?: string };

export async function submitFormFlow(
  client: Pick<Wave5bClient, 'submitPublicForm'>,
  token: string,
  fields: readonly PublicFormField[],
  values: FormValues,
): Promise<FormSubmitOutcome> {
  const fieldErrors = validateFormValues(fields, values);
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  try {
    await client.submitPublicForm(token, buildSubmission(fields, values));
    return { ok: true };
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

export type DecisionOutcome = { ok: true; approvals: AgentApproval[] } | { ok: false; approvals: AgentApproval[]; message: string };

export async function decideApprovalFlow(
  client: Pick<Wave5bClient, 'decideApproval'>,
  approvals: readonly AgentApproval[],
  id: string,
  decision: ApprovalDecision,
  reason: string | undefined,
  onOptimistic?: (next: AgentApproval[]) => void,
): Promise<DecisionOutcome> {
  const pending = markApproval(approvals, id, decision === 'approve' ? 'approving' : 'rejecting');
  onOptimistic?.(pending);
  try {
    await client.decideApproval(id, decision, reason);
    return { ok: true, approvals: markApproval(approvals, id, decision === 'approve' ? 'approved' : 'rejected') };
  } catch (error) {
    return { ok: false, approvals: markApproval(approvals, id, 'pending'), message: error instanceof Wave5bApiError ? error.message : 'Could not record the decision.' };
  }
}

export type BackfillOutcome = { ok: true; result: BackfillResult } | { ok: false; errors: Record<string, string>; message?: string };

export async function backfillFlow(client: Pick<Wave5bClient, 'backfill'>, draft: BackfillDraft): Promise<BackfillOutcome> {
  const errors = validateBackfillDraft(draft);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  try {
    return { ok: true, result: await client.backfill(draft) };
  } catch (error) {
    return { ok: false, errors: {}, message: error instanceof Wave5bApiError ? error.message : 'Backfill failed.' };
  }
}
