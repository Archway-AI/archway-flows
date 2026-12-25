export interface BackGuardHistory {
  readonly state: unknown;
  readonly length: number;
  pushState(state: unknown, unused: string, url?: string | null): void;
  replaceState(state: unknown, unused: string, url?: string | null): void;
  go(delta: number): void;
}

export interface BackGuardInput {
  readonly history: BackGuardHistory;
  readonly href: () => string;
  readonly isUnsaved: () => boolean;
  readonly request: (proceed: () => void) => boolean;
  readonly onLeaving?: () => void;
  readonly onNoEarlierPage?: () => void;
}

export interface BackGuard {
  arm: () => void;
  disarm: () => void;
  onPopState: () => void;
  isArmed: () => boolean;
}

export function createBackGuard(input: BackGuardInput): BackGuard {
  let armed = false;
  const pending: Array<string | null> = [];
  let hash = '';
  const hashNow = () => {
    const href = input.href();
    const at = href.indexOf('#');
    return at < 0 ? '' : href.slice(at);
  };
  const arm = () => {
    if (armed) return;
    armed = true;
    hash = hashNow();
    input.history.pushState(input.history.state, '', input.href());
  };
  const step = (delta: number, restoreHref: string | null = null) => {
    pending.push(restoreHref);
    input.history.go(delta);
  };
  return {
    arm,
    isArmed: () => armed,
    disarm: () => {
      if (!armed) return;
      armed = false;
      step(-1, input.href());
    },
    onPopState: () => {
      if (pending.length > 0) {
        const restoreHref = pending.shift();
        if (restoreHref != null) input.history.replaceState(input.history.state, '', restoreHref);
        return;
      }
      if (!armed) return;
      if (hashNow() !== hash) {
        hash = hashNow();
        return;
      }
      armed = false;
      if (!input.isUnsaved()) {
        step(-1);
        return;
      }
      arm();
      input.request(() => {
        const depth = armed ? 2 : 1;
        armed = false;
        input.onLeaving?.();
        if (input.history.length <= depth && input.onNoEarlierPage) {
          input.onNoEarlierPage();
          return;
        }
        step(-depth);
      });
    },
  };
}
