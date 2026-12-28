import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { YearQuestion } from '../src/shared/types.js';
import { exportData, importData } from '../src/server/export.js';
import type { Planner } from '../src/server/planner.js';
import { Store } from '../src/server/store.js';
import { YEAR_GUIDE, YEAR_STEPS } from '../src/server/yearSteps.js';
import { newPlanner, NOW, robinsCalendar, robinSays } from './year-robin.js';

const Y = 2027;
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
afterEach(() => void vi.useRealTimers());

const later = (ms = 20_000) => vi.setSystemTime(Date.now() + ms);
const save = (planner: Planner, ...changes: unknown[]) => planner.year.applyChanges(Y, changes, { source: 'app' });
const answer = (planner: Planner, key: string, value: unknown) => save(planner, { kind: 'answer', key, value });
const ours = (planner: Planner) => planner.listEvents({}).filter((e) => e.source === 'local');

/** Answers questions until `until` says stop, or the year is done. Returns every question asked. */
async function walk(planner: Planner, opts: { say?: (q: YearQuestion) => unknown | undefined; until?: (q: YearQuestion) => boolean; each?: (q: YearQuestion) => void } = {}) {
  const asked: YearQuestion[] = [];
  for (let n = 0; n < 80; n++) {
    const q = planner.year.view(Y).next;
    if (!q || opts.until?.(q)) return asked;
    asked.push(q);
    opts.each?.(q);
    const value = (opts.say ?? robinSays)(q);
    const [r] = await save(planner, value === undefined ? { kind: 'answer', key: q.key, skipped: true } : { kind: 'answer', key: q.key, value });
    expect(r, q.key).toMatchObject({ ok: true });
    later();
  }
  throw new Error('The year never finished');
}

const goal = (planner: Planner, extra: object = {}) =>
  save(planner, { kind: 'item', id: 'beds', type: 'goal', title: 'Raised beds', firstStep: 'Measure the garden', ...extra });

describe('one question at a time', () => {
  it('gets through the whole year, with nothing on the calendar until a yes', async () => {
    const planner = robinsCalendar(newPlanner());
    const before: number[] = [];
    const asked = await walk(planner, { each: (q) => ['book', 'timeOff', 'done'].includes(q.step) || before.push(ours(planner).length) });
    expect(new Set(before)).toEqual(new Set([0]));
    expect(asked[0].key).toBe('start');
    expect(asked.at(-1)!.key).toBe('done');
    const year = planner.year.view(Y);
    expect(year).toMatchObject({ finished: true, next: null });
    expect(year.items.filter((i) => i.kind === 'goal' && i.status === 'this_year')).toHaveLength(3);
    // Only what was agreed to: the first step and the time off.
    expect(ours(planner).map((e) => e.allDay).sort()).toEqual([false, true]);
  });

  it('gives every question one main button, minutes, and at most three ideas that each say why', async () => {
    const asked = await walk(robinsCalendar(newPlanner()));
    for (const q of asked) {
      expect(q.main, q.key).toBeTruthy();
      expect(q.suggestions.length, q.key).toBeLessThanOrEqual(3);
      for (const s of q.suggestions) expect(s.because, `${q.key}: ${s.title}`).toBeTruthy();
      expect(q.canSkip).toBe(true);
      if (q.step !== 'done') expect(q.minutes, q.key).toBeGreaterThan(0);
    }
    expect(YEAR_STEPS.every((s) => s.minutes > 0 || s.id === 'done')).toBe(true);
  });

  it('takes about 15 minutes to a rough year, and every part ends with a place to stop', async () => {
    const planner = robinsCalendar(newPlanner());
    expect(planner.year.view(Y).minutesLeft).toBeLessThanOrEqual(15);
    const stops: string[] = [];
    await walk(planner, { each: (q) => { const s = planner.year.view(Y).stop; if (s) stops.push(`${q.sitting}: ${s.text}`); } });
    expect(stops.map((s) => s[0])).toEqual(['2', '3', '4', '5']);
    for (const s of stops) expect(s).toContain('good place to stop');
  });

  it('can skip everything and still have a complete draft', async () => {
    const planner = robinsCalendar(newPlanner());
    await walk(planner, { say: () => undefined });
    const year = planner.year.view(Y);
    expect(year.finished).toBe(true);
    expect(year.areas.length).toBeGreaterThan(1);
    for (const a of year.areas) expect(year.pace[a.id].levels).toHaveLength(53);
    expect(Object.values(year.pace).some((p) => p.levels.some((l) => l > 0))).toBe(true);
    expect(year.weeks.every((w) => w.fits)).toBe(true);
    expect(year.skipped.length).toBeGreaterThan(5);
    expect(ours(planner)).toHaveLength(0);
    // Any of them can be picked up again.
    for (const s of year.skipped) expect(planner.year.question(Y, s.key).key).toBe(s.key);
  });

  it('works with no calendar and no projects, and says it is guessing', () => {
    const planner = newPlanner();
    const year = planner.year.view(Y);
    expect(year.room.usualWeek.from).toBe('assumed');
    expect(planner.year.question(Y, 'usualWeek').text).toContain('guessing');
    expect(year.areas.length).toBeGreaterThan(1);
  });

  it('never uses guilt', async () => {
    const planner = robinsCalendar(newPlanner());
    const seen: string[] = [];
    const words = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(words) : []);
    await walk(planner, { each: (q) => { const v = planner.year.view(Y); seen.push(...words([q, v.stop, v.standOut, v.welcomeBack, v.summary, planner.year.today()])); } });
    const own = seen.filter((s) => !s.includes('late nights')); // Robin's own words
    for (const s of own) expect(s).not.toMatch(/\b(behind|overdue|late|streaks?|failed|should have)\b/i);
    expect(YEAR_GUIDE.join(' ')).toContain('Never say behind');
  });
});

