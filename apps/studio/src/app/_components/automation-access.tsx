'use client';

import { useFlowsFrame } from '../../components/FlowsAppFrame';

/** Whether this person may make and change automations. Without Console everyone may. */
export function useCanCreate(): boolean {
  const frame = useFlowsFrame();
  return !frame?.consoleConfigured || ['owner', 'admin', 'editor'].includes(frame.orgRole ?? '');
}

export function ViewOnlyNote() {
  return (
    <p className="flex items-center gap-2 text-[13px] text-ds-muted">
      <span className="studio-view-only">
        View only<span className="studio-sr-only">. You can open automations and see their runs. Ask an owner or admin to create or change
        automations.</span>
      </span>
    </p>
  );
}
