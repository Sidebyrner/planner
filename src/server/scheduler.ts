import { DateTime } from 'luxon';
import { seriesKey, workRanges, type CalEvent, type FreeSlot, Project, type ProposedBlock, type ScheduleProposal, type Settings, type Task, type TimeWindow, type WorkRange } from '../shared/types.js';

const MIN = 60_000;
const SNAP_MIN = 15;
const MIN_BLOCK_MIN = 30;
/** Open tasks this short, in the same project, share one block. */
export const QUICK_TASK_MIN = 15;
/** A batch block never grows past this, so it stays a sitting rather than an afternoon. */
const MAX_BATCH_MIN = 60;

/** Strict about its own hours, and has none: nothing in it is ever booked. */
export function isHoldingArea(p: Pick<Project, 'windowStrict' | 'windows' | 'hostMatch'>): boolean {
  return p.windowStrict && p.windows.length === 0 && !p.hostMatch?.trim();
}

export function batchTitle(count: number): string {
  return `Quick: ${count} tasks`;
}

const isBlock = (e: CalEvent) => !!e.taskId || e.taskIds.length > 0;

export interface Interval {
  start: number;
  end: number;
}

function parseHM(value: string): { hour: number; minute: number } {
  const [h, m] = value.split(':').map(Number);
  return { hour: h || 0, minute: m || 0 };
}

function snapUp(ms: number): number {
  const step = SNAP_MIN * MIN;
  return Math.ceil(ms / step) * step;
}

/** Merge overlapping or touching intervals. */
export function union(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

/** Weekly windows (e.g. weekdays 06:45–08:15) between `from` and `to`, in `zone`. */
export function windowsFrom(rules: TimeWindow[], zone: string, from: number, to: number): Interval[] {
  const out: Interval[] = [];
  let day = DateTime.fromMillis(from, { zone }).startOf('day');
  const last = DateTime.fromMillis(to, { zone });
  while (day <= last) {
    for (const rule of rules) {
      if (!rule.days.includes(day.weekday)) continue;
      const s = Math.max(day.set(parseHM(rule.start)).toMillis(), from);
      const e = Math.min(day.set(parseHM(rule.end)).toMillis(), to);
      if (e > s) out.push({ start: s, end: e });
    }
    day = day.plus({ days: 1 });
  }
  return union(out);
}

/** The working-hours ranges in force: per-day ranges if set, else the single weekly range. */
export { workRanges };

/**
 * Working-hour windows between `from` and `to`, in the user's timezone.
 * With `kind`, only ranges that take that kind of work (same mode, or no mode).
 */
export function workWindows(settings: Settings, from: number, to: number, kind?: 'deep' | 'quick'): Interval[] {
  const ranges = workRanges(settings).filter((r) => !kind || !r.mode || r.mode === kind);
  return windowsFrom(ranges, settings.timezone, from, to);
}

type IgnoreSettings = Pick<Settings, 'ignoreMatch' | 'ignoredSeries' | 'freeSeries'>;

/** Events the scheduler acts as if were not there: flagged one by one, by series, or by title. */
export function ignoreMatcher(settings: Partial<IgnoreSettings> | undefined): (e: CalEvent) => boolean {
  const needles = (settings?.ignoreMatch ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean);
  const series = new Set(settings?.ignoredSeries ?? []);
  return (e) => {
    if (isBlock(e)) return false; // Planner's own blocks always count
    if (e.ignored || (series.size && series.has(seriesKey(e)))) return true;
    const title = e.title.toLowerCase();
    return needles.some((n) => title.includes(n));
  };
}

/**
 * Events shown as free: still on the calendar, and still a project's host time, but other
 * work may go over them. Set in Planner (one event or its series) or by the source calendar.
 */
export function freeMatcher(settings: Partial<Pick<Settings, 'freeSeries'>> | undefined): (e: CalEvent) => boolean {
  const series = new Set(settings?.freeSeries ?? []);
  return (e) => {
    if (isBlock(e)) return false; // Planner's own blocks always count
    return !!e.free || !!e.calendarFree || (series.size > 0 && series.has(seriesKey(e)));
  };
}

/** Events the user marked as always busy (a shift), by title. */
export function busyMatcher(settings: Pick<Settings, 'busyMatch'> | undefined): (e: CalEvent) => boolean {
  const needles = (settings?.busyMatch ?? []).map((m) => m.trim().toLowerCase()).filter(Boolean);
  if (!needles.length) return () => false;
  return (e) => {
    const title = e.title.toLowerCase();
    return needles.some((n) => title.includes(n));
  };
}

export function subtract(windows: Interval[], busy: Interval[]): Interval[] {
  const sorted = [...busy].sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const w of windows) {
    let cursor = w.start;
    for (const b of sorted) {
      if (b.end <= cursor) continue;
      if (b.start >= w.end) break;
      if (b.start > cursor) out.push({ start: cursor, end: b.start });
      cursor = Math.max(cursor, b.end);
      if (cursor >= w.end) break;
    }
    if (cursor < w.end) out.push({ start: cursor, end: w.end });
  }
  return out;
}

