import { DUPLICATE_SLUG_MESSAGE, hasDuplicateSlug, validateBindingDraft, type BindingDraft, type BindingTestResult, type ConnectBinding } from './connect-bindings';
import { FORM_EXPIRED_MESSAGE, buildSubmission, validateFormValues, type FormValues, type PublicFormField } from './wave5b-forms';
import { Wave5bApiError, type Wave5bClient } from './wave5b-api';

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
    if (error instanceof Wave5bApiError && error.status === 404) return { ok: false, fieldErrors: {}, message: FORM_EXPIRED_MESSAGE };
    const message = error instanceof Wave5bApiError && error.message !== 'Something went wrong. Please try again.'
      ? error.message : 'We could not send your response. Try again.';
    return { ok: false, fieldErrors: {}, message };
  }
}

export type BindingSaveOutcome = { ok: true; binding: ConnectBinding } | { ok: false; errors: Record<string, string>; message?: string; status?: number };

export async function saveBindingFlow(
  client: Pick<Wave5bClient, 'putBinding'>,
  draft: BindingDraft,
  enabled: boolean,
  addingTo?: readonly ConnectBinding[],
): Promise<BindingSaveOutcome> {
  if (addingTo && hasDuplicateSlug(addingTo, draft.profileSlug)) return { ok: false, errors: { profileSlug: DUPLICATE_SLUG_MESSAGE } };
  const errors = validateBindingDraft(draft);
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  try {
    return { ok: true, binding: await client.putBinding(draft, enabled) };
  } catch (error) {
    return { ok: false, errors: {}, message: error instanceof Wave5bApiError ? error.message : 'Could not save the binding.', ...(error instanceof Wave5bApiError ? { status: error.status } : {}) };
  }
}

export async function testBindingFlow(client: Pick<Wave5bClient, 'testBinding'>, profileSlug: string): Promise<BindingTestResult> {
  try {
    return await client.testBinding(profileSlug);
  } catch (error) {
    return { status: error instanceof Wave5bApiError && (error.status === 401 || error.status === 403) ? 'unauthorized' : 'unreachable', message: error instanceof Wave5bApiError ? error.message : 'Test failed.' };
  }
}
