import { DatabaseSync } from 'node:sqlite';
import { UserError } from './errors.js';
import { randomUUID } from 'node:crypto';
import type { CalEvent, ChecklistItem, Contact, Link, Project, Recurrence, Settings, Task, TimeWindow } from '../shared/types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',
  priority INTEGER NOT NULL DEFAULT 2,
  estimate_min INTEGER NOT NULL DEFAULT 30,
  due_at TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  google_id TEXT UNIQUE,
  source TEXT NOT NULL DEFAULT 'local'
);
CREATE INDEX IF NOT EXISTS events_start ON events(start_at);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tag TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT 'slate',
  emoji TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  windows TEXT NOT NULL DEFAULT '[]',
  window_strict INTEGER NOT NULL DEFAULT 0,
  host_match TEXT
);
`;

/**
 * Schema changes, applied once each, in order; PRAGMA user_version counts how many a
 * database has had. Append new ones at the end and never edit one that has shipped: a
 * migration can rename, drop or backfill, not just add.
 */
const MIGRATIONS: ((db: DatabaseSync) => void)[] = [
  // 1. Everything added before migrations were versioned. Checks each column, so a
  //    database from any earlier version catches up.
  (db) => {
    const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((c) => c.name);
    const addColumns = (table: string, defs: Record<string, string>) => {
      const have = columns(table);
      for (const [name, def] of Object.entries(defs)) {
        if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      }
    };
    addColumns('events', {
      external_id: 'TEXT',
      project_id: 'TEXT',
      task_ids: "TEXT NOT NULL DEFAULT '[]'",
      ignored: 'INTEGER NOT NULL DEFAULT 0',
      outcome: 'TEXT',
    });
    addColumns('tasks', {
      project_id: 'TEXT',
      checklist: "TEXT NOT NULL DEFAULT '[]'",
      waiting_on: 'TEXT',
      follow_up_at: 'TEXT',
      links: "TEXT NOT NULL DEFAULT '[]'",
      contact: 'TEXT',
      source: 'TEXT',
      external_ref: 'TEXT',
      recurrence: 'TEXT',
      series_id: 'TEXT',
      show_from: 'TEXT',
      waiting_since: 'TEXT',
      replied_at: 'TEXT',
      reply_snippet: 'TEXT',
    });
    addColumns('projects', { links: "TEXT NOT NULL DEFAULT '[]'" });
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS events_external ON events(source, external_id) WHERE external_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS tasks_external ON tasks(source, external_ref);
      CREATE INDEX IF NOT EXISTS tasks_series ON tasks(series_id);
    `);
  },
  // 2. Scheduling rules per task, and the time actually spent on it.
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN pinned_at TEXT;
      ALTER TABLE tasks ADD COLUMN after_task_id TEXT;
      ALTER TABLE tasks ADD COLUMN min_chunk_min INTEGER;
      ALTER TABLE tasks ADD COLUMN no_split INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN actual_min INTEGER NOT NULL DEFAULT 0;
    `);
  },
  // 3. Web sessions and per-device / per-agent tokens, so each can be listed and revoked.
  (db) => {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        user_agent TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', revoked_at TEXT
      );
      CREATE TABLE tokens (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'full',
        hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT,
        oauth_client TEXT, revoked_at TEXT
      );
    `);
  },
];

export const DEFAULT_SETTINGS: Settings = {
  timezone: 'UTC',
  timezoneConfirmed: false,
  workStart: '09:00',
  workEnd: '17:00',
  workDays: [1, 2, 3, 4, 5],
  maxBlockMin: 120,
  horizonDays: 14,
  bufferMin: 0,
  bufferMinEventMin: 120,
  breaks: [],
  dailyCapMin: 0,
  gmailCapture: { starred: true, label: true },
  gmailLabel: 'Planner',
  gmailKeepLabel: 'Kept',
  rebookAfterHours: 0,
  workHours: [],
  busyMatch: [],
  ignoreMatch: [],
  ignoredSeries: [],
};

