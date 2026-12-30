'use client';

import { TriangleAlert } from 'lucide-react';
import { SlowRetry } from './SlowRetry';
import { EditorSelect } from './EditorSelect';

import { StudioSessionContext } from '../lib/studio-session';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  BINDING_AUTH_KINDS,
  BINDING_STATUS_LABELS,
  applyTestResult,
  draftFromBinding,
  emptyBindingDraft,
  removeBinding,
  setBindingEnabled,
  upsertBinding,
  type BindingDraft,
  type ConnectBinding,
} from '../lib/connect-bindings';
import { createWave5bClient, Wave5bApiError } from '../lib/wave5b-api';
import { saveBindingFlow, testBindingFlow } from '../lib/wave5b-controllers';
import '../wave5b.css';
import { Badge, Button, CardHeader, CardTitle, CardDescription, DialogFooter, Disclosure, SidePanel } from '@archwayai/ui/ui';

export interface ConnectBindingCardsProps {
  beforeTools?: (bindings: readonly ConnectBinding[], loading: boolean, error: string | null) => React.ReactNode;
  client?: ReturnType<typeof createWave5bClient>;
  initialBindings?: ConnectBinding[];
  initialEditor?: { mode: 'add' | 'edit'; draft: BindingDraft; errors?: Record<string, string> };
}

type PendingFocusTarget =
  | { readonly kind: 'confirm'; readonly slug: string }
  | { readonly kind: 'delete'; readonly slug: string }
  | { readonly kind: 'add' };

export function BindingStatus({ binding }: { binding: ConnectBinding }) {
  const tone = binding.status === 'connected' ? 'ok' : binding.status === 'unknown' ? 'idle'
    : binding.status === 'degraded' ? 'warn' : 'bad';
  return <Badge tone={tone}>{BINDING_STATUS_LABELS[binding.status]}</Badge>;
}

