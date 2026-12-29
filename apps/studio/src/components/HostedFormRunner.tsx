'use client';

import { Check, TriangleAlert } from 'lucide-react';
import { SlowRetry } from './SlowRetry';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createWave5bClient, type PublicLoad } from '../lib/wave5b-api';
import { submitFormFlow } from '../lib/wave5b-controllers';
import { FORM_EXPIRED_MESSAGE, FORM_SIGNATURE_REQUIRED_MESSAGE, SUCCESS_MESSAGE, UNAVAILABLE_MESSAGE, buildSubmission, createAttemptTracker, ensureCsrfToken, initialFormValues, type FormValues, type PublicFormField, type PublicFormMeta } from '../lib/wave5b-forms';
import '../wave5b.css';
import { EditorSelect } from './EditorSelect';
import { PublicBrandHeader } from './PublicBrandHeader';
import { PublicRetry } from './PublicRetry';

export interface HostedFormRunnerProps {
  token: string;
  initialLoad?: PublicLoad<PublicFormMeta>;
  initialSubmitted?: boolean;
  client?: ReturnType<typeof createWave5bClient>;
}

function FieldControl({
  field,
  value,
  error,
  disabled,
  onChange,
}: {
  field: PublicFormField;
  value: string | boolean;
  error?: string;
  disabled: boolean;
  onChange: (next: string | boolean) => void;
}) {
  const id = `w5b-form-${field.name}`;
  const common = {
    id,
    name: field.name,
    disabled,
    required: field.required,
    'aria-required': field.required ? 'true' : undefined,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': error ? `${id}-error` : undefined,
  } as const;
  let control;
  if (field.type === 'textarea') {
    control = (
      <textarea {...common} className="w5b-input" rows={4} placeholder={field.placeholder} value={String(value)} onChange={event => onChange(event.target.value)} />
    );
  } else if (field.type === 'select') {
    control = (
      <EditorSelect {...common} value={String(value)} onValueChange={onChange}
        options={[{ value: '', label: 'Select an option' }, ...field.options]} />
    );
  } else if (field.type === 'boolean') {
    return (
      <div className="w5b-field">
        <label htmlFor={id} className="w5b-check">
          <input {...common} type="checkbox" className="w5b-checkbox" checked={value === true} onChange={event => onChange(event.target.checked)} />
          <span className="w5b-check-text">
            {field.label}
            {field.required && <span className="w5b-muted" aria-hidden="true"> (required)</span>}
          </span>
        </label>
        {error && (
          <p id={`${id}-error`} className="w5b-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  } else {
    control = (
      <input
        {...common}
        className="w5b-input"
        type={field.type === 'email' ? 'email' : 'text'}
        inputMode={field.type === 'integer' ? 'numeric' : field.type === 'number' ? 'decimal' : undefined}
        placeholder={field.placeholder}
        value={String(value)}
        onChange={event => onChange(event.target.value)}
      />
    );
  }
  return (
    <div className="w5b-field">
      <label htmlFor={id}>
        {field.label}
        {field.required && <span className="w5b-muted" aria-hidden="true"> (required)</span>}
      </label>
      {control}
      {error && (
        <p id={`${id}-error`} className="w5b-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function HostedFormRunner({ token, initialLoad, initialSubmitted, client }: HostedFormRunnerProps) {
  const api = useMemo(
    () => client ?? createWave5bClient({ csrfToken: () => ensureCsrfToken(document) }),
    [client],
  );
  const [load, setLoad] = useState<PublicLoad<PublicFormMeta> | 'loading'>(initialLoad ?? 'loading');
  const [values, setValues] = useState<FormValues>(initialLoad?.status === 'ready' ? initialFormValues(initialLoad.meta.fields) : {});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(initialSubmitted === true);
  const [failure, setFailure] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{ seq: number; field?: string } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const attempts = useRef(createAttemptTracker());
  const confirmationRef = useRef<HTMLHeadingElement | null>(null);
  const expired = failure === FORM_EXPIRED_MESSAGE;
  const failureRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    if (submitted) confirmationRef.current?.focus();
  }, [submitted]);

  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget.field) document.getElementById(`w5b-form-${focusTarget.field}`)?.focus();
    else failureRef.current?.focus();
  }, [focusTarget]);

  useEffect(() => {
    if (initialLoad && loadAttempt === 0) return;
    const read = new AbortController();
    void api.loadPublicForm(token, read.signal).then(result => {
      if (read.signal.aborted) return;
      if (result.status === 'ready') {
        setValues(initialFormValues(result.meta.fields));
        setFailure(null);
      }
      setLoad(result);
    });
    return () => read.abort();
  }, [api, token, initialLoad, loadAttempt]);

  const retry = () => {
    setLoad('loading');
    setLoadAttempt(current => current + 1);
  };

  if (load === 'loading') {
    return (
      <main className="w5b-public" aria-busy="true">
        <h1 className="w5b-title">Form</h1>
        <p className="w5b-muted" role="status">Loading form…</p>
        <div className="w5b-placeholder" aria-hidden="true"><span /><span /><span /></div>
        <SlowRetry publicPage retry={retry} />
      </main>
    );
  }
  if (load.status === 'retry') {
    return (
      <PublicRetry
        onRetry={retry}
      />
    );
  }
  if (load.status === 'unavailable') {
    return (
      <main className="w5b-public">
        <section className="w5b-card w5b-center" role="alert">
          <TriangleAlert size={22} aria-hidden="true" />
          <h1 className="w5b-title">{UNAVAILABLE_MESSAGE}</h1>
          <p className="w5b-muted">The link may have expired. Write to the store if you still need help.</p>
          <button type="button" className="w5b-button w5b-button-customer" onClick={retry}>Try again</button>
        </section>
      </main>
    );
  }

  const meta = load.meta;
  if (meta.requiresSignature) {
    return (
      <main className="w5b-public">
        <PublicBrandHeader brand={meta.brand} />
        <section className="w5b-card mt-12">
          <h1 className="w5b-title">{meta.title}</h1>
          {meta.description && <p className="w5b-muted">{meta.description}</p>}
          <TriangleAlert size={16} aria-hidden="true" />
          <p role="alert">{FORM_SIGNATURE_REQUIRED_MESSAGE}</p>
        </section>
      </main>
    );
  }

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting || expired) return;
    setSubmitting(true);
    setFailure(null);
    const outcome = await submitFormFlow(api, token, meta.fields, values, attempts.current.idFor(JSON.stringify(buildSubmission(meta.fields, values))));
    setSubmitting(false);
    if (outcome.ok) {
      attempts.current.settle();
      setSubmitted(true);
      return;
    }
    setErrors(outcome.fieldErrors);
    if (outcome.message) setFailure(outcome.message);
    const firstInvalid = meta.fields.find(field => outcome.fieldErrors[field.name]);
    if (firstInvalid) setFocusTarget(current => ({ seq: (current?.seq ?? 0) + 1, field: firstInvalid.name }));
    else if (outcome.message) setFocusTarget(current => ({ seq: (current?.seq ?? 0) + 1 }));
  };

  return (
    <main className="w5b-public">
      <PublicBrandHeader brand={meta.brand} />
      <div role="status" aria-live="polite">
        {submitted && (
          <section className="w5b-card w5b-center">
            <Check size={24} aria-hidden="true" />
            <h1 className="w5b-title" tabIndex={-1} ref={confirmationRef}>
              Response received
            </h1>
            <p>{SUCCESS_MESSAGE}</p>
          </section>
        )}
      </div>
      {!submitted && (
        <form className="w5b-card" noValidate onSubmit={event => void onSubmit(event)} aria-busy={submitting}>
          <h1 className="w5b-title">{meta.title}</h1>
          {meta.description && <p className="w5b-muted">{meta.description}</p>}
          {meta.fields.map(field => (
            <FieldControl
              key={field.name}
              field={field}
              value={values[field.name] ?? (field.type === 'boolean' ? false : '')}
              error={errors[field.name]}
              disabled={submitting}
              onChange={next => {
                setValues(current => ({ ...current, [field.name]: next }));
                setErrors(current => {
                  if (!current[field.name]) return current;
                  const { [field.name]: _removed, ...rest } = current;
                  return rest;
                });
              }}
            />
          ))}
          {failure && (
            <p className="w5b-error" role="alert" tabIndex={-1} ref={failureRef}>
              {failure}
            </p>
          )}
          <button type="submit" className="w5b-button w5b-button-customer" disabled={submitting || expired}>
            {submitting ? 'Sending…' : meta.submitLabel}
          </button>
        </form>
        )}
    </main>
  );
}
