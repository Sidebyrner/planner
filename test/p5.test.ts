import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';

export function makePlanner() {
  const { planner } = createApp({
    dbPath: ':memory:',
    auth: { secret: 'test', secureCookies: false },
    google: { clientId: undefined, clientSecret: undefined, redirectUri: 'x' },
  });
  planner.setSettings({ timezone: 'America/New_York', timezoneConfirmed: true });
  return planner;
}

describe('capture, several lines at once', () => {
  it('adds each line, with steps, repeats and start dates', async () => {
    const planner = makePlanner();
    const r = await planner.capture('Deep clean the bar every Monday #bar\n- Degrease the hood\n- Descale the coffee machine\nOrder limes start tomorrow #bar');
    expect(r.task).toMatchObject({ title: 'Deep clean the bar', recurrence: { freq: 'weekly', byDay: [1] } });
    expect(r.task!.checklist.map((c) => c.text)).toEqual(['Degrease the hood', 'Descale the coffee machine']);
    expect(r.also).toHaveLength(1);
    expect(r.also![0].task).toMatchObject({ title: 'Order limes', projectId: r.task!.projectId });
    expect(r.also![0].task!.showFrom).toBeTruthy();
    expect(planner.listProjects({}).map((p) => p.tag)).toEqual(['bar']);
  });

  it('refuses a mistyped #tag with a suggestion, unless a new project is meant', async () => {
    const planner = makePlanner();
    planner.createProject({ name: 'Kitchen', tag: 'kitchen' });
    await expect(planner.capture('Order knives #kitchn')).rejects.toMatchObject({ code: 'unknown_project', details: { didYouMean: 'kitchen' } });
    const ok = await planner.capture('Order knives #kitchn', { createProject: true });
    expect(ok.project?.tag).toBe('kitchn');
  });
});

describe('make room and time spent', () => {
  it('moves a less urgent block out of the way of urgent work and rebooks it', async () => {
    const planner = makePlanner();
    planner.setSettings({ workDays: [1, 2, 3, 4, 5, 6, 7], workStart: '09:00', workEnd: '10:00', horizonDays: 3 });
    const relaxed = planner.createTask({ title: 'Tidy the office', estimateMin: 60, priority: 1 });
    const p = planner.propose({ taskIds: [relaxed.id] });
    await planner.apply(p.blocks);
    const urgent = planner.createTask({ title: 'Tax return', estimateMin: 60, priority: 3, dueAt: new Date(Date.parse(p.blocks[0].endAt) + 3600_000).toISOString() });
    expect(planner.propose({ taskIds: [urgent.id] }).blocks.every((b) => b.late)).toBe(true);

    const room = planner.makeRoom(urgent.id);
    expect(room.release?.map((r) => r.title)).toEqual(['Tidy the office']);
    const urgentBlock = room.blocks.find((b) => b.taskId === urgent.id)!;
    expect(urgentBlock.late).toBe(false);
    expect(room.blocks.some((b) => b.taskId === relaxed.id)).toBe(true);
  });

  it('adds up time actually spent from done blocks, and takes it back on undo', async () => {
    const planner = makePlanner();
    const t = planner.createTask({ title: 'Write report', estimateMin: 120 });
    const start = Date.now() - 3 * 3600_000;
    const [block] = await planner.apply([{ taskId: t.id, startAt: new Date(start).toISOString(), endAt: new Date(start + 45 * 60_000).toISOString() }]);
    await planner.markBlock(block.id, 'done');
    expect(planner.store.getTask(t.id)!.actualMin).toBe(45);
    await planner.markBlock(block.id, 'clear');
    expect(planner.store.getTask(t.id)!.actualMin).toBe(0);
  });
});

describe('insights', () => {
  it('counts the week and learns how long a project\'s tasks really take', async () => {
    const planner = makePlanner();
    const kitchen = planner.createProject({ name: 'Kitchen', tag: 'kitchen' });
    for (let i = 0; i < 3; i++) {
      const t = planner.createTask({ title: `Prep ${i}`, estimateMin: 30, projectId: kitchen.id });
      const start = Date.now() - (i + 2) * 3600_000;
      const [b] = await planner.apply([{ taskId: t.id, startAt: new Date(start).toISOString(), endAt: new Date(start + 60 * 60_000).toISOString() }]);
      await planner.markBlock(b.id, 'done', { finish: true });
    }
    const i = planner.insights();
    expect(i.total).toBe(3);
    expect(i.blocksKept).toBe(3);
    expect(i.estimates[0]).toMatchObject({ name: 'Kitchen', tasks: 3, ratio: 2, typicalMin: 60 });
    expect(i.tips.join(' ')).toMatch(/Kitchen take about 2× your estimate/);

    // A new kitchen task with no estimate starts at what they usually take.
    const r = await planner.capture('Prep the stock #kitchen');
    expect(r.task?.estimateMin).toBe(60);
  });

  it('remembers which routines were finished, for every device', () => {
    const planner = makePlanner();
    planner.finishRoutine('planDay', '2026-11-29');
    expect(planner.routinesDone()).toEqual({ planDay: '2026-11-29' });
  });
});
