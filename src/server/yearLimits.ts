import { DateTime } from 'luxon';
import type { CalEvent, PaceLevel, Settings, Task, UsualWeek, YearArea, YearPlan, YearWeek } from '../shared/types.js';
import { firstEstimate } from './insights.js';
import { busyFrom, busyMatcher, subtract, union, windowsFrom, type Interval } from './scheduler.js';

/**
 * How much a year can hold. Every number Claude or an app shows comes from here, so they
 * always agree. Pure functions: nothing here reads or writes the database.
 *
 *   open time  = waking hours − shifts, events and days off
 *   year's time = (open time − everyday tasks) × (1 − the share left empty)
 */

const MIN = 60_000;
const DAY_MS = 86400_000;
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

/** What each pace asks for, as a share of the area's Steady minutes: Off, Slow, Steady, Push. */
export const PACE_FACTOR: Record<PaceLevel, number> = { 0: 0, 1: 0.5, 2: 1, 3: 2 };
/** Everyday tasks a week, until there's enough booked history to know. */
export const EVERYDAY_DEFAULT_MIN = 6 * 60;
/** Work takes longer than people guess: used until enough finished tasks say how much longer. */
export const CAUTIOUS_FACTOR = 1.5;
export const FACTOR_SAMPLES = 5;
/** Used, and said to be a guess, when there's no calendar to look at. */
export const ASSUMED_WEEK: UsualWeek = { workMin: 40 * 60, otherMin: 5 * 60 };
/** An event this long is a shift (or as good as one). */
const SHIFT_MIN = 4 * 60;

// ---- local days and weeks

export const day = (date: string) => DateTime.fromISO(date, { zone: 'utc' });
/** Plain UTC sums: a view of the year does thousands of these. */
export const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * DAY_MS).toISOString().slice(0, 10);
export const mondayOf = (date: string) => addDays(date, -((new Date(Date.parse(date)).getUTCDay() + 6) % 7));
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

/** The Mondays of every week that touches the year. 2027 has 53, from 28 December 2026. */
export function weeksOfYear(year: number): string[] {
  const out: string[] = [];
  for (let w = mondayOf(`${year}-01-01`); w <= `${year}-12-31`; w = addDays(w, 7)) out.push(w);
  return out;
}

