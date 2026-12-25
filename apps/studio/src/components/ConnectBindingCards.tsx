'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { useDialogFocus } from './useDialogFocus';

export interface ConnectBindingCardsProps {
  client?: ReturnType<typeof createWave5bClient>;
  initialBindings?: ConnectBinding[];
  initialEditor?: { mode: 'add' | 'edit'; draft: BindingDraft; errors?: Record<string, string> };
}

type PendingFocusTarget =
  | { readonly kind: 'confirm'; readonly slug: string }
  | { readonly kind: 'delete'; readonly slug: string }
  | { readonly kind: 'add' };

function StatusPill({ binding }: { binding: ConnectBinding }) {
  const tone = binding.status === 'unknown' ? 'neutral' : binding.status;
  return <span className={`w5b-pill w5b-pill-${tone}`}>{BINDING_STATUS_LABELS[binding.status]}</span>;
}

function formatTested(iso: string | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function ConnectBindingCards({ client, initialBindings, initialEditor }: ConnectBindingCardsProps) {
  const api = useMemo(() => client ?? createWave5bClient(), [client]);
  const [bindings, setBindings] = useState<ConnectBinding[]>(initialBindings ?? []);
  const [loading, setLoading] = useState(!initialBindings);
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
  const confirmDeleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusRef = useRef<PendingFocusTarget | null>(null);
  const isCardBusy = (slug: string): boolean =>
    testing.has(slug) || toggling.has(slug) || deleting.has(slug) || savingSlug === slug;
  const closeEditor = useCallback(() => {
    editorSessionRef.current += 1;
    setEditor(null);
  }, []);
  const editorRef = useDialogFocus<HTMLFormElement>(editor !== null, closeEditor);

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    if (target.kind === 'confirm') {
      if (confirmDelete === target.slug && confirmDeleteButtonRef.current?.isConnected) {
        pendingFocusRef.current = null;
        confirmDeleteButtonRef.current.focus();
      }
      return;
    }
    if (target.kind === 'delete') {
      const button = deleteButtonRefs.current.get(target.slug);
      if (button?.isConnected) {
        pendingFocusRef.current = null;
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

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setBindings(await api.listBindings());
      setError(null);
    } catch (caught) {
      setError(caught instanceof Wave5bApiError ? caught.message : 'Could not load bindings.');
    } finally {
      setLoading(false);
    }
  }, [api]);

  const reloadBindings = useCallback(async (): Promise<void> => {
    try {
      const fresh = await api.listBindings();
      setBindings(fresh);
      setConfirmDelete(current => (current && !fresh.some(b => b.profileSlug === current) ? null : current));
    } catch {
      return;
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
        if (mode === 'add') setError(null);
        if (editorSessionRef.current === session) {
          setEditor(null);
          setEditorErrors({});
        }
        return;
      }
      const message = outcome.message ?? Object.values(outcome.errors)[0] ?? 'Could not save the binding.';
      if (editorSessionRef.current === session) {
        setEditorErrors(outcome.message ? { form: outcome.message } : outcome.errors);
      } else if (mode === 'edit' && slug) {
        setCardError(slug, message);
      } else {
        setError(message);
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
        setCardError(binding.profileSlug, outcome.message ?? 'Could not update the binding.');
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
      setCardError(profileSlug, caught instanceof Wave5bApiError ? caught.message : 'Could not delete the binding.');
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
    <section className="w5b-card" aria-label="Connect bindings">
      <div className="w5b-row-between">
        <div>
          <h2 className="w5b-card-title">Connect MCP bindings</h2>
          <p className="w5b-muted">Changes apply immediately without restarting the service.</p>
        </div>
        <button ref={addButtonRef} type="button" className="w5b-button w5b-button-primary" onClick={() => { setEditor({ mode: 'add', draft: emptyBindingDraft() }); setEditorErrors({}); }}>
          Add binding
        </button>
      </div>

      {error && (
        <p className="w5b-error" role="alert">
          {error}
        </p>
      )}
      {loading && (
        <p className="w5b-muted" role="status">
          Loading bindings
        </p>
      )}
      {!loading && bindings.length === 0 && !error && <p className="w5b-muted">No bindings yet. Add one to expose Connect tools to your automations.</p>}

      <ul className="w5b-binding-list">
        {bindings.map(binding => {
          const tested = formatTested(binding.lastTestedAt);
          const busy = isCardBusy(binding.profileSlug);
          return (
            <li key={binding.profileSlug} className="w5b-binding" data-enabled={binding.enabled}>
              <div className="w5b-row-between">
                <div>
                  <h3 className="w5b-binding-name">{binding.displayName}</h3>
                  <p className="w5b-muted w5b-mono">{binding.profileSlug}</p>
                </div>
                <StatusPill binding={binding} />
              </div>
              <p className="w5b-mono w5b-break">{binding.url}</p>
              <p className="w5b-muted">
                {BINDING_AUTH_KINDS.find(kind => kind.id === binding.authKind)?.label}
                {binding.credentialRef ? ` · ${binding.credentialRef}` : ''}
              </p>
              {binding.status !== 'unknown' && (
                <p className="w5b-muted">
                  {binding.toolCount !== undefined ? `${binding.toolCount} tools` : 'Tools unknown'}
                  {binding.latencyMs !== undefined ? ` · ${binding.latencyMs} ms` : ''}
                  {tested ? ` · tested ${tested}` : ''}
                </p>
              )}
              {binding.lastError && (
                <p className="w5b-error" role="status">
                  {binding.lastError}
                </p>
              )}
              {cardErrors[binding.profileSlug] && (
                <p className="w5b-error" role="alert">
                  {cardErrors[binding.profileSlug]}
                </p>
              )}
              <div className="w5b-actions">
                <button type="button" className="w5b-button" disabled={busy} onClick={() => void runTest(binding)}>
                  {testing.has(binding.profileSlug) ? 'Testing' : 'Test connection'}
                </button>
                <button type="button" className="w5b-button" aria-disabled={busy || undefined} onClick={() => void toggle(binding)} aria-pressed={binding.enabled}>
                  {binding.enabled ? 'Disable' : 'Enable'}
                </button>
                <button type="button" className="w5b-button" disabled={busy} onClick={() => { if (busy || busySlugsRef.current.has(binding.profileSlug)) return; setEditor({ mode: 'edit', draft: draftFromBinding(binding) }); setEditorErrors({}); }}>
                  Edit
                </button>
                {confirmDelete === binding.profileSlug ? (
                  <>
                    <button ref={confirmDeleteButtonRef} type="button" className="w5b-button w5b-button-danger" disabled={busy} onClick={() => void remove(binding.profileSlug)}>
                      {deleting.has(binding.profileSlug) ? 'Deleting…' : 'Confirm delete'}
                    </button>
                    <button
                      type="button"
                      className="w5b-button"
                      disabled={busy}
                      onClick={() => {
                        pendingFocusRef.current = { kind: 'delete', slug: binding.profileSlug };
                        setConfirmDelete(current => (current === binding.profileSlug ? null : current));
                      }}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    ref={el => {
                      if (el) deleteButtonRefs.current.set(binding.profileSlug, el);
                      else deleteButtonRefs.current.delete(binding.profileSlug);
                    }}
                    type="button"
                    className="w5b-button w5b-button-danger"
                    disabled={busy}
                    onClick={() => {
                      if (busy || busySlugsRef.current.has(binding.profileSlug)) return;
                      pendingFocusRef.current = { kind: 'confirm', slug: binding.profileSlug };
                      setConfirmDelete(binding.profileSlug);
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {editor && (
        <div className="w5b-modal-backdrop">
          <form
            ref={editorRef}
            className="w5b-modal"
            role="dialog"
            aria-modal="true"
            aria-label={editor.mode === 'add' ? 'Add binding' : 'Edit binding'}
            noValidate
            onSubmit={event => {
              event.preventDefault();
              void save();
            }}
          >
            <h3 className="w5b-card-title">{editor.mode === 'add' ? 'Add binding' : 'Edit binding'}</h3>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-slug">Profile slug</label>
              <input id="w5b-binding-slug" className="w5b-input" value={editor.draft.profileSlug} disabled={editor.mode === 'edit'} onChange={event => setDraft({ profileSlug: event.target.value })} aria-invalid={Boolean(editorErrors.profileSlug)} aria-describedby={editorErrors.profileSlug ? 'w5b-binding-slug-error' : undefined} />
              {editorErrors.profileSlug && <p id="w5b-binding-slug-error" className="w5b-error" role="alert">{editorErrors.profileSlug}</p>}
            </div>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-name">Display name</label>
              <input id="w5b-binding-name" className="w5b-input" value={editor.draft.displayName} onChange={event => setDraft({ displayName: event.target.value })} aria-invalid={Boolean(editorErrors.displayName)} aria-describedby={editorErrors.displayName ? 'w5b-binding-name-error' : undefined} />
              {editorErrors.displayName && <p id="w5b-binding-name-error" className="w5b-error" role="alert">{editorErrors.displayName}</p>}
            </div>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-url">MCP server URL</label>
              <input id="w5b-binding-url" className="w5b-input" type="url" placeholder="https://mcp.example.com/mcp" value={editor.draft.url} onChange={event => setDraft({ url: event.target.value })} aria-invalid={Boolean(editorErrors.url)} aria-describedby={editorErrors.url ? 'w5b-binding-url-error' : undefined} />
              {editorErrors.url && <p id="w5b-binding-url-error" className="w5b-error" role="alert">{editorErrors.url}</p>}
            </div>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-auth">Auth kind</label>
              <select id="w5b-binding-auth" className="w5b-input" value={editor.draft.authKind} onChange={event => setDraft({ authKind: event.target.value as BindingDraft['authKind'] })}>
                {BINDING_AUTH_KINDS.map(kind => (
                  <option key={kind.id} value={kind.id}>
                    {kind.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="w5b-field">
              <label htmlFor="w5b-binding-ref">Credential reference</label>
              <input id="w5b-binding-ref" className="w5b-input w5b-mono" placeholder="connect:profile/key" autoComplete="off" spellCheck={false} value={editor.draft.credentialRef} onChange={event => setDraft({ credentialRef: event.target.value })} aria-invalid={Boolean(editorErrors.credentialRef)} aria-describedby={editorErrors.credentialRef ? 'w5b-binding-ref-error' : undefined} />
              {editorErrors.credentialRef && <p id="w5b-binding-ref-error" className="w5b-error" role="alert">{editorErrors.credentialRef}</p>}
            </div>
            {editorErrors.form && <p className="w5b-error" role="alert">{editorErrors.form}</p>}
            <div className="w5b-actions">
              <button type="submit" className="w5b-button w5b-button-primary" disabled={saving}>
                {saving ? 'Saving' : 'Save binding'}
              </button>
              <button type="button" className="w5b-button" onClick={closeEditor}>
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
