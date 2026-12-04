import { describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';

function makePlanner() {
  const { planner } = createApp({
    dbPath: ':memory:',
    auth: { secret: 'test', secureCookies: false },
    google: { clientId: undefined, clientSecret: undefined, redirectUri: 'x' },
  });
  planner.setSettings({ timezone: 'America/New_York', workDays: [1, 2, 3, 4, 5, 6, 7], workStart: '00:00', workEnd: '23:59' });
  return planner;
}

const inHours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

describe('task activity log', () => {
  it('appends dated entries without touching notes, newest first, a few riding on the task', () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Halloween poster', notes: 'A3, orange on black' });
    for (const [i, text] of ['Proof sent', 'Owner wants a bigger date', 'Reprinted', 'Up in the window'].entries()) {
      planner.store.addTaskNote({ taskId: task.id, text, author: i % 2 ? 'claude' : 'user', at: `2026-10-0${i + 1}T12:00:00Z` });
    }
    const read = planner.getTask(task.id);
    expect(read.notes).toBe('A3, orange on black');
    expect(read.activityCount).toBe(4);
    expect(read.activity.map((n) => n.text)).toEqual(['Up in the window', 'Reprinted', 'Owner wants a bigger date']);
    expect(read.activity[0]).toMatchObject({ taskId: task.id, author: 'claude', at: '2026-10-04T12:00:00.000Z' });
    // The same few are on the task wherever it is listed.
    expect(planner.listTasks().find((t) => t.id === task.id)!.activity).toEqual(read.activity);

    const page = planner.listTaskNotes(task.id, { limit: 2 });
    expect(page.total).toBe(4);
    expect(page.notes.map((n) => n.text)).toEqual(['Up in the window', 'Reprinted']);
    const older = planner.listTaskNotes(task.id, { limit: 2, before: page.notes[1].at });
    expect(older.notes.map((n) => n.text)).toEqual(['Owner wants a bigger date', 'Proof sent']);
  });

  it('replaces a note with the same key, and ignores the same id sent twice', () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Weekend specials post' });
    const other = planner.createTask({ title: 'Trivia night flyer' });
    planner.addTaskNote(task.id, { text: 'At risk: no photo yet', key: 'ck-2026-12-03', author: 'claude' });
    planner.addTaskNote(task.id, { text: 'At risk: photo due Friday', key: 'ck-2026-12-03', author: 'claude' });
    planner.addTaskNote(other.id, { text: 'On track', key: 'ck-2026-12-03', author: 'claude' });
    expect(planner.getTask(task.id).activity.map((n) => n.text)).toEqual(['At risk: photo due Friday']);
    expect(planner.getTask(other.id).activity.map((n) => n.text)).toEqual(['On track']);

    const id = 'note-from-the-phone-1';
    planner.addTaskNote(task.id, { text: 'Took the photo', id, author: 'user' });
    planner.addTaskNote(task.id, { text: 'Took the photo', id, author: 'user' });
    expect(planner.getTask(task.id).activityCount).toBe(2);
  });

  it('refuses an empty note and a task that is not there', () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Anything' });
    expect(() => planner.addTaskNote(task.id, { text: '   ', author: 'user' })).toThrow(/needs some text/);
    expect(() => planner.addTaskNote('nope', { text: 'Hello', author: 'user' })).toThrow(/No task/);
  });

  it('goes with the task when it is deleted', async () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Short-lived' });
    planner.addTaskNote(task.id, { text: 'Started', author: 'user' });
    await planner.deleteTask(task.id);
    expect(planner.store.listTaskNotes([task.id]).total).toBe(0);
  });

  it('stays with the instance of a repeating task, and reads through the series', async () => {
    const planner = makePlanner();
    const first = planner.createTask({ title: 'Check Google reviews', dueAt: inHours(2), recurrence: { freq: 'weekly' }, labels: ['GBP'] });
    planner.addTaskNote(first.id, { text: 'Two new reviews, both answered', author: 'claude' });
    await planner.updateTask(first.id, { status: 'done' });
    const next = planner.listTasks({ seriesId: first.id }).find((t) => t.status === 'todo')!;
    expect(next.id).not.toBe(first.id);
    // The new instance starts clean and keeps its labels.
    expect(next).toMatchObject({ activity: [], activityCount: 0, labels: ['gbp'] });
    expect(planner.getTask(first.id).activityCount).toBe(1);
    const log = planner.listTaskNotes(next.id);
    expect(log.notes).toMatchObject([{ taskId: first.id, text: 'Two new reviews, both answered' }]);
  });
});