type Row = Record<string, any>;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const toTask = (r: Row): Task => ({
  id: r.id,
  title: r.title,
  notes: r.notes,
  status: r.status,
  priority: r.priority,
  estimateMin: r.estimate_min,
  dueAt: r.due_at,
  createdAt: r.created_at,
  completedAt: r.completed_at,
  projectId: r.project_id ?? null,
  checklist: parseJson<ChecklistItem[]>(r.checklist, []),
  waitingOn: r.waiting_on ?? null,
  followUpAt: r.follow_up_at ?? null,
  links: parseJson<Link[]>(r.links, []),
  contact: parseJson<Contact | null>(r.contact, null),
  source: r.source ?? null,
  externalRef: r.external_ref ?? null,
  recurrence: parseJson<Recurrence | null>(r.recurrence, null),
  seriesId: r.series_id ?? null,
  showFrom: r.show_from ?? null,
  waitingSince: r.waiting_since ?? null,
  repliedAt: r.replied_at ?? null,
  replySnippet: r.reply_snippet ?? null,
  pinnedAt: r.pinned_at ?? null,
  afterTaskId: r.after_task_id ?? null,
  minChunkMin: r.min_chunk_min ?? null,
  noSplit: !!r.no_split,
  actualMin: r.actual_min ?? 0,
});

const toEvent = (r: Row): CalEvent => ({
  id: r.id,
  title: r.title,
  notes: r.notes,
  startAt: r.start_at,
  endAt: r.end_at,
  allDay: !!r.all_day,
  taskId: r.task_id,
  googleId: r.google_id,
  externalId: r.external_id ?? null,
  source: r.source,
  // Task blocks follow their task's project; see EVENT_SELECT.
  projectId: r.effective_project_id ?? r.project_id ?? null,
  taskIds: parseJson<string[]>(r.task_ids, []),
  ignored: !!r.ignored,
  outcome: r.outcome ?? null,
});

const toProject = (r: Row): Project => ({
  id: r.id,
  name: r.name,
  tag: r.tag,
  color: r.color,
  emoji: r.emoji,
  archived: !!r.archived,
  sortOrder: r.sort_order,
  windows: parseJson<TimeWindow[]>(r.windows, []),
  windowStrict: !!r.window_strict,
  hostMatch: r.host_match ?? null,
  links: parseJson<Link[]>(r.links, []),
});

/** Events with the project they belong to: their own, else their task's (first task for a batch). */
const EVENT_SELECT = `SELECT e.*, COALESCE(e.project_id, t.project_id) AS effective_project_id
  FROM events e LEFT JOIN tasks t ON t.id = COALESCE(e.task_id, json_extract(e.task_ids, '$[0]'))`;