describe('stopping and carrying on', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'planner-year-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps the place after every single answer, even if the server restarts', async () => {
    const db = join(dir, 'year.db');
    let planner = robinsCalendar(newPlanner(db));
    for (let n = 0; n < 80; n++) {
      const q = planner.year.view(Y).next;
      if (!q) break;
      await answer(planner, q.key, robinSays(q));
      const next = planner.year.view(Y).next?.key;
      planner.store.db.close();
      planner = newPlanner(db);
      expect(planner.year.view(Y).next?.key).toBe(next);
      later();
    }
    expect(planner.year.view(Y).finished).toBe(true);
    planner.store.db.close();
  });

  it('says where you were, and what is next', async () => {
    const planner = robinsCalendar(newPlanner());
    await walk(planner, { until: (q) => q.step === 'size' });
    later(3 * 86400_000);
    const { welcomeBack, next } = planner.year.view(Y);
    expect(next!.step).toBe('size');
    expect(welcomeBack).toMatch(/^Welcome back\. You were on “.+”\. Next: How big is it\? About .+ left in this part\.$/);
  });
});

describe('saving', () => {
  it('can be sent twice without doubling anything', async () => {
    const planner = robinsCalendar(newPlanner());
    const changes = [
      { kind: 'answer', key: 'dump', value: ['Learn to sail', 'Fix the shed'] },
      { kind: 'item', type: 'goal', title: 'Raised beds' },
      { kind: 'answer', key: 'rest', value: [{ startDate: '2027-05-17', endDate: '2027-05-23' }] },
      { kind: 'answer', key: 'timeOff', value: { itemIds: ['off-2027-2027-05-17'], onCalendar: true } },
    ];
    const first = await save(planner, ...changes);
    expect(first.every((r) => r.ok)).toBe(true);
    const items = planner.year.view(Y).items.length;
    await save(planner, ...changes);
    expect(planner.year.view(Y).items).toHaveLength(items);
    expect(ours(planner)).toHaveLength(1);
  });

  it('keeps the newest answer, even when an older one arrives last', async () => {
    const planner = newPlanner();
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    await save(planner, { kind: 'answer', key: 'energy', value: 'From Claude', at: at(5) });
    const [old] = await save(planner, { kind: 'answer', key: 'energy', value: 'From a plane', at: at(60) });
    expect(old).toMatchObject({ ok: true, keptNewer: true });
    expect(planner.year.view(Y).answers.find((a) => a.key === 'energy')!.value).toBe('From Claude');
    // A skip never wipes words already given.
    expect((await save(planner, { kind: 'answer', key: 'energy', skipped: true }))[0].keptNewer).toBe(true);
  });

  it('does not let a wrong clock win', async () => {
    const planner = newPlanner();
    const fast = Date.now() + 5 * 3600_000; // a device five hours ahead, answering an hour ago
    await planner.year.applyChanges(Y, [{ kind: 'answer', key: 'more', value: 'Older', at: new Date(fast - 3600_000).toISOString() }], { source: 'app', sentAt: new Date(fast).toISOString() });
    later(1000);
    await answer(planner, 'more', 'Newer');
    expect(planner.year.view(Y).answers.find((a) => a.key === 'more')!.value).toBe('Newer');
  });

  it('explains one bad change and still saves the rest', async () => {
    const planner = newPlanner();
    const r = await save(planner, { kind: 'from-the-future' }, { kind: 'answer', key: 'energy', value: 'Rivers' }, { kind: 'pace', areaId: 'nope', from: '2027-03-01', level: 2 });
    expect(r.map((x) => x.ok)).toEqual([false, true, false]);
    expect(r[0].error).toBeTruthy();
    expect(planner.year.view(Y).answers).toHaveLength(1);
  });

  it('keeps ideas and goals that were not picked in Later, and holds the line at three', async () => {
    const planner = newPlanner();
    const ids = ['a', 'b', 'c', 'd'];
    await save(planner, ...ids.map((id) => ({ kind: 'item', id, type: 'goal', title: `Goal ${id}` })));
    expect((await answer(planner, 'goals', ids))[0]).toMatchObject({ ok: false, code: 'too_many_goals' });
    expect((await answer(planner, 'goals', ['a', 'b', 'c']))[0].ok).toBe(true);
    expect(planner.year.view(Y).items.find((i) => i.id === 'd')!.status).toBe('later');
  });

  it('only plans years that make sense', () => {
    expect(() => newPlanner().year.view(2040)).toThrow(/I can plan/);
  });
});

