import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
import { z, ZodError } from 'zod';
import {
  PROJECT_COLORS, type CalEvent, type FreeSlot, type PaceLevel, type Task, type YearAnswer, type YearArea, type YearCard, type YearDate, type YearItem, type YearPlan, type YearQuestion,
  type YearToday, type YearWeek,
} from '../shared/types.js';
import { Conflict, NotFound, UserError } from './errors.js';
import type { Planner } from './planner.js';
import { busyFrom, subtract, union, yearBusy, type YearScheduling } from './scheduler.js';
import { iso } from './store.js';
import { areaId, draftAreas, draftGoalDates, draftPace, guessArea, paceKey, spanWords, spansOf, splitIdeas, steadyFor, type YearContext } from './yearDraft.js';
import {
  addDays, areaMinutes, checkWeek, daysBetween, daysOf, everydayMinutes, fitGoals, guessUsualWeek, hoursWords, mondayOf, usualRoom, wakingWindows, weekRooms, weeksOfYear, workFactor, type GoalFit,
} from './yearLimits.js';
import { YEAR_STEPS, chosen, countsAway, fitQuestion, fitStamp, lighterOf, progress, questionFor, quarterNow, resting, slotNow, welcomeBack, yearInWords } from './yearSteps.js';

/**
 * Plan My Year: one plan a year, filled in from the apps or from Claude and always resumable.
 * Every answer is saved on its own, the newest one wins, and sending a change twice is safe.
 * Nothing here reaches the calendar without `onCalendar: true`, which stands for a clear yes.
 */

type Row = Record<string, any>;

// ---- changes, the same ones for the apps and for Claude

const LocalDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a day like 2027-03-01').refine((d) => DateTime.fromISO(d).isValid, 'Not a real day');
const Hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 07:00');
const Id = z.string().trim().min(1).max(100);
const At = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Not a valid date').optional();
const Text = (max: number) => z.string().trim().max(max);

const UsualWeekSchema = z.object({ workHours: z.number().min(0).max(112), otherHours: z.number().min(0).max(112) });
const kinds = ['goal', 'big', 'adventure', 'habit', 'off', 'date'] as const;
const statuses = ['idea', 'this_year', 'maybe', 'not_this_year', 'later', 'done', 'let_go'] as const;

export const YearChange = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('answer'), key: Id, value: z.unknown().optional(), skipped: z.boolean().optional(), at: At })
    .describe('Answer or skip one question. key and the shape of value come with the question.'),
  z
    .object({
      kind: z.literal('item'), id: Id.optional(), type: z.enum(kinds).optional(), status: z.enum(statuses).optional(), title: Text(200).min(1).optional(), why: Text(500).optional(),
      areaId: Id.nullable().optional(), finishLine: Text(300).optional(), startDate: LocalDay.nullable().optional(), endDate: LocalDay.nullable().optional(), slot: Text(10).nullable().optional(),
      neededHours: z.number().min(0.5).max(2000).nullable().optional(), firstStep: Text(200).optional(), sortOrder: z.number().int().optional(), at: At,
    })
    .describe('Add or change a goal, adventure, habit, time off or fixed date. New ones need type and title. To drop one, set status "let_go" (or "later").'),
  z
    .object({ kind: z.literal('pace'), areaId: Id, from: LocalDay, to: LocalDay.optional(), level: z.number().int().min(0).max(3), drafted: z.boolean().optional() })
    .describe('Set an area\'s pace for a week or a run of weeks: 0 Off, 1 Slow, 2 Steady, 3 Push. drafted: true only when undoing, to put Planner\'s own level back.'),
  z
    .object({
      kind: z.literal('area'), id: Id.optional(), name: Text(40).min(1).optional(), steadyHours: z.number().min(0.5).max(60).optional(), color: z.enum(PROJECT_COLORS).optional(),
      emoji: Text(16).optional(), archived: z.boolean().optional(), sortOrder: z.number().int().optional(), projectIds: z.array(Id).max(100).optional(),
    })
    .describe('Add or change an area of life. steadyHours is its hours a week at Steady; projectIds sets which projects belong to it.'),
  z
    .object({
      kind: z.literal('plan'), maxPush: z.number().int().min(1).max(8).optional(), leaveEmptyPct: z.number().int().min(0).max(90).optional(), wakingStart: Hm.optional(), wakingEnd: Hm.optional(),
      showSlots: z.boolean().optional(),
    })
    .describe('Change the limits: areas on Push at once, the share of open time left empty, waking hours.'),
  z
    .object({ kind: z.literal('week'), weekStart: LocalDay, focusItemId: Id.nullable().optional(), focus: Text(200).nullable().optional(), fit: z.enum(['lighter', 'planned', 'heavier']).nullable().optional() })
    .describe('A week\'s one focus, and whether it should be lighter, as planned or heavier.'),
  z.object({ kind: z.literal('date'), id: Id, counts: z.enum(['away', 'note', 'hide']).nullable() }).describe('Fix a date found on the calendar: "away" takes the days out, "note" keeps them, "hide" drops it.'),
  z
    .object({ kind: z.literal('calendar'), itemIds: z.array(Id).min(1).max(20), onCalendar: z.boolean() })
    .describe('Put time off on the calendar (true) or take it off again (false). Only after the user has said yes to exactly these.'),
  z.object({ kind: z.literal('asked'), itemId: Id }).describe('The "keeps getting skipped" question about this goal has been asked; don\'t ask again for the same step.'),
]);
export type YearChange = z.infer<typeof YearChange>;

export interface ChangeResult {
  index: number;
  ok: boolean;
  /** What was changed or made. */
  id?: string;
  /** A newer answer was already saved, so this one was left alone. */
  keptNewer?: boolean;
  /** Something Planner filled in, worth saying: "I've given it 4 January to 25 April." */
  note?: string;
  /** Saved, but it doesn't fit: said plainly, with ways out. */
  warning?: string;
  choices?: YearQuestion['suggestions'];
  error?: string;
  code?: string;
  /** Worth sending again: it failed on this side. */
  retry?: boolean;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const needCalendarYes = () =>
  new UserError('Nothing goes on the calendar without a yes. Ask first, naming exactly what would be added, then send this again with onCalendar: true.', { code: 'needs_yes' });

const toArea = (r: Row): YearArea => ({
  id: r.id, name: r.name, color: r.color, emoji: r.emoji, sortOrder: r.sort_order, archived: !!r.archived, steadyMin: r.steady_min,
});
const toItem = (r: Row): YearItem => ({
  id: r.id, year: r.year, kind: r.kind, status: r.status, title: r.title, why: r.why, areaId: r.area_id, finishLine: r.finish_line, startDate: r.start_date, endDate: r.end_date, slot: r.slot,
  neededMin: r.needed_min, firstStep: r.first_step, sortOrder: r.sort_order, origin: r.origin, eventId: r.event_id, updatedAt: r.updated_at,
});
const toDate = (r: Row): YearDate => ({ source: r.source, id: r.id, title: r.title, startDate: r.start_date, endDate: r.end_date, counts: r.counts });

const SKIPS_BEFORE_ASKING = 3;
/** A day with less open time than this is full enough already. */
const FULL_DAY_MIN = 3 * 60;
const MIN = 60_000;
const DAY_MS = 86400_000;

export class YearPlans {
  constructor(private readonly planner: Planner) {}

