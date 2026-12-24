export type CronPreset = 'every15' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

export interface CronState {
  preset: CronPreset;
  minute: number;
  hour: number;
  dayOfWeek: number;
  dayOfMonth: number;
  custom: string;
}

export interface ParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

export type CronParseResult = { ok: true; cron: ParsedCron } | { ok: false; error: string };

export const CRON_PRESETS: ReadonlyArray<{ id: CronPreset; label: string }> = [
  { id: 'every15', label: 'Every 15 minutes' },
  { id: 'hourly', label: 'Hourly' },
  { id: 'daily', label: 'Daily' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'custom', label: 'Custom 5-field cron' },
];

export const COMMON_TIMEZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Africa/Johannesburg',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

export const WEEKDAY_NAMES: readonly string[] = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const FIELD_RANGES: ReadonlyArray<{ name: string; min: number; max: number }> = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
];

const INTEGER = /^\d{1,2}$/;

function parseField(raw: string, index: number): { values: number[]; restricted: boolean } | string {
  const range = FIELD_RANGES[index]!;
  const values = new Set<number>();
  const restricted = !raw.startsWith('*');
  for (const part of raw.split(',')) {
    if (part === '') return `Empty list entry in ${range.name} field`;
    const [base, stepRaw, extra] = part.split('/');
    if (extra !== undefined) return `Invalid step in ${range.name} field`;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d{1,3}$/.test(stepRaw) || Number(stepRaw) < 1) return `Invalid step in ${range.name} field`;
      step = Number(stepRaw);
    }
    let start: number;
    let end: number;
    if (base === '*') {
      start = range.min;
      end = range.max === 7 ? 6 : range.max;
    } else if (base !== undefined && base.includes('-')) {
      const [a, b, more] = base.split('-');
      if (more !== undefined || !a || !b || !INTEGER.test(a) || !INTEGER.test(b)) return `Invalid range in ${range.name} field`;
      start = Number(a);
      end = Number(b);
      if (start > end) return `Range start exceeds end in ${range.name} field`;
    } else if (base !== undefined && INTEGER.test(base)) {
      start = Number(base);
      end = stepRaw !== undefined ? (range.max === 7 ? 6 : range.max) : start;
    } else {
      return `Invalid value in ${range.name} field`;
    }
    if (start < range.min || end > range.max) return `${range.name} must be between ${range.min} and ${range.max}`;
    for (let v = start; v <= end; v += step) values.add(range.max === 7 && v === 7 ? 0 : v);
  }
  if (values.size === 0) return `${range.name} field matches no values`;
  return { values: [...values].sort((x, y) => x - y), restricted };
}

const MAX_DAYS_IN_MONTH: readonly number[] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function hasPossibleDay(cron: ParsedCron): boolean {
  if (!cron.domRestricted || cron.dowRestricted) return true;
  return cron.months.some(month => cron.daysOfMonth.some(day => day <= MAX_DAYS_IN_MONTH[month - 1]!));
}

export function parseCron(expression: string): CronParseResult {
  const trimmed = expression.trim();
  if (trimmed === '') return { ok: false, error: 'Enter a 5-field cron expression' };
  const tokens = trimmed.split(/\s+/);
  if (tokens.length !== 5) return { ok: false, error: `Cron needs exactly 5 fields (found ${tokens.length})` };
  const parsed: Array<{ values: number[]; restricted: boolean }> = [];
  for (let i = 0; i < 5; i += 1) {
    const result = parseField(tokens[i]!, i);
    if (typeof result === 'string') return { ok: false, error: result };
    parsed.push(result);
  }
  const cron: ParsedCron = {
    minutes: parsed[0]!.values,
    hours: parsed[1]!.values,
    daysOfMonth: parsed[2]!.values,
    months: parsed[3]!.values,
    daysOfWeek: parsed[4]!.values,
    domRestricted: parsed[2]!.restricted,
    dowRestricted: parsed[4]!.restricted,
  };
  if (!hasPossibleDay(cron)) return { ok: false, error: 'This schedule never runs: no selected month has the requested day' };
  return { ok: true, cron };
}