describe('limits', () => {
  it('says plainly when a goal does not fit, offers three ways out, and each one works', async () => {
    for (const pick of [0, 1, 2]) {
      const planner = newPlanner();
      await answer(planner, 'usualWeek', { workHours: 40, otherHours: 5 });
      await save(planner, { kind: 'area', name: 'Home', steadyHours: 4 });
      await save(planner, { kind: 'pace', areaId: 'area-home', from: '2026-12-28', to: '2027-12-31', level: 2 });
      const [r] = await save(planner, { kind: 'item', id: 'beds', type: 'goal', title: 'Raised beds', areaId: 'area-home', neededHours: 40, startDate: '2027-03-01', endDate: '2027-05-30' });
      expect(r).toMatchObject({ ok: true, warning: expect.stringContaining('needs about 60 hours') });
      expect(r.warning).toContain('52');
      expect(r.choices!.map((c) => c.value)).toEqual([{ choice: 'smaller', hours: 34 }, { choice: 'later', endDate: '2027-06-13' }, { choice: 'let_go' }]);
      expect(planner.year.view(Y).goalFits[0]).toMatchObject({ id: 'beds', fits: false });
      expect((await answer(planner, 'fit:beds', r.choices![pick].value))[0].warning).toBeUndefined();
      expect(planner.year.view(Y).goalFits.every((f) => f.fits)).toBe(true);
    }
  });

  it('never drafts past the limits, at one, two or three areas on Push', async () => {
    for (const maxPush of [1, 2, 3]) {
      const planner = robinsCalendar(newPlanner());
      await save(planner, { kind: 'plan', maxPush });
      await walk(planner, { until: (q) => q.sitting > 1 });
      for (const w of planner.year.view(Y).weeks) {
        expect(w.pushAreas.length).toBeLessThanOrEqual(maxPush);
        expect(w.askedMin).toBeLessThanOrEqual(w.yearMin);
      }
    }
  });

  it('saves a pace painted by hand even when it is too much, and says so', async () => {
    const planner = robinsCalendar(newPlanner());
    await walk(planner, { until: (q) => q.sitting > 1 });
    const ids = planner.year.view(Y).areas.map((a) => a.id);
    const r = await save(planner, ...ids.map((areaId) => ({ kind: 'pace', areaId, from: '2027-04-05', level: 3 })));
    expect(r.at(-1)).toMatchObject({ ok: true, warning: expect.stringMatching(/on Push. Which one can wait\?$/) });
    // Painted weeks stay put when a lighter year is drafted around them.
    await answer(planner, 'pace', { lighter: 2 });
    const year = planner.year.view(Y);
    const w = year.weeks.findIndex((x) => x.weekStart === '2027-04-05');
    for (const id of ids) expect(year.pace[id].levels[w]).toBe(3);
  });

  it('answers "would this fit?" without saving', async () => {
    const planner = newPlanner();
    expect(planner.year.check(Y, { title: 'Write a book', hours: 1500 })).toMatchObject({ fits: false, choices: expect.arrayContaining([expect.objectContaining({ title: 'Let it go' })]) });
    expect(planner.year.check(Y, { title: 'Fix the gate', hours: 2 }).fits).toBe(true);
    expect(planner.year.plan(Y)).toBeNull();
    expect(planner.year.view(Y).items).toHaveLength(0);
  });
});

