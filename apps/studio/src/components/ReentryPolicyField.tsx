'use client';

import { RadioGroup } from '@archwayai/ui/ui';
import { EditorSelect } from './EditorSelect';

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
    <div className="studio-field studio-reentry">
      <RadioGroup
        legend={REENTRY_HEADING}
        name={name}
        disabled={disabled}
        value={choice}
        options={[
          { value: 'always', label: 'Every time' },
          { value: 'once', label: 'Only once' },
          { value: 'cooldown', label: 'Again after' },
        ]}
        onValueChange={next => {
          if (next === 'always' || next === 'once') return choose(next);
          const restored = restoreCooldownInput({ amount, unit }, null);
          commitCooldown(restored.amount, restored.unit);
        }}
      />
      <div hidden={choice !== 'cooldown'} className={choice === 'cooldown' ? 'grid grid-cols-2 gap-2' : 'hidden'}>
        <label className="studio-field"><span className="studio-field-label">Amount</span>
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
        </label>
        <label className="studio-field"><span className="studio-field-label">Unit of time</span>
        <EditorSelect
          aria-label="Unit of time"
          disabled={disabled || choice !== 'cooldown'}
          value={unit}
          onValueChange={selected => commitCooldown(amount, selected as CooldownUnit)}
          options={[
            ...COOLDOWN_UNITS.map(option => (
            { value: option, label: cooldownUnitLabel(option, amount).replace(/^./, first => first.toUpperCase()) }
          )),
          ]}
        />
        </label>
      </div>
      {error && (
        <p className="studio-field-error" role="alert">
          {error}
        </p>
      )}
      <p className="studio-help">{choice === 'cooldown' && 'From 1 minute to 365 days. '}{REENTRY_SAME_EXPLANATION}</p>
    </div>
  );
}
