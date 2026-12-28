import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { backupDatabase, backupIfDue, listBackups } from '../src/server/backup.js';
import { exportData, importData } from '../src/server/export.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'planner-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeApp(backup?: { dir: string; keep: number }) {
  return createApp({
    dbPath: ':memory:',
    auth: { secret: 'test', secureCookies: false },
    google: { clientId: 'id', clientSecret: 'secret', redirectUri: 'x' },
    backup,
  });
}

async function seed(planner: ReturnType<typeof makeApp>['planner']) {
  planner.setSettings({ timezone: 'America/New_York', workStart: '08:00' });
  const project = planner.createProject({ name: 'House', color: 'teal' });
  const task = planner.createTask({ title: 'Fix the gutter', projectId: project.id, checklist: [{ id: 'a', text: 'Ladder', done: true }] });
  const event = await planner.createEvent({ title: 'Gutter block', startAt: '2026-12-01T15:00:00Z', endAt: '2026-12-01T16:00:00Z', taskId: task.id });
  planner.store.setFollowUpState(task.id, { waitingSince: '2026-11-20T00:00:00.000Z' });
  planner.addTaskNote(task.id, { text: 'Ladder borrowed from next door', author: 'user' });
  planner.addProjectEntry(project.id, { summary: 'Gutters before the first frost', key: 'ck-1', author: 'claude' });
  // What a connected Google account leaves behind.
  planner.store.setValue('google_tokens', { access_token: 'SECRET-AT', refresh_token: 'SECRET-RT', scope: 's' });
  planner.store.setValue('gmail_tokens', { access_token: 'SECRET-GM', refresh_token: 'SECRET-GR', scope: 's' });
  planner.store.setValue('gmail_app_states', { 'gmail.app.SECRET-STATE': Date.now() + 60_000 });
  return { project, task, event };
}

describe('backups', () => {
  it('writes a readable copy of the database', async () => {
    const { planner } = makeApp();
    await seed(planner);
    const { path, file } = backupDatabase(planner.store, { dir, keep: 14 }, new Date('2026-11-29T03:15:00Z'));
    expect(file).toBe('planner-2026-11-29T031500Z.db');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const copy = new DatabaseSync(path, { readOnly: true });
    expect((copy.prepare('SELECT title FROM tasks').all() as any[]).map((r) => r.title)).toEqual(['Fix the gutter']);
    expect((copy.prepare('PRAGMA integrity_check').get() as any).integrity_check).toBe('ok');
    copy.close();
  });

  it('keeps only the newest N', () => {
    const { planner } = makeApp();
    const day = (n: number) => new Date(Date.UTC(2026, 10, n, 3));
    for (let n = 1; n <= 5; n++) backupDatabase(planner.store, { dir, keep: 3 }, day(n));
    expect(listBackups(dir)).toEqual(['planner-2026-11-03T030000Z.db', 'planner-2026-11-04T030000Z.db', 'planner-2026-11-05T030000Z.db']);
    // Two in the same second don't collide, and the later one is kept.
    const again = backupDatabase(planner.store, { dir, keep: 3 }, day(5));
    expect(again.file).toBe('planner-2026-11-05T030000Z-2.db');
    expect(listBackups(dir).at(-1)).toBe(again.file);
    expect(readdirSync(dir)).toHaveLength(3);
  });

  it('runs once a day on the hourly check', () => {
    const { planner } = makeApp();
    const cfg = { dir, keep: 14 };
    const at = (iso: string) => new Date(iso);
    expect(backupIfDue(planner.store, cfg, at('2026-11-29T14:00:00'))).not.toBeNull(); // none yet
    expect(backupIfDue(planner.store, cfg, at('2026-11-29T15:00:00'))).toBeNull();
    expect(backupIfDue(planner.store, cfg, at('2026-11-30T03:00:00'))).not.toBeNull(); // night
    expect(backupIfDue(planner.store, cfg, at('2026-11-30T04:00:00'))).toBeNull();
    expect(backupIfDue(planner.store, cfg, at('2026-12-01T03:00:00'))).not.toBeNull();
    expect(listBackups(dir)).toHaveLength(3);
  });
});