describe('shifts set to let short tasks in', () => {
  for (const how of ['ignored', 'free'] as const) {
    it(`still count as taken for the year when ${how}`, async () => {
      const planner = robinsCalendar(newPlanner());
      const before = planner.year.view(Y);
      for (const e of planner.listEvents({}).filter((x) => x.title === 'Garden centre')) planner.store.updateEvent(e.id, { [how]: true });
      const after = planner.year.view(Y);
      expect(after.room).toEqual(before.room);
      expect(after.room.usualWeek).toMatchObject({ workHours: 40, from: 'calendar' });
      expect(after.weeks).toEqual(before.weeks);
      // Nor is a first step offered in the middle of one: today's ends at 5 PM.
      await goal(planner);
      expect(planner.year.today()!.card!.startAt).toBe('2026-12-28T22:00:00.000Z');
    });
  }

  it('does not count a long event the calendar itself shows as free', () => {
    const planner = robinsCalendar(newPlanner());
    const before = planner.year.view(Y).weeks;
    planner.store.createEvent({ title: 'Street festival', startAt: '2027-01-02T15:00:00Z', endAt: '2027-01-02T23:00:00Z', source: 'device', externalId: 'fest', calendarFree: true });
    expect(planner.year.view(Y).weeks).toEqual(before);
  });
});