describe('someday', () => {
  it('gives its blocks back, and is never proposed, open or overdue', async () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Loyalty card idea', estimateMin: 60, dueAt: inHours(-24) });
    const [block] = await planner.apply([{ taskId: task.id, startAt: inHours(3), endAt: inHours(4) }]);

    const parked = await planner.updateTask(task.id, { status: 'someday' });
    expect(parked).toMatchObject({ status: 'someday', completedAt: null });
    expect(planner.store.getEvent(block.id)).toBeNull();
    expect(parked.activity[0]).toMatchObject({ author: 'system', text: 'Parked for someday.' });

    const proposal = planner.propose();
    expect(proposal.blocks).toEqual([]);
    expect(proposal.unscheduled).toEqual([]);
    expect(planner.propose({ taskIds: [task.id] }).blocks).toEqual([]);
    expect(planner.listTasks({ status: 'todo' })).toEqual([]);
    expect(planner.insights().carriedOver).toBe(0);

    const back = await planner.updateTask(task.id, { status: 'todo' });
    expect(back.activity[0].text).toBe('Brought back from someday.');
    expect(planner.propose().blocks[0].taskId).toBe(task.id);
  });

  it('can be made parked, and is left alone by follow-up resurfacing', () => {
    const planner = makePlanner();
    const idea = planner.createTask({ title: 'Karaoke night?', status: 'someday', followUpAt: inHours(-1) });
    expect(planner.resurfaceWaiting()).toEqual([]);
    expect(planner.getTask(idea.id).status).toBe('someday');
  });

  it('keeps a project that only books inside shifts exactly as it was', async () => {
    const planner = makePlanner();
    planner.setSettings({ busyMatch: [] });
    const bar = planner.createProject({ name: "Rosie's", windowStrict: true, hostMatch: "Rosie's shift" });
    await planner.createEvent({ title: "Rosie's shift", startAt: inHours(24), endAt: inHours(30) });
    const open = planner.createTask({ title: 'Update the hours on GBP', estimateMin: 30, projectId: bar.id });
    const before = planner.propose().blocks;
    expect(before).toHaveLength(1);
    expect(Date.parse(before[0].startAt)).toBeGreaterThanOrEqual(Date.parse(inHours(24)) - 60_000);

    planner.createTask({ title: 'New menu boards', estimateMin: 30, projectId: bar.id, status: 'someday' });
    expect(planner.propose().blocks).toEqual(before);
    expect(planner.store.getProject(bar.id)).toMatchObject({ windowStrict: true, hostMatch: "Rosie's shift" });
    expect(before[0].taskId).toBe(open.id);
  });

  it('holds back what comes after it, saying why', async () => {
    const planner = makePlanner();
    const first = planner.createTask({ title: 'Pick the band', status: 'someday' });
    const second = planner.createTask({ title: 'Print the band poster', afterTaskId: first.id });
    const proposal = planner.propose();
    expect(proposal.blocks).toEqual([]);
    expect(proposal.unscheduled).toMatchObject([{ taskId: second.id, reason: expect.stringMatching(/parked for someday/) }]);
  });

  it('parks a repeating task without queuing another, until it is brought back and finished', async () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Post the weekly special', dueAt: inHours(5), recurrence: { freq: 'weekly' } });
    await planner.updateTask(task.id, { status: 'someday' });
    expect(planner.listTasks({ seriesId: task.id })).toHaveLength(1);
    await planner.updateTask(task.id, { status: 'todo' });
    await planner.updateTask(task.id, { status: 'done' });
    expect(planner.listTasks({ seriesId: task.id }).map((t) => t.status).sort()).toEqual(['done', 'todo']);
  });
});

describe('labels', () => {
  it('are lower-cased, de-duplicated and replaced as a list', async () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Fix the listing photos', labels: ['GBP', ' gbp ', '+Listings', '  '] });
    expect(task.labels).toEqual(['gbp', 'listings']);
    expect((await planner.updateTask(task.id, { labels: ['Social'] })).labels).toEqual(['social']);
    expect((await planner.updateTask(task.id, { title: 'Fix the photos' })).labels).toEqual(['social']);
  });
});

