export const JSON_BLOCK_MESSAGE = 'Apply or discard your JSON first';

export function jsonBlockReason(jsonDirty: boolean): string | null {
  return jsonDirty ? JSON_BLOCK_MESSAGE : null;
}

export function hasUnsavedWork(input: {
  readonly dirty: boolean;
  readonly jsonDirty: boolean;
  readonly pendingInspectorErrors?: boolean;
}): boolean {
  return input.dirty || input.jsonDirty || input.pendingInspectorErrors === true;
}

export type LeaveChoice = 'save' | 'leave' | 'stay';

export const LEAVE_CHOICES: readonly { readonly id: LeaveChoice; readonly label: string }[] = [
  { id: 'save', label: 'Save draft and leave' },
  { id: 'leave', label: 'Leave without saving' },
  { id: 'stay', label: 'Stay' },
];

export interface LeaveGuardState {
  readonly open: boolean;
  readonly saving: boolean;
  readonly error: string;
}

export interface LeaveGuardInput {
  readonly isUnsaved: () => boolean;
  readonly save: () => Promise<boolean>;
  readonly onChange: (state: LeaveGuardState) => void;
  readonly saveFailedMessage?: () => string;
}

export function createLeaveGuard(input: LeaveGuardInput) {
  let pending: (() => void) | null = null;
  let state: LeaveGuardState = { open: false, saving: false, error: '' };
  const publish = (next: LeaveGuardState) => {
    state = next;
    input.onChange(next);
  };
  const close = () => {
    pending = null;
    publish({ open: false, saving: false, error: '' });
  };
  return {
    state: () => state,
    request(proceed: () => void): boolean {
      if (!input.isUnsaved()) {
        proceed();
        return true;
      }
      pending = proceed;
      publish({ open: true, saving: false, error: '' });
      return false;
    },
    async choose(choice: LeaveChoice): Promise<void> {
      if (!state.open || state.saving) return;
      if (choice === 'stay') {
        close();
        return;
      }
      const proceed = pending;
      if (choice === 'leave') {
        close();
        proceed?.();
        return;
      }
      publish({ open: true, saving: true, error: '' });
      let saved = false;
      try {
        saved = await input.save();
      } catch {
        saved = false;
      }
      if (!saved) {
        publish({ open: true, saving: false, error: input.saveFailedMessage?.() || 'The draft could not be saved. Stay to fix it, or leave without saving.' });
        return;
      }
      close();
      proceed?.();
    },
  };
}

export interface LinkClickInput {
  readonly href: string | null;
  readonly origin: string;
  readonly currentUrl: string;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
  readonly target: string | null;
  readonly download: boolean;
}

export function resolveLeaveHref(input: LinkClickInput): string | null {
  if (input.defaultPrevented || input.button !== 0) return null;
  if (input.metaKey || input.ctrlKey || input.shiftKey || input.altKey) return null;
  if (input.download || (input.target && input.target !== '_self')) return null;
  if (!input.href || input.href.startsWith('#')) return null;
  let url: URL;
  try {
    url = new URL(input.href, input.currentUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const current = new URL(input.currentUrl);
  if (url.origin === current.origin && url.pathname === current.pathname && url.search === current.search) return null;
  return url.href;
}

export function applyQueryChange(
  currentSearch: string,
  query: Readonly<Record<string, string | undefined>>,
): URLSearchParams {
  const next = new URLSearchParams(currentSearch);
  for (const [key, value] of Object.entries(query)) {
    if (value) next.set(key, String(value));
    else next.delete(key);
  }
  return next;
}

export interface LinkClickEvent {
  readonly target: { closest: (selector: string) => LinkAnchor | null } | null;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
  preventDefault: () => void;
  stopImmediatePropagation: () => void;
}

export interface LinkAnchor {
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
}

export function createLeaveLinkHandler(input: {
  readonly guard: { request: (proceed: () => void) => boolean };
  readonly isUnsaved: () => boolean;
  readonly location: { readonly href: string; readonly origin: string };
  readonly navigate: (href: string) => void;
}) {
  return (event: LinkClickEvent): boolean => {
    if (!input.isUnsaved()) return false;
    const anchor = event.target?.closest('a[href]') ?? null;
    if (!anchor) return false;
    const href = resolveLeaveHref({
      href: anchor.getAttribute('href'),
      origin: input.location.origin,
      currentUrl: input.location.href,
      button: event.button,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      defaultPrevented: event.defaultPrevented,
      target: anchor.getAttribute('target'),
      download: anchor.hasAttribute('download'),
    });
    if (!href) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    input.guard.request(() => input.navigate(href));
    return true;
  };
}

export interface HashTarget {
  readonly hasAttribute: (name: string) => boolean;
}

export function createHashLinkHandler<T extends HashTarget>(input: {
  readonly find: (id: string) => T | null;
  readonly location: { readonly pathname: string; readonly search: string };
  readonly replaceUrl: (url: string) => void;
  readonly reveal: (target: T) => void;
}) {
  return (event: LinkClickEvent): boolean => {
    if (event.defaultPrevented || event.button !== 0) return false;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
    const anchor = event.target?.closest('a[href]') ?? null;
    if (!anchor || anchor.hasAttribute('download')) return false;
    const frame = anchor.getAttribute('target');
    if (frame && frame !== '_self') return false;
    const href = anchor.getAttribute('href');
    if (!href || href.length < 2 || !href.startsWith('#')) return false;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      return false;
    }
    const target = input.find(id);
    if (!target) return false;
    event.preventDefault();
    input.replaceUrl(`${input.location.pathname}${input.location.search}${href}`);
    input.reveal(target);
    return true;
  };
}

export interface CommitOptions {
  readonly preserveJsonDraft?: boolean;
  readonly applyingJson?: boolean;
}

export function createCommitGate(input: {
  readonly isJsonDirty: () => boolean;
  readonly onBlocked: (message: string) => void;
}) {
  return (options?: CommitOptions): boolean => {
    if (!input.isJsonDirty() || options?.applyingJson || options?.preserveJsonDraft) return true;
    input.onBlocked(JSON_BLOCK_MESSAGE);
    return false;
  };
}

export interface GuardedControl {
  readonly disabled: boolean;
  readonly reason?: string;
}

export function guardedControl(blocked: boolean, otherwiseDisabled = false): GuardedControl {
  return blocked ? { disabled: true, reason: JSON_BLOCK_MESSAGE } : { disabled: otherwiseDisabled };
}

export function editingControls(input: {
  readonly editable: boolean;
  readonly jsonDirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}) {
  return {
    tidyUp: guardedControl(input.jsonDirty, !input.editable),
    addNote: guardedControl(input.jsonDirty, !input.editable),
    undo: guardedControl(input.jsonDirty, !input.canUndo),
    redo: guardedControl(input.jsonDirty, !input.canRedo),
    addStep: guardedControl(input.jsonDirty, !input.editable),
    direction: guardedControl(input.jsonDirty, !input.editable),
    assistantApply: guardedControl(input.jsonDirty, !input.editable),
  };
}