describe('the calendar', () => {
  const slot = { startAt: '2026-12-29T23:00:00Z', endAt: '2026-12-29T23:30:00Z' };

  it('refuses without an explicit yes', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner);
    await answer(planner, 'rest', [{ startDate: '2027-05-17', endDate: '2027-05-23' }]);
    expect((await answer(planner, 'book', { itemId: 'beds', ...slot }))[0]).toMatchObject({ ok: false, code: 'needs_yes' });
    expect((await answer(planner, 'timeOff', { itemIds: ['off-2027-2027-05-17'] }))[0]).toMatchObject({ ok: false, code: 'needs_yes' });
    expect(ours(planner)).toHaveLength(0);
  });

  it('books a first step once, linked to its goal, and says what today is for', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner);
    const book = { itemId: 'beds', ...slot, onCalendar: true };
    expect((await answer(planner, 'book', book))[0].ok).toBe(true);
    expect((await answer(planner, 'book', book))[0].ok).toBe(true);
    expect(ours(planner)).toHaveLength(1);
    expect(planner.store.listTasks({})).toMatchObject([{ title: 'Measure the garden', goalId: 'beds' }]);
    expect(planner.year.today()!.today).toBe('Nothing from your year today. That’s fine.');
    vi.setSystemTime(new Date('2026-12-29T14:00:00Z'));
    expect(planner.year.today()).toMatchObject({ today: 'Today is for: Raised beds · 30 min at 6 PM.', card: null });
  });

  it('checks the time is still free, and offers others', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner);
    await planner.createEvent({ title: 'Dentist', ...slot });
    const [r] = await answer(planner, 'book', { itemId: 'beds', ...slot, onCalendar: true });
    expect(r).toMatchObject({ ok: false, code: 'slot_taken' });
    await expect(planner.year.bookStep('beds', slot.startAt, slot.endAt)).rejects.toMatchObject({ details: { openings: expect.arrayContaining([expect.objectContaining({ words: expect.any(String) })]) } });
  });

  it('puts time off on as whole days, and takes it off again', async () => {
    const planner = newPlanner();
    await answer(planner, 'rest', [{ startDate: '2027-05-17', endDate: '2027-05-23' }]);
    await save(planner, { kind: 'calendar', itemIds: ['off-2027-2027-05-17'], onCalendar: true });
    expect(ours(planner)).toMatchObject([{ title: 'Time off', allDay: true, startAt: '2027-05-17T04:00:00.000Z', endAt: '2027-05-24T04:00:00.000Z' }]);
    await save(planner, { kind: 'calendar', itemIds: ['off-2027-2027-05-17'], onCalendar: false });
    expect(ours(planner)).toHaveLength(0);
  });

  it('keeps your own word on a date when the calendar is read again', async () => {
    const planner = robinsCalendar(newPlanner());
    await save(planner, { kind: 'date', id: 'trip', counts: 'note' });
    planner.year.putDates(Y, 'device', [{ id: 'trip', title: 'Lisbon with Sam!', startDate: '2027-03-06', endDate: '2027-03-13' }]);
    expect(planner.year.view(Y).dates).toMatchObject([{ id: 'trip', title: 'Lisbon with Sam!', counts: 'note', away: false }]);
  });
});

