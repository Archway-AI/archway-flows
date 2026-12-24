'use client';

import { Eye } from 'lucide-react';
import { useFlowsFrame } from '../../components/FlowsAppFrame';

/** Whether this person may make and change automations. Without Console everyone may. */
export function useCanCreate(): boolean {
  const frame = useFlowsFrame();
  return !frame?.consoleConfigured || ['owner', 'admin', 'editor'].includes(frame.orgRole ?? '');
}

export function ViewOnlyNote() {
  return (
    <p className="studio-auto-note">
      <Eye size={16} aria-hidden="true" />
      <span>
        <strong>View only.</strong> You can open automations and see their runs. Ask an owner or admin to create or change
        automations.
      </span>
    </p>
  );
}
