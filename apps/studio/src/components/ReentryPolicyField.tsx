'use client';

import { useState } from 'react';
import {
  applyReentryPolicy,
  COOLDOWN_UNITS,
  cooldownSeconds,
  DEFAULT_COOLDOWN_SECONDS,
  readReentryPolicy,
  restoreCooldownInput,
  REENTRY_HEADING,
  reentryChoice,
  splitCooldown,
  type CooldownUnit,
} from '../lib/reentry-policy';
import type { StudioNode } from '../lib/types';

export function ReentryPolicyField({
  node,
  disabled,
  onChange,
}: {
  readonly node: StudioNode;
  readonly disabled: boolean;
  readonly onChange: (node: StudioNode) => void;
}) {
  const policy = readReentryPolicy(node);
  const choice = reentryChoice(policy);
  const stored = typeof policy === 'object' ? splitCooldown(policy.seconds) : splitCooldown(DEFAULT_COOLDOWN_SECONDS);
  const [amount, setAmount] = useState(String(stored.amount));
  const [unit, setUnit] = useState<CooldownUnit>(stored.unit);
  const [error, setError] = useState('');
  const [lastValid, setLastValid] = useState<{ amount: string; unit: CooldownUnit }>({
    amount: String(stored.amount),
    unit: stored.unit,
  });
  const name = `reentry-${node.id}`;

  const commitCooldown = (nextAmount: string, nextUnit: CooldownUnit) => {
    const result = cooldownSeconds(nextAmount, nextUnit);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError('');
    setLastValid({ amount: nextAmount, unit: nextUnit });
    onChange(applyReentryPolicy(node, { kind: 'cooldown', seconds: result.seconds }));
  };

  return (
    <fieldset className="studio-field studio-reentry">
      <legend className="studio-field-label">{REENTRY_HEADING}</legend>
      <label className="studio-radio-row">
        <input
          type="radio"
          name={name}
          checked={choice === 'always'}
          disabled={disabled}
          onChange={() => {
            setError('');
            onChange(applyReentryPolicy(node, 'always'));
          }}
        />
        <span>Every time</span>
      </label>
      <label className="studio-radio-row">
        <input
          type="radio"
          name={name}
          checked={choice === 'once'}
          disabled={disabled}
          onChange={() => {
            setError('');
            onChange(applyReentryPolicy(node, 'once'));
          }}
        />
        <span>Only once</span>
      </label>
      <div className="studio-radio-row">
        <label className="studio-radio-row">
          <input
            type="radio"
            name={name}
            checked={choice === 'cooldown'}
            disabled={disabled}
            onChange={() => {
              const restored = restoreCooldownInput({ amount, unit }, lastValid);
              setAmount(restored.amount);
              setUnit(restored.unit);
              commitCooldown(restored.amount, restored.unit);
            }}
          />
          <span>Again after</span>
        </label>
        <input
          className="studio-input studio-reentry-amount"
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          aria-label="Wait before the same person or item can start this again"
          aria-invalid={error !== ''}
          disabled={disabled || choice !== 'cooldown'}
          value={amount}
          onChange={event => {
            setAmount(event.target.value);
            commitCooldown(event.target.value, unit);
          }}
        />
        <select
          className="studio-input studio-reentry-unit"
          aria-label="Unit of time"
          disabled={disabled || choice !== 'cooldown'}
          value={unit}
          onChange={event => {
            const nextUnit = event.target.value as CooldownUnit;
            setUnit(nextUnit);
            commitCooldown(amount, nextUnit);
          }}
        >
          {COOLDOWN_UNITS.map(option => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="studio-field-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}
