import { describe, expect, it } from 'vitest';
import type { PaceLevel, YearArea, YearPlan } from '../src/shared/types.js';
import { proposeSchedule, type YearScheduling } from '../src/server/scheduler.js';
import { checkWeek, fitGoals, paceMin, usualRoom, weekRooms, weeksOfYear, workFactor } from '../src/server/yearLimits.js';
import { newPlanner as makePlanner } from './year-robin.js';

/** Robin, who is invented, works at a garden centre. */
const plan: YearPlan = { year: 2027, maxPush: 2, leaveEmptyPct: 50, wakingStart: '07:00', wakingEnd: '22:00', showSlots: true, usualWeek: null };
const area = (name: string, steadyHours: number): YearArea => ({ id: `area-${name.toLowerCase()}`, name, color: 'blue' as never, emoji: '', sortOrder: 0, archived: false, steadyMin: steadyHours * 60 });
const areas = [area('Making', 4), area('Body', 5), area('Home', 2), area('People', 4)];
const week = (push: string[], maxPush = 2) =>
  checkWeek({ yearMin: 27 * 60, areas, maxPush, level: (id) => (push.includes(id.replace('area-', '')) ? 3 : 2) as PaceLevel });

describe('what a week can hold', () => {
  it('works through the example: 105 waking hours leave 27 for the year', () => {
    const room = usualRoom(plan, { workMin: 40 * 60, otherMin: 5 * 60 }, 6 * 60);
    expect(room).toEqual({ wakingMin: 105 * 60, openMin: 60 * 60, yearMin: 27 * 60 });
  });

  it('fits Steady and two on Push, and says plainly when a third is too much', () => {
    expect(week([])).toMatchObject({ askedMin: 15 * 60, fits: true, note: null });
    expect(week(['making', 'body'])).toMatchObject({ askedMin: 24 * 60, fits: true });
    expect(week(['making', 'body', 'people'])).toMatchObject({ askedMin: 28 * 60, fits: false, note: "That’s one hour over, and three areas on Push. Which one can wait?" });
  });

  it('goes by the Push limit you set', () => {
    expect(week(['making', 'home', 'people']).fits).toBe(false);
    expect(week(['making', 'home', 'people'], 3).fits).toBe(true);
    expect(week(['making', 'body'], 1).fits).toBe(false);
  });

  it('makes Slow half, Push double and Off nothing', () => {
    expect(([0, 1, 2, 3] as PaceLevel[]).map((l) => paceMin(areas[0], l))).toEqual([0, 120, 240, 480]);
  });

  it('takes days off out of a week, and trusts a far week only as an estimate', () => {
    const planner = makePlanner();
    const rooms = weekRooms({
      weeks: weeksOfYear(2027), plan, usual: { workMin: 40 * 60, otherMin: 5 * 60 }, everydayMin: 360, settings: planner.getSettings(), events: [],
      off: new Set(['2027-04-12', '2027-04-13', '2027-04-14', '2027-04-15', '2027-04-16', '2027-04-17', '2027-04-18']), now: Date.parse('2026-12-28T15:00:00Z'), calendarUntil: null,
    });
    expect(rooms).toHaveLength(53);
    expect(rooms[0].weekStart).toBe('2026-12-28');
    expect(rooms.find((r) => r.weekStart === '2027-04-12')).toMatchObject({ daysOff: 7, yearMin: 0 });
    expect(rooms.find((r) => r.weekStart === '2027-04-19')).toMatchObject({ daysOff: 0, yearMin: 27 * 60, basis: 'estimate' });
  });
});

