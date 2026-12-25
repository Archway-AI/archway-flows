export interface FocusTarget {
  readonly isConnected: boolean;
  focus: (options?: FocusOptions) => void;
}

export interface PanelRoot {
  querySelector: (selector: string) => FocusTarget | null;
}

export const PANEL_TITLE_SELECTOR = '[data-panel-title]';

export function focusPanelTitle(root: PanelRoot | null | undefined): boolean {
  const title = root?.querySelector(PANEL_TITLE_SELECTOR);
  if (!title) return false;
  title.focus({ preventScroll: true });
  return true;
}

export function createPanelFocus(input: {
  readonly active: () => FocusTarget | null;
  readonly body: () => FocusTarget | null;
}) {
  let origin: FocusTarget | null = null;
  const usable = (element: FocusTarget | null): element is FocusTarget =>
    Boolean(element) && element!.isConnected && element !== input.body();
  return {
    remember(element?: FocusTarget | null) {
      if (origin?.isConnected) return;
      const candidate = element ?? input.active();
      origin = usable(candidate) ? candidate : null;
    },
    hasOrigin: () => Boolean(origin?.isConnected),
    restore(fallback: () => FocusTarget | null | undefined): boolean {
      const target = origin;
      origin = null;
      const next = usable(target) ? target : (fallback() ?? null);
      if (!next) return false;
      next.focus();
      return true;
    },
    clear() {
      origin = null;
    },
  };
}

export function focusLost(active: { readonly isConnected: boolean } | null, body: unknown): boolean {
  return !active || active === body || !active.isConnected;
}

export interface LabeledButtons {
  querySelectorAll: (selector: string) => ArrayLike<FocusTarget & { readonly textContent: string | null }>;
}

export function focusButtonByLabel(root: LabeledButtons | null | undefined, labels: readonly string[]): boolean {
  if (!root) return false;
  const buttons = Array.from(root.querySelectorAll('button'));
  for (const label of labels) {
    const match = buttons.find(button => (button.textContent ?? '').trim() === label);
    if (match) {
      match.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

export interface LiveControlRoot {
  querySelector: (selector: string) => (FocusTarget & { readonly disabled?: boolean }) | null;
}

export function focusLiveControl(root: LiveControlRoot | null | undefined, selectors: readonly string[]): boolean {
  if (!root) return false;
  for (const selector of selectors) {
    const match = root.querySelector(selector);
    if (match && match.isConnected && !match.disabled) {
      match.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

export function focusStrandedOnHistoryStep(input: {
  readonly root: LiveControlRoot | null | undefined;
  readonly active: (FocusTarget & { readonly disabled?: boolean }) | null;
  readonly body: unknown;
  readonly selectors: readonly string[];
}): boolean {
  const stranded = focusLost(input.active, input.body) || input.active?.disabled === true;
  if (!stranded) return false;
  return focusLiveControl(input.root, input.selectors);
}

export function isNarrowViewport(win: {
  readonly innerWidth?: number;
  readonly matchMedia?: (query: string) => { readonly matches: boolean };
}): boolean {
  if (typeof win.matchMedia === 'function' && win.matchMedia('(max-width: 767px)').matches) {
    return true;
  }
  return typeof win.innerWidth === 'number' && win.innerWidth > 0 && win.innerWidth <= 767;
}

export function preferredScrollBehavior(win: {
  readonly matchMedia?: (query: string) => { readonly matches: boolean };
}): ScrollBehavior {
  if (typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return 'auto';
  }
  return 'smooth';
}
