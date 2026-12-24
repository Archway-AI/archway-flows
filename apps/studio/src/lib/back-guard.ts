export interface BackGuardHistory {
  readonly state: unknown;
  pushState(state: unknown, unused: string, url?: string | null): void;
  go(delta: number): void;
}

export interface BackGuardInput {
  readonly history: BackGuardHistory;
  readonly href: () => string;
  readonly isUnsaved: () => boolean;
  readonly request: (proceed: () => void) => boolean;
  readonly onLeaving?: () => void;
}

export interface BackGuard {
  arm: () => void;
  disarm: () => void;
  onPopState: () => void;
  isArmed: () => boolean;
}

export function createBackGuard(input: BackGuardInput): BackGuard {
  let armed = false;
  let ignored = 0;
  const arm = () => {
    if (armed) return;
    armed = true;
    input.history.pushState(input.history.state, '', input.href());
  };
  const step = (delta: number) => {
    ignored += 1;
    input.history.go(delta);
  };
  return {
    arm,
    isArmed: () => armed,
    disarm: () => {
      if (!armed) return;
      armed = false;
      step(-1);
    },
    onPopState: () => {
      if (ignored > 0) {
        ignored -= 1;
        return;
      }
      if (!armed) return;
      armed = false;
      if (!input.isUnsaved()) {
        step(-1);
        return;
      }
      arm();
      input.request(() => {
        armed = false;
        input.onLeaving?.();
        step(-2);
      });
    },
  };
}
