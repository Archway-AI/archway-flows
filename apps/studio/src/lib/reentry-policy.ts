import {
  isReentryPolicy,
  REENTRY_COOLDOWN_MAX_SECONDS,
  REENTRY_COOLDOWN_MIN_SECONDS,
  type ReentryPolicy,
} from '@archwayai/flows-config';
import type { StudioNode } from './types';

export type ReentryChoice = 'always' | 'once' | 'cooldown';
export type CooldownUnit = 'seconds' | 'minutes' | 'hours' | 'days';

export const REENTRY_HEADING = 'How often can the same person or item start this?';

export const COOLDOWN_UNITS: readonly CooldownUnit[] = ['seconds', 'minutes', 'hours', 'days'];

const UNIT_SECONDS: Readonly<Record<CooldownUnit, number>> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };

export const DEFAULT_COOLDOWN_SECONDS = 7 * UNIT_SECONDS.days;

export function readReentryPolicy(trigger: Readonly<Record<string, unknown>>): ReentryPolicy {
  return isReentryPolicy(trigger.reentryPolicy) ? trigger.reentryPolicy : 'always';
}

export function reentryChoice(policy: ReentryPolicy): ReentryChoice {
  return typeof policy === 'string' ? policy : 'cooldown';
}

export function splitCooldown(seconds: number): { amount: number; unit: CooldownUnit } {
  if (seconds % UNIT_SECONDS.days === 0) return { amount: seconds / UNIT_SECONDS.days, unit: 'days' };
  if (seconds % UNIT_SECONDS.hours === 0) return { amount: seconds / UNIT_SECONDS.hours, unit: 'hours' };
  if (seconds % UNIT_SECONDS.minutes === 0) return { amount: seconds / UNIT_SECONDS.minutes, unit: 'minutes' };
  return { amount: seconds, unit: 'seconds' };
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

const UNIT_SINGULAR: Readonly<Record<CooldownUnit, string>> = { seconds: 'second', minutes: 'minute', hours: 'hour', days: 'day' };

export function cooldownUnitLabel(unit: CooldownUnit, amount: string | number): string {
  return Number(amount) === 1 ? UNIT_SINGULAR[unit] : unit;
}

export function describeCooldown(seconds: number): string {
  const { amount, unit } = splitCooldown(seconds);
  return `${amount} ${cooldownUnitLabel(unit, amount)}`;
}

export interface ReentryDraftEntry {
  readonly amount: string;
  readonly unit: CooldownUnit;
  readonly syncedFrom: string;
  readonly error: string;
}

export function serializeReentryPolicy(policy: ReentryPolicy): string {
  return typeof policy === 'string' ? policy : `cooldown:${policy.seconds}`;
}

export function resolveReentryView(
  policy: ReentryPolicy,
  draft: ReentryDraftEntry | undefined,
): { readonly amount: string; readonly unit: CooldownUnit; readonly error: string } {
  if (draft && draft.syncedFrom === serializeReentryPolicy(policy)) {
    return { amount: draft.amount, unit: draft.unit, error: draft.error };
  }
  const stored = splitCooldown(typeof policy === 'object' ? policy.seconds : DEFAULT_COOLDOWN_SECONDS);
  return { amount: String(stored.amount), unit: stored.unit, error: '' };
}

export function derivePendingReentryErrors(
  trigger: Readonly<Record<string, unknown>> & { readonly id: string },
  drafts: Readonly<Record<string, ReentryDraftEntry>>,
): Record<string, string> {
  const policy = readReentryPolicy(trigger);
  if (reentryChoice(policy) !== 'cooldown') return {};
  const view = resolveReentryView(policy, drafts[trigger.id]);
  return view.error ? { [trigger.id]: view.error } : {};
}

const NO_REENTRY_TRIGGERS: ReadonlySet<string> = new Set(['schedule', 'poll']);

export function offersReentryPolicy(triggerType: string): boolean {
  return !NO_REENTRY_TRIGGERS.has(triggerType);
}

export const REENTRY_SAME_EXPLANATION =
  'The same means the same customer, order or ticket, found by its ID or email in the event. Starts without one, and starts from the API or MCP, always run.';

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
