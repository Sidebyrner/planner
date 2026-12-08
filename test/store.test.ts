import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../src/server/store.js';

describe('schema migrations', () => {
  it('brings a database from before versioning up to date, once', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'planner-')), 'old.db');
    const old = new DatabaseSync(path);
    // The very first schema: no projects, checklists, outcomes or anything added since.
    old.exec(`
      CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo',
        priority INTEGER NOT NULL DEFAULT 2, estimate_min INTEGER NOT NULL DEFAULT 30, due_at TEXT, created_at TEXT NOT NULL, completed_at TEXT);
      CREATE TABLE events (id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', start_at TEXT NOT NULL, end_at TEXT NOT NULL,
        all_day INTEGER NOT NULL DEFAULT 0, task_id TEXT, google_id TEXT UNIQUE, source TEXT NOT NULL DEFAULT 'local');
      INSERT INTO tasks (id, title, created_at) VALUES ('t1', 'Old task', '2026-01-01T00:00:00.000Z');
    `);
    old.close();

    const store = new Store(path);
    expect(store.schemaVersion).toBe(6);
    expect(store.getTask('t1')).toMatchObject({ title: 'Old task', checklist: [], projectId: null });
    // Labels, the activity log, briefs and journals arrive on an old database with nothing lost.
    expect(store.getTask('t1')).toMatchObject({ labels: [], activity: [], activityCount: 0, version: 1 });
    store.addTaskNote({ taskId: 't1', text: 'Still here', author: 'user' });
    expect(store.createProject({ name: 'House' })).toMatchObject({ brief: '', journal: [], version: 1 });
    const version = store.schemaVersion;
    store.db.close();
    const again = new Store(path);
    expect(again.schemaVersion).toBe(version);
    expect(again.getTask('t1')!.activity.map((n) => n.text)).toEqual(['Still here']);
  });
});

describe('transactions', () => {
  it('rolls back everything when any part fails, and nested calls join the outer one', () => {
    const store = new Store(':memory:');
    expect(() =>
      store.transaction(() => {
        store.createTask({ title: 'Kept?' });
        store.transaction(() => store.createTask({ title: 'Inner' }));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.listTasks({})).toEqual([]);

    store.transaction(() => store.createTask({ title: 'Saved' }));
    expect(store.listTasks({}).map((t) => t.title)).toEqual(['Saved']);
  });
});