  private get db() {
    return this.planner.store.db;
  }
  private get store() {
    return this.planner.store;
  }
  private rows(sql: string, ...args: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...args) as Row[];
  }
  private run(sql: string, ...args: (string | number | null)[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  // ---- reading

  plan(year: number): YearPlan | null {
    const r = this.rows('SELECT * FROM year_plans WHERE year = ?', year)[0];
    if (!r) return null;
    return {
      year, maxPush: r.max_push, leaveEmptyPct: r.leave_empty_pct, wakingStart: r.waking_start, wakingEnd: r.waking_end, showSlots: !!r.show_slots,
      usualWeek: r.usual_week ? JSON.parse(r.usual_week) : null,
    };
  }

  private localDay(now: Date): string {
    return DateTime.fromJSDate(now, { zone: this.store.getSettings().timezone }).toISODate()!;
  }

  /** The year to talk about when nobody says: the plan under way, else the year ahead once it's autumn. */
  defaultYear(now = new Date()): number {
    const today = this.localDay(now);
    const year = Number(today.slice(0, 4));
    if (today >= `${year}-10-01` && (this.plan(year + 1) || !this.plan(year))) return year + 1;
    return year;
  }

  /** The plan whose weeks hold today, or next year's if that's the only one. */
  private activeYear(today: string): number | null {
    const year = Number(today.slice(0, 4));
    if (this.plan(year + 1) && (weeksOfYear(year + 1).includes(mondayOf(today)) || !this.plan(year))) return year + 1;
    return this.plan(year) ? year : null;
  }

  private checkYear(year: number, now: Date): void {
    const thisYear = Number(this.localDay(now).slice(0, 4));
    if (!Number.isInteger(year) || year < thisYear - 1 || year > thisYear + 2) throw new UserError(`I can plan ${thisYear} or ${thisYear + 1}.`);
  }

  hasArea(id: string): boolean {
    return this.rows('SELECT 1 FROM areas WHERE id = ?', id).length > 0;
  }

  private areas(opts: { archived?: boolean } = {}): YearArea[] {
    return this.rows(`SELECT * FROM areas ${opts.archived ? '' : 'WHERE archived = 0'} ORDER BY sort_order, name`).map(toArea);
  }

  private items(year: number): YearItem[] {
    return this.rows('SELECT * FROM year_items WHERE year = ? ORDER BY sort_order, created_at, id', year).map((r) => {
      const item = toItem(r);
      // Its event may have been deleted from the calendar since.
      return item.eventId && !this.store.getEvent(item.eventId) ? { ...item, eventId: null } : item;
    });
  }

  getItem(id: string): YearItem | null {
    const r = this.rows('SELECT * FROM year_items WHERE id = ?', id)[0];
    return r ? toItem(r) : null;
  }

  /** A goal by id or title, for linking tasks to it. */
  resolveGoal(ref: string, now = new Date()): YearItem {
    const byId = this.getItem(ref);
    if (byId) return byId;
    const year = this.activeYear(this.localDay(now)) ?? this.defaultYear(now);
    const live = this.items(year).filter((i) => i.status === 'this_year' && (i.kind === 'goal' || i.kind === 'big'));
    const needle = ref.trim().toLowerCase();
    const hits = live.filter((i) => i.title.toLowerCase() === needle);
    const found = hits.length ? hits : live.filter((i) => i.title.toLowerCase().includes(needle));
    if (found.length !== 1) throw new NotFound(`No single year goal matches "${ref}". Goals: ${live.map((i) => `${i.title} (${i.id})`).join(', ') || 'none yet'}.`);
    return found[0];
  }

  /** How far the calendar can be trusted to be complete, or null when there isn't one. */
  private calendarUntil(now: Date): number | null {
    const { sourceOfTruth, google } = this.planner.calendarSources();
    if (sourceOfTruth === 'google') return google.lastSyncAt ? now.getTime() + 60 * DAY_MS : null;
    const sync = this.store.getValue<{ to?: string }>('device_last_sync');
    return sourceOfTruth === 'device' && sync?.to ? Date.parse(sync.to) : null;
  }

  /** Everything the questions, the draft and the limits need, read once. Writes nothing. */
  context(year: number, now = new Date(), opts: { lighter?: number; goal?: YearItem } = {}): YearContext {
    const settings = this.store.getSettings();
    const zone = settings.timezone;
    const today = this.localDay(now);
    const plan = this.plan(year) ?? { year, maxPush: 2, leaveEmptyPct: 50, wakingStart: '07:00', wakingEnd: '22:00', showSlots: true, usualWeek: null };
    const weeks = weeksOfYear(year);
    const from = Math.min(DateTime.fromISO(weeks[0], { zone }).toMillis(), now.getTime() - 60 * DAY_MS);
    const to = DateTime.fromISO(addDays(weeks[weeks.length - 1], 7), { zone }).toMillis();
    const events = this.planner.listEvents({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    const tasks = this.store.listTasks({});
    const everydayMin = everydayMinutes(events, new Set(tasks.filter((t) => t.goalId).map((t) => t.id)), now.getTime());
    const usual = plan.usualWeek ? { ...plan.usualWeek, basis: 'yours' as const } : guessUsualWeek({ events, settings, plan, today });
    const ordinary = usualRoom(plan, usual, everydayMin);

    const answers = new Map(
      this.rows('SELECT * FROM year_answers WHERE year = ?', year).map((r): [string, YearAnswer] => [
        r.key, { key: r.key, value: r.value === null ? null : JSON.parse(r.value), skipped: !!r.skipped, source: r.source, answeredAt: r.answered_at },
      ]),
    );
    const projects = this.store.listProjects();
    const saved = this.areas();
    const areas = saved.length ? saved : draftAreas(projects, ordinary.yearMin).areas;
    let items = this.items(year);
    if (opts.goal) items = [...items.filter((i) => i.id !== opts.goal!.id), opts.goal];
    const dates = this.rows('SELECT * FROM year_dates WHERE end_date >= ? AND start_date <= ? ORDER BY start_date, title', weeks[0], addDays(weeks[weeks.length - 1], 6)).map(toDate);

    const off = new Set([
      ...dates.filter(countsAway).flatMap(daysOf),
      ...items
        .filter((i) => i.status === 'this_year' && i.startDate && (i.kind === 'off' || (i.kind === 'date' && (i.endDate ?? i.startDate) > i.startDate)))
        .flatMap((i) => daysOf({ startDate: i.startDate!, endDate: i.endDate ?? i.startDate! })),
    ]);
    const calendarUntil = this.calendarUntil(now);
    const rooms = weekRooms({ weeks, plan, usual, everydayMin, settings, events, off, now: now.getTime(), calendarUntil });

    const base = { year, today, plan, areas, answers, weeks, rooms, projects };
    const draft = draftPace(base, opts.lighter ?? lighterOf({ answers }));
    const paint = new Map(this.rows('SELECT * FROM year_pace WHERE year = ?', year).map((r) => [paceKey(r.area_id, r.week_start), { level: r.level as PaceLevel, origin: r.origin as string }]));
    const levelFor = (area: string, week: string): PaceLevel => {
      const cell = paint.get(paceKey(area, week));
      // Asking "what if it were lighter?" looks past the drafted weeks, never the painted ones.
      if (cell && (cell.origin === 'me' || opts.lighter === undefined)) return cell.level;
      return draft.levels.get(paceKey(area, week)) ?? 0;
    };
    const limits = rooms.map((r): YearWeek => ({ ...r, ...checkWeek({ yearMin: r.yearMin, areas, level: (id) => levelFor(id, r.weekStart), maxPush: plan.maxPush }) }));

    // Each area's goals share the time its pace really gets.
    const fits = new Map<string, GoalFit>();
    const factor = workFactor(tasks);
    const sized = items.filter((i) => i.kind === 'goal' && i.status === 'this_year' && i.neededMin && i.startDate && i.endDate);
    for (const id of new Set(sized.map((i) => i.areaId))) {
      const area = areas.find((a) => a.id === id);
      const byWeek = new Map(limits.map((l) => [l.weekStart, area ? areaMinutes(area, levelFor(area.id, l.weekStart), l) : l.yearMin ? 120 : 0]));
      const goals = sized.filter((i) => i.areaId === id).map((i) => ({ id: i.id, neededMin: i.neededMin!, startDate: i.startDate!, endDate: i.endDate! }));
      for (const f of fitGoals({ goals, weeks, minutes: (w) => byWeek.get(w)!, steadyMin: area?.steadyMin ?? 0, factor: factor.factor })) fits.set(f.id, f);
    }

    return {
      ...base, usual, usualYearMin: ordinary.yearMin, usualOpenMin: ordinary.openMin, everydayMin, factor, areasSaved: saved.length > 0, items, dates, off, level: levelFor,
      painted: (area, week) => paint.get(paceKey(area, week))?.origin === 'me', limits, fits, hasCalendar: calendarUntil !== null,
      openings: (minutes, max) => this.openings(plan, off, minutes, max, now),
    };
  }

  /** Free times over the next week, one a day, after something else ends when there's one. */
  private openings(plan: YearPlan, off: Set<string>, minutes: number, max: number, now: Date): (FreeSlot & { words: string; because: string })[] {
    const settings = this.store.getSettings();
    const zone = settings.timezone;
    const from = now.getTime() + 60 * MIN;
    const to = DateTime.fromJSDate(now, { zone }).startOf('day').plus({ days: 7 }).toMillis();
    const events = this.planner.listEvents({ from: new Date(from - DAY_MS).toISOString(), to: new Date(to).toISOString() });
    const free = subtract(wakingWindows(plan, zone, from, to, off), yearBusy(events, settings));
    const step = 15 * MIN;
    const out: (FreeSlot & { words: string; because: string })[] = [];
    const days = new Set<string>();
    const options = free.flatMap((f) => {
      const start = Math.ceil(f.start / step) * step;
      // Whatever just ended, if this gap opens with it. All-day events don't end at a time.
      const after = events.find((e) => !e.allDay && Date.parse(e.endAt) <= start && start - Date.parse(e.endAt) <= 45 * MIN);
      const ten = DateTime.fromMillis(start, { zone }).set({ hour: 10, minute: 0, second: 0, millisecond: 0 }).toMillis();
      const at = after ? start : Math.max(start, ten);
      return at + minutes * MIN <= f.end ? [{ at, after }] : [];
    });
    for (const o of [...options.filter((x) => x.after), ...options].sort((a, b) => a.at - b.at)) {
      const start = DateTime.fromMillis(o.at, { zone });
      if (days.has(start.toISODate()!)) continue;
      const best = options.filter((x) => DateTime.fromMillis(x.at, { zone }).hasSame(start, 'day')).sort((a, b) => Number(!!b.after) - Number(!!a.after) || a.at - b.at)[0];
      const s = DateTime.fromMillis(best.at, { zone });
      const e = s.plus({ minutes });
      days.add(start.toISODate()!);
      out.push({
        startAt: s.toUTC().toISO()!, endAt: e.toUTC().toISO()!, minutes,
        words: `${s.toFormat('cccc h:mm')}${s.toFormat('a') === e.toFormat('a') ? '' : ` ${s.toFormat('a')}`} to ${e.toFormat('h:mm a')}`,
        because: best.after ? `You’re free after “${cut(best.after.title, 60)}”.` : this.calendarUntil(now) !== null ? 'Your calendar is open then.' : 'You haven’t told me about anything then.',
      });
      if (out.length >= max) break;
    }
    return out;
  }

  /** The whole plan, the next question and the limits: what GET /api/year/:year and get_year return. */
  view(year: number, now = new Date(), opts: { lighter?: number } = {}) {
    this.checkYear(year, now);
    const ctx = this.context(year, now, opts);
    const p = progress(ctx);
    return {
      year,
      started: this.plan(year) !== null,
      today: ctx.today,
      plan: ctx.plan,
      room: {
        usualWeek: { workHours: ctx.usual.workMin / 60, otherHours: ctx.usual.otherMin / 60, from: ctx.usual.basis },
        openHours: round(ctx.usualOpenMin / 60), everydayHours: round(ctx.everydayMin / 60), yearHours: round(ctx.usualYearMin / 60),
        workTakes: ctx.factor,
      },
      areas: ctx.areas,
      areasSaved: ctx.areasSaved,
      items: ctx.items,
      answers: [...ctx.answers.values()],
      dates: ctx.dates.map((d) => ({ ...d, away: countsAway(d) })),
      weeks: ctx.limits,
      /** A level a week for each area, in the order of `weeks`; `painted` lists the weeks set by hand. */
      pace: Object.fromEntries(ctx.areas.map((a) => [a.id, { levels: ctx.weeks.map((w) => ctx.level(a.id, w)), painted: ctx.weeks.filter((w) => ctx.painted(a.id, w)) }])),
      weekNotes: this.weekNotes(ctx.weeks),
      goalFits: [...ctx.fits.values()].map((f) => ({ ...f, choices: f.fits ? [] : this.waysOut(ctx, f.id) })),
      draftLines: draftPace(ctx, opts.lighter ?? lighterOf(ctx)).lines,
      standOut: this.standOut(ctx),
      ask: this.skippedGoal(ctx, now),
      summary: yearInWords(ctx),
      welcomeBack: welcomeBack(ctx, p),
      ...p,
    };
  }

  /** One question by key, for going back to one that was skipped. */
  question(year: number, key: string, now = new Date()): YearQuestion {
    const q = questionFor(this.context(year, now), key);
    if (!q) throw new NotFound(`There's no question "${key}" right now.`);
    return q;
  }

  /** "Would this fit?" for a goal that may not exist yet. Saves nothing. */
  check(year: number, input: { title?: string; hours: number; areaId?: string | null; startDate?: string; endDate?: string }, now = new Date()) {
    this.checkYear(year, now);
    const ctx = this.context(year, now);
    const area = input.areaId ? ctx.areas.find((a) => a.id === input.areaId) : guessArea(input.title ?? '', ctx.areas, ctx.projects);
    if (input.areaId && !area) throw new NotFound(`No area with id ${input.areaId}.`);
    const goal: YearItem = {
      id: 'what-if', year, kind: 'goal', status: 'this_year', title: input.title?.trim() || 'This goal', why: '', areaId: area?.id ?? null, finishLine: '', startDate: null, endDate: null, slot: null,
      neededMin: Math.round(input.hours * 60), firstStep: '', sortOrder: 0, origin: 'planner', eventId: null, updatedAt: now.toISOString(),
    };
    const drafted = draftGoalDates(ctx, goal, goal.neededMin!);
    goal.startDate = input.startDate ?? drafted.startDate;
    goal.endDate = input.endDate ?? (drafted.endDate > goal.startDate ? drafted.endDate : addDays(goal.startDate, 90));
    if (goal.endDate < goal.startDate) throw new UserError('It has to end after it starts.');
    const withGoal = this.context(year, now, { goal });
    const fit = withGoal.fits.get(goal.id)!;
    return {
      fits: fit.fits, needHours: round(fit.needMin / 60), haveHours: round(fit.haveMin / 60), shortHours: round(fit.shortMin / 60), area: area?.name ?? null, startDate: goal.startDate, endDate: goal.endDate,
      ...(fit.fits ? {} : { says: fitQuestion(withGoal, goal).title, choices: this.waysOut(withGoal, goal.id) }),
    };
  }

  private waysOut(ctx: YearContext, id: string): YearQuestion['suggestions'] {
    const goal = ctx.items.find((i) => i.id === id);
    return goal ? (fitQuestion(ctx, goal).suggestions ?? []) : [];
  }

  private weekNotes(weeks: string[]) {
    return this.rows('SELECT * FROM year_weeks WHERE week_start >= ? AND week_start <= ? ORDER BY week_start', weeks[0], weeks[weeks.length - 1]).map((r) => ({
      weekStart: r.week_start as string, focusItemId: r.focus_item_id as string | null, focus: r.focus as string | null, fit: r.fit as 'lighter' | 'planned' | 'heavier' | null,
    }));
  }

  /** At most three plain lines worth seeing. */
  private standOut(ctx: YearContext): string[] {
    const out: string[] = [];
    const ahead = ctx.limits.filter((l) => l.weekStart >= mondayOf(ctx.today));
    const tight = ahead.filter((l) => !l.fits);
    if (tight.length) out.push(`The week of ${spanWords(tight[0].weekStart, tight[0].weekStart)}${tight.length > 1 ? ` and ${tight.length - 1} more` : ''}: ${tight[0].note}`);
    for (const g of ctx.items.filter((i) => ctx.fits.get(i.id)?.fits === false)) {
      const f = ctx.fits.get(g.id)!;
      out.push(`${g.title} needs about ${Math.round(f.needMin / 60)} hours and has ${Math.round(f.haveMin / 60)}.`);
    }
    const start = ctx.today > `${ctx.year}-01-01` ? ctx.today : `${ctx.year}-01-01`;
    const breaks = spansOf(ctx.off).filter((s) => s.endDate >= start && daysBetween(s.startDate, s.endDate) >= 2);
    const edges = [start, ...breaks.map((b) => b.startDate), `${ctx.year}-12-31`];
    const gaps = edges.slice(1).map((e, i) => ({ from: i === 0 ? start : breaks[i - 1].endDate, to: e }));
    const longest = gaps.sort((a, b) => daysBetween(b.from, b.to) - daysBetween(a.from, a.to))[0];
    if (longest && daysBetween(longest.from, longest.to) >= 84) out.push(`There’s no break between ${spanWords(longest.from, longest.from)} and ${spanWords(longest.to, longest.to)}.`);
    return out.slice(0, 3);
  }

  // ---- saving

  private ensurePlan(year: number, at: string): void {
    this.run('INSERT OR IGNORE INTO year_plans (year, created_at, updated_at) VALUES (?, ?, ?)', year, at, at);
  }

  /** Saves the drafted areas if there are none, so goals and pace have something to belong to. */
  private ensureAreas(ctx: YearContext, at: string): void {
    if (this.areas({ archived: true }).length) return;
    const draft = draftAreas(ctx.projects, ctx.usualYearMin);
    draft.areas.forEach((a) => this.insertArea(a, at));
    for (const [project, area] of draft.projectAreas) this.run('UPDATE projects SET area_id = ? WHERE id = ? AND area_id IS NULL', area, project);
  }

  private insertArea(a: YearArea, at: string): void {
    this.run(
      `INSERT INTO areas (id, name, color, emoji, sort_order, archived, steady_min, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort_order = excluded.sort_order, archived = excluded.archived, updated_at = excluded.updated_at`,
      a.id, a.name, a.color, a.emoji, a.sortOrder, a.archived ? 1 : 0, a.steadyMin, at,
    );
  }

  /** Adds an item, or changes the one with this id. Only the fields given change. */
  private saveItem(year: number, id: string, patch: Partial<Omit<YearItem, 'id' | 'year' | 'updatedAt'>>, at: string): YearItem {
    const cur = this.getItem(id);
    if (cur && cur.year !== year) throw new UserError(`That belongs to your ${cur.year} plan.`);
    if (!cur && !patch.title) throw new NotFound(`Nothing in your ${year} plan has id ${id}.`);
    const next = {
      kind: 'goal', status: 'this_year', title: '', why: '', areaId: null, finishLine: '', startDate: null, endDate: null, slot: null, neededMin: null, firstStep: '', origin: 'me', eventId: null,
      sortOrder: this.rows('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM year_items WHERE year = ?', year)[0].n as number,
      ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
    } as YearItem;
    if (next.startDate && next.endDate && next.endDate < next.startDate) throw new UserError('It has to end after it starts.');
    if (next.endDate && !next.startDate) next.startDate = next.endDate;
    if (next.areaId && !this.hasArea(next.areaId)) throw new NotFound(`No area with id ${next.areaId}.`);
    this.run(
      `INSERT INTO year_items (id, year, kind, status, title, why, area_id, finish_line, start_date, end_date, slot, needed_min, first_step, sort_order, origin, event_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, status = excluded.status, title = excluded.title, why = excluded.why, area_id = excluded.area_id, finish_line = excluded.finish_line,
         start_date = excluded.start_date, end_date = excluded.end_date, slot = excluded.slot, needed_min = excluded.needed_min, first_step = excluded.first_step, sort_order = excluded.sort_order,
         event_id = excluded.event_id, updated_at = excluded.updated_at`,
      id, year, next.kind, next.status, next.title, next.why, next.areaId, next.finishLine, next.startDate, next.endDate, next.slot, next.neededMin, next.firstStep, next.sortOrder, next.origin,
      next.eventId, at, at,
    );
    return this.getItem(id)!;
  }

  /**
   * Applies a list of small changes, each on its own: one that can't be saved is explained and the
   * rest still are. `sentAt` is the sender's clock when it sent them, so a wrong clock on a device
   * that was offline doesn't decide which answer is newest.
   */
  async applyChanges(year: number, changes: unknown[], opts: { source: 'app' | 'claude'; sentAt?: string }, now = new Date()): Promise<ChangeResult[]> {
    this.checkYear(year, now);
    const skew = opts.sentAt && !Number.isNaN(Date.parse(opts.sentAt)) ? now.getTime() - Date.parse(opts.sentAt) : 0;
    const results: ChangeResult[] = [];
    for (const [index, raw] of changes.entries()) {
      try {
        const change = YearChange.parse(raw);
        const said = 'at' in change && change.at ? Date.parse(change.at) + skew : now.getTime();
        const at = new Date(Math.min(said, now.getTime())).toISOString();
        const done = await this.applyOne(year, change, at, opts.source, now);
        results.push({ index, ok: true, ...done });
      } catch (err) {
        if (err instanceof ZodError) {
          const issue = err.issues[0];
          results.push({ index, ok: false, error: `${issue?.path.join('.') || 'change'}: ${issue?.message ?? 'not understood'}`, code: 'not_understood' });
        } else if (err instanceof UserError) {
          results.push({ index, ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
        } else {
          console.error('Saving a year change failed:', err);
          results.push({ index, ok: false, error: 'That one didn’t save. Try it again.', retry: true });
        }
      }
    }
    return results;
  }

  private async applyOne(year: number, change: YearChange, at: string, source: 'app' | 'claude', now: Date): Promise<Omit<ChangeResult, 'index' | 'ok'>> {
    switch (change.kind) {
      case 'answer':
        return this.applyAnswer(year, change, at, source, now);
      case 'calendar':
        this.ensurePlan(year, at);
        for (const id of change.itemIds) await this.setOnCalendar(year, id, change.onCalendar, at);
        return {};
      default:
        return this.store.transaction(() => {
          this.ensurePlan(year, at);
          return this.applyEdit(year, change, at, source, now);
        });
    }
  }

  private applyEdit(year: number, change: Exclude<YearChange, { kind: 'answer' | 'calendar' }>, at: string, source: 'app' | 'claude', now: Date): Omit<ChangeResult, 'index' | 'ok'> {
    const origin = source === 'claude' ? 'claude' : 'me';
    switch (change.kind) {
      case 'item': {
        const { kind: _k, id, type, neededHours, at: _at, ...patch } = change;
        const cur = id ? this.getItem(id) : null;
        if (cur && cur.updatedAt > at) return { id: cur.id, keptNewer: true };
        if (!cur && (!type || !patch.title)) throw new UserError('A new one needs a type and a title.');
        this.ensureAreas(this.context(year, now), at);
        const itemId = cur?.id ?? id ?? `${type}-${year}-${hash(`${type}:${patch.title!.toLowerCase()}:${patch.startDate ?? patch.slot ?? ''}`)}`;
        const saved = this.saveItem(year, itemId, { ...patch, ...(type ? { kind: type } : {}), ...(neededHours !== undefined ? { neededMin: neededHours === null ? null : Math.round(neededHours * 60) } : {}), ...(cur ? {} : { origin }) }, at);
        this.dateGoal(year, saved, at, now);
        const moved = saved.eventId && cur && (cur.startDate !== saved.startDate || cur.endDate !== saved.endDate || cur.title !== saved.title || saved.status === 'let_go');
        return { id: saved.id, ...this.fitWarning(year, saved.id, now), ...(moved ? { warning: `“${cur.title}” is still on your calendar as it was. It only changes there if you say so.` } : {}) };
      }
      case 'pace': {
        this.ensureAreas(this.context(year, now), at);
        if (!this.hasArea(change.areaId)) throw new NotFound(`No area with id ${change.areaId}.`);
        const weeks = weeksOfYear(year).filter((w) => w >= mondayOf(change.from) && w <= (change.to ?? change.from));
        if (!weeks.length) throw new UserError(`Those weeks aren't in ${year}.`);
        for (const w of weeks) this.paint(year, change.areaId, w, change.level as PaceLevel, change.drafted ? 'draft' : 'me');
        const tight = this.context(year, now).limits.find((l) => weeks.includes(l.weekStart) && !l.fits);
        return { id: change.areaId, ...(tight ? { warning: `Week of ${spanWords(tight.weekStart, tight.weekStart)}: ${tight.note}` } : {}) };
      }
      case 'area': {
        this.ensureAreas(this.context(year, now), at);
        const id = change.id ?? (change.name ? areaId(change.name) : '');
        const cur = this.areas({ archived: true }).find((a) => a.id === id);
        if (!cur && !change.name) throw new NotFound(`No area with id ${id || '(missing)'}.`);
        const all = this.areas();
        const next: YearArea = {
          id, name: change.name ?? cur!.name, color: change.color ?? cur?.color ?? PROJECT_COLORS[all.length % PROJECT_COLORS.length], emoji: change.emoji ?? cur?.emoji ?? '',
          sortOrder: change.sortOrder ?? cur?.sortOrder ?? all.length, archived: change.archived ?? (change.id ? (cur?.archived ?? false) : false),
          steadyMin: change.steadyHours !== undefined ? Math.round(change.steadyHours * 60) : (cur?.steadyMin ?? steadyFor(this.context(year, now).usualYearMin, all.length + 1)),
        };
        this.insertArea(next, at);
        this.run('UPDATE areas SET color = ?, emoji = ?, steady_min = ? WHERE id = ?', next.color, next.emoji, next.steadyMin, id);
        if (change.projectIds) {
          this.run('UPDATE projects SET area_id = NULL WHERE area_id = ?', id);
          for (const p of change.projectIds) if (!this.run('UPDATE projects SET area_id = ? WHERE id = ?', id, p)) throw new NotFound(`No project with id ${p}`);
        }
        return { id };
      }
      case 'plan': {
        const cur = this.plan(year)!;
        const next = { ...cur, ...Object.fromEntries(Object.entries(change).filter(([k, v]) => k !== 'kind' && v !== undefined)) } as YearPlan;
        if (next.wakingEnd <= next.wakingStart) throw new UserError('Your day has to end after it starts.');
        this.run(
          'UPDATE year_plans SET max_push = ?, leave_empty_pct = ?, waking_start = ?, waking_end = ?, show_slots = ?, updated_at = ? WHERE year = ?',
          next.maxPush, next.leaveEmptyPct, next.wakingStart, next.wakingEnd, next.showSlots ? 1 : 0, at, year,
        );
        return {};
      }
      case 'week': {
        const week = mondayOf(change.weekStart);
        if (change.focusItemId && !this.getItem(change.focusItemId)) throw new NotFound(`Nothing in your plan has id ${change.focusItemId}.`);
        const cur = this.rows('SELECT * FROM year_weeks WHERE week_start = ?', week)[0];
        const focusGiven = change.focusItemId !== undefined || change.focus !== undefined;
        this.run(
          `INSERT INTO year_weeks (week_start, focus_item_id, focus, fit, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(week_start) DO UPDATE SET focus_item_id = excluded.focus_item_id, focus = excluded.focus, fit = excluded.fit, updated_at = excluded.updated_at`,
          week,
          focusGiven ? (change.focusItemId ?? null) : (cur?.focus_item_id ?? null),
          focusGiven ? (change.focus ?? (change.focusItemId ? this.getItem(change.focusItemId)!.title : null)) : (cur?.focus ?? null),
          change.fit !== undefined ? change.fit : (cur?.fit ?? null),
          at,
        );
        return { id: week };
      }
      case 'date':
        if (!this.run('UPDATE year_dates SET counts = ? WHERE id = ?', change.counts, change.id)) throw new NotFound('That date isn’t on your calendar any more.');
        return { id: change.id };
      case 'asked': {
        const goal = this.getItem(change.itemId);
        if (goal?.year !== year) throw new NotFound(`Nothing in your plan has id ${change.itemId}.`);
        this.run('UPDATE year_items SET asked_step = ? WHERE id = ?', this.nextStep(goal, this.store.listTasks({}), now)?.title ?? goal.title, goal.id);
        return { id: goal.id };
      }
    }
  }

  private paint(year: number, area: string, week: string, level: PaceLevel, origin: 'me' | 'draft'): void {
    this.run(
      `INSERT INTO year_pace (year, area_id, week_start, level, origin) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(year, area_id, week_start) DO UPDATE SET level = excluded.level, origin = excluded.origin`,
      year, area, week, level, origin,
    );
  }

  /**
   * A goal with a size but no dates gets drafted ones, with as many weeks as it really needs. If
   * it only fits past the end of the year the short dates stand, and "does it fit?" says so. Dates
   * you gave are never moved.
   */
  private dateGoal(year: number, item: YearItem, at: string, now: Date): YearItem {
    if (item.kind !== 'goal' || item.status !== 'this_year' || !item.neededMin || (item.startDate && item.endDate)) return item;
    const drafted = draftGoalDates(this.context(year, now), item, item.neededMin);
    const startDate = item.startDate ?? drafted.startDate;
    const saved = this.saveItem(year, item.id, { startDate, endDate: item.endDate ?? (drafted.endDate > startDate ? drafted.endDate : addDays(startDate, 28)) }, at);
    if (item.endDate) return saved;
    const longer = this.context(year, now).fits.get(item.id)?.laterDate;
    return longer && longer <= `${year}-12-31` ? this.saveItem(year, item.id, { endDate: longer }, at) : saved;
  }

  /** A goal that doesn't fit is saved as you said it, and says so. */
  private fitWarning(year: number, id: string, now: Date): Pick<ChangeResult, 'warning' | 'choices'> {
    const ctx = this.context(year, now);
    const goal = ctx.items.find((i) => i.id === id);
    const fit = ctx.fits.get(id);
    if (!goal || !fit || fit.fits) return {};
    const q = fitQuestion(ctx, goal);
    return { warning: `${q.title} That’s ${hoursWords(fit.shortMin)} short.`, choices: q.suggestions ?? [] };
  }

  // ---- answers

  private async applyAnswer(year: number, change: Extract<YearChange, { kind: 'answer' }>, at: string, source: 'app' | 'claude', now: Date): Promise<Omit<ChangeResult, 'index' | 'ok'>> {
    const [step, ref] = [change.key.split(':')[0], change.key.slice(change.key.indexOf(':') + 1)];
    if (!YEAR_STEPS.some((s) => s.id === step)) throw new UserError(`There's no question "${change.key}".`, { code: 'unknown_question' });
    const existing = this.rows('SELECT * FROM year_answers WHERE year = ? AND key = ?', year, change.key)[0];
    if (existing && existing.answered_at > at) return { keptNewer: true };
    // Passing over a question never loses words already given.
    if (change.skipped && existing && !existing.skipped) return { keptNewer: true };
    if (!change.skipped && (change.value === undefined || change.value === null)) throw new UserError('An answer needs a value, or skipped: true.');
    if (JSON.stringify(change.value ?? null).length > 20_000) throw new UserError('That’s more than one answer can hold. Send it in parts.');

    // Calendar changes can't sit in a transaction (Google may be asked), and are safe to repeat.
    if (!change.skipped && step === 'book') {
      const v = z.union([z.object({ notThisWeek: z.literal(true) }), z.object({ itemId: Id, startAt: z.string(), endAt: z.string(), onCalendar: z.boolean().optional() })]).parse(change.value);
      if ('itemId' in v) {
        if (v.onCalendar !== true) throw needCalendarYes();
        this.ensurePlan(year, at);
        await this.bookStep(v.itemId, v.startAt, v.endAt, now);
      }
    }
    if (!change.skipped && step === 'timeOff') {
      const v = z.object({ itemIds: z.array(Id).max(20), onCalendar: z.boolean().optional() }).parse(change.value);
      if (v.itemIds.length && v.onCalendar !== true) throw needCalendarYes();
      this.ensurePlan(year, at);
      for (const id of v.itemIds) await this.setOnCalendar(year, id, true, at);
    }

    return this.store.transaction(() => {
      this.ensurePlan(year, at);
      const ctx = this.context(year, now);
      const done = change.skipped ? (step === 'areas' ? (this.ensureAreas(ctx, at), {}) : {}) : this.answerEffect(ctx, step, ref, change.value, at, source, now);
      const value = change.skipped ? null : step === 'fit' ? { ...(typeof change.value === 'object' ? change.value : { said: change.value }), about: fitStamp(this.getItem(ref)!) } : change.value;
      this.run(
        `INSERT INTO year_answers (year, key, value, skipped, source, answered_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(year, key) DO UPDATE SET value = excluded.value, skipped = excluded.skipped, source = excluded.source, answered_at = excluded.answered_at`,
        year, change.key, value === null ? null : JSON.stringify(value), change.skipped ? 1 : 0, source, at,
      );
      return done;
    });
  }

  /** What an answer changes in the plan. Runs in the same transaction that saves the answer. */
  private answerEffect(ctx: YearContext, step: string, ref: string, value: unknown, at: string, source: 'app' | 'claude', now: Date): Omit<ChangeResult, 'index' | 'ok'> {
    const { year } = ctx;
    const origin = source === 'claude' ? 'claude' : 'me';
    const words = (max: number) => {
      const t = typeof value === 'string' ? value.trim() : '';
      if (!t) throw new UserError('That answer is a few words of text.');
      return cut(t, max);
    };
    const item = () => {
      const i = this.getItem(ref);
      if (!i || i.year !== year) throw new NotFound(`Nothing in your ${year} plan has id ${ref}.`);
      return i;
    };
    const named = z.union([z.object({ open: z.literal(true) }), z.string().trim().min(1).max(200).transform((title) => ({ title })), z.object({ title: Text(200).min(1), why: Text(500).optional(), itemId: Id.optional(), startDate: LocalDay.optional(), endDate: LocalDay.optional() })]);
    switch (step) {
      case 'energy':
      case 'drain':
      case 'more':
        words(5000);
        return {};
      case 'usualWeek': {
        const v = UsualWeekSchema.parse(value);
        this.run('UPDATE year_plans SET usual_week = ?, updated_at = ? WHERE year = ?', JSON.stringify({ workMin: Math.round(v.workHours * 60), otherMin: Math.round(v.otherHours * 60) }), at, year);
        return {};
      }
      case 'areas': {
        const names = z.array(Text(40).min(1)).min(1).max(8).parse(value);
        this.ensureAreas(ctx, at);
        const before = this.areas({ archived: true });
        const keep = new Set<string>();
        names.forEach((name, i) => {
          const cur = before.find((a) => a.name.toLowerCase() === name.toLowerCase()) ?? before.find((a) => a.id === areaId(name));
          const id = cur?.id ?? areaId(name);
          if (keep.has(id)) return;
          keep.add(id);
          this.insertArea({ id, name, color: cur?.color ?? PROJECT_COLORS[i % PROJECT_COLORS.length], emoji: cur?.emoji ?? '', sortOrder: i, archived: false, steadyMin: cur?.steadyMin ?? steadyFor(ctx.usualYearMin, names.length) }, at);
        });
        for (const a of before) if (!keep.has(a.id)) this.run('UPDATE areas SET archived = 1, updated_at = ? WHERE id = ?', at, a.id);
        return {};
      }
      case 'big':
      case 'big2': {
        const v = named.parse(value);
        if ('open' in v) return {};
        const chosenId = 'itemId' in v && v.itemId ? v.itemId : `big-${year}`;
        // Only one big thing: whatever held the spot goes to Later.
        this.run("UPDATE year_items SET kind = 'goal', status = 'later', updated_at = ? WHERE year = ? AND kind = 'big' AND id <> ?", at, year, chosenId);
        this.saveItem(year, chosenId, { kind: 'big', status: 'this_year', title: v.title, why: 'why' in v ? v.why : undefined, ...(this.getItem(chosenId) ? {} : { origin }) }, at);
        return { id: chosenId };
      }
      case 'rough':
      case 'pace': {
        const v = z.object({ lighter: z.number().int().min(0).max(2) }).parse(value);
        if (step === 'rough') return {};
        // Kept as it looks now, so a busy fortnight later on can't quietly redraw it.
        this.ensureAreas(ctx, at);
        this.run("DELETE FROM year_pace WHERE year = ? AND origin = 'draft'", year);
        const fresh = this.context(year, now, { lighter: v.lighter });
        for (const a of fresh.areas) for (const w of fresh.weeks) if (!fresh.painted(a.id, w)) this.paint(year, a.id, w, fresh.level(a.id, w), 'draft');
        return {};
      }
      case 'dump': {
        this.ensureAreas(ctx, at);
        const areas = this.areas();
        const lines = splitIdeas(value);
        if (!lines.length) throw new UserError('Send the ideas as a list, one each.');
        for (const line of lines) {
          const id = `idea-${year}-${hash(line.toLowerCase())}`;
          if (!this.getItem(id)) this.saveItem(year, id, { kind: 'goal', status: 'idea', title: line, areaId: guessArea(line, areas, ctx.projects)?.id ?? null, origin: 'me' }, at);
        }
        return {};
      }
      case 'sort': {
        const v = z.object({ status: z.enum(['this_year', 'maybe', 'not_this_year']), areaId: Id.nullable().optional() }).parse(typeof value === 'string' ? { status: value } : value);
        return { id: this.saveItem(year, item().id, v, at).id };
      }
      case 'goals': {
        const ids = z.array(Id).parse(value);
        if (new Set(ids).size > 3) throw new UserError('Three goals at most to start with. Which one can wait?', { code: 'too_many_goals' });
        for (const id of ids) if (this.getItem(id)?.year !== year) throw new NotFound(`Nothing in your ${year} plan has id ${id}.`);
        for (const g of chosen(ctx)) if (!ids.includes(g.id)) this.saveItem(year, g.id, { status: 'later' }, at);
        ids.forEach((id, i) => this.saveItem(year, id, { kind: 'goal', status: 'this_year', sortOrder: i }, at));
        return {};
      }
      case 'finish':
        return { id: this.saveItem(year, item().id, { finishLine: words(300) }, at).id };
      case 'size': {
        const hours = z.coerce.number().min(0.5).max(2000).parse(value);
        const sized = this.saveItem(year, item().id, { neededMin: Math.round(hours * 60) }, at);
        const dated = this.dateGoal(year, sized, at, now);
        const drafted = !sized.endDate && dated.startDate && dated.endDate;
        return { id: ref, ...(drafted ? { note: `I’ve given it ${spanWords(dated.startDate!, dated.endDate!)}. Say if another time suits it better.` } : {}), ...this.fitWarning(year, ref, now) };
      }
      case 'habit': {
        const v = named.parse(value);
        if ('open' in v) return {};
        const q = z.coerce.number().int().min(1).max(4).parse(ref.replace(/^q/, '') === 'habit' ? quarterNow(ctx) : ref.replace(/^q/, ''));
        const from = DateTime.fromObject({ year, month: q * 3 - 2, day: 1 }, { zone: 'utc' });
        const saved = this.saveItem(
          year, `habit-${year}-q${q}`,
          { kind: 'habit', status: 'this_year', slot: `q${q}`, title: v.title, why: 'why' in v ? v.why : undefined, startDate: from.toISODate()!, endDate: from.endOf('quarter').toISODate()!, origin }, at,
        );
        return { id: saved.id };
      }
      case 'adventure': {
        const v = named.parse(value);
        if ('open' in v) return {};
        const slot = z.coerce.number().int().min(1).max(6).parse(ref === 'adventure' ? slotNow(ctx) : ref);
        const dates = 'startDate' in v && v.startDate ? { startDate: v.startDate, endDate: v.endDate ?? v.startDate } : {};
        return { id: this.saveItem(year, `adventure-${year}-${slot}`, { kind: 'adventure', status: 'this_year', slot: String(slot), title: v.title, why: 'why' in v ? v.why : undefined, ...dates, origin }, at).id };
      }
      case 'rest': {
        const list = z.array(z.object({ title: Text(100).min(1).optional(), startDate: LocalDay, endDate: LocalDay })).max(12).parse(value);
        for (const r of list) if (daysBetween(r.startDate, r.endDate) > 60) throw new UserError('Time off can be up to 60 days at a time.');
        const ids = list.map((r) => `off-${year}-${r.startDate}`);
        // A new answer replaces the last one, except for what's already on the calendar.
        for (const i of resting(ctx)) if (!i.eventId && i.id.startsWith(`off-${year}-`) && !ids.includes(i.id)) this.saveItem(year, i.id, { status: 'let_go' }, at);
        list.forEach((r, i) => this.saveItem(year, ids[i], { kind: 'off', status: 'this_year', title: r.title ?? 'Time off', startDate: r.startDate, endDate: r.endDate, origin }, at));
        return {};
      }
      case 'fit': {
        const goal = item();
        if (typeof value === 'string') return { id: goal.id, ...this.fitWarning(year, goal.id, now) };
        const v = z
          .discriminatedUnion('choice', [
            z.object({ choice: z.literal('smaller'), hours: z.number().min(0.5).max(2000) }), z.object({ choice: z.literal('later'), endDate: LocalDay }),
            z.object({ choice: z.literal('push'), weeks: z.number().int().min(1).max(53) }), z.object({ choice: z.literal('let_go') }),
          ])
          .parse(value);
        if (v.choice === 'smaller') this.saveItem(year, goal.id, { neededMin: Math.round(v.hours * 60) }, at);
        if (v.choice === 'later') this.saveItem(year, goal.id, { endDate: v.endDate }, at);
        if (v.choice === 'let_go') this.saveItem(year, goal.id, { status: 'let_go' }, at);
        if (v.choice === 'push' && goal.areaId) {
          // The first weeks of the goal with room for it, and never past the areas allowed on Push.
          let left = v.weeks;
          for (const w of ctx.weeks.filter((x) => goal.startDate && goal.endDate && x >= mondayOf(goal.startDate) && x <= goal.endDate && x >= mondayOf(ctx.today))) {
            if (!left) break;
            const level = (id: string) => (id === goal.areaId ? 3 : ctx.level(id, w));
            const room = ctx.rooms.find((r) => r.weekStart === w)!;
            if (ctx.level(goal.areaId, w) !== 2 || !checkWeek({ yearMin: room.yearMin, areas: ctx.areas, level, maxPush: ctx.plan.maxPush }).fits) continue;
            this.paint(year, goal.areaId, w, 3, 'me');
            left--;
          }
        }
        return { id: goal.id, ...this.fitWarning(year, goal.id, now) };
      }
      case 'firstStep':
        return { id: this.saveItem(year, item().id, { firstStep: words(200) }, at).id };
      default:
        return {}; // start, dates, quarter, book, timeOff, done: the answer is all there is to save
    }
  }

  // ---- the calendar, only after a yes

  /** Puts time off on the calendar, keeps it in step, or takes it off. Doing it twice changes nothing. */
  private async setOnCalendar(year: number, id: string, on: boolean, at: string): Promise<void> {
    const item = this.getItem(id);
    if (!item || item.year !== year) throw new NotFound(`Nothing in your ${year} plan has id ${id}.`);
    const event = item.eventId ? this.store.getEvent(item.eventId) : null;
    if (!on) {
      if (event) await this.planner.deleteEvent(event.id);
      this.run('UPDATE year_items SET event_id = NULL, updated_at = ? WHERE id = ?', at, id);
      return;
    }
    if (!item.startDate || (item.kind !== 'off' && item.kind !== 'adventure' && item.kind !== 'big')) throw new UserError(`“${item.title}” has no days to put on the calendar.`);
    this.planner.requireTimezone();
    const zone = this.store.getSettings().timezone;
    const times = {
      title: item.title, startAt: DateTime.fromISO(item.startDate, { zone }).toUTC().toISO()!,
      endAt: DateTime.fromISO(addDays(item.endDate ?? item.startDate, 1), { zone }).toUTC().toISO()!,
    };
    if (event) {
      if (event.title !== times.title || event.startAt !== iso(times.startAt) || event.endAt !== iso(times.endAt)) await this.planner.updateEvent(event.id, times);
      return;
    }
    const made = await this.planner.createEvent({ ...times, allDay: true });
    this.run('UPDATE year_items SET event_id = ?, updated_at = ? WHERE id = ?', made.id, at, id);
  }

  /** The task for a goal's next small step: the oldest open one linked to it, else its first step. */
  private nextStep(goal: YearItem, tasks: Task[], now: Date): { title: string; task: Task | null; minutes: number } | null {
    const mine = tasks.filter((t) => t.goalId === goal.id);
    const open = mine.find((t) => t.status === 'todo' && !(t.showFrom && Date.parse(t.showFrom) > now.getTime()));
    if (open) return { title: open.title, task: open, minutes: Math.min(60, Math.max(15, open.estimateMin)) };
    return goal.firstStep && !mine.some((t) => t.title === goal.firstStep) ? { title: goal.firstStep, task: null, minutes: 30 } : null;
  }

  /** Books a goal's next step. The slot is checked again now, and the same booking twice is one booking. */
  async bookStep(itemId: string, startAt: string, endAt: string, now = new Date()): Promise<{ task: Task; block: CalEvent }> {
    this.planner.requireTimezone();
    const goal = this.getItem(itemId);
    if (!goal) throw new NotFound(`Nothing in your plan has id ${itemId}.`);
    const [start, end] = [iso(startAt), iso(endAt)];
    const minutes = (Date.parse(end) - Date.parse(start)) / MIN;
    if (minutes < 10 || minutes > 240) throw new UserError('Book between ten minutes and four hours.');
    const tasks = this.store.listTasks({});
    const mine = new Set(tasks.filter((t) => t.goalId === goal.id).map((t) => t.id));
    const around = this.planner.listEvents({ from: start, to: end });
    const already = around.find((e) => e.taskId && mine.has(e.taskId) && e.startAt === start);
    if (already) return { task: this.store.getTask(already.taskId!)!, block: already };
    if (Date.parse(start) < now.getTime() - 5 * MIN) throw new UserError('That time has already gone by. Pick another?', { code: 'slot_gone' });
    const busy = union(busyFrom(around, this.store.getSettings())).some((b) => b.start < Date.parse(end) && b.end > Date.parse(start));
    if (busy) throw new Conflict('Something else is there now. Pick another time?', { code: 'slot_taken', details: { openings: this.context(goal.year, now).openings(minutes, 3) } });
    const next = this.nextStep(goal, tasks, now);
    const inArea = this.store.listProjects().filter((p) => goal.areaId && p.areaId === goal.areaId);
    const task =
      next?.task ?? this.planner.createTask({ title: next?.title ?? goal.firstStep ?? goal.title, estimateMin: Math.max(5, Math.round(minutes)), goalId: goal.id, projectId: inArea.length === 1 ? inArea[0].id : null });
    const block = await this.planner.createEvent({ title: task.title, startAt: start, endAt: end, taskId: task.id });
    this.run('UPDATE year_items SET event_id = ? WHERE id = ?', block.id, goal.id);
    return { task: this.store.getTask(task.id)!, block };
  }

  // ---- an ordinary day

  /** What a day carries from the year: one line, one card, the week's focus. Small, and writes nothing. */
  today(now = new Date()): YearToday | null {
    const day = this.localDay(now);
    const year = this.activeYear(day);
    if (year === null) return null;
    const zone = this.store.getSettings().timezone;
    const start = DateTime.fromISO(day, { zone });
    const events = this.planner.listEvents({ from: start.toUTC().toISO()!, to: start.plus({ days: 1 }).toUTC().toISO()! });
    const items = this.items(year);
    const goals = items.filter((i) => (i.kind === 'goal' || i.kind === 'big') && i.status === 'this_year');
    const tasks = this.store.listTasks({});
    const goalOf = new Map(tasks.filter((t) => t.goalId).map((t) => [t.id, t.goalId!]));
    const blocks = events.filter((e) => e.taskId && goalOf.has(e.taskId) && e.outcome !== 'missed');
    const resting = items.some((i) => i.kind === 'off' && i.status === 'this_year' && i.startDate && i.startDate <= day && (i.endDate ?? i.startDate) >= day);
    const week = this.weekNotes([mondayOf(day)])[0];

    const lines = blocks.slice(0, 2).map((b) => {
      const title = items.find((i) => i.id === goalOf.get(b.taskId!))?.title ?? b.title;
      const min = Math.round((Date.parse(b.endAt) - Date.parse(b.startAt)) / MIN);
      const at = DateTime.fromISO(b.startAt, { zone });
      return `${cut(title, 60)} · ${min % 60 ? (min > 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`) : `${min / 60} h`} at ${at.toFormat(at.minute ? 'h:mm a' : 'h a')}`;
    });
    return {
      year,
      today: resting ? 'Today is for resting.' : lines.length ? `Today is for: ${lines.join(', then ')}.` : 'Nothing from your year today. That’s fine.',
      focus: week?.focus ? cut(week.focus, 80) : null,
      goals: goals.slice(0, 5).map((g) => ({ id: g.id, title: cut(g.title, 80), areaId: g.areaId })),
      card: resting || blocks.length ? null : this.card(year, goals, tasks, day, now, week?.focusItemId ?? null),
    };
  }

  /** One small step for today, or none: none once it's been answered, on days away, and on full days. */
  private card(year: number, goals: YearItem[], tasks: Task[], day: string, now: Date, focusId: string | null): YearCard | null {
    if (!this.store.getSettings().timezoneConfirmed) return null;
    if (this.rows('SELECT 1 FROM year_cards WHERE day = ?', day).length) return null;
    const order = [...goals].sort((a, b) => Number(b.id === focusId) - Number(a.id === focusId) || (a.endDate ?? '9999').localeCompare(b.endDate ?? '9999'));
    const steps = order.flatMap((goal) => {
      const step = this.nextStep(goal, tasks, now);
      return step && this.skips(goal.id, step.title) < SKIPS_BEFORE_ASKING ? [{ goal, step }] : [];
    });
    if (!steps.length) return null;

    const ctx = this.context(year, now);
    if (ctx.off.has(day)) return null;
    const zone = this.store.getSettings().timezone;
    const start = DateTime.fromISO(day, { zone });
    const events = this.planner.listEvents({ from: start.toUTC().toISO()!, to: start.plus({ days: 1 }).toUTC().toISO()! });
    const open = subtract(wakingWindows(ctx.plan, zone, start.toMillis(), start.plus({ days: 1 }).toMillis()), yearBusy(events, this.store.getSettings()));
    if (open.reduce((s, i) => s + (i.end - i.start), 0) / MIN < FULL_DAY_MIN) return null;
    for (const { goal, step } of steps) {
      if (goal.areaId && ctx.areas.some((a) => a.id === goal.areaId) && ctx.level(goal.areaId, mondayOf(day)) === 0) continue;
      const slot = ctx.openings(step.minutes, 1).find((s) => DateTime.fromISO(s.startAt, { zone }).toISODate() === day);
      if (!slot) return null;
      return {
        id: `${day}:${goal.id}`, itemId: goal.id, title: cut(step.title, 120), because: cut([goal.why || `It’s for “${goal.title}”.`, slot.because].join(' '), 240), minutes: step.minutes, startAt: slot.startAt,
        endAt: slot.endAt,
      };
    }
    return null;
  }

  private skips(itemId: string, title: string): number {
    return this.rows("SELECT COUNT(*) AS n FROM year_cards WHERE item_id = ? AND title = ? AND response = 'skipped'", itemId, title)[0].n as number;
  }

  /** Answers a day's card. Any answer ends the card for the day; the same answer twice is one answer. */
  async answerCard(id: string, input: { response: 'book' | 'move' | 'skip'; startAt?: string; endAt?: string }, now = new Date()): Promise<{ response: string; eventId: string | null }> {
    const [, day, itemId] = /^(\d{4}-\d{2}-\d{2}):(.+)$/.exec(id) ?? [];
    const goal = itemId ? this.getItem(itemId) : null;
    if (!goal) throw new NotFound('That card isn’t there any more.');
    const before = this.rows('SELECT * FROM year_cards WHERE id = ?', id)[0];
    if (before && (before.response !== 'skipped' || input.response === 'skip')) return { response: before.response, eventId: before.event_id };
    const step = this.nextStep(goal, this.store.listTasks({}), now);
    const title = cut(step?.title ?? goal.firstStep ?? goal.title, 120);
    const booking = input.response !== 'skip';
    if (booking && (!input.startAt || !input.endAt)) throw new UserError('Booking needs a start and an end.');
    const made = booking ? await this.bookStep(goal.id, input.startAt!, input.endAt!, now) : null;
    const response = { book: 'booked', move: 'moved', skip: 'skipped' }[input.response];
    this.run(
      `INSERT INTO year_cards (id, day, item_id, title, response, start_at, end_at, event_id, responded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET response = excluded.response, start_at = excluded.start_at, end_at = excluded.end_at, event_id = excluded.event_id, responded_at = excluded.responded_at`,
      id, day, goal.id, title, response, made?.block.startAt ?? null, made?.block.endAt ?? null, made?.block.id ?? null, now.toISOString(),
    );
    return { response, eventId: made?.block.id ?? null };
  }

  /** The one goal whose step has been skipped a few times, if it hasn't been asked about yet. */
  private skippedGoal(ctx: YearContext, now: Date): { itemId: string; text: string; choices: string[] } | null {
    const tasks = this.store.listTasks({});
    for (const g of ctx.items.filter((i) => (i.kind === 'goal' || i.kind === 'big') && i.status === 'this_year')) {
      const title = this.nextStep(g, tasks, now)?.title;
      if (!title || this.skips(g.id, cut(title, 120)) < SKIPS_BEFORE_ASKING) continue;
      const asked = this.rows('SELECT asked_step FROM year_items WHERE id = ?', g.id)[0].asked_step as string | null;
      if (asked === title) continue; // a new step gets its own chance
      return { itemId: g.id, text: `${g.title} keeps getting skipped. Make it smaller, move it, or let it go?`, choices: ['Make it smaller', 'Move it', 'Let it go'] };
    }
    return null;
  }

  /** One short line for the agenda and the weekly review; null without a plan. */
  line(now = new Date()): { today: string; focus: string | null; thisWeek: string; ask: string | null } | null {
    const today = this.today(now);
    if (!today) return null;
    const ctx = this.context(today.year, now);
    const week = mondayOf(ctx.today);
    const names = ['off', 'slow', 'steady', 'on push'];
    return {
      today: today.today, focus: today.focus,
      thisWeek: ctx.weeks.includes(week) ? ctx.areas.map((a) => `${a.name} ${names[ctx.level(a.id, week)]}`).join(', ') : `Your ${today.year} plan starts soon.`,
      ask: this.skippedGoal(ctx, now)?.text ?? null,
    };
  }

  // ---- what the scheduler needs

  /** Waking hours, the minutes each area has left, and days off. Undefined when no plan applies. */
  scheduling(now = new Date()): YearScheduling | undefined {
    const settings = this.store.getSettings();
    const day = this.localDay(now);
    const year = this.activeYear(day);
    if (year === null) return undefined;
    const until = addDays(day, settings.horizonDays + 1);
    const items = this.items(year);
    const rest = items.filter((i) => i.kind === 'off' && i.status === 'this_year' && i.startDate && i.startDate <= until && (i.endDate ?? i.startDate) >= day);
    const tasks = this.store.listTasks({});
    const linked = tasks.filter((t) => t.goalId);
    if (!rest.length && !linked.some((t) => t.status === 'todo')) return undefined;

    const ctx = this.context(year, now);
    const areaByGoal = new Map(items.map((i) => [i.id, i.areaId]));
    const fit = new Map(this.weekNotes(ctx.weeks).map((w) => [w.weekStart, w.fit]));
    const left = new Map<string, number>();
    for (const l of ctx.limits.filter((x) => x.weekStart >= mondayOf(day) && x.weekStart <= until)) {
      const share = fit.get(l.weekStart) === 'lighter' ? 0.5 : fit.get(l.weekStart) === 'heavier' ? 1.25 : 1;
      for (const a of ctx.areas) left.set(paceKey(a.id, l.weekStart), Math.floor(areaMinutes(a, ctx.level(a.id, l.weekStart), l) * share));
    }
    // What's already booked for the year this week comes out of its area's time.
    const goalOf = new Map(linked.map((t) => [t.id, t.goalId!]));
    const zone = settings.timezone;
    for (const e of this.planner.listEvents({ from: DateTime.fromISO(mondayOf(day), { zone }).toUTC().toISO()! })) {
      const area = e.taskId && e.outcome !== 'missed' ? areaByGoal.get(goalOf.get(e.taskId) ?? '') : null;
      if (!area) continue;
      const key = paceKey(area, mondayOf(DateTime.fromISO(e.startAt, { zone }).toISODate()!));
      if (left.has(key)) left.set(key, Math.max(0, left.get(key)! - (Date.parse(e.endAt) - Date.parse(e.startAt)) / MIN));
    }
    return {
      hours: [{ days: [1, 2, 3, 4, 5, 6, 7], start: ctx.plan.wakingStart, end: ctx.plan.wakingEnd }],
      areaOf: (goalId) => areaByGoal.get(goalId) ?? null,
      areaName: (id) => ctx.areas.find((a) => a.id === id)?.name ?? 'that area',
      left,
      restDays: new Set(rest.flatMap((i) => daysOf({ startDate: i.startDate!, endDate: i.endDate ?? i.startDate! }))),
      awayDays: ctx.off,
    };
  }

  // ---- dates from the calendar, beyond the 60 days Planner mirrors

  /** Replaces what one calendar said about the year. Your own calls (away, note, hide) are kept. */
  putDates(year: number, source: YearDate['source'], dates: { id: string; title: string; startDate: string; endDate: string }[], now = new Date()): { kept: number; removed: number } {
    this.checkYear(year, now);
    const weeks = weeksOfYear(year);
    const [from, to] = [weeks[0], addDays(weeks[weeks.length - 1], 6)];
    const list = dates.filter((d) => d.endDate >= d.startDate && d.endDate >= from && d.startDate <= to);
    return this.store.transaction(() => {
      const ids = new Set(list.map((d) => d.id));
      let removed = 0;
      for (const r of this.rows('SELECT id FROM year_dates WHERE source = ? AND end_date >= ? AND start_date <= ?', source, from, to)) {
        if (!ids.has(r.id)) removed += this.run('DELETE FROM year_dates WHERE source = ? AND id = ?', source, r.id);
      }
      // Only one calendar is the source at a time.
      this.run('DELETE FROM year_dates WHERE source <> ?', source);
      for (const d of list) {
        this.run(
          `INSERT INTO year_dates (source, id, title, start_date, end_date) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(source, id) DO UPDATE SET title = excluded.title, start_date = excluded.start_date, end_date = excluded.end_date`,
          source, d.id, cut(d.title || '(no title)', 200), d.startDate, d.endDate,
        );
      }
      this.store.setValue('year_dates_sync', { ...(this.store.getValue<Record<string, string>>('year_dates_sync') ?? {}), [year]: now.toISOString() });
      return { kept: ids.size, removed };
    });
  }

  /** Reads the year's all-day and multi-day events from Google, at most once a day. */
  async refreshDates(year: number, now = new Date(), maxAgeMs = DAY_MS): Promise<void> {
    if (!this.planner.google.connected) return;
    this.checkYear(year, now);
    const last = (this.store.getValue<Record<string, string>>('year_dates_sync') ?? {})[year];
    if (last && now.getTime() - Date.parse(last) < maxAgeMs) return;
    const weeks = weeksOfYear(year);
    const found = await this.planner.google.pullDates(weeks[0], addDays(weeks[weeks.length - 1], 6));
    // Time off Planner put there itself is already in the plan.
    this.putDates(year, 'google', found.filter((d) => this.store.getEventByGoogleId(d.id)?.source !== 'local'), now);
  }

  /** The daily upkeep: dates for every plan that isn't over. */
  async housekeeping(now = new Date()): Promise<void> {
    const thisYear = Number(this.localDay(now).slice(0, 4));
    for (const r of this.rows('SELECT year FROM year_plans WHERE year >= ? AND year <= ?', thisYear, thisYear + 1)) await this.refreshDates(r.year, now);
  }
}

const round = (n: number) => Math.round(n * 10) / 10;
export type YearView = ReturnType<YearPlans['view']>;
