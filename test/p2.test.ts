import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { syncDevice } from '../src/server/device.js';

function makePlanner() {
  const { planner } = createApp({
    dbPath: ':memory:',
    auth: { secret: 'test', secureCookies: false },
    google: { clientId: undefined, clientSecret: undefined, redirectUri: 'x' },
  });
  planner.setSettings({ timezone: 'America/New_York', workDays: [1, 2, 3, 4, 5, 6, 7], workStart: '00:00', workEnd: '23:59' });
  return planner;
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

async function pastBlock(planner: ReturnType<typeof makePlanner>, estimateMin: number, blockMin: number) {
  const task = planner.createTask({ title: 'Write proposal', estimateMin });
  const start = Date.now() - 3 * 3600_000;
  const [block] = await planner.apply([
    { taskId: task.id, startAt: new Date(start).toISOString(), endAt: new Date(start + blockMin * 60_000).toISOString() },
  ]);
  return { task, block };
}

describe('mark_block', () => {
  it('done takes the block off the estimate, and completes the task when nothing is left', async () => {
    const planner = makePlanner();
    const { task, block } = await pastBlock(planner, 120, 60);
    expect(planner.blocksToReview().map((b) => b.id)).toEqual([block.id]);

    const r = await planner.markBlock(block.id, 'done');
    expect(r.block.outcome).toBe('done');
    expect(r.tasks[0]).toMatchObject({ estimateMin: 60, status: 'todo' });
    expect(planner.blocksToReview()).toEqual([]);

    const second = await planner.apply([{ taskId: task.id, startAt: hoursAgo(2), endAt: hoursAgo(1) }]);
    const done = await planner.markBlock(second[0].id, 'done');
    expect(done.tasks[0].status).toBe('done');

    // Changing your mind gives the task back.
    const undone = await planner.markBlock(second[0].id, 'missed');
    expect(undone.tasks[0]).toMatchObject({ status: 'todo', estimateMin: 60 });
  });

  it('missed keeps the record and proposes new time for the work', async () => {
    const planner = makePlanner();
    const { task, block } = await pastBlock(planner, 60, 60);
    const r = await planner.markBlock(block.id, 'missed');
    expect(r.block.outcome).toBe('missed');
    expect(r.tasks[0]).toMatchObject({ id: task.id, estimateMin: 60, status: 'todo' });
    expect(r.replan!.blocks).toHaveLength(1);
    expect(Date.parse(r.replan!.blocks[0].startAt)).toBeGreaterThanOrEqual(Date.now() - 60_000);
    await expect(planner.markBlock(block.id, 'missed')).rejects.toThrow(/already/);
  });

  it('done on a Quick batch completes every task in it', async () => {
    const planner = makePlanner();
    const a = planner.createTask({ title: 'Reply to Ryan', estimateMin: 10 });
    const b = planner.createTask({ title: 'Pay invoice', estimateMin: 10 });
    const [batch] = await planner.apply([{ taskIds: [a.id, b.id], startAt: hoursAgo(2), endAt: hoursAgo(1.5) }]);
    const r = await planner.markBlock(batch.id, 'done');
    expect(r.tasks.map((t) => t.status)).toEqual(['done', 'done']);
  });

  it('finish completes the task even with estimate left, and releases its other future blocks', async () => {
    const planner = makePlanner();
    const { task, block } = await pastBlock(planner, 180, 60);
    const later = await planner.apply([{ taskId: task.id, startAt: hoursAgo(-2), endAt: hoursAgo(-3) }]);
    const r = await planner.markBlock(block.id, 'done', { finish: true });
    expect(r.tasks[0]).toMatchObject({ status: 'done', estimateMin: 180 });
    expect(r.block.outcome).toBe('done');
    expect(planner.listEvents({}).map((e) => e.id)).not.toContain(later[0].id);
  });

  it('ticking an upcoming block keeps that block as the record', async () => {
    const planner = makePlanner();
    const task = planner.createTask({ title: 'Paint trim', estimateMin: 60 });
    const [soon] = await planner.apply([{ taskId: task.id, startAt: hoursAgo(-1), endAt: hoursAgo(-2) }]);
    const r = await planner.markBlock(soon.id, 'done', { finish: true });
    expect(r.tasks[0].status).toBe('done');
    expect(r.block).toMatchObject({ id: soon.id, outcome: 'done' });
    expect(planner.listEvents({}).map((e) => e.id)).toContain(soon.id);
  });

  it('clear undoes a done and forgets a missed', async () => {
    const planner = makePlanner();
    const { task, block } = await pastBlock(planner, 120, 60);
    await planner.markBlock(block.id, 'done');
    const undone = await planner.markBlock(block.id, 'clear');
    expect(undone.block.outcome).toBeNull();
    expect(undone.tasks[0]).toMatchObject({ id: task.id, status: 'todo', estimateMin: 120 });
    expect(planner.blocksToReview().map((b) => b.id)).toEqual([block.id]);

    await planner.markBlock(block.id, 'done', { finish: true });
    const reopened = await planner.markBlock(block.id, 'clear');
    expect(reopened.tasks[0]).toMatchObject({ status: 'todo', estimateMin: 120 });

    await planner.markBlock(block.id, 'missed');
    const forgot = await planner.markBlock(block.id, 'clear');
    expect(forgot.block.outcome).toBeNull();
    expect(forgot.replan).toBeNull();
    await expect(planner.markBlock(block.id, 'clear')).rejects.toThrow(/not marked/);
  });

  it('refuses events that are not task blocks', async () => {
    const planner = makePlanner();
    const e = await planner.createEvent({ title: 'Lunch', startAt: hoursAgo(2), endAt: hoursAgo(1) });
    await expect(planner.markBlock(e.id, 'done')).rejects.toThrow(/task blocks/);
  });
});

describe('rebooking unmarked blocks', () => {
  it('does nothing until rebookAfterHours is set', async () => {
    const planner = makePlanner();
    await pastBlock(planner, 60, 60);
    expect(await planner.rebookUnmarked()).toEqual({ missed: [], booked: [] });
  });

  it('marks blocks unmarked for that long as missed and books new time for them', async () => {
    const planner = makePlanner();
    planner.setSettings({ timezoneConfirmed: true, rebookAfterHours: 2 });
    const { task, block } = await pastBlock(planner, 60, 60); // ended 2 hours ago
    const recent = planner.createTask({ title: 'Recent', estimateMin: 30 });
    await planner.apply([{ taskId: recent.id, startAt: hoursAgo(1.5), endAt: hoursAgo(1) }]); // not yet 2 hours

    const r = await planner.rebookUnmarked();
    expect(r.missed.map((b) => b.id)).toEqual([block.id]);
    expect(r.booked).toHaveLength(1);
    expect(r.booked[0]).toMatchObject({ taskId: task.id });
    expect(Date.parse(r.booked[0].startAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(planner.blocksToReview().map((b) => b.title)).toEqual(['Recent']);

    // Already handled: a second pass changes nothing.
    expect(await planner.rebookUnmarked()).toEqual({ missed: [], booked: [] });
  });
});

describe('calendar sources', () => {
  it('reports the device calendar as the source once a device has synced', async () => {
    const planner = makePlanner();
    expect(planner.calendarSources()).toMatchObject({ sourceOfTruth: 'none', device: { lastSyncAt: null } });
    await syncDevice(planner, { from: hoursAgo(24), to: hoursAgo(-24), events: [] });
    const s = planner.calendarSources();
    expect(s.sourceOfTruth).toBe('device');
    expect(s.device.minutesAgo).toBe(0);
    expect(s.google.connected).toBe(false);
  });
});

describe('one calendar bridge', () => {
  const window = () => ({ from: hoursAgo(24), to: hoursAgo(-24) });
  const mac = { id: 'mac-1', name: "Connor's Mac" };
  const phone = { id: 'phone-1', name: 'iPhone' };

  it('refuses a second device while the first keeps syncing, until it takes over', async () => {
    const planner = makePlanner();
    await syncDevice(planner, { ...window(), device: mac, events: [] });
    await expect(syncDevice(planner, { ...window(), device: phone, events: [] })).rejects.toMatchObject({
      status: 409,
      code: 'other_bridge',
      details: { bridge: { name: "Connor's Mac" } },
    });
    // The same device keeps going, and an app too old to say which device it is isn't checked.
    await syncDevice(planner, { ...window(), device: mac, events: [] });
    await syncDevice(planner, { ...window(), events: [] });

    await syncDevice(planner, { ...window(), device: phone, takeOver: true, events: [] });
    expect(planner.calendarSources().device.name).toBe('iPhone');
    await expect(syncDevice(planner, { ...window(), device: mac, events: [] })).rejects.toMatchObject({ code: 'other_bridge' });
  });

  it('lets another device take over once the bridge has gone quiet', async () => {
    const planner = makePlanner();
    await syncDevice(planner, { ...window(), device: mac, events: [] });
    planner.store.setValue('device_bridge', { ...mac, at: hoursAgo(72) });
    await syncDevice(planner, { ...window(), device: phone, events: [] });
    expect(planner.calendarSources().device.name).toBe('iPhone');
  });

  it('refuses device calendars while Google Calendar is connected, and Google replaces the mirror', async () => {
    const planner = makePlanner();
    await syncDevice(planner, {
      ...window(),
      device: mac,
      events: [{ externalId: 'x1', title: 'Dentist', startAt: hoursAgo(-2), endAt: hoursAgo(-3) }],
    });
    expect(planner.listEvents({}).filter((e) => e.source === 'device')).toHaveLength(1);

    const status = planner.google.status();
    vi.spyOn(planner.google, 'status').mockReturnValue({ ...status, connected: true });
    await expect(syncDevice(planner, { ...window(), device: mac, events: [] })).rejects.toMatchObject({ code: 'google_connected' });

    expect(planner.dropDeviceMirror()).toBe(1);
    expect(planner.listEvents({}).filter((e) => e.source === 'device')).toEqual([]);
    expect(planner.calendarSources().device).toMatchObject({ lastSyncAt: null, name: null });
  });
});
