'use client';

import { EditorSelect } from './EditorSelect';
import { RUN_MODE_LABELS, readRunMode, runModeOptionsFor } from '../lib/run-mode';
import type { StudioNode } from '../lib/types';
import type { NodeRunMode } from '@archwayai/flows-config';

export const RUN_MODE_HEADING = 'When this step runs';

export function RunModeField({
  node,
  disabled,
  onChange,
}: {
  readonly node: StudioNode;
  readonly disabled: boolean;
  readonly onChange: (mode: NodeRunMode) => void;
}) {
  const current = readRunMode(node);
  return (
    <fieldset className="studio-field studio-run-mode">
      <legend className="studio-field-label">{RUN_MODE_HEADING}</legend>
      {node.type === 'merge' && <p>When joining parallel paths, this step runs even in draft and does not ask first.</p>}
      <EditorSelect aria-label={RUN_MODE_HEADING} value={current} disabled={disabled}
        options={runModeOptionsFor(node).map(mode => ({ value: mode, label: RUN_MODE_LABELS[mode] }))}
        onValueChange={value => {
          const mode = runModeOptionsFor(node).find(option => option === value);
          if (mode) onChange(mode);
        }} />
    </fieldset>
  );
}
