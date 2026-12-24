export interface LocalTimeOptions {
  readonly timeZone?: string;
  readonly locale?: string;
}

export const UNKNOWN_TIME = 'Unknown time';

function formatter(options: LocalTimeOptions): Intl.DateTimeFormat {
  const settings: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };
  try {
    return new Intl.DateTimeFormat(options.locale, options.timeZone ? { ...settings, timeZone: options.timeZone } : settings);
  } catch {
    return new Intl.DateTimeFormat(options.locale, settings);
  }
}

export function formatLocalDateTime(value: string | undefined, options: LocalTimeOptions = {}): string {
  const time = value ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) return UNKNOWN_TIME;
  return formatter(options).format(new Date(time));
}
