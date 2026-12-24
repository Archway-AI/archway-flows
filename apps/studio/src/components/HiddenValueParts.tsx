'use client';

import { CircleHelp } from 'lucide-react';
import { useId, useState } from 'react';
import {
  friendlyFieldName,
  HIDDEN_LABEL,
  toTestResultRows,
  type TestExitChoice,
} from '../lib/hidden-test-values';
import '../wave5c.css';

export function TestResultTable({ value, label = 'Result' }: { value: unknown; label?: string }) {
  const rows = toTestResultRows(value);
  return (
    <table className="w5c-test-table" aria-label={label}>
      <tbody>
        {rows.map((row, index) => (
          <tr key={`${row.path}-${index}`}>
            <th scope="row">{row.name}</th>
            <td className={row.value === HIDDEN_LABEL ? 'w5c-hidden-value' : undefined}>{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export interface CantTellPromptProps {
  message: string;
  hiddenPaths: readonly string[];
  choices: readonly TestExitChoice[];
  onChoose: (port: string) => void;
  onFillHiddenValue?: (path: string, value: string) => void;
}

function HiddenValueFill({ path, onFill }: { path: string; onFill: (path: string, value: string) => void }) {
  const inputId = useId();
  const [value, setValue] = useState('');
  const field = friendlyFieldName(path);
  return (
    <div className="w5c-cant-tell-fill">
      <label className="studio-field" htmlFor={inputId}>
        <span className="studio-field-label">{`${field} for this test`}</span>
        <input
          id={inputId}
          className="studio-input"
          autoComplete="off"
          value={value}
          onChange={event => setValue(event.target.value)}
        />
      </label>
      <button type="button" className="studio-button" disabled={value === ''} onClick={() => onFill(path, value)}>
        Use for this test
      </button>
    </div>
  );
}

export function CantTellPrompt({ message, hiddenPaths, choices, onChoose, onFillHiddenValue }: CantTellPromptProps) {
  return (
    <div className="w5c-cant-tell" role="status">
      <p>
        <CircleHelp size={14} aria-hidden="true" /> {message}
      </p>
      <p className="studio-muted">Pick the way this test goes on.</p>
      <div className="w5c-cant-tell-choices" role="group" aria-label="Way to go on">
        {choices.map(choice => (
          <button key={choice.port} type="button" className="studio-button" onClick={() => onChoose(choice.port)}>
            {choice.label}
          </button>
        ))}
      </div>
      {onFillHiddenValue && hiddenPaths.length > 0 && (
        <>
          <p className="studio-muted">Or fill in your own data. It is used for this test only and is not saved.</p>
          {hiddenPaths.map(path => (
            <HiddenValueFill key={path} path={path} onFill={onFillHiddenValue} />
          ))}
        </>
      )}
    </div>
  );
}
