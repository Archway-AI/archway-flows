'use client';

import {
  applyReentryPolicy,
  COOLDOWN_UNITS,
  cooldownSeconds,
  cooldownUnitLabel,
  readReentryPolicy,
  REENTRY_HEADING,
  REENTRY_SAME_EXPLANATION,
  reentryChoice,
  resolveReentryView,
  restoreCooldownInput,
  serializeReentryPolicy,
  type CooldownUnit,
  type ReentryDraftEntry,
} from '../lib/reentry-policy';
import type { StudioNode } from '../lib/types';

export function ReentryPolicyField({
  node,
  disabled,
  draft,
  onDraftChange,
  onChange,
}: {
  readonly node: StudioNode;
  readonly disabled: boolean;
  readonly draft: ReentryDraftEntry | undefined;
  readonly onDraftChange: (entry: ReentryDraftEntry | undefined) => void;
  readonly onChange: (node: StudioNode) => void;
}) {
  const policy = readReentryPolicy(node);
  const choice = reentryChoice(policy);
  const { amount, unit, error } = resolveReentryView(policy, draft);
  const name = `reentry-${node.id}`;

  const commitCooldown = (nextAmount: string, nextUnit: CooldownUnit) => {
    const result = cooldownSeconds(nextAmount, nextUnit);
    if (!result.ok) {
      onDraftChange({ amount: nextAmount, unit: nextUnit, syncedFrom: serializeReentryPolicy(policy), error: result.error });
      return;
    }
    const nextPolicy = { kind: 'cooldown' as const, seconds: result.seconds };
    onDraftChange({ amount: nextAmount, unit: nextUnit, syncedFrom: serializeReentryPolicy(nextPolicy), error: '' });
    onChange(applyReentryPolicy(node, nextPolicy));
  };

  const choose = (next: 'always' | 'once') => {
    onDraftChange(undefined);
    onChange(applyReentryPolicy(node, next));
  };

  return (
    <fieldset className="studio-field studio-reentry">
      <legend className="studio-field-label">{REENTRY_HEADING}</legend>
      <label className="studio-radio-row">
        <input type="radio" name={name} checked={choice === 'always'} disabled={disabled} onChange={() => choose('always')} />
        <span>Every time</span>
      </label>
      <label className="studio-radio-row">
        <input type="radio" name={name} checked={choice === 'once'} disabled={disabled} onChange={() => choose('once')} />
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
              const restored = restoreCooldownInput({ amount, unit }, null);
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
          onChange={event => commitCooldown(event.target.value, unit)}
        />
        <select
          className="studio-input studio-reentry-unit"
          aria-label="Unit of time"
          disabled={disabled || choice !== 'cooldown'}
          value={unit}
          onChange={event => commitCooldown(amount, event.target.value as CooldownUnit)}
        >
          {COOLDOWN_UNITS.map(option => (
            <option key={option} value={option}>
              {cooldownUnitLabel(option, amount)}
            </option>
          ))}
        </select>
      </div>
      {error && (
        <p className="studio-field-error" role="alert">
          {error}
        </p>
      )}
      <p className="studio-help">{REENTRY_SAME_EXPLANATION}</p>
    </fieldset>
  );
}