export function busyFrom(
  events: CalEvent[],
  settings?: Pick<Settings, 'bufferMin' | 'bufferMinEventMin' | 'busyMatch'> & Partial<IgnoreSettings>,
): Interval[] {
  const pad = (settings?.bufferMin ?? 0) * MIN;
  const longEnough = (settings?.bufferMinEventMin ?? 0) * MIN;
  const alwaysBusy = busyMatcher(settings);
  const ignored = ignoreMatcher(settings);
  const free = freeMatcher(settings);
  // All-day events (birthdays, holidays, out-of-office markers) don't block time,
  // unless the user marked them as always busy. Always-busy wins over ignore and free.
  return events
    .filter((e) => alwaysBusy(e) || (!e.allDay && !ignored(e) && !free(e)))
    .map((e) => {
      const start = Date.parse(e.startAt);
      const end = Date.parse(e.endAt);
      // Long fixed commitments (a shift, a trip) get breathing room; Planner's own blocks don't.
      const padded = pad > 0 && !isBlock(e) && end - start >= longEnough;
      return padded ? { start: start - pad, end: end + pad } : { start, end };
    });
}

/** An event this long is a shift, or as good as one. */
export const SHIFT_MIN = 4 * 60;

/**
 * Shifts and other long events, even ones ignored or marked free in Planner. Those settings let
 * short tasks go inside a shift; they don't turn it into free time for a year goal. An event the
 * calendar itself shows as free (a festival you follow) still doesn't count.
 */
export function shiftTimes(events: CalEvent[], settings: Settings): Interval[] {
  const long = events.filter((e) => !e.allDay && !isBlock(e) && !e.calendarFree && Date.parse(e.endAt) - Date.parse(e.startAt) >= SHIFT_MIN * MIN);
  return busyFrom(long.map((e) => ({ ...e, ignored: false, free: false })), { ...settings, ignoreMatch: [], ignoredSeries: [], freeSeries: [] });
}

/** What the year plan counts as taken: everything busy, and every shift. */
export const yearBusy = (events: CalEvent[], settings: Settings): Interval[] => union([...busyFrom(events, settings), ...shiftTimes(events, settings)]);

function snapped(intervals: Interval[]): Interval[] {
  return intervals
    .map((i) => ({ start: snapUp(i.start), end: i.end }))
    .filter((i) => i.end - i.start >= SNAP_MIN * MIN);
}

/** Lunch and other breaks the user keeps free, between `from` and `to`. */
function breakTimes(settings: Pick<Settings, 'breaks' | 'timezone'>, from: number, to: number): Interval[] {
  return settings.breaks?.length ? windowsFrom(settings.breaks, settings.timezone, from, to) : [];
}

/** Open time inside working hours, outside breaks, with starts snapped to a 15-minute grid. */
export function freeIntervals(events: CalEvent[], settings: Settings, from: number, to: number): Interval[] {
  return snapped(subtract(workWindows(settings, from, to), [...busyFrom(events, settings), ...breakTimes(settings, from, to)]));
}

export function findFreeSlots(
  events: CalEvent[],
  settings: Settings,
  opts: { from: Date; to: Date; minMinutes?: number },
): FreeSlot[] {
  const min = opts.minMinutes ?? MIN_BLOCK_MIN;
  return freeIntervals(events, settings, opts.from.getTime(), opts.to.getTime())
    .map((i) => ({
      startAt: new Date(i.start).toISOString(),
      endAt: new Date(i.end).toISOString(),
      minutes: Math.floor((i.end - i.start) / MIN),
    }))
    .filter((s) => s.minutes >= min);
}

