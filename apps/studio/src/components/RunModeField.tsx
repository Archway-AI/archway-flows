'use client';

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
      {runModeOptionsFor(node).map(mode => (
        <label key={mode} className="studio-radio-row">
          <input
            type="radio"
            name={`run-mode-${node.id}`}
            value={mode}
            checked={current === mode}
            disabled={disabled}
            onChange={() => onChange(mode)}
          />
          <span>{RUN_MODE_LABELS[mode]}</span>
        </label>
      ))}
    </fieldset>
  );
}