describe('whether a goal fits', () => {
  const beds = (extra: { neededMin?: number; endDate?: string } = {}) => ({ id: 'beds', neededMin: 40 * 60, startDate: '2027-03-01', endDate: '2027-05-30', ...extra });
  const fit = (goals: ReturnType<typeof beds>[], minutes: (w: string) => number = () => 240) => fitGoals({ goals, weeks: weeksOfYear(2027), minutes, steadyMin: 240, factor: 1.5 });

  it('works through the raised beds: 60 needed, 52 there, and three ways out', () => {
    expect(fit([beds()])[0]).toMatchObject({ needMin: 60 * 60, haveMin: 52 * 60, shortMin: 8 * 60, fits: false, smallerMin: 34 * 60, laterDate: '2027-06-13', pushWeeks: 2 });
    // Each way out really does fit.
    expect(fit([beds({ neededMin: 34 * 60 })])[0].fits).toBe(true);
    expect(fit([beds({ endDate: '2027-06-13' })])[0].fits).toBe(true);
    expect(fit([beds()], (w) => (w === '2027-03-01' || w === '2027-03-08' ? 480 : 240))[0]).toMatchObject({ fits: true, haveMin: 60 * 60 });
  });

  it('never counts the same hour for two goals', () => {
    const two = fit([beds({ neededMin: 30 * 60 }), { ...beds({ neededMin: 30 * 60 }), id: 'fence' }]);
    expect(two[0].fits).toBe(true);
    expect(two[1]).toMatchObject({ fits: false, haveMin: 7 * 60 });
  });

  it('has no later date to offer once the year is full', () => {
    expect(fit([beds({ neededMin: 900 * 60 })])[0]).toMatchObject({ fits: false, laterDate: null, pushWeeks: null });
  });
});

describe('how long work really takes', () => {
  const done = (first: number, actual: number) => ({ status: 'done' as const, estimateMin: 15, firstEstimateMin: first, actualMin: actual });

  it('is cautious until five tasks are finished, then uses your own record', () => {
    expect(workFactor([done(60, 60)])).toEqual({ factor: 1.5, basis: 'cautious', tasks: 1 });
    expect(workFactor(Array.from({ length: 5 }, () => done(60, 72)))).toEqual({ factor: 1.2, basis: 'yours', tasks: 5 });
    expect(workFactor(Array.from({ length: 5 }, () => done(60, 600))).factor).toBe(2);
    expect(workFactor(Array.from({ length: 5 }, () => done(60, 10))).factor).toBe(1);
  });

  it('compares a task done in several blocks with its first estimate', async () => {
    const planner = makePlanner();
    const at = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    for (let i = 0; i < 5; i++) {
      const t = planner.createTask({ title: `Shelf ${i}`, estimateMin: 120 });
      const blocks = await planner.apply([{ taskId: t.id, startAt: at(50 + i * 3), endAt: at(49 + i * 3) }, { taskId: t.id, startAt: at(49 + i * 3), endAt: at(48 + i * 3) }]);
      await planner.markBlock(blocks[0].id, 'done');
      await planner.markBlock(blocks[1].id, 'done');
      if (planner.store.getTask(t.id)!.status !== 'done') planner.updateTask(t.id, { status: 'done' });
      expect(planner.store.getTask(t.id)).toMatchObject({ actualMin: 120, firstEstimateMin: 120 });
    }
    expect(workFactor(planner.store.listTasks({}))).toEqual({ factor: 1, basis: 'yours', tasks: 5 });
  });

  it('forgets the first estimate when the blocks are un-marked', async () => {
    const planner = makePlanner();
    const t = planner.createTask({ title: 'Shelf', estimateMin: 120 });
    const [b] = await planner.apply([{ taskId: t.id, startAt: new Date(Date.now() - 7200_000).toISOString(), endAt: new Date(Date.now() - 3600_000).toISOString() }]);
    await planner.markBlock(b.id, 'done');
    await planner.markBlock(b.id, 'clear');
    expect(planner.store.getTask(t.id)).toMatchObject({ actualMin: 0, estimateMin: 120, firstEstimateMin: null });
  });
});