/** Minutes of a task not yet covered by a block that is still ahead of `now`. */
export function remainingMinutes(task: Task, events: CalEvent[], now: number): number {
  // A future batch block covers its short tasks completely.
  if (events.some((e) => e.taskIds.includes(task.id) && Date.parse(e.endAt) > now)) return 0;
  const booked = events
    .filter((e) => e.taskId === task.id && Date.parse(e.endAt) > now)
    .reduce((sum, e) => sum + (Date.parse(e.endAt) - Math.max(Date.parse(e.startAt), now)) / MIN, 0);
  return Math.max(0, Math.round(task.estimateMin - booked));
}

/** One thing to place: a task, or a batch of short tasks from the same project. */
interface Work {
  tasks: Task[];
  remaining: number;
  projectId: string | null;
  due: number | null;
  priority: number;
  createdAt: string;
  /** A batch (or a task that mustn't be split) lands in one piece. */
  whole: boolean;
  /** Smallest block worth booking for it. */
  minChunk: number;
}

function byUrgency(a: Work, b: Work): number {
  const da = a.due ?? Infinity;
  const db = b.due ?? Infinity;
  if (da !== db) return da - db;
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.createdAt.localeCompare(b.createdAt);
}

function single(task: Task, remaining: number): Work {
  return {
    tasks: [task],
    remaining,
    projectId: task.projectId ?? null,
    due: task.dueAt ? Date.parse(task.dueAt) : null,
    priority: task.priority,
    createdAt: task.createdAt,
    whole: task.noSplit,
    minChunk: Math.max(SNAP_MIN, task.minChunkMin ?? MIN_BLOCK_MIN),
  };
}

/**
 * What the year plan adds to scheduling (see YearPlans.scheduling). Only tasks linked to a year
 * goal get its hours and its limits; everyone else's only change is that rest days stay free.
 */
export interface YearScheduling {
  /** Waking hours, for goal work whose project has no hours of its own. Shifts are taken out of them. */
  hours: TimeWindow[];
  areaOf: (goalId: string) => string | null;
  areaName: (areaId: string) => string;
  /** Minutes each area still has, by "area|Monday". A week that isn't there isn't limited. */
  left: Map<string, number>;
  /** Time off in the year plan: nothing is booked, unless it's pinned there. */
  restDays: Set<string>;
  /** Trips too: no goal work. */
  awayDays: Set<string>;
}

/** Tasks with their own rules don't go in a shared Quick block. */
const batchable = (t: Task) => !t.pinnedAt && !t.afterTaskId && !t.noSplit;

/** Group short tasks of the same project into batches of up to MAX_BATCH_MIN. */
function buildWork(items: { task: Task; remaining: number }[], batch: boolean, alone: (t: Task) => boolean): Work[] {
  if (!batch) return items.map((i) => single(i.task, i.remaining));
  const work: Work[] = [];
  const quick = new Map<string, { task: Task; remaining: number }[]>();
  for (const i of items) {
    if (i.remaining > QUICK_TASK_MIN || !batchable(i.task) || alone(i.task)) {
      work.push(single(i.task, i.remaining));
      continue;
    }
    const key = i.task.projectId ?? '';
    quick.set(key, [...(quick.get(key) ?? []), i]);
  }
  for (const group of quick.values()) {
    if (group.length < 2) {
      work.push(...group.map((i) => single(i.task, i.remaining)));
      continue;
    }
    // Most urgent first, so the earliest batch holds what's due soonest.
    const sorted = group.map((i) => single(i.task, i.remaining)).sort(byUrgency);
    let chunk: Work[] = [];
    const flush = () => {
      if (chunk.length === 1) work.push(chunk[0]);
      else if (chunk.length > 1) {
        work.push({
          tasks: chunk.flatMap((w) => w.tasks),
          remaining: chunk.reduce((s, w) => s + w.remaining, 0),
          projectId: chunk[0].projectId,
          due: chunk.reduce<number | null>((d, w) => (w.due === null ? d : d === null ? w.due : Math.min(d, w.due)), null),
          priority: Math.max(...chunk.map((w) => w.priority)),
          createdAt: chunk.map((w) => w.createdAt).sort()[0],
          whole: true,
          minChunk: MIN_BLOCK_MIN,
        });
      }
      chunk = [];
    };
    for (const w of sorted) {
      if (chunk.reduce((s, c) => s + c.remaining, 0) + w.remaining > MAX_BATCH_MIN) flush();
      chunk.push(w);
    }
    flush();
  }
  return work;
}