describe('project brief and journal', () => {
  it('keeps a brief on the project', () => {
    const planner = makePlanner();
    const p = planner.createProject({ name: "Rosie's", brief: 'Win back lapsed regulars.' });
    expect(p).toMatchObject({ brief: 'Win back lapsed regulars.', journal: [] });
    expect(planner.updateProject(p.id, { brief: 'Win back lapsed regulars. Measured by weeknight sales.' }).brief).toMatch(/weeknight sales/);
    expect(planner.updateProject(p.id, { name: "Rosie's Sports Bar" }).brief).toMatch(/weeknight sales/);
    expect(planner.createProject({ name: 'No brief' }).brief).toBe('');
  });

  it('takes one entry per check-in: the same key updates it', () => {
    const planner = makePlanner();
    const p = planner.createProject({ name: "Rosie's" });
    const other = planner.createProject({ name: "Pauli's" });
    const first = planner.addProjectEntry(p.id, { key: 'ck-2026-12-03', label: 'Thursday check', summary: '3 at risk', author: 'claude' });
    const again = planner.addProjectEntry(p.id, { key: 'ck-2026-12-03', label: 'Thursday check', summary: '2 at risk, 1 fixed', author: 'claude' });
    planner.addProjectEntry(other.id, { key: 'ck-2026-12-03', summary: 'Quiet week', author: 'claude' });
    expect(again.id).toBe(first.id);
    expect(planner.listProjectEntries(p.id)).toMatchObject({ total: 1, entries: [{ summary: '2 at risk, 1 fixed', label: 'Thursday check', key: 'ck-2026-12-03' }] });
    expect(planner.listProjectEntries(other.id).total).toBe(1);
  });

  it('lists newest first, pages back, and puts the newest few on the project', () => {
    const planner = makePlanner();
    const p = planner.createProject({ name: "Rosie's" });
    for (let week = 1; week <= 5; week++) {
      planner.addProjectEntry(p.id, { summary: `Week ${week}`, at: `2026-11-0${week}T15:00:00Z`, author: 'claude' });
    }
    const page = planner.listProjectEntries(p.id, { limit: 2 });
    expect(page).toMatchObject({ total: 5, entries: [{ summary: 'Week 5' }, { summary: 'Week 4' }] });
    expect(planner.listProjectEntries(p.id, { limit: 2, before: page.entries[1].at }).entries.map((e) => e.summary)).toEqual(['Week 3', 'Week 2']);
    expect(planner.store.getProject(p.id)!.journal.map((e) => e.summary)).toEqual(['Week 5', 'Week 4', 'Week 3']);
    expect(planner.listProjects().find((x) => x.id === p.id)!.journal).toHaveLength(3);
    expect(() => planner.addProjectEntry('nope', { summary: 'x', author: 'claude' })).toThrow(/No project/);
  });
});

describe('version checks', () => {
  it('counts changes to a task, and refuses a pinned write that is out of date without writing', async () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Trivia night post', notes: 'Draft' });
    expect(task.version).toBe(1);
    const edited = await planner.updateTask(task.id, { notes: 'Edited on the phone' });
    expect(edited.version).toBe(2);

    await expect(planner.updateTask(task.id, { notes: 'Overwrite' }, { ifVersion: 1 })).rejects.toMatchObject({
      status: 409,
      code: 'stale_version',
      details: { currentVersion: 2 },
      message: expect.stringContaining('version 2'),
    });
    expect(planner.getTask(task.id)).toMatchObject({ notes: 'Edited on the phone', version: 2 });

    const pinned = await planner.updateTask(task.id, { notes: 'Agreed copy' }, { ifVersion: 2 });
    expect(pinned).toMatchObject({ notes: 'Agreed copy', version: 3 });
    // No ifVersion: writes regardless, as before.
    expect((await planner.updateTask(task.id, { priority: 3 })).version).toBe(4);
  });

  it('leaves the version alone when only the log grows', () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Poster' });
    planner.addTaskNote(task.id, { text: 'Proof sent', author: 'claude' });
    expect(planner.getTask(task.id).version).toBe(1);
  });

  it('does the same for a project', () => {
    const planner = makePlanner();
    const project = planner.createProject({ name: "Rosie's", brief: 'v1' });
    expect(project.version).toBe(1);
    expect(planner.updateProject(project.id, { brief: 'v2' }).version).toBe(2);
    expect(() => planner.updateProject(project.id, { brief: 'stale' }, { ifVersion: 1 })).toThrow(/version 2/);
    expect(planner.store.getProject(project.id)!.brief).toBe('v2');
    planner.addProjectEntry(project.id, { summary: 'Quiet week', author: 'claude' });
    expect(planner.updateProject(project.id, { brief: 'v3' }, { ifVersion: 2 }).version).toBe(3);
  });
});

describe('labels typed into capture', () => {
  it('turns +word into labels and keeps the project tag', async () => {
    const planner = makePlanner();
    planner.createProject({ name: "Rosie's", tag: 'rosies' });
    const { task, parsed } = await planner.capture('Update holiday hours +GBP +listings #rosies 15m');
    expect(parsed.labels).toEqual(['gbp', 'listings']);
    expect(task).toMatchObject({ title: 'Update holiday hours', labels: ['gbp', 'listings'], estimateMin: 15 });
    expect(task!.projectId).toBeTruthy();
  });

  it('leaves numbers, sums and a lone plus alone', async () => {
    const planner = makePlanner();
    for (const line of ['Call +1 555 0100 about kegs', 'Order 2+2 cases', 'Wine + cheese night plan', 'Learn C++ basics']) {
      const { task, parsed } = await planner.capture(line);
      expect(parsed.labels, line).toBeUndefined();
      expect(task!.labels, line).toEqual([]);
    }
  });
});