export function isValidTimezone(timezone: string): boolean {
  if (!timezone || timezone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

function wallClockAt(utcMs: number, timezone: string): WallClock {
  const out: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return { year: out.year!, month: out.month!, day: out.day!, hour: out.hour! % 24, minute: out.minute! };
}

function wallAsUtcMs(wall: WallClock): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
}

function zonedToUtcMs(wall: WallClock, timezone: string): number | null {
  const naive = wallAsUtcMs(wall);
  const firstOffset = wallAsUtcMs(wallClockAt(naive, timezone)) - naive;
  let candidate = naive - firstOffset;
  const secondOffset = wallAsUtcMs(wallClockAt(candidate, timezone)) - candidate;
  if (secondOffset !== firstOffset) candidate = naive - secondOffset;
  const check = wallClockAt(candidate, timezone);
  if (wallAsUtcMs(check) !== naive) return null;
  return candidate;
}

function dayMatches(cron: ParsedCron, year: number, month: number, day: number): boolean {
  if (!cron.months.includes(month)) return false;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const domOk = cron.daysOfMonth.includes(day);
  const dowOk = cron.daysOfWeek.includes(weekday);
  if (cron.domRestricted && cron.dowRestricted) return domOk || dowOk;
  return domOk && dowOk;
}

export function nextRuns(expression: string, timezone: string, count: number, from: Date): Date[] {
  const parsed = parseCron(expression);
  if (!parsed.ok || !isValidTimezone(timezone) || count < 1) return [];
  const cron = parsed.cron;
  const startMs = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  const startWall = wallClockAt(startMs, timezone);
  let cursor = Date.UTC(startWall.year, startWall.month - 1, startWall.day);
  const results: Date[] = [];
  for (let dayIndex = 0; dayIndex < 366 * 8 && results.length < count; dayIndex += 1) {
    const date = new Date(cursor);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (dayMatches(cron, year, month, day)) {
      const dayResults: number[] = [];
      for (const hour of cron.hours) {
        for (const minute of cron.minutes) {
          const utc = zonedToUtcMs({ year, month, day, hour, minute }, timezone);
          if (utc !== null && utc >= startMs) dayResults.push(utc);
        }
      }
      dayResults.sort((a, b) => a - b);
      for (const utc of dayResults) {
        if (results.length < count && (results.length === 0 || results[results.length - 1]!.getTime() !== utc)) {
          results.push(new Date(utc));
        }
      }
    }
    cursor += 86400000;
  }
  return results;
}

export function formatRunTimestamp(date: Date, timezone: string): string {
  const zone = isValidTimezone(timezone) ? timezone : 'UTC';
  const text = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).format(date);
  return text;
}

export function observesDaylightSaving(timezone: string, at: Date): boolean {
  if (!isValidTimezone(timezone)) return false;
  const year = at.getUTCFullYear();
  const offsetAt = (month: number): number => {
    const instant = Date.UTC(year, month, 1);
    return wallAsUtcMs(wallClockAt(instant, timezone)) - instant;
  };
  return offsetAt(0) !== offsetAt(6);
}

export const DST_NOTE =
  'This timezone observes daylight saving time. A run scheduled inside the skipped hour is not run on the spring-forward day, and a run in the repeated hour runs once.';

const pad = (n: number): string => String(n).padStart(2, '0');
const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.trunc(n)));

export function buildCron(state: CronState): string {
  const minute = clamp(state.minute, 0, 59);
  const hour = clamp(state.hour, 0, 23);
  switch (state.preset) {
    case 'every15':
      return '*/15 * * * *';
    case 'hourly':
      return `${minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekly':
      return `${minute} ${hour} * * ${clamp(state.dayOfWeek, 0, 6)}`;
    case 'monthly':
      return `${minute} ${hour} ${clamp(state.dayOfMonth, 1, 28)} * *`;
    default:
      return state.custom.trim();
  }
}

export function applyCronPatch(state: CronState, patch: Partial<CronState>): { state: CronState; value: string } {
  const next: CronState = { ...state, ...patch };
  return { state: next, value: buildCron(next) };
}

export function stateFromCron(expression: string): CronState {
  const base: CronState = { preset: 'custom', minute: 0, hour: 9, dayOfWeek: 1, dayOfMonth: 1, custom: expression.trim() };
  const tokens = expression.trim().split(/\s+/);
  if (tokens.length !== 5) return base;
  const [m, h, dom, mon, dow] = tokens as [string, string, string, string, string];
  const num = (value: string, max: number): number | null => (/^\d{1,2}$/.test(value) && Number(value) <= max ? Number(value) : null);
  if (m === '*/15' && h === '*' && dom === '*' && mon === '*' && dow === '*') return { ...base, preset: 'every15' };
  const minute = num(m, 59);
  if (minute === null || mon !== '*') return base;
  if (h === '*' && dom === '*' && dow === '*') return { ...base, preset: 'hourly', minute };
  const hour = num(h, 23);
  if (hour === null) return base;
  if (dom === '*' && dow === '*') return { ...base, preset: 'daily', minute, hour };
  const weekday = num(dow, 6);
  if (dom === '*' && weekday !== null) return { ...base, preset: 'weekly', minute, hour, dayOfWeek: weekday };
  const monthDay = num(dom, 28);
  if (dow === '*' && monthDay !== null && monthDay >= 1) return { ...base, preset: 'monthly', minute, hour, dayOfMonth: monthDay };
  return base;
}

const ordinal = (n: number): string => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
};

export function describeCron(expression: string, timezone: string): string {
  const parsed = parseCron(expression);
  if (!parsed.ok) return parsed.error;
  const state = stateFromCron(expression);
  const time = `${pad(state.hour)}:${pad(state.minute)}`;
  switch (state.preset) {
    case 'every15':
      return 'Runs every 15 minutes';
    case 'hourly':
      return `Runs every hour at minute ${pad(state.minute)}`;
    case 'daily':
      return `Runs every day at ${time} ${timezone}`;
    case 'weekly':
      return `Runs every ${WEEKDAY_NAMES[state.dayOfWeek]} at ${time} ${timezone}`;
    case 'monthly':
      return `Runs on the ${ordinal(state.dayOfMonth)} of every month at ${time} ${timezone}`;
    default:
      return `Runs on custom schedule "${expression.trim()}" (${timezone})`;
  }
}