describe('dates from Google', () => {
  it('reads only trips and all-day events for the whole year, over several pages, once a day', async () => {
    const day = (id: string, start: string, end: string, extra = {}) => ({ id, status: 'confirmed', summary: id, start: { date: start }, end: { date: end }, ...extra });
    const pages: Record<string, unknown> = {
      '': {
        nextPageToken: 'two',
        items: [
          day('Camping', '2027-07-02', '2027-07-06'),
          { id: 'shift', summary: 'Shift', start: { dateTime: '2027-07-07T09:00:00-04:00' }, end: { dateTime: '2027-07-07T17:00:00-04:00' } },
          ...['05', '12', '19', '26'].map((d) => day(`bins-${d}`, `2027-01-${d}`, `2027-01-${Number(d) + 1}`, { recurringEventId: 'bins' })),
        ],
      },
      two: { items: [{ id: 'cruise', summary: 'Cruise', start: { dateTime: '2027-09-03T15:00:00-04:00' }, end: { dateTime: '2027-09-06T10:00:00-04:00' } }, day('gone', '2027-08-01', '2027-08-02', { status: 'cancelled' })] },
    };
    const asked: URL[] = [];
    const planner = newPlanner(':memory:', async (url) => {
      const u = new URL(String(url));
      if (!u.pathname.endsWith('/events')) return Response.json({ access_token: 'a', expires_in: 3600 });
      asked.push(u);
      return Response.json(pages[u.searchParams.get('pageToken') ?? '']);
    });
    planner.store.setSecret('google_tokens', { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
    await planner.year.refreshDates(Y);
    expect(planner.year.view(Y).dates.map((d) => [d.title, d.startDate, d.endDate])).toEqual([['Camping', '2027-07-02', '2027-07-05'], ['Cruise', '2027-09-03', '2027-09-06']]);
    expect(asked).toHaveLength(2);
    expect(asked[0].searchParams.get('timeMax')).toBe('2028-01-03T05:00:00.000Z');
    await planner.year.refreshDates(Y);
    expect(asked).toHaveLength(2);
    later(25 * 3600_000);
    await planner.year.refreshDates(Y);
    expect(asked).toHaveLength(4);
  });
});

describe('an ordinary day', () => {
  it('offers one small step, and one answer ends it for the day', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner, { why: 'You said being outside gives you energy.' });
    const card = planner.year.today()!.card!;
    expect(card).toMatchObject({ itemId: 'beds', title: 'Measure the garden', minutes: 30 });
    expect(card.because).toContain('being outside');
    expect(await planner.year.answerCard(card.id, { response: 'skip' })).toMatchObject({ response: 'skipped' });
    expect(planner.year.today()!.card).toBeNull();
    later(86400_000);
    const next = planner.year.today()!.card!;
    const booked = await planner.year.answerCard(next.id, { response: 'book', startAt: next.startAt, endAt: next.endAt });
    expect(await planner.year.answerCard(next.id, { response: 'book', startAt: next.startAt, endAt: next.endAt })).toEqual(booked);
    expect(ours(planner)).toHaveLength(1);
  });

  it('asks once after three skips, not at two, and never again for the same step', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner);
    const asks: (string | undefined)[] = [];
    for (let i = 0; i < 5; i++) {
      const card = planner.year.today()!.card;
      if (card) await planner.year.answerCard(card.id, { response: 'skip' });
      asks.push(planner.year.view(Y).ask?.text);
      if (planner.year.view(Y).ask) await save(planner, { kind: 'asked', itemId: 'beds' });
      later(86400_000);
    }
    const text = 'Raised beds keeps getting skipped. Make it smaller, move it, or let it go?';
    expect(asks).toEqual([undefined, undefined, text, undefined, undefined]);
  });

  it('asks about a new step only after that one has been skipped too', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner);
    const skipDays = async (n: number) => {
      for (let i = 0; i < n; i++, later(86400_000)) {
        const card = planner.year.today()!.card;
        if (card) await planner.year.answerCard(card.id, { response: 'skip' });
      }
    };
    await skipDays(3);
    await save(planner, { kind: 'asked', itemId: 'beds' }, { kind: 'item', id: 'beds', firstStep: 'Find the tape measure' });
    expect(planner.year.today()!.card!.title).toBe('Find the tape measure');
    await skipDays(2);
    expect(planner.year.view(Y).ask).toBeNull();
    await skipDays(1);
    expect(planner.year.view(Y).ask).toMatchObject({ itemId: 'beds' });
  });

  it('stays quiet on time off and on full days', async () => {
    const planner = robinsCalendar(newPlanner());
    await goal(planner);
    await planner.createEvent({ title: 'Stocktake', startAt: '2026-12-28T12:00:00Z', endAt: '2026-12-29T02:00:00Z' });
    expect(planner.year.today()!.card).toBeNull();
    later(86400_000);
    expect(planner.year.today()!.card).not.toBeNull();
    await answer(planner, 'rest', [{ startDate: '2026-12-29', endDate: '2026-12-30' }]);
    expect(planner.year.today()).toMatchObject({ today: 'Today is for resting.', card: null });
  });

  it('stays small, and is nothing at all without a plan', async () => {
    const planner = robinsCalendar(newPlanner());
    expect(planner.year.today()).toBeNull();
    expect(planner.year.line()).toBeNull();
    const long = 'A very long title that goes on and on '.repeat(5).trim();
    for (let i = 0; i < 12; i++) await save(planner, { kind: 'item', id: `g${i}`, type: 'goal', title: `${long} ${i}`.slice(0, 200), why: long.repeat(2), firstStep: long });
    await save(planner, { kind: 'week', weekStart: '2026-12-28', focus: long });
    const today = planner.year.today()!;
    expect(today.card).not.toBeNull();
    expect(JSON.stringify(today).length).toBeLessThan(2048);
  });

  it('follows the week: the focus, and a lighter week', async () => {
    const planner = robinsCalendar(newPlanner());
    await walk(planner, { until: (q) => q.sitting > 1 });
    await goal(planner, { areaId: 'area-home' });
    planner.createTask({ title: 'Dig', goalId: 'beds' });
    const left = () => planner.year.scheduling(NOW)!.left.get('area-home|2027-01-04')!;
    const planned = left();
    await save(planner, { kind: 'week', weekStart: '2027-01-04', focusItemId: 'beds', fit: 'lighter' });
    expect(left()).toBe(planned / 2);
    vi.setSystemTime(new Date('2027-01-05T15:00:00Z'));
    expect(planner.year.today()!.focus).toBe('Raised beds');
  });
});

