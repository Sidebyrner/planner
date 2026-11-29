import { DateTime } from 'luxon';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('Could not reach Planner. Check your connection and try again.', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status}).`, res.status);
  return data as T;
}

export const DAY_MS = 86400_000;

// ---- Time zone. The calendar and every date shown are in Planner's timezone (Settings),
// not the browser's, so they match what the scheduler and the apps use.

export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
let zone = browserZone;
let formats = makeFormats(zone);

/** Show everything in `tz` from now on. Called once the settings have loaded. */
export function setZone(tz: string): void {
  if (!tz || tz === zone) return;
  zone = tz;
  formats = makeFormats(tz);
}

export const currentZone = () => zone;

function makeFormats(timeZone: string) {
  return {
    time: new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }),
    day: new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone }),
    weekday: new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone }),
    month: new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone }),
  };
}

const zoned = (d: Date | string) => DateTime.fromJSDate(new Date(d)).setZone(zone);

export function startOfDay(d: Date): Date {
  return zoned(d).startOf('day').toJSDate();
}

export function addDays(d: Date, n: number): Date {
  return zoned(d).plus({ days: n }).toJSDate();
}

export function startOfWeek(d: Date): Date {
  return zoned(d).startOf('week').toJSDate(); // ISO weeks start on Monday
}

export const sameDay = (a: Date, b: Date) => zoned(a).hasSame(zoned(b), 'day');

/** 1 = Monday … 7 = Sunday, in Planner's timezone. */
export const isoWeekday = (d: Date) => zoned(d).weekday;
/** Day of the month, in Planner's timezone. */
export const dayOfMonth = (d: Date) => zoned(d).day;
/** Same calendar month, in Planner's timezone. */
export const sameMonth = (a: Date, b: Date) => zoned(a).hasSame(zoned(b), 'month');

/** `HH:MM` on `day` in Planner's timezone, as an instant. Copes with DST days. */
export function atTime(day: Date, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  return zoned(day).startOf('day').set({ hour: h, minute: m }).toJSDate();
}

export const fmtTime = (d: Date | string) => formats.time.format(new Date(d)).replace(':00', '');
export const fmtDay = (d: Date | string) => formats.day.format(new Date(d));
export const fmtWeekday = (d: Date | string) => formats.weekday.format(new Date(d));
export const fmtMonth = (d: Date | string) => formats.month.format(new Date(d));

/** "1 AM" … "11 PM" for the calendar's hour gutter, whatever the zone. */
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', timeZone: 'UTC' });
export const fmtHour = (h: number) => hourFmt.format(Date.UTC(2020, 0, 1, h));

/** "today 2 PM", "tomorrow", "Fri, Nov 27 9:30 AM" */
export function fmtWhen(iso: string, withTime = true): string {
  const d = zoned(iso);
  const diff = Math.round(d.startOf('day').diff(zoned(new Date()).startOf('day'), 'days').days);
  const day = diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : diff === -1 ? 'yesterday' : fmtDay(iso);
  // A due time of 23:59 means "that day", so the clock time is noise.
  const endOfDay = d.hour === 23 && d.minute === 59;
  return withTime && !endOfDay ? `${day} ${fmtTime(iso)}` : day;
}

export function fmtDuration(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Value for <input type="datetime-local">, in Planner's timezone. */
export function toLocalInput(iso: string | Date): string {
  return zoned(iso).toFormat("yyyy-MM-dd'T'HH:mm");
}

/** An <input type="datetime-local"> value, read in Planner's timezone. */
export const fromLocalInput = (v: string) => DateTime.fromISO(v, { zone }).toUTC().toISO()!;