describe('export and import', () => {
  it('leaves out Google and Gmail tokens and sign-in state', async () => {
    const { planner } = makeApp();
    await seed(planner);
    const data = exportData(planner.store);
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/SECRET|access_token|refresh_token|gmail_app_states/);
    expect(data.tasks).toHaveLength(1);
    expect(data.events).toHaveLength(1);
    expect(data.projects).toHaveLength(1);
    expect(data.settings.timezone).toBe('America/New_York');
  });

  it('round trips into a fresh database', async () => {
    const a = makeApp().planner;
    const { project, task, event } = await seed(a);
    const data = JSON.parse(JSON.stringify(exportData(a.store)));

    const b = makeApp().planner;
    expect(importData(b.store, data)).toMatchObject({ projects: 1, tasks: 1, events: 1, task_notes: 1, project_entries: 1 });
    expect(b.store.getTask(task.id)).toEqual(a.store.getTask(task.id));
    expect(b.store.getEvent(event.id)).toEqual(a.store.getEvent(event.id));
    expect(b.store.getProject(project.id)).toEqual(a.store.getProject(project.id));
    expect(b.getSettings()).toEqual(a.getSettings());
    expect(b.store.getValue('google_tokens')).toBeNull();
    expect(exportData(b.store, new Date(data.exportedAt))).toEqual(data);
  });

  it('still loads an export from before notes and journals existed', async () => {
    const a = makeApp().planner;
    const { task } = await seed(a);
    const { task_notes: _n, project_entries: _e, ...old } = JSON.parse(JSON.stringify(exportData(a.store)));
    const b = makeApp().planner;
    expect(importData(b.store, old)).toMatchObject({ tasks: 1, task_notes: 0, project_entries: 0 });
    expect(b.store.getTask(task.id)).toMatchObject({ title: 'Fix the gutter', activity: [], activityCount: 0 });
  });

  it('refuses to import over existing data unless asked to replace it', async () => {
    const a = makeApp().planner;
    await seed(a);
    const data = exportData(a.store);
    const b = makeApp().planner;
    b.createTask({ title: 'Already here' });
    expect(() => importData(b.store, data)).toThrow(/already has data/);
    expect(b.listTasks().map((t) => t.title)).toEqual(['Already here']);
    importData(b.store, data, { replace: true });
    expect(b.listTasks().map((t) => t.title)).toEqual(['Fix the gutter']);
  });

  it('is all or nothing', () => {
    const b = makeApp().planner;
    const bad = { ...exportData(makeApp().planner.store), tasks: [{ id: 't1', title: 'ok', created_at: 'x' }, { id: 't1', title: 'dup', created_at: 'x' }] };
    expect(() => importData(b.store, bad as any)).toThrow();
    expect(b.listTasks()).toEqual([]);
  });

  describe('over HTTP', () => {
    let server: Server;
    let base: string;
    const backupDir = () => join(dir, 'backups');
    beforeEach(async () => {
      const { app, planner } = makeApp({ dir: backupDir(), keep: 14 });
      await seed(planner);
      server = app.listen(0);
      await new Promise((r) => server.once('listening', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(() => new Promise((r) => server.close(r)));

    it('exports, refuses a clash, replaces, and backs up on demand', async () => {
      const res = await fetch(`${base}/api/export`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="planner-export-/);
      const data = await res.json();
      expect(JSON.stringify(data)).not.toMatch(/SECRET/);

      const post = (q = '') =>
        fetch(`${base}/api/import${q}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
      expect((await post()).status).toBe(409);
      const ok = await post('?replace=true');
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ imported: { tasks: 1, events: 1, projects: 1 } });

      const backup = await fetch(`${base}/api/backup`, { method: 'POST' });
      expect(backup.status).toBe(200);
      expect(listBackups(backupDir())).toEqual([(await backup.json()).file]);
    });
  });
});