describe('the database', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'planner-year-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('upgrades a database from before the year plan without touching what is in it', () => {
    const file = join(dir, 'old.db');
    const store = new Store(file);
    store.createProject({ name: 'Garden' });
    store.createTask({ title: 'Order compost' });
    store.db.close();
    // Take it back to how version 6 left it.
    const db = new DatabaseSync(file);
    db.exec('PRAGMA foreign_keys = OFF');
    for (const t of ['year_cards', 'year_weeks', 'year_pace', 'year_dates', 'year_answers', 'year_items', 'year_plans']) db.exec(`DROP TABLE ${t}`);
    for (const [table, column] of [['tasks', 'goal_id'], ['tasks', 'first_estimate_min'], ['projects', 'area_id']]) {
      for (const i of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql LIKE ?").all(table, `%${column}%`) as { name: string }[]) db.exec(`DROP INDEX ${i.name}`);
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    db.exec('DROP TABLE areas');
    db.exec('PRAGMA user_version = 6');
    db.close();

    const planner = newPlanner(file);
    expect(planner.store.listTasks({})).toMatchObject([{ title: 'Order compost', goalId: null, firstEstimateMin: null }]);
    expect(planner.listProjects({})).toMatchObject([{ name: 'Garden', areaId: null }]);
    expect(planner.year.view(Y).next!.key).toBe('start');
    planner.store.db.close();
  });

  it('comes back whole from an export, and older exports still load', async () => {
    const planner = robinsCalendar(newPlanner());
    await walk(planner);
    const data = JSON.parse(JSON.stringify(exportData(planner.store)));
    const copy = newPlanner();
    importData(copy.store, data, { replace: true });
    const pick = (p: Planner) => { const v = p.year.view(Y); return { items: v.items, answers: v.answers, areas: v.areas, pace: v.pace, dates: v.dates, finished: v.finished }; };
    expect(pick(copy)).toEqual(pick(planner));

    const old = Object.fromEntries(Object.entries(data).filter(([k]) => !k.startsWith('year_') && k !== 'areas'));
    for (const t of old.tasks as Record<string, unknown>[]) { delete t.goal_id; delete t.first_estimate_min; }
    for (const p of old.projects as Record<string, unknown>[]) delete p.area_id;
    const older = newPlanner();
    importData(older.store, old as never, { replace: true });
    expect(older.year.view(Y).started).toBe(false);
  });

  it('reads nothing private from the code: the plan lives only in the database', () => {
    for (const f of ['yearSteps', 'yearDraft', 'yearLimits', 'year']) expect(readFileSync(new URL(`../src/server/${f}.ts`, import.meta.url), 'utf8')).not.toMatch(/src:\s*["']example/);
  });
});