describe('the year in the scheduler', () => {
  const now = new Date('2027-03-01T13:00:00Z'); // Monday 8 AM in New York
  const setup = () => {
    const planner = makePlanner();
    planner.setSettings({ workDays: [1, 2, 3, 4, 5], workStart: '09:00', workEnd: '19:00', horizonDays: 14 });
    planner.createTask({ title: 'Order compost', estimateMin: 45 });
    planner.createTask({ title: 'Tax form', estimateMin: 120, dueAt: '2027-03-03T22:00:00Z' });
    return planner;
  };
  const input = (planner: ReturnType<typeof makePlanner>) => ({ tasks: planner.store.listTasks({}), events: planner.listEvents({}), settings: planner.getSettings(), projects: planner.listProjects({}), now });
  const year = (extra: Partial<YearScheduling> = {}): YearScheduling => ({
    hours: [{ days: [1, 2, 3, 4, 5, 6, 7], start: '07:00', end: '22:00' }], areaOf: () => 'area-home', areaName: () => 'Home', left: new Map(), restDays: new Set(), awayDays: new Set(), ...extra,
  });
  const goalTask = (planner: ReturnType<typeof makePlanner>, extra: object = {}) => {
    planner.store.db.prepare("INSERT INTO year_items (id, year, kind, title, created_at, updated_at) VALUES ('beds', 2027, 'goal', 'Raised beds', '', '') ON CONFLICT DO NOTHING").run();
    return planner.createTask({ title: 'Measure the garden', estimateMin: 120, goalId: 'beds', ...extra });
  };

  it('changes nothing for ordinary tasks', () => {
    const planner = setup();
    const before = proposeSchedule(input(planner));
    expect(before.blocks.length).toBeGreaterThan(1);
    expect(proposeSchedule({ ...input(planner), year: undefined })).toEqual(before);
    expect(proposeSchedule({ ...input(planner), year: year({ left: new Map([['area-home|2027-03-01', 0]]), awayDays: new Set(['2027-03-01']) }) })).toEqual(before);
    // And a planner with no year plan sends nothing.
    expect(planner.year.scheduling(now)).toBeUndefined();
  });

  it('gives goal work only what its area has left, and says why', () => {
    const planner = setup();
    const t = goalTask(planner);
    const left = new Map([['area-home|2027-03-01', 60], ['area-home|2027-03-08', 0], ['area-home|2027-03-15', 0]]);
    const p = proposeSchedule({ ...input(planner), year: year({ left }) });
    const minutes = p.blocks.filter((b) => b.taskId === t.id).reduce((s, b) => s + (Date.parse(b.endAt) - Date.parse(b.startAt)) / 60_000, 0);
    expect(minutes).toBeLessThanOrEqual(60);
    expect(p.unscheduled.find((u) => u.taskId === t.id)?.reason).toContain('Home');
    expect(left.get('area-home|2027-03-01')).toBe(60); // the caller's own count is left alone
  });

  it('puts a due date before the pace', () => {
    const planner = setup();
    const t = goalTask(planner, { dueAt: '2027-03-05T22:00:00Z' });
    const p = proposeSchedule({ ...input(planner), year: year({ left: new Map([['area-home|2027-03-01', 0]]) }) });
    expect(p.unscheduled.some((u) => u.taskId === t.id)).toBe(false);
  });

  it('stays out of a shift that is ignored so short tasks can go inside it', () => {
    const planner = setup();
    const shifts = [1, 2, 3, 4, 5].map((d) => planner.store.createEvent({ title: 'Garden centre', startAt: `2027-03-0${d}T15:00:00Z`, endAt: `2027-03-0${d}T23:00:00Z`, source: 'device', externalId: `s${d}` }));
    for (const s of shifts) planner.store.updateEvent(s.id, { ignored: true });
    const t = goalTask(planner);
    const p = proposeSchedule({ ...input(planner), year: year() });
    const over = (b: { startAt: string; endAt: string }) => shifts.some((s) => b.startAt < s.endAt && b.endAt > s.startAt);
    const goalBlocks = p.blocks.filter((b) => b.taskId === t.id);
    expect(goalBlocks.length).toBeGreaterThan(0);
    expect(goalBlocks.some(over)).toBe(false);
    expect(p.blocks.filter((b) => b.taskId !== t.id).some(over)).toBe(true); // ordinary tasks still may
  });

  it('keeps time off free of every kind of work', () => {
    const planner = setup();
    goalTask(planner);
    const p = proposeSchedule({ ...input(planner), year: year({ restDays: new Set(['2027-03-01', '2027-03-02']) }) });
    expect(p.blocks.length).toBeGreaterThan(0);
    expect(p.blocks.every((b) => b.startAt >= '2027-03-03T05:00')).toBe(true);
  });
});