/** Each local day of [start, end], inclusive. */
export function daysOf(span: { startDate: string; endDate: string }): string[] {
  const out: string[] = [];
  for (let d = span.startDate; d <= span.endDate && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---- a week's room

/** The sum everything rests on. */
export function roomFor(input: { wakingMin: number; busyMin: number; everydayMin: number; leaveEmptyPct: number }): { openMin: number; yearMin: number } {
  const openMin = Math.max(0, input.wakingMin - input.busyMin);
  return { openMin, yearMin: Math.round(Math.max(0, openMin - input.everydayMin) * (1 - input.leaveEmptyPct / 100)) };
}

const length = (intervals: Interval[]) => intervals.reduce((s, i) => s + (i.end - i.start), 0) / MIN;
const covered = (windows: Interval[], busy: Interval[]) => length(windows) - length(subtract(windows, busy));

const wakingRule = (plan: Pick<YearPlan, 'wakingStart' | 'wakingEnd'>) => [{ days: ALL_DAYS, start: plan.wakingStart, end: plan.wakingEnd }];

/** Waking hours between two instants, without the days off. */
export function wakingWindows(plan: Pick<YearPlan, 'wakingStart' | 'wakingEnd'>, zone: string, from: number, to: number, off: Set<string> = new Set()): Interval[] {
  const windows = windowsFrom(wakingRule(plan), zone, from, to);
  return off.size ? windows.filter((w) => !off.has(DateTime.fromMillis(w.start, { zone }).toISODate()!)) : windows;
}

/** One week's bounds and waking hours by local day. Always the same for the same inputs, and slow to work out. */
interface WakingWeek {
  from: number;
  to: number;
  days: { date: string; window: Interval }[];
}
const wakingWeeks = new Map<string, WakingWeek>();
function wakingWeek(plan: Pick<YearPlan, 'wakingStart' | 'wakingEnd'>, zone: string, weekStart: string): WakingWeek {
  const key = `${zone}|${plan.wakingStart}|${plan.wakingEnd}|${weekStart}`;
  let week = wakingWeeks.get(key);
  if (!week) {
    const start = DateTime.fromISO(weekStart, { zone });
    const [from, to] = [start.toMillis(), start.plus({ days: 7 }).toMillis()];
    week = { from, to, days: wakingWindows(plan, zone, from, to).map((window) => ({ date: DateTime.fromMillis(window.start, { zone }).toISODate()!, window })) };
    if (wakingWeeks.size > 500) wakingWeeks.clear();
    wakingWeeks.set(key, week);
  }
  return week;
}

const isBlock = (e: CalEvent) => !!e.taskId || e.taskIds.length > 0;

export interface WeekRoom {
  weekStart: string;
  basis: YearWeek['basis'];
  daysOff: number;
  openMin: number;
  yearMin: number;
}

/**
 * The room in each week. This week and next go by the calendar alone. Later weeks take the
 * larger of the calendar and the usual week, since shifts often aren't posted yet; past
 * `calendarUntil` there is only the usual week to go by.
 */
export function weekRooms(input: {
  weeks: string[];
  plan: YearPlan;
  usual: UsualWeek;
  everydayMin: number;
  settings: Settings;
  events: CalEvent[];
  off: Set<string>;
  now: number;
  calendarUntil: number | null;
}): WeekRoom[] {
  const { plan, settings, off, now } = input;
  const zone = settings.timezone;
  // Planner's own blocks are the work being planned; everyday ones are counted as everyday tasks.
  const busy = union(busyFrom(input.events.filter((e) => !isBlock(e)), settings));
  return input.weeks.map((weekStart) => {
    const { from, to, days } = wakingWeek(plan, zone, weekStart);
    const daysOff = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)).filter((d) => off.has(d)).length;
    const share = (7 - daysOff) / 7;
    const windows = days.filter((d) => !off.has(d.date)).map((d) => d.window);
    const usual = (input.usual.workMin + input.usual.otherMin) * share;
    const seen = input.calendarUntil !== null && to <= input.calendarUntil;
    const known = seen ? covered(windows, busy.filter((b) => b.end > from && b.start < to)) : 0;
    const soon = from <= now + 7 * DAY_MS;
    const byCalendar = seen && (soon || known >= usual);
    const room = roomFor({
      wakingMin: length(windows),
      busyMin: byCalendar ? known : usual,
      everydayMin: input.everydayMin * share,
      leaveEmptyPct: plan.leaveEmptyPct,
    });
    return { weekStart, basis: byCalendar ? 'calendar' : 'estimate', daysOff, openMin: Math.round(room.openMin), yearMin: room.yearMin };
  });
}

/** The room in an ordinary week with no days off. */
export function usualRoom(plan: YearPlan, usual: UsualWeek, everydayMin: number): { wakingMin: number; openMin: number; yearMin: number } {
  const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
  const wakingMin = Math.max(0, minutes(plan.wakingEnd) - minutes(plan.wakingStart)) * 7;
  return { wakingMin, ...roomFor({ wakingMin, busyMin: usual.workMin + usual.otherMin, everydayMin, leaveEmptyPct: plan.leaveEmptyPct }) };
}

const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const toHalfHour = (min: number) => Math.round(min / 30) * 30;

