'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  COMMON_TIMEZONES,
  CRON_PRESETS,
  DST_NOTE,
  WEEKDAY_NAMES,
  applyCronPatch,
  describeCron,
  formatRunTimestamp,
  isValidTimezone,
  nextRuns,
  observesDaylightSaving,
  parseCron,
  stateFromCron,
  type CronPreset,
  type CronState,
} from '../lib/cron-builder';
import '../wave5b.css';

export interface CronBuilderChange {
  value: string;
  timezone: string;
}

export interface CronBuilderProps {
  value: string;
  timezone: string;
  onChange: (next: CronBuilderChange) => void;
  now?: Date;
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function CronBuilder({ value, timezone, onChange, now }: CronBuilderProps) {
  const [state, setState] = useState<CronState>(() => stateFromCron(value));
  const emitted = useRef(value);

  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    setState(stateFromCron(value));
  }, [value]);

  const parsed = useMemo(() => parseCron(value), [value]);
  const timezoneValid = isValidTimezone(timezone);
  const zones = COMMON_TIMEZONES.includes(timezone) || !timezoneValid ? COMMON_TIMEZONES : [timezone, ...COMMON_TIMEZONES];
  const runs = useMemo(
    () => (parsed.ok && timezoneValid ? nextRuns(value, timezone, 5, now ?? new Date()) : []),
    [parsed.ok, timezoneValid, value, timezone, now],
  );

  const update = (patch: Partial<CronState>): void => {
    const next = applyCronPatch(state, patch);
    emitted.current = next.value;
    setState(next.state);
    onChange({ value: next.value, timezone });
  };

  const choosePreset = (preset: CronPreset): void => {
    if (preset === 'custom') update({ preset, custom: value });
    else update({ preset });
  };

  const observesDst = useMemo(() => timezoneValid && observesDaylightSaving(timezone, now ?? new Date()), [timezoneValid, timezone, now]);
  const showTime = state.preset === 'daily' || state.preset === 'weekly' || state.preset === 'monthly';
  const timeValue = `${pad(state.hour)}:${pad(state.minute)}`;

  return (
    <div className="w5b-cron" data-testid="cron-builder">
      <div className="w5b-field">
        <label htmlFor="w5b-cron-preset">Schedule</label>
        <select id="w5b-cron-preset" className="w5b-input" value={state.preset} onChange={event => choosePreset(event.target.value as CronPreset)}>
          {CRON_PRESETS.map(preset => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
        </select>
      </div>

      {state.preset === 'hourly' && (
        <div className="w5b-field">
          <label htmlFor="w5b-cron-minute">Minute past the hour</label>
          <input
            id="w5b-cron-minute"
            className="w5b-input"
            type="number"
            min={0}
            max={59}
            value={state.minute}
            onChange={event => update({ minute: Number(event.target.value) })}
          />
        </div>
      )}

      {showTime && (
        <div className="w5b-field">
          <label htmlFor="w5b-cron-time">Time of day</label>
          <input
            id="w5b-cron-time"
            className="w5b-input"
            type="time"
            value={timeValue}
            onChange={event => {
              const [h, m] = event.target.value.split(':');
              update({ hour: Number(h ?? 0), minute: Number(m ?? 0) });
            }}
          />
        </div>
      )}

      {state.preset === 'weekly' && (
        <div className="w5b-field">
          <label htmlFor="w5b-cron-dow">Day of week</label>
          <select id="w5b-cron-dow" className="w5b-input" value={state.dayOfWeek} onChange={event => update({ dayOfWeek: Number(event.target.value) })}>
            {WEEKDAY_NAMES.map((name, index) => (
              <option key={name} value={index}>
                {name}
              </option>
            ))}
          </select>
        </div>
      )}

      {state.preset === 'monthly' && (
        <div className="w5b-field">
          <label htmlFor="w5b-cron-dom">Day of month</label>
          <input
            id="w5b-cron-dom"
            className="w5b-input"
            type="number"
            min={1}
            max={28}
            value={state.dayOfMonth}
            onChange={event => update({ dayOfMonth: Number(event.target.value) })}
          />
        </div>
      )}

      {state.preset === 'custom' && (
        <div className="w5b-field">
          <label htmlFor="w5b-cron-custom">Cron expression (minute hour day month weekday)</label>
          <input
            id="w5b-cron-custom"
            className="w5b-input w5b-mono"
            type="text"
            value={state.custom}
            spellCheck={false}
            aria-invalid={!parsed.ok}
            aria-describedby={parsed.ok ? undefined : 'w5b-cron-error'}
            onChange={event => update({ preset: 'custom', custom: event.target.value })}
          />
        </div>
      )}

      <div className="w5b-field">
        <label htmlFor="w5b-cron-tz">Timezone</label>
        <select id="w5b-cron-tz" className="w5b-input" value={timezone} onChange={event => onChange({ value, timezone: event.target.value })}>
          {zones.map(zone => (
            <option key={zone} value={zone}>
              {zone}
            </option>
          ))}
          {!timezoneValid && <option value={timezone}>{timezone || 'Select a timezone'}</option>}
        </select>
        {!timezoneValid && (
          <p className="w5b-error" role="alert">
            Unknown timezone
          </p>
        )}
      </div>

      {!parsed.ok && (
        <p id="w5b-cron-error" className="w5b-error" role="alert">
          {parsed.error}
        </p>
      )}

      {parsed.ok && timezoneValid && (
        <>
          <p className="w5b-summary" data-testid="cron-summary">
            {describeCron(value, timezone)}
          </p>
          {observesDst && (
            <p className="w5b-muted" data-testid="cron-dst-note">
              {DST_NOTE}
            </p>
          )}
          <div className="w5b-card">
            <h3 className="w5b-card-title">Next 5 runs</h3>
            {runs.length === 0 ? (
              <p className="w5b-muted">No upcoming runs within the next 8 years.</p>
            ) : (
              <ol className="w5b-run-list">
                {runs.map(run => (
                  <li key={run.toISOString()}>
                    <time dateTime={run.toISOString()}>{formatRunTimestamp(run, timezone)}</time>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </>
      )}
    </div>
  );
}