/** Lower case, letters/digits/dashes only: "Rosie's" -> "rosies". */
export function slugTag(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** Normalise any parseable timestamp to UTC ISO so string comparison in SQL is safe. */
export function iso(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new UserError(`Invalid date: ${value}`);
  return d.toISOString();
}

export type TaskInput = Partial<
  Pick<
    Task,
    | 'title' | 'notes' | 'priority' | 'estimateMin' | 'dueAt' | 'status' | 'projectId' | 'checklist' | 'waitingOn' | 'followUpAt'
    | 'links' | 'contact' | 'source' | 'externalRef' | 'recurrence' | 'seriesId' | 'showFrom'
    | 'pinnedAt' | 'afterTaskId' | 'minChunkMin' | 'noSplit'
  >
>;
export type EventInput = Partial<
  Pick<
    CalEvent,
    'title' | 'notes' | 'startAt' | 'endAt' | 'allDay' | 'taskId' | 'googleId' | 'externalId' | 'source' | 'projectId' | 'taskIds' | 'ignored' | 'outcome'
  >
>;
export type ProjectInput = Partial<Omit<Project, 'id'>>;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Runs `fn` in one transaction: all of it lands or none of it does. Nested calls join
   * the outer one. Synchronous only: an `await` inside would let other requests' writes
   * into the transaction.
   */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN');
    this.depth++;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth--;
    }
  }

  private depth = 0;

  /** How far this database's schema has got: the number of MIGRATIONS applied. */
  get schemaVersion(): number {
    return (this.db.prepare('PRAGMA user_version').get() as Row).user_version as number;
  }

  /** Applies the MIGRATIONS this database hasn't had yet, each in its own transaction. */
  private migrate(): void {
    for (let v = this.schemaVersion; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        MIGRATIONS[v](this.db);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  // ---- projects

  listProjects(opts: { includeArchived?: boolean } = {}): Project[] {
    const where = opts.includeArchived ? '' : 'WHERE archived = 0';
    return this.db.prepare(`SELECT * FROM projects ${where} ORDER BY sort_order, name`).all().map(toProject);
  }

  getProject(id: string): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return r ? toProject(r) : null;
  }

  getProjectByTag(tag: string): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE tag = ?').get(slugTag(tag));
    return r ? toProject(r) : null;
  }

  createProject(input: ProjectInput & { name: string }): Project {
    const id = randomUUID();
    const tag = slugTag(input.tag || input.name);
    if (!tag) throw new UserError('A project needs a name with at least one letter or digit.');
    if (this.getProjectByTag(tag)) throw new UserError(`There is already a project tagged #${tag}.`);
    const order = (this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM projects').get() as Row).n;
    this.db
      .prepare(
        `INSERT INTO projects (id, name, tag, color, emoji, archived, sort_order, windows, window_strict, host_match, links)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        tag,
        input.color ?? 'slate',
        input.emoji ?? '',
        input.archived ? 1 : 0,
        input.sortOrder ?? order,
        JSON.stringify(input.windows ?? []),
        input.windowStrict ? 1 : 0,
        input.hostMatch?.trim() || null,
        JSON.stringify(input.links ?? []),
      );
    return this.getProject(id)!;
  }

  updateProject(id: string, patch: ProjectInput): Project | null {
    const cur = this.getProject(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    const tag = slugTag(next.tag);
    if (!tag) throw new UserError('A project tag needs at least one letter or digit.');
    const clash = this.getProjectByTag(tag);
    if (clash && clash.id !== id) throw new UserError(`There is already a project tagged #${tag}.`);
    this.db
      .prepare(
        `UPDATE projects SET name = ?, tag = ?, color = ?, emoji = ?, archived = ?, sort_order = ?, windows = ?,
         window_strict = ?, host_match = ?, links = ? WHERE id = ?`,
      )
      .run(
        next.name.trim(),
        tag,
        next.color,
        next.emoji,
        next.archived ? 1 : 0,
        next.sortOrder,
        JSON.stringify(next.windows),
        next.windowStrict ? 1 : 0,
        next.hostMatch?.trim() || null,
        JSON.stringify(next.links ?? []),
        id,
      );
    return this.getProject(id);
  }

  /** Deletes a project with no tasks; archives one that has tasks so history keeps its colour. */
  removeProject(id: string): 'deleted' | 'archived' | null {
    if (!this.getProject(id)) return null;
    const used = (this.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(id) as Row).n;
    if (used > 0) {
      this.db.prepare('UPDATE projects SET archived = 1 WHERE id = ?').run(id);
      return 'archived';
    }
    this.db.prepare('UPDATE events SET project_id = NULL WHERE project_id = ?').run(id);
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return 'deleted';
  }

  // ---- tasks

  listTasks(filter: { status?: string; projectId?: string; externalRef?: string; seriesId?: string } = {}): Task[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.externalRef) {
      where.push('external_ref = ?');
      args.push(filter.externalRef);
    }
    if (filter.seriesId) {
      where.push('series_id = ?');
      args.push(filter.seriesId);
    }
    if (filter.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    if (filter.projectId) {
      where.push('project_id = ?');
      args.push(filter.projectId);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at`;
    return this.db.prepare(sql).all(...args).map(toTask);
  }

  getTask(id: string): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return r ? toTask(r) : null;
  }

  createTask(input: TaskInput & { title: string }): Task {
    const id = randomUUID();
    const status = input.status ?? 'todo';
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, notes, status, priority, estimate_min, due_at, created_at, completed_at,
           project_id, checklist, waiting_on, follow_up_at, links, contact, source, external_ref, recurrence, series_id, show_from,
           pinned_at, after_task_id, min_chunk_min, no_split)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.notes ?? '',
        status,
        input.priority ?? 2,
        input.estimateMin ?? 30,
        input.dueAt ? iso(input.dueAt) : null,
        now,
        status === 'done' ? now : null,
        input.projectId ?? null,
        JSON.stringify(input.checklist ?? []),
        input.waitingOn?.trim() || null,
        input.followUpAt ? iso(input.followUpAt) : null,
        JSON.stringify(input.links ?? []),
        input.contact ? JSON.stringify(input.contact) : null,
        input.source ?? null,
        input.externalRef?.trim() || null,
        input.recurrence ? JSON.stringify(input.recurrence) : null,
        input.seriesId ?? (input.recurrence ? id : null),
        input.showFrom ? iso(input.showFrom) : null,
        input.pinnedAt ? iso(input.pinnedAt) : null,
        input.afterTaskId ?? null,
        input.minChunkMin ?? null,
        input.noSplit ? 1 : 0,
      );
    return this.getTask(id)!;
  }

  updateTask(id: string, patch: TaskInput): Task | null {
    const cur = this.getTask(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    const dueAt = next.dueAt ? iso(next.dueAt) : null;
    const followUpAt = next.followUpAt ? iso(next.followUpAt) : null;
    const completedAt =
      next.status === 'done' ? (cur.completedAt ?? new Date().toISOString()) : null;
    this.db
      .prepare(
        `UPDATE tasks SET title = ?, notes = ?, status = ?, priority = ?, estimate_min = ?,
         due_at = ?, completed_at = ?, project_id = ?, checklist = ?, waiting_on = ?, follow_up_at = ?, links = ?,
         contact = ?, source = ?, external_ref = ?, recurrence = ?, series_id = ?, show_from = ?,
         pinned_at = ?, after_task_id = ?, min_chunk_min = ?, no_split = ? WHERE id = ?`,
      )
      .run(
        next.title,
        next.notes,
        next.status,
        next.priority,
        next.estimateMin,
        dueAt,
        completedAt,
        next.projectId ?? null,
        JSON.stringify(next.checklist ?? []),
        next.waitingOn?.trim() || null,
        followUpAt,
        JSON.stringify(next.links ?? []),
        next.contact ? JSON.stringify(next.contact) : null,
        next.source ?? null,
        next.externalRef?.trim() || null,
        next.recurrence ? JSON.stringify(next.recurrence) : null,
        // A task that starts repeating becomes the first of its own series.
        next.seriesId ?? (next.recurrence ? id : null),
        next.showFrom ? iso(next.showFrom) : null,
        next.pinnedAt ? iso(next.pinnedAt) : null,
        next.afterTaskId ?? null,
        next.minChunkMin ?? null,
        next.noSplit ? 1 : 0,
        id,
      );
    return this.getTask(id);
  }

  /** Adds minutes actually spent (a block marked done), or takes them back (un-marked). */
  addActualMinutes(id: string, minutes: number): void {
    this.db.prepare('UPDATE tasks SET actual_min = MAX(0, actual_min + ?) WHERE id = ?').run(Math.round(minutes), id);
  }

  /** Server-managed follow-up fields, kept out of TaskInput so clients can't set them. */
  setFollowUpState(id: string, state: { waitingSince?: string | null; repliedAt?: string | null; replySnippet?: string | null }): Task | null {
    const cur = this.getTask(id);
    if (!cur) return null;
    const next = { waitingSince: cur.waitingSince, repliedAt: cur.repliedAt, replySnippet: cur.replySnippet, ...state };
    this.db
      .prepare('UPDATE tasks SET waiting_since = ?, replied_at = ?, reply_snippet = ? WHERE id = ?')
      .run(next.waitingSince, next.repliedAt, next.replySnippet, id);
    return this.getTask(id);
  }

  deleteTask(id: string): boolean {
    return this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes > 0;
  }

  // ---- events

  /** Events overlapping [from, to). Both bounds optional. */
  listEvents(range: { from?: string; to?: string } = {}): CalEvent[] {
    const from = range.from ? iso(range.from) : '0000';
    const to = range.to ? iso(range.to) : '9999';
    return this.db
      .prepare(`${EVENT_SELECT} WHERE e.end_at > ? AND e.start_at < ? ORDER BY e.start_at`)
      .all(from, to)
      .map(toEvent);
  }

  getEvent(id: string): CalEvent | null {
    const r = this.db.prepare(`${EVENT_SELECT} WHERE e.id = ?`).get(id);
    return r ? toEvent(r) : null;
  }

  getEventByExternalId(source: CalEvent['source'], externalId: string): CalEvent | null {
    const r = this.db.prepare(`${EVENT_SELECT} WHERE e.source = ? AND e.external_id = ?`).get(source, externalId);
    return r ? toEvent(r) : null;
  }

  getEventByGoogleId(googleId: string): CalEvent | null {
    const r = this.db.prepare(`${EVENT_SELECT} WHERE e.google_id = ?`).get(googleId);
    return r ? toEvent(r) : null;
  }

  /** Blocks that include this task: its own blocks and batches it belongs to. */
  blocksForTask(taskId: string, range: { from?: string } = {}): CalEvent[] {
    const from = range.from ? iso(range.from) : '0000';
    return this.db
      .prepare(
        `${EVENT_SELECT} WHERE e.end_at > ? AND (e.task_id = ? OR EXISTS (SELECT 1 FROM json_each(e.task_ids) WHERE value = ?))
         ORDER BY e.start_at`,
      )
      .all(from, taskId, taskId)
      .map(toEvent);
  }

  createEvent(input: EventInput & { title: string; startAt: string; endAt: string }): CalEvent {
    const id = randomUUID();
    const startAt = iso(input.startAt);
    const endAt = iso(input.endAt);
    if (endAt <= startAt) throw new UserError('An event must end after it starts.');
    this.db
      .prepare(
        `INSERT INTO events (id, title, notes, start_at, end_at, all_day, task_id, google_id, external_id, source,
           project_id, task_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.notes ?? '',
        startAt,
        endAt,
        input.allDay ? 1 : 0,
        input.taskId ?? null,
        input.googleId ?? null,
        input.externalId ?? null,
        input.source ?? 'local',
        input.projectId ?? null,
        JSON.stringify(input.taskIds ?? []),
      );
    return this.getEvent(id)!;
  }

  updateEvent(id: string, patch: EventInput): CalEvent | null {
    const cur = this.getEvent(id);
    if (!cur) return null;
    // A block's effective project comes from its task; only store one set directly.
    const ownProject = 'projectId' in patch ? (patch.projectId ?? null) : this.ownProjectId(id);
    const next = { ...cur, ...patch };
    const startAt = iso(next.startAt);
    const endAt = iso(next.endAt);
    if (endAt <= startAt) throw new UserError('An event must end after it starts.');
    this.db
      .prepare(
        `UPDATE events SET title = ?, notes = ?, start_at = ?, end_at = ?, all_day = ?,
         task_id = ?, google_id = ?, external_id = ?, source = ?, project_id = ?, task_ids = ?, ignored = ?, outcome = ? WHERE id = ?`,
      )
      .run(
        next.title,
        next.notes,
        startAt,
        endAt,
        next.allDay ? 1 : 0,
        next.taskId,
        next.googleId,
        next.externalId,
        next.source,
        ownProject,
        JSON.stringify(next.taskIds ?? []),
        next.ignored ? 1 : 0,
        next.outcome ?? null,
        id,
      );
    return this.getEvent(id);
  }

  private ownProjectId(eventId: string): string | null {
    const r = this.db.prepare('SELECT project_id FROM events WHERE id = ?').get(eventId) as Row | undefined;
    return r?.project_id ?? null;
  }

  deleteEvent(id: string): boolean {
    return this.db.prepare('DELETE FROM events WHERE id = ?').run(id).changes > 0;
  }

  // ---- settings and other key/value state

  /** Seals values passed to setSecret; set when SESSION_SECRET is (see Sealer). */
  sealer: { seal(value: unknown): { enc: string }; open<T>(sealed: { enc: string }): T | null } | null = null;

  /** A secret (Google tokens): sealed at rest when a sealer is set. Plain ones from before are sealed on first read. */
  getSecret<T>(key: string): T | null {
    const raw = this.getValue<T | { enc: string }>(key);
    if (raw && typeof raw === 'object' && 'enc' in raw) return this.sealer ? this.sealer.open<T>(raw) : null;
    if (raw && this.sealer) this.setSecret(key, raw);
    return raw as T | null;
  }

  setSecret(key: string, value: unknown): void {
    this.setValue(key, value && this.sealer ? this.sealer.seal(value) : value);
  }

  getValue<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return r ? (JSON.parse(r.value) as T) : null;
  }

  setValue(key: string, value: unknown): void {
    if (value === null || value === undefined) {
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      return;
    }
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  getSettings(): Settings {
    return { ...DEFAULT_SETTINGS, ...(this.getValue<Partial<Settings>>('settings') ?? {}) };
  }

  setSettings(patch: Partial<Settings>): Settings {
    // Setting a timezone on purpose is confirming it.
    if (patch.timezone && patch.timezoneConfirmed === undefined) patch = { ...patch, timezoneConfirmed: true };
    const next = { ...this.getSettings(), ...patch };
    this.setValue('settings', next);
    return next;
  }
}