function formatTested(iso: string | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

export function ConnectBindingCards({ beforeTools, client, initialBindings, initialEditor }: ConnectBindingCardsProps) {
  const session = useContext(StudioSessionContext);
  const api = useMemo(() => client ?? session?.bindings ?? createWave5bClient(), [client, session]);
  const [bindings, setBindings] = useState<ConnectBinding[]>(initialBindings ?? []);
  const [loading, setLoading] = useState(!initialBindings);
  const [saveFailure, setSaveFailure] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const [editor, setEditor] = useState(initialEditor ?? null);
  const [editorErrors, setEditorErrors] = useState<Record<string, string>>(initialEditor?.errors ?? {});
  const [saving, setSaving] = useState(false);
  const [savingSlug, setSavingSlug] = useState<string | null>(null);
  const [testing, setTesting] = useState<ReadonlySet<string>>(() => new Set());
  const [toggling, setToggling] = useState<ReadonlySet<string>>(() => new Set());
  const [deleting, setDeleting] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const editorSessionRef = useRef(0);
  const busySlugsRef = useRef<Set<string>>(new Set());
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelDeleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusRef = useRef<PendingFocusTarget | null>(null);
  const isCardBusy = (slug: string): boolean =>
    testing.has(slug) || toggling.has(slug) || deleting.has(slug) || savingSlug === slug;
  const closeEditor = useCallback(() => {
    editorSessionRef.current += 1;
    setEditor(null);
  }, []);


  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    if (target.kind === 'confirm') {
      if (confirmDelete === target.slug && cancelDeleteButtonRef.current?.isConnected) {
        pendingFocusRef.current = null;
        cancelDeleteButtonRef.current.closest('dialog')?.showModal?.();
        cancelDeleteButtonRef.current.focus();
      }
      return;
    }
    if (target.kind === 'delete') {
      const button = deleteButtonRefs.current.get(target.slug);
      if (button?.isConnected) {
        pendingFocusRef.current = null;
        const menu = button.closest('details');
        if (menu) menu.open = true;
        button.focus();
        return;
      }
      if (!bindings.some(b => b.profileSlug === target.slug) && addButtonRef.current?.isConnected) {
        pendingFocusRef.current = null;
        addButtonRef.current.focus();
      }
      return;
    }
    if (addButtonRef.current?.isConnected) {
      pendingFocusRef.current = null;
      addButtonRef.current.focus();
    }
  }, [bindings, confirmDelete]);

  const setCardError = (slug: string, message: string): void => {
    setCardErrors(current => ({ ...current, [slug]: message }));
  };

  const clearCardError = (slug: string): void => {
    setCardErrors(current => {
      if (!(slug in current)) return current;
      const { [slug]: _removed, ...rest } = current;
      return rest;
    });
  };

  const request = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const fresh = await api.listBindings();
      if (id === request.current) setBindings(fresh);
    } catch (caught) {
      if (id === request.current) setError(caught instanceof Wave5bApiError ? caught.message : 'Could not load connections.');
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [api]);

  const reloadBindings = useCallback(async (): Promise<void> => {
    const id = ++request.current;
    try {
      const fresh = await api.listBindings();
      if (id !== request.current) return;
      setBindings(fresh);
      setConfirmDelete(current => (current && !fresh.some(b => b.profileSlug === current) ? null : current));
    } catch {
      return;
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!initialBindings) void refresh();
  }, [initialBindings, refresh]);

  const save = async (): Promise<void> => {
    if (!editor || saving) return;
    const session = editorSessionRef.current;
    const mode = editor.mode;
    const slug = editor.draft.profileSlug.trim();
    const lockSlug = mode === 'edit' && slug ? slug : null;
    if (lockSlug && (isCardBusy(lockSlug) || busySlugsRef.current.has(lockSlug))) return;
    if (lockSlug) {
      busySlugsRef.current.add(lockSlug);
      setSavingSlug(lockSlug);
      setConfirmDelete(current => (current === lockSlug ? null : current));
    }
    setSaving(true);
    try {
      const existing = bindings.find(b => b.profileSlug === editor.draft.profileSlug);
      const outcome = await saveBindingFlow(api, editor.draft, existing?.enabled ?? true, mode === 'add' ? bindings : undefined);
      if (outcome.ok) {
        setBindings(current => upsertBinding(current, outcome.binding));
        clearCardError(outcome.binding.profileSlug);
        if (mode === 'add') setSaveFailure('');
        if (editorSessionRef.current === session) {
          setEditor(null);
          setEditorErrors({});
        }
        return;
      }
      const message = outcome.message ?? Object.values(outcome.errors)[0] ?? 'Could not save the connection.';
      if (editorSessionRef.current === session) {
        setEditorErrors(outcome.message ? { form: outcome.message } : outcome.errors);
      } else if (mode === 'edit' && slug) {
        setCardError(slug, message);
      } else {
        setSaveFailure(message);
      }
      if (outcome.status === 408) {
        await reloadBindings();
      }
    } finally {
      setSaving(false);
      if (lockSlug) {
        busySlugsRef.current.delete(lockSlug);
        setSavingSlug(current => (current === lockSlug ? null : current));
      }
    }
  };

  const toggle = async (binding: ConnectBinding): Promise<void> => {
    if (isCardBusy(binding.profileSlug) || busySlugsRef.current.has(binding.profileSlug)) return;
    const next = !binding.enabled;
    busySlugsRef.current.add(binding.profileSlug);
    setConfirmDelete(current => (current === binding.profileSlug ? null : current));
    setToggling(current => new Set([...current, binding.profileSlug]));
    setBindings(current => setBindingEnabled(current, binding.profileSlug, next));
    try {
      const outcome = await saveBindingFlow(api, draftFromBinding(binding), next);
      if (outcome.ok) {
        setBindings(current => upsertBinding(current, outcome.binding));
        clearCardError(binding.profileSlug);
      } else {
        setBindings(current => setBindingEnabled(current, binding.profileSlug, binding.enabled));
        setCardError(binding.profileSlug, outcome.message ?? 'Could not update the connection.');
        if (outcome.status === 408) {
          await reloadBindings();
        }
      }
    } finally {
      busySlugsRef.current.delete(binding.profileSlug);
      setToggling(current => {
        const updated = new Set(current);
        updated.delete(binding.profileSlug);
        return updated;
      });
    }
  };

  const runTest = async (binding: ConnectBinding): Promise<void> => {
    if (isCardBusy(binding.profileSlug) || busySlugsRef.current.has(binding.profileSlug)) return;
    busySlugsRef.current.add(binding.profileSlug);
    setConfirmDelete(current => (current === binding.profileSlug ? null : current));
    setTesting(current => new Set([...current, binding.profileSlug]));
    try {
      const result = await testBindingFlow(api, binding.profileSlug);
      setBindings(current => current.map(b => (b.profileSlug === binding.profileSlug ? applyTestResult(b, result, new Date().toISOString()) : b)));
      if (result.status === 'connected') {
        clearCardError(binding.profileSlug);
      }
    } finally {
      busySlugsRef.current.delete(binding.profileSlug);
      setTesting(current => {
        const updated = new Set(current);
        updated.delete(binding.profileSlug);
        return updated;
      });
    }
  };

  const remove = async (profileSlug: string): Promise<void> => {
    if (isCardBusy(profileSlug) || busySlugsRef.current.has(profileSlug)) return;
    busySlugsRef.current.add(profileSlug);
    setDeleting(current => new Set([...current, profileSlug]));
    try {
      await api.deleteBinding(profileSlug);
      setBindings(current => {
        const idx = current.findIndex(b => b.profileSlug === profileSlug);
        const remaining = removeBinding(current, profileSlug);
        const fallback = idx >= 0 ? (remaining[idx] ?? remaining[idx - 1]) : remaining[0];
        pendingFocusRef.current = fallback ? { kind: 'delete', slug: fallback.profileSlug } : { kind: 'add' };
        return remaining;
      });
      setConfirmDelete(current => (current === profileSlug ? null : current));
      clearCardError(profileSlug);
    } catch (caught) {
      const name = bindings.find(item => item.profileSlug === profileSlug)?.displayName ?? 'The tool';
      setCardError(profileSlug, `${name} could not be deleted.${caught instanceof Wave5bApiError && caught.message !== 'Something went wrong. Please try again.' ? ' ' + caught.message : ''}`);
      setConfirmDelete(current => current === profileSlug ? null : current);
      if (caught instanceof Wave5bApiError && caught.status === 408) {
        await reloadBindings();
      }
    } finally {
      busySlugsRef.current.delete(profileSlug);
      setDeleting(current => {
        const updated = new Set(current);
        updated.delete(profileSlug);
        return updated;
      });
    }
  };

  const setDraft = (patch: Partial<BindingDraft>): void => {
    setEditor(current => (current ? { ...current, draft: { ...current.draft, ...patch } } : current));
  };

  return (
    <>
    {beforeTools?.(bindings, loading, error)}
    <section className="w5b-card" aria-label="Tool connections">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex-auto basis-48">
          <CardTitle>Outside tools</CardTitle>
          <CardDescription>Changes apply immediately without restarting the service.</CardDescription>
        </div>
        <Button ref={addButtonRef} type="button" variant={loading || error ? "secondary" : "primary"} onClick={() => { setEditor({ mode: 'add', draft: emptyBindingDraft() }); setEditorErrors({}); }}>
          Add outside tool
        </Button>
      </CardHeader>

      {saveFailure && <p className="w5b-error" role="alert">{saveFailure}</p>}
      {(loading || error || !bindings.length) && (
        <div className={error ? 'w5b-row-between tools-error font-medium rounded border border-ds-line bg-ds-subtle p-3' : 'w5b-row-between px-4 py-3 text-ds-muted'} role={error ? 'alert' : 'status'}>
          <span className="flex items-center gap-2">
            {error && <TriangleAlert size={16} aria-hidden="true" className="text-ds-danger" />}
            {error ? error === 'Something went wrong. Please try again.' ? 'Outside tools could not load.' : `Outside tools could not load. ${error}` : loading ? 'Loading outside tools…' : 'No outside tools added yet.'}
          </span>
          {error && <button type="button" className="w5b-button" onClick={() => void refresh()}>Try again</button>}
          {loading && <SlowRetry retry={refresh} />}
        </div>
      )}

      {bindings.map(binding => cardErrors[binding.profileSlug]?.startsWith(binding.displayName + ' could not be deleted.') && <div key={binding.profileSlug} className="runs-notice service-delete-error" role="alert">
        <TriangleAlert size={15} className="text-ds-danger" />{cardErrors[binding.profileSlug]}
      </div>)}
      <ul className="w5b-binding-list" role="table" aria-label="Outside tools">
        {bindings.length > 0 && <li role="row" className="service-columns w5b-muted">
          {['Outside tool', 'State', 'Last test', ''].map(label => <span role="columnheader" key={label}>{label}</span>)}
        </li>}
        {bindings.map(binding => {
          const tested = formatTested(binding.lastTestedAt);
          const busy = isCardBusy(binding.profileSlug);
          const cancelDelete = () => {
            if (busy) return;
            pendingFocusRef.current = { kind: 'delete', slug: binding.profileSlug };
            setConfirmDelete(null);
          };
          return (
            <li key={binding.profileSlug} role="row" className="w5b-binding service-columns" data-profile={binding.profileSlug} data-enabled={binding.enabled}>
              <div role="cell">
                <h3 className="w5b-binding-name">{binding.displayName}</h3>
                <p className="w5b-muted">{BINDING_AUTH_KINDS.find(kind => kind.id === binding.authKind)?.label}</p>
              </div>
              <span role="cell"><Badge tone={binding.enabled ? 'ok' : 'idle'}>{binding.enabled ? 'Enabled' : 'Disabled'}</Badge></span>
              <div role="cell">
                <p>{binding.status === 'connected' ? 'Reachable' : BINDING_STATUS_LABELS[binding.status]}
                  {binding.status === 'connected' && binding.toolCount !== undefined && `, ${binding.toolCount} ${binding.toolCount === 1 ? 'tool' : 'tools'}`}</p>
                <p className="w5b-muted">{tested ?? '—'}{binding.latencyMs !== undefined && ` · ${binding.latencyMs} ms`}</p>
                {binding.lastError && binding.lastError !== 'Something went wrong. Please try again.' && <p className="w5b-error" role="status">
                  {/^[a-zA-Z0-9_-]+$/.test(binding.lastError) ? 'The connection test failed.' : binding.lastError}
                </p>}
                {cardErrors[binding.profileSlug] && !cardErrors[binding.profileSlug]?.startsWith(binding.displayName + ' could not be deleted.') &&
                  <p className="w5b-error" role="alert">{cardErrors[binding.profileSlug]}</p>}
              </div>
              <div role="cell" className="w5b-actions">
                <button type="button" className="w5b-button" disabled={busy} onClick={() => void runTest(binding)}>
                  {testing.has(binding.profileSlug) ? 'Testing…' : 'Test connection'}
                </button>
                <details className="studio-tool-actions" onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.currentTarget.open = false;
                    event.currentTarget.querySelector('summary')?.focus();
                  }
                }}>
                  <summary className="w5b-button">More</summary>
                  <div className="studio-tool-menu">
                  <span>{binding.displayName}</span>
                  <div className="w5b-actions">
                    <button type="button" className="w5b-button" disabled={busy} onClick={event => { if (busy || busySlugsRef.current.has(binding.profileSlug)) return; event.currentTarget.closest('details')?.removeAttribute('open'); setEditor({ mode: 'edit', draft: draftFromBinding(binding) }); setEditorErrors({}); }}>
                      Edit
                    </button>
                    <button type="button" className="w5b-button" aria-disabled={busy || undefined} onClick={() => void toggle(binding)} aria-pressed={binding.enabled}>
                      {binding.enabled ? 'Disable' : 'Enable'}
                    </button>
                    {confirmDelete !== binding.profileSlug && (
                      <button
                        ref={el => {
                          if (el) deleteButtonRefs.current.set(binding.profileSlug, el);
                          else deleteButtonRefs.current.delete(binding.profileSlug);
                        }}
                        type="button"
                        className="w5b-button"
                        disabled={busy}
                        onClick={event => {
                          if (busy || busySlugsRef.current.has(binding.profileSlug)) return;
                          event.currentTarget.closest('details')?.removeAttribute('open');
                          pendingFocusRef.current = { kind: 'confirm', slug: binding.profileSlug };
                          setConfirmDelete(binding.profileSlug);
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </div>

                  </div>
                </details>

                {confirmDelete === binding.profileSlug && (
                  <dialog className="w5b-delete" aria-labelledby="delete-tool-title"
                    onCancel={event => { event.preventDefault(); cancelDelete(); }}>
                    <h3 id="delete-tool-title">Delete {binding.displayName}?</h3>
                    <p>Automations that use these tools will lose access. Steps that use this tool may fail.</p>
                    <DialogFooter>
                      <button ref={cancelDeleteButtonRef} type="button" className="w5b-button" disabled={busy} onClick={cancelDelete}>
                        Cancel
                      </button>
                      <button type="button" className="w5b-button w5b-button-danger" disabled={busy} onClick={() => void remove(binding.profileSlug)}>
                        {deleting.has(binding.profileSlug) ? 'Deleting…' : 'Delete'}
                      </button>
                    </DialogFooter>
                  </dialog>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {editor && (
        <SidePanel title={editor.mode === 'add' ? 'Add outside tool' : 'Edit outside tool'} onClose={closeEditor}>
          <form className="w5b-modal"
            noValidate
            onSubmit={event => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="w5b-field">
              <label htmlFor="w5b-binding-name">Name</label>
              <input id="w5b-binding-name" className="w5b-input" value={editor.draft.displayName} onChange={event => setDraft({ displayName: event.target.value })} aria-invalid={Boolean(editorErrors.displayName)} aria-describedby={editorErrors.displayName ? 'w5b-binding-name-error' : undefined} />
              {editorErrors.displayName && <p id="w5b-binding-name-error" className="w5b-error" role="alert">{editorErrors.displayName}</p>}
            </div>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-url">Server address</label>
              <input id="w5b-binding-url" className="w5b-input" type="url" placeholder="https://mcp.example.com/mcp" value={editor.draft.url} onChange={event => setDraft({ url: event.target.value })} aria-invalid={Boolean(editorErrors.url)} aria-describedby={editorErrors.url ? 'w5b-binding-url-error' : undefined} />
              {editorErrors.url && <p id="w5b-binding-url-error" className="w5b-error" role="alert">{editorErrors.url}</p>}
            </div>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-auth">Sign-in method</label>
              <EditorSelect id="w5b-binding-auth" value={editor.draft.authKind} onValueChange={selected => setDraft({ authKind: selected as BindingDraft['authKind'] })}
                options={[
                  ...BINDING_AUTH_KINDS.map(kind => (
                  { value: kind.id, label: kind.label }
                )),
                ]}
              />
            </div>
            <p className="text-[0.8125rem] leading-[1.125rem] text-ds-dim">You can also use Console sign-in or a saved credential.</p>
            <Disclosure openOnError open={editor.mode === 'add' || editor.draft.authKind === 'header_ref' || !!editorErrors.profileSlug || !!editorErrors.credentialRef || !!editor.draft.credentialRef} summary="For developers">
              <div className="w5b-field">
                {editor.mode === 'edit' && bindings.find(item => item.profileSlug === editor.draft.profileSlug)?.lastError && <p className="w5b-break">{bindings.find(item => item.profileSlug === editor.draft.profileSlug)?.lastError}</p>}
              <label htmlFor="w5b-binding-slug">Address name</label>
                <input id="w5b-binding-slug" className="w5b-input" value={editor.draft.profileSlug} disabled={editor.mode === 'edit'} onChange={event => setDraft({ profileSlug: event.target.value })} aria-invalid={Boolean(editorErrors.profileSlug)} aria-describedby={editorErrors.profileSlug ? 'w5b-binding-slug-error' : undefined} />
                {editor.mode === 'edit' && <p className="w5b-muted">This name cannot be changed.</p>}
                {editorErrors.profileSlug && <p id="w5b-binding-slug-error" className="w5b-error" role="alert">{editorErrors.profileSlug}</p>}
              </div>
              <label htmlFor="w5b-binding-ref">Credential reference</label>
              <input id="w5b-binding-ref" className="w5b-input w5b-mono" placeholder="connect:profile/key" autoComplete="off" spellCheck={false} value={editor.draft.credentialRef} onChange={event => setDraft({ credentialRef: event.target.value })} aria-invalid={Boolean(editorErrors.credentialRef)} aria-describedby={editorErrors.credentialRef ? 'w5b-binding-ref-error' : undefined} />
              {editorErrors.credentialRef && <p id="w5b-binding-ref-error" className="w5b-error" role="alert">{editorErrors.credentialRef}</p>}
            </Disclosure>
            {editorErrors.form && <p className="w5b-error" role="alert">{editorErrors.form}</p>}
            <div className="w5b-actions">
              <Button type="button" onClick={closeEditor}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={saving}>{saving ? 'Saving' : 'Save'}</Button>
            </div>
          </form>
        </SidePanel>
      )}
    </section>
    </>
  );
}
