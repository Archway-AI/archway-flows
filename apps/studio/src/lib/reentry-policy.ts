import {
  isReentryPolicy,
  REENTRY_COOLDOWN_MAX_SECONDS,
  REENTRY_COOLDOWN_MIN_SECONDS,
  type ReentryPolicy,
} from '@archwayai/flows-config';
import type { StudioNode } from './types';

export type ReentryChoice = 'always' | 'once' | 'cooldown';
export type CooldownUnit = 'minutes' | 'hours' | 'days';

export const REENTRY_HEADING = 'How often can the same person or item start this?';

export const COOLDOWN_UNITS: readonly CooldownUnit[] = ['minutes', 'hours', 'days'];

const UNIT_SECONDS: Readonly<Record<CooldownUnit, number>> = { minutes: 60, hours: 3600, days: 86400 };

export const DEFAULT_COOLDOWN_SECONDS = UNIT_SECONDS.days;

export function readReentryPolicy(trigger: Readonly<Record<string, unknown>>): ReentryPolicy {
  return isReentryPolicy(trigger.reentryPolicy) ? trigger.reentryPolicy : 'always';
}

export function reentryChoice(policy: ReentryPolicy): ReentryChoice {
  return typeof policy === 'string' ? policy : 'cooldown';
}

export function splitCooldown(seconds: number): { amount: number; unit: CooldownUnit } {
  if (seconds % UNIT_SECONDS.days === 0) return { amount: seconds / UNIT_SECONDS.days, unit: 'days' };
  if (seconds % UNIT_SECONDS.hours === 0) return { amount: seconds / UNIT_SECONDS.hours, unit: 'hours' };
  return { amount: Math.max(1, Math.round(seconds / UNIT_SECONDS.minutes)), unit: 'minutes' };
}

export type CooldownResult =
  | { readonly ok: true; readonly seconds: number }
  | { readonly ok: false; readonly error: string };

export function cooldownSeconds(amount: string | number, unit: CooldownUnit): CooldownResult {
  const parsed = typeof amount === 'number' ? amount : amount.trim() === '' ? Number.NaN : Number(amount);
  if (!Number.isInteger(parsed) || parsed <= 0) return { ok: false, error: 'Enter a whole number, 1 or more.' };
  const seconds = parsed * UNIT_SECONDS[unit];
  if (seconds < REENTRY_COOLDOWN_MIN_SECONDS) return { ok: false, error: 'The shortest wait is 1 minute.' };
  if (seconds > REENTRY_COOLDOWN_MAX_SECONDS) return { ok: false, error: 'The longest wait is 365 days.' };
  return { ok: true, seconds };
}

export function applyReentryPolicy(trigger: StudioNode, policy: ReentryPolicy): StudioNode {
  const { reentryPolicy: _previous, ...rest } = trigger;
  return policy === 'always' ? (rest as StudioNode) : { ...rest, reentryPolicy: policy };
}

export interface CooldownInput {
  readonly amount: string;
  readonly unit: CooldownUnit;
}

export const FALLBACK_COOLDOWN_INPUT: CooldownInput = { amount: '7', unit: 'days' };

export function restoreCooldownInput(current: CooldownInput, lastValid: CooldownInput | null): CooldownInput {
  if (cooldownSeconds(current.amount, current.unit).ok) return current;
  if (lastValid && cooldownSeconds(lastValid.amount, lastValid.unit).ok) return lastValid;
  return FALLBACK_COOLDOWN_INPUT;
}