/**
 * Propose time blocks for every open task that isn't fully booked yet.
 * Earliest due date goes first, then higher priority, then older tasks.
 *
 * A task in a project with time windows is placed inside those windows (and
 * inside calendar events matching the project's hostMatch); if they're full and
 * the project isn't strict, it falls back to working hours and is marked
 * outsideWindow. Short tasks of one project share a block when `batch` is on.
 * Nothing is written; the caller applies the blocks it accepts.
 */
export function proposeSchedule(input: {
  tasks: Task[];
  events: CalEvent[];
  settings: Settings;
  projects?: Project[];
  now?: Date;
  taskIds?: string[];
  /** Group short tasks of the same project. Default true. */
  batch?: boolean;
  /**
   * Plan only up to here (sooner than the horizon): "plan the next 3 days". What doesn't fit
   * and isn't due by then is left for later, counted in `deferred`, not listed as unscheduled.
   */
  until?: Date;
  /** The year plan, if there is one: hours and limits for goal work, and rest days. */
  year?: YearScheduling;
}): ScheduleProposal {
  const { settings, events } = input;
  // Placing blocks counts down a copy of what's left, never the caller's.
  const year = input.year && { ...input.year, left: new Map(input.year.left) };
  const now = (input.now ?? new Date()).getTime();
  const fullHorizon = now + settings.horizonDays * 24 * 60 * MIN;
  const until = input.until ? Math.max(now, input.until.getTime()) : null;
  const horizon = until === null ? fullHorizon : Math.min(fullHorizon, until);
  const maxBlock = Math.max(MIN_BLOCK_MIN, settings.maxBlockMin);
  const projects = new Map((input.projects ?? []).map((p) => [p.id, p]));

  // A project that keeps to its own hours but has none is a holding area (the starred-email
  // backlog): its tasks wait there until they're moved out, and Plan never books them.
  const held = new Set((input.projects ?? []).filter(isHoldingArea).map((p) => p.id));
  const items = input.tasks
    // A repeating task waiting for its lead time isn't up yet.
    .filter((t) => t.status === 'todo' && !(t.showFrom && Date.parse(t.showFrom) > now))
    .filter((t) => !t.projectId || !held.has(t.projectId))
    .filter((t) => !input.taskIds || input.taskIds.includes(t.id))
    .map((t) => ({ task: t, remaining: remainingMinutes(t, events, now) }))
    .filter((q) => q.remaining > 0);
  const zone = settings.timezone;
  const dayOf = (ms: number) => DateTime.fromMillis(ms, { zone }).toISODate()!;
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const blocks: ProposedBlock[] = [];
  const unscheduled: ScheduleProposal['unscheduled'] = [];
  const warnings: string[] = [];
  const placed: Interval[] = [];
  /** End of the last block (booked, or proposed now) for each task: when what comes after it may start. */
  const lastEnd = new Map<string, number>();
  for (const e of events) {
    if (!isBlock(e) || Date.parse(e.endAt) <= now) continue;
    for (const id of e.taskId ? [e.taskId] : e.taskIds) lastEnd.set(id, Math.max(lastEnd.get(id) ?? 0, Date.parse(e.endAt)));
  }

  // Daily cap: minutes of task blocks per day, booked already plus proposed here.
  const cap = (settings.dailyCapMin ?? 0) * MIN;
  const used = new Map<string, number>();
  const addUse = (start: number, end: number) => used.set(dayOf(start), (used.get(dayOf(start)) ?? 0) + (end - start));
  for (const e of events) {
    if (isBlock(e) && !e.allDay && Date.parse(e.endAt) > now) addUse(Math.max(Date.parse(e.startAt), now), Date.parse(e.endAt));
  }
  if (cap) {
    for (const [day, ms] of [...used].sort()) {
      if (ms > cap) {
        const label = DateTime.fromISO(day, { zone }).toFormat('ccc d LLL');
        warnings.push(`${label} already has ${fmtHours(ms)} of task blocks, over your ${fmtHours(cap)} a day.`);
      }
    }
  }
  /** Trim free stretches to what's left of each day's cap. */
  const withinCap = (free: Interval[]): Interval[] => {
    if (!cap) return free;
    return free
      .map((s) => ({ start: s.start, end: Math.min(s.end, s.start + Math.max(0, cap - (used.get(dayOf(s.start)) ?? 0))) }))
      .filter((s) => s.end - s.start >= SNAP_MIN * MIN);
  };

  // Pinned tasks go exactly where they were put, before anything else is placed.
  const pinned = items.filter((i) => i.task.pinnedAt && Date.parse(i.task.pinnedAt) + i.remaining * MIN > now);
  for (const { task: t, remaining } of pinned) {
    const start = Date.parse(t.pinnedAt!);
    const end = start + remaining * MIN;
    blocks.push({
      taskId: t.id,
      title: t.title,
      startAt: new Date(start).toISOString(),
      endAt: new Date(end).toISOString(),
      late: !!t.dueAt && end > Date.parse(t.dueAt),
      projectId: t.projectId ?? null,
    });
    placed.push({ start, end });
    addUse(start, end);
    lastEnd.set(t.id, Math.max(lastEnd.get(t.id) ?? 0, end));
  }
  const pinnedIds = new Set(pinned.map((i) => i.task.id));

  // Work that something else waits on is as urgent as the most urgent thing waiting on it.
  const rest = items.filter((i) => !pinnedIds.has(i.task.id));
  const queueRaw = buildWork(rest, input.batch ?? true, (t) => !!year && !!t.goalId);
  const workOf = new Map<string, Work>();
  for (const w of queueRaw) for (const t of w.tasks) workOf.set(t.id, w);
  for (const w of queueRaw) {
    for (const t of w.tasks) {
      let blocker = t.afterTaskId ? workOf.get(t.afterTaskId) : undefined;
      const seen = new Set<Work>();
      while (blocker && !seen.has(blocker)) {
        seen.add(blocker);
        if (w.due !== null) blocker.due = blocker.due === null ? w.due : Math.min(blocker.due, w.due);
        const next = blocker.tasks[0].afterTaskId;
        blocker = next ? workOf.get(next) : undefined;
      }
    }
  }
  // Most urgent first, but anything a task waits on goes before it.
  const queue: Work[] = [];
  const visiting = new Set<Work>();
  const visit = (w: Work) => {
    if (queue.includes(w) || visiting.has(w)) return;
    visiting.add(w);
    for (const t of w.tasks) {
      const blocker = t.afterTaskId ? workOf.get(t.afterTaskId) : undefined;
      if (blocker) visit(blocker);
    }
    visiting.delete(w);
    queue.push(w);
  };
  for (const w of [...queueRaw].sort(byUrgency)) visit(w);

  // Where each project's work may go, worked out once per project and kind of work.
  const generals = new Map<string, Interval[]>();
  const generalFor = (kind: 'deep' | 'quick') => {
    if (!generals.has(kind)) generals.set(kind, workWindows(settings, now, horizon, kind));
    return generals.get(kind)!;
  };
  const alwaysBusy = busyMatcher(settings);
  const ignored = ignoreMatcher(settings);
  const plans = new Map<string, { primary: Interval[]; fallback: Interval[] | null; busy: Interval[] }>();
  const planFor = (projectId: string | null, kind: 'deep' | 'quick') => {
    const key = `${projectId ?? ''}|${kind}`;
    const cached = plans.get(key);
    if (cached) return cached;
    const general = generalFor(kind);
    const p = projectId ? projects.get(projectId) : undefined;
    const match = p?.hostMatch?.trim().toLowerCase();
    // An always-busy event (a shift) is never anyone's host time.
    const hosts = match
      ? events.filter((e) => !e.allDay && !isBlock(e) && !alwaysBusy(e) && !ignored(e) && e.title.toLowerCase().includes(match))
      : [];
    const hostIds = new Set(hosts.map((e) => e.id));
    const hostTime = hosts
      .map((e) => ({ start: Math.max(Date.parse(e.startAt), now), end: Math.min(Date.parse(e.endAt), horizon) }))
      .filter((i) => i.end > i.start);
    const ruled = p && p.windows.length ? windowsFrom(p.windows, settings.timezone, now, horizon) : [];
    const hasOwn = !!p && (p.windows.length > 0 || hostTime.length > 0);
    const plan = {
      primary: hasOwn ? union([...ruled, ...hostTime]) : general,
      fallback: hasOwn && !p!.windowStrict ? general : null,
      // A host event is the project's own time, so it isn't busy for that project.
      busy: busyFrom(hostIds.size ? events.filter((e) => !hostIds.has(e.id)) : events, settings),
    };
    plans.set(key, plan);
    return plan;
  };

  const minutesIn = (s: Interval) => Math.floor((s.end - s.start) / MIN);
  const dayTimes = (days: Set<string>): Interval[] =>
    [...days].map((d) => ({ start: DateTime.fromISO(d, { zone }).toMillis(), end: DateTime.fromISO(d, { zone }).plus({ days: 1 }).toMillis() })).filter((i) => i.end > now && i.start < horizon);
  const breaks = [...breakTimes(settings, now, horizon), ...(year ? dayTimes(year.restDays) : [])];

  // Work for a year goal may use waking hours, not on days away, and only as much as its area has left.
  const waking = year ? subtract(windowsFrom(year.hours, zone, now, horizon), shiftTimes(events, settings)) : [];
  const away = year ? dayTimes(year.awayDays) : [];
  const forGoal = (plan: ReturnType<typeof planFor>, projectId: string | null) => {
    const p = projectId ? projects.get(projectId) : undefined;
    const own = plan.fallback !== null || !!p?.windowStrict;
    return { primary: own ? plan.primary : waking, fallback: own && !p!.windowStrict ? waking : null, busy: [...plan.busy, ...away] };
  };
  const areaWeek = (area: string, ms: number) => `${area}|${DateTime.fromMillis(ms, { zone }).startOf('week').toISODate()}`;
  /** Trim free stretches to what the area has left in each week. */
  const withinPace = (free: Interval[], area: string): Interval[] =>
    free
      .map((s) => ({ start: s.start, end: Math.min(s.end, s.start + (year!.left.get(areaWeek(area, s.start)) ?? Infinity) * MIN) }))
      .filter((s) => s.end - s.start >= SNAP_MIN * MIN);

  for (const w of queue) {
    const kind = (w.whole && w.tasks.length > 1) || w.remaining <= QUICK_TASK_MIN ? 'quick' : 'deep';
    const goalId = year ? w.tasks[0].goalId : null;
    const plan = goalId ? forGoal(planFor(w.projectId, kind), w.projectId) : planFor(w.projectId, kind);
    const due = w.due;
    // A due date still comes first: only goal work without one waits for its area's turn.
    const area = goalId ? year!.areaOf(goalId) : null;
    let heldByPace = false;
    // Free stretches this work already has a block in, identified by where they end.
    const usedStretches = new Set<number>();
    const lead = w.tasks[0];

    // "After X": not before X's last block ends, and not at all while X still needs time.
    let notBefore = now;
    let blockedBy: string | undefined;
    for (const t of w.tasks) {
      const blocker = t.afterTaskId ? taskById.get(t.afterTaskId) : undefined;
      if (!blocker || blocker.status === 'done') continue;
      if (blocker.status === 'waiting') {
        blockedBy = `Waits for “${blocker.title}”, which is with ${blocker.waitingOn ?? 'someone else'}.`;
        break;
      }
      if (blocker.status === 'someday') {
        blockedBy = `Waits for “${blocker.title}”, which is parked for someday.`;
        break;
      }
      const blockerWork = workOf.get(blocker.id);
      if (blockerWork && blockerWork.remaining > 0) {
        blockedBy = `Waits for “${blocker.title}”, which has no time booked yet.`;
        break;
      }
      notBefore = Math.max(notBefore, lastEnd.get(blocker.id) ?? now);
    }
    if (blockedBy) {
      for (const t of w.tasks) unscheduled.push({ taskId: t.id, title: t.title, remainingMin: w.remaining, reason: blockedBy });
      continue;
    }

    while (w.remaining > 0) {
      const want = Math.min(w.remaining, w.whole ? w.remaining : maxBlock);
      // A chunk must be a real block or finish the task: no slivers.
      const least = w.whole ? want : Math.min(want, w.minChunk);

      // Prefer a stretch that holds the whole chunk, and spread a long task across
      // different stretches. Stack blocks in one stretch only when that is the sole
      // way to fit the work, or to finish before it is due.
      const choose = (windows: Interval[]) => {
        const open = subtract(windows, [...plan.busy, ...breaks, ...placed])
          .map((s) => ({ start: Math.max(s.start, notBefore), end: s.end }))
          .filter((s) => s.end > s.start);
        const fits = withinCap(snapped(open));
        const free = area && due === null ? withinPace(fits, area) : fits;
        if (free.length < fits.length) heldByPace = true;
        const first = (reuse: boolean, need: number) => free.findIndex((s) => usedStretches.has(s.end) === reuse && minutesIn(s) >= need);
        const pick = (reuse: boolean) => {
          const whole = first(reuse, want);
          return whole >= 0 ? whole : first(reuse, least);
        };
        const endOf = (i: number) => free[i].start + Math.min(want, minutesIn(free[i])) * MIN;
        let i = pick(false);
        const stacked = pick(true);
        if (i < 0 || (due !== null && stacked >= 0 && endOf(i) > due && endOf(stacked) <= due)) i = stacked;
        return i < 0 ? null : { slot: free[i], end: endOf(i) };
      };

      let outsideWindow = false;
      let found = choose(plan.primary);
      if (!found && plan.fallback) {
        found = choose(plan.fallback);
        outsideWindow = !!found;
      }
      if (!found) break;

      const { slot, end } = found;
      const batch = w.tasks.length > 1;
      blocks.push({
        taskId: lead.id,
        ...(batch ? { taskIds: w.tasks.map((t) => t.id) } : {}),
        title: batch ? batchTitle(w.tasks.length) : lead.title,
        startAt: new Date(slot.start).toISOString(),
        endAt: new Date(end).toISOString(),
        late: due !== null && end > due,
        projectId: w.projectId,
        ...(outsideWindow ? { outsideWindow: true } : {}),
      });
      placed.push({ start: slot.start, end });
      addUse(slot.start, end);
      if (area) {
        const key = areaWeek(area, slot.start);
        const had = year!.left.get(key);
        if (had !== undefined) year!.left.set(key, Math.max(0, had - (end - slot.start) / MIN));
      }
      for (const t of w.tasks) lastEnd.set(t.id, Math.max(lastEnd.get(t.id) ?? 0, end));
      w.remaining -= Math.round((end - slot.start) / MIN);
      usedStretches.add(slot.end);
    }
    if (w.remaining > 0) {
      for (const t of w.tasks) {
        const share = w.tasks.length > 1 ? remainingMinutes(t, events, now) : w.remaining;
        const reason = heldByPace && area ? `Your year plan has no more time for ${year!.areaName(area)} by then. It can wait, or give that area more.` : undefined;
        unscheduled.push({ taskId: t.id, title: t.title, remainingMin: share, ...(reason ? { reason } : {}) });
      }
    }
  }

  blocks.sort((a, b) => a.startAt.localeCompare(b.startAt));
  if (cap && unscheduled.some((u) => !u.reason)) {
    warnings.push(`Some work didn't fit because of your ${fmtHours(cap)} daily limit. Raise it in Settings, or plan further ahead.`);
  }
  if (until !== null) {
    const dueInRange = (id: string) => {
      const due = taskById.get(id)?.dueAt;
      return !!due && Date.parse(due) <= until;
    };
    const kept = unscheduled.filter((u) => dueInRange(u.taskId));
    const deferred = new Set(unscheduled.filter((u) => !dueInRange(u.taskId)).map((u) => u.taskId)).size;
    return { blocks, unscheduled: kept, ...(deferred ? { deferred } : {}), ...(warnings.length ? { warnings } : {}) };
  }
  return { blocks, unscheduled, ...(warnings.length ? { warnings } : {}) };
}

function fmtHours(ms: number): string {
  const min = Math.round(ms / MIN);
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h && m ? `${h} h ${m} min` : h ? `${h} h` : `${m} min`;
}