/** An ordinary week, read from the calendar: the middle of the last four weeks, this one and the next. */
export function guessUsualWeek(input: { events: CalEvent[]; settings: Settings; plan: YearPlan; today: string }): UsualWeek & { basis: 'calendar' | 'assumed' } {
  const { settings, plan } = input;
  const zone = settings.timezone;
  const events = input.events.filter((e) => !isBlock(e));
  const isShift = busyMatcher(settings);
  const shifts = events.filter((e) => isShift(e) || (!e.allDay && Date.parse(e.endAt) - Date.parse(e.startAt) >= SHIFT_MIN * MIN));
  const all = union(busyFrom(events, settings));
  const work = union(busyFrom(shifts, settings));
  const samples: UsualWeek[] = [];
  for (let i = -4; i <= 1; i++) {
    const windows = wakingWeek(plan, zone, addDays(mondayOf(input.today), i * 7)).days.map((d) => d.window);
    const total = covered(windows, all);
    if (!total) continue; // nothing on it: before the calendar was connected, or a week away
    const workMin = covered(windows, work);
    samples.push({ workMin, otherMin: total - workMin });
  }
  if (!samples.length) return { ...ASSUMED_WEEK, basis: 'assumed' };
  return { workMin: toHalfHour(median(samples.map((s) => s.workMin))), otherMin: toHalfHour(median(samples.map((s) => s.otherMin))), basis: 'calendar' };
}

/** Everyday task time a week: what was booked over the last eight weeks, year goals left out. */
export function everydayMinutes(events: CalEvent[], goalTaskIds: Set<string>, now: number): number {
  const from = now - 56 * DAY_MS;
  const blocks = events.filter(
    (e) => isBlock(e) && e.outcome !== 'missed' && !(e.taskId && goalTaskIds.has(e.taskId)) && Date.parse(e.startAt) >= from && Date.parse(e.startAt) < now,
  );
  if (!blocks.length) return EVERYDAY_DEFAULT_MIN;
  const weeks = (now - Math.min(...blocks.map((e) => Date.parse(e.startAt)))) / (7 * DAY_MS);
  if (weeks < 2) return EVERYDAY_DEFAULT_MIN;
  const total = blocks.reduce((s, e) => s + (Date.parse(e.endAt) - Date.parse(e.startAt)) / MIN, 0);
  return toHalfHour(total / Math.min(8, weeks));
}

/** How much longer work really takes than the guess: 1.5 until five finished tasks say, then 1 to 2. */
export function workFactor(tasks: Pick<Task, 'status' | 'actualMin' | 'estimateMin' | 'firstEstimateMin'>[]): { factor: number; basis: 'cautious' | 'yours'; tasks: number } {
  const done = tasks.filter((t) => t.status === 'done' && t.actualMin > 0);
  if (done.length < FACTOR_SAMPLES) return { factor: CAUTIOUS_FACTOR, basis: 'cautious', tasks: done.length };
  const ratio = done.reduce((s, t) => s + t.actualMin, 0) / done.reduce((s, t) => s + firstEstimate(t), 0);
  return { factor: Math.min(2, Math.max(1, Math.round(ratio * 10) / 10)), basis: 'yours', tasks: done.length };
}

// ---- does it fit?

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export const numberWord = (n: number) => WORDS[n] ?? String(n);
export const count = (n: number, one: string, many = `${one}s`) => `${numberWord(n)} ${n === 1 ? one : many}`;

/** "one hour", "2.5 hours", "half an hour". */
export function hoursWords(min: number): string {
  const h = Math.max(0.5, Math.round(min / 30) / 2);
  if (h === 0.5) return 'half an hour';
  return Number.isInteger(h) ? count(h, 'hour') : `${h} hours`;
}

export const paceMin = (area: Pick<YearArea, 'steadyMin'>, level: PaceLevel) => area.steadyMin * PACE_FACTOR[level];

/** One week's pace against its room: too many hours, too many areas on Push, or fine. */
export function checkWeek(input: { yearMin: number; areas: YearArea[]; level: (areaId: string) => PaceLevel; maxPush: number }): Pick<YearWeek, 'askedMin' | 'pushAreas' | 'fits' | 'note'> {
  const askedMin = Math.round(input.areas.reduce((s, a) => s + paceMin(a, input.level(a.id)), 0));
  const pushAreas = input.areas.filter((a) => input.level(a.id) === 3).map((a) => a.id);
  const over = askedMin - input.yearMin;
  const parts: string[] = [];
  if (over > 0) parts.push(`${hoursWords(over)} over`);
  if (pushAreas.length > input.maxPush) parts.push(`${count(pushAreas.length, 'area')} on Push`);
  return {
    askedMin,
    pushAreas,
    fits: !parts.length,
    note: parts.length ? `That's ${parts.join(', and ')}. Which one can wait?` : null,
  };
}

/** What an area really gets in a week: its pace, scaled back when the week can't hold everything. */
export function areaMinutes(area: YearArea, level: PaceLevel, week: Pick<YearWeek, 'yearMin' | 'askedMin'>): number {
  const asked = paceMin(area, level);
  return week.askedMin > week.yearMin && week.askedMin > 0 ? Math.floor((asked * week.yearMin) / week.askedMin) : asked;
}

export interface GoalWork {
  id: string;
  /** Your own guess, before the factor. */
  neededMin: number;
  startDate: string;
  endDate: string;
}

export interface GoalFit {
  id: string;
  /** The guess × how long things really take. */
  needMin: number;
  haveMin: number;
  shortMin: number;
  fits: boolean;
  /** Your own guess would have to come down to this. */
  smallerMin: number;
  /** A new last day that makes it fit, if one exists inside the year. */
  laterDate: string | null;
  /** Weeks at Push instead of Steady that would cover it, when that many are there. */
  pushWeeks: number | null;
}

/**
 * Whether an area's goals fit in the time its pace gives them. Goals in one area share it: the
 * one that ends first takes its hours first.
 */
export function fitGoals(input: {
  goals: GoalWork[];
  weeks: string[];
  /** Minutes the area has in a week, by Monday. */
  minutes: (weekStart: string) => number;
  steadyMin: number;
  factor: number;
}): GoalFit[] {
  const left = new Map(input.weeks.map((w) => [w, input.minutes(w)]));
  const last = input.weeks.length ? addDays(input.weeks[input.weeks.length - 1], 6) : '';
  const shareOf = (week: string, from: string, to: string) => {
    const end = addDays(week, 6);
    return Math.max(0, daysBetween(week > from ? week : from, end < to ? end : to) + 1) / 7;
  };
  return [...input.goals]
    .sort((a, b) => a.endDate.localeCompare(b.endDate) || a.startDate.localeCompare(b.startDate))
    .map((g) => {
      const needMin = Math.round(g.neededMin * input.factor);
      const inRange = input.weeks.filter((w) => shareOf(w, g.startDate, g.endDate) > 0);
      const offered = inRange.map((w) => ({ w, min: Math.min(left.get(w)!, input.minutes(w) * shareOf(w, g.startDate, g.endDate)) }));
      const haveMin = Math.round(offered.reduce((s, o) => s + o.min, 0));
      const shortMin = Math.max(0, needMin - haveMin);
      let take = needMin;
      for (const o of offered) {
        const used = Math.min(take, o.min);
        left.set(o.w, left.get(o.w)! - used);
        take -= used;
      }
      // Finishing later: whole weeks at a time, until it fits or the year runs out.
      let laterDate: string | null = null;
      for (let more = shortMin, end = g.endDate; shortMin > 0; ) {
        const next = addDays(end, 7);
        if (next > last) break;
        more -= input.weeks.reduce((s, w) => s + left.get(w)! * shareOf(w, addDays(end, 1), next), 0);
        end = next;
        if (more <= 0) {
          laterDate = end;
          break;
        }
      }
      const pushes = input.steadyMin ? Math.ceil(shortMin / input.steadyMin) : Infinity;
      return {
        id: g.id,
        needMin,
        haveMin,
        shortMin,
        fits: shortMin === 0,
        smallerMin: Math.floor(haveMin / input.factor / 60) * 60,
        laterDate,
        pushWeeks: shortMin > 0 && pushes <= inRange.length ? pushes : null,
      };
    });
}
