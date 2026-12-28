import { DatabaseSync } from 'node:sqlite';
import { UserError } from './errors.js';
import { randomUUID } from 'node:crypto';
import { RECENT_ENTRIES, type CalEvent, type ChecklistItem, type Contact, type Link, type Project, type ProjectEntry, type Recurrence, type Settings, type Task, type TaskNote, type TimeWindow } from '../shared/types.js';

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
  // 4. Labels on tasks, a brief on projects, and two append-only logs: a task's activity and a
  //    project's journal. To go back to an older build, first set any 'someday' task to 'todo';
  //    the older build ignores the rest.
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN labels TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE projects ADD COLUMN brief TEXT NOT NULL DEFAULT '';
      CREATE TABLE task_notes (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        key TEXT, at TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL
      );
      CREATE INDEX task_notes_task ON task_notes(task_id, at);
      CREATE UNIQUE INDEX task_notes_key ON task_notes(task_id, key) WHERE key IS NOT NULL;
      CREATE TABLE project_entries (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key TEXT, at TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL, author TEXT NOT NULL
      );
      CREATE INDEX project_entries_project ON project_entries(project_id, at);
      CREATE UNIQUE INDEX project_entries_key ON project_entries(project_id, key) WHERE key IS NOT NULL;
    `);
  },
  // 5. A change counter on tasks and projects, so a writer can say "only if nobody changed it since I read it".
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE projects ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
    `);
  },
  // 6. "Show as free": set in Planner (free) or by the source calendar (source_free).
  (db) => {
    db.exec(`
      ALTER TABLE events ADD COLUMN free INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE events ADD COLUMN source_free INTEGER NOT NULL DEFAULT 0;
    `);
  },
  // 7. Plan My Year (see year.ts): areas of life, and one plan a year with its answers, goals and
  //    pace. Also a task's first estimate, kept once done blocks start taking minutes off it.
  //    Dates here are local days ("2027-03-01"), not instants; weeks are named by their Monday.
  (db) => {
    db.exec(`
      CREATE TABLE areas (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'slate', emoji TEXT NOT NULL DEFAULT '',
        sort_order INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
        steady_min INTEGER NOT NULL DEFAULT 180, updated_at TEXT NOT NULL
      );
      CREATE TABLE year_plans (
        year INTEGER PRIMARY KEY, max_push INTEGER NOT NULL DEFAULT 2, leave_empty_pct INTEGER NOT NULL DEFAULT 50,
        waking_start TEXT NOT NULL DEFAULT '07:00', waking_end TEXT NOT NULL DEFAULT '22:00',
        show_slots INTEGER NOT NULL DEFAULT 1, usual_week TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE year_answers (
        year INTEGER NOT NULL, key TEXT NOT NULL, value TEXT, skipped INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'app', answered_at TEXT NOT NULL, PRIMARY KEY (year, key)
      );
      CREATE TABLE year_items (
        id TEXT PRIMARY KEY, year INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'this_year',
        title TEXT NOT NULL, why TEXT NOT NULL DEFAULT '', area_id TEXT REFERENCES areas(id) ON DELETE SET NULL,
        finish_line TEXT NOT NULL DEFAULT '', start_date TEXT, end_date TEXT, slot TEXT, needed_min INTEGER,
        first_step TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'me',
        event_id TEXT, asked_step TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX year_items_year ON year_items(year, kind);
      CREATE TABLE year_pace (
        year INTEGER NOT NULL, area_id TEXT NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
        week_start TEXT NOT NULL, level INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'me',
        PRIMARY KEY (year, area_id, week_start)
      );
      CREATE TABLE year_weeks (
        week_start TEXT PRIMARY KEY, focus_item_id TEXT, focus TEXT, fit TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE year_cards (
        id TEXT PRIMARY KEY, day TEXT NOT NULL, item_id TEXT NOT NULL, title TEXT NOT NULL, response TEXT NOT NULL,
        start_at TEXT, end_at TEXT, event_id TEXT, responded_at TEXT NOT NULL
      );
      CREATE INDEX year_cards_day ON year_cards(day);
      CREATE TABLE year_dates (
        source TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
        counts TEXT, PRIMARY KEY (source, id)
      );
      ALTER TABLE projects ADD COLUMN area_id TEXT REFERENCES areas(id) ON DELETE SET NULL;
      ALTER TABLE tasks ADD COLUMN goal_id TEXT REFERENCES year_items(id) ON DELETE SET NULL;
      ALTER TABLE tasks ADD COLUMN first_estimate_min INTEGER;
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
  freeSeries: [],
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
  firstEstimateMin: r.first_estimate_min ?? null,
  goalId: r.goal_id ?? null,
  labels: parseJson<string[]>(r.labels, []),
  version: r.version ?? 1,
  // Filled in by Store.withActivity.
  activity: [],
  activityCount: 0,
});

const toNote = (r: Row): TaskNote => ({
  id: r.id,
  taskId: r.task_id,
  at: r.at,
  author: r.author,
  text: r.text,
  ...(r.key ? { key: r.key } : {}),
});

const toEntry = (r: Row): ProjectEntry => ({
  id: r.id,
  at: r.at,
  label: r.label,
  summary: r.summary,
  author: r.author,
  ...(r.key ? { key: r.key } : {}),
});

/** Lower case, no spaces, no repeats: "GBP", " gbp " and "+gbp" are one label. */
export function cleanLabels(labels: string[] | undefined | null): string[] {
  return [...new Set((labels ?? []).map((l) => slugTag(l.replace(/^\+/, ''))).filter(Boolean))];
}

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
  free: !!r.free,
  calendarFree: !!r.source_free,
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
  brief: r.brief ?? '',
  areaId: r.area_id ?? null,
  version: r.version ?? 1,
  // Filled in by Store.withJournal.
  journal: [],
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
    | 'pinnedAt' | 'afterTaskId' | 'minChunkMin' | 'noSplit' | 'labels' | 'goalId'
  >
>;
export type EventInput = Partial<
  Pick<
    CalEvent,
    'title' | 'notes' | 'startAt' | 'endAt' | 'allDay' | 'taskId' | 'googleId' | 'externalId' | 'source' | 'projectId' | 'taskIds' | 'ignored' | 'free' | 'calendarFree' | 'outcome'
  >
>;
export type ProjectInput = Partial<Omit<Project, 'id' | 'journal' | 'version'>>;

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
    return this.withJournal(this.db.prepare(`SELECT * FROM projects ${where} ORDER BY sort_order, name`).all().map(toProject));
  }

  getProject(id: string): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return r ? this.withJournal([toProject(r)])[0] : null;
  }

  getProjectByTag(tag: string): Project | null {
    const r = this.db.prepare('SELECT * FROM projects WHERE tag = ?').get(slugTag(tag));
    return r ? this.withJournal([toProject(r)])[0] : null;
  }

  /** Puts each project's newest journal entries on it, in one query. */
  private withJournal(projects: Project[]): Project[] {
    if (!projects.length) return projects;
    const one = projects.length === 1 ? projects[0].id : null;
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.project_id ORDER BY e.at DESC, e.rowid DESC) AS rn
           FROM project_entries e ${one ? 'WHERE e.project_id = ?' : ''}
         ) WHERE rn <= ${RECENT_ENTRIES} ORDER BY at DESC, rn`,
      )
      .all(...(one ? [one] : [])) as Row[];
    if (!rows.length) return projects;
    const byId = new Map(projects.map((p) => [p.id, p]));
    for (const r of rows) byId.get(r.project_id)?.journal.push(toEntry(r));
    return projects;
  }

  /**
   * Adds a journal entry. With a key, an entry of that project already carrying it is
   * replaced (a rerun of the same check-in updates its summary instead of adding a second).
   */
  addProjectEntry(input: { projectId: string; summary: string; label?: string; key?: string | null; at?: string; author: ProjectEntry['author'] }): ProjectEntry {
    const at = input.at ? iso(input.at) : new Date().toISOString();
    const key = input.key?.trim() || null;
    const existing = key ? (this.db.prepare('SELECT id FROM project_entries WHERE project_id = ? AND key = ?').get(input.projectId, key) as Row | undefined) : undefined;
    const id = existing?.id ?? randomUUID();
    if (existing) {
      this.db
        .prepare('UPDATE project_entries SET summary = ?, label = ?, author = ?, at = ? WHERE id = ?')
        .run(input.summary, input.label ?? '', input.author, at, id);
    } else {
      this.db
        .prepare('INSERT INTO project_entries (id, project_id, key, at, label, summary, author) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, input.projectId, key, at, input.label ?? '', input.summary, input.author);
    }
    return toEntry(this.db.prepare('SELECT * FROM project_entries WHERE id = ?').get(id) as Row);
  }

  /** A project's journal, newest first. `before` pages back: entries dated earlier than it. */
  listProjectEntries(projectId: string, opts: { limit?: number; before?: string } = {}): { total: number; entries: ProjectEntry[] } {
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM project_entries WHERE project_id = ?').get(projectId) as Row).n as number;
    const entries = this.db
      .prepare('SELECT * FROM project_entries WHERE project_id = ? AND at < ? ORDER BY at DESC, rowid DESC LIMIT ?')
      .all(projectId, opts.before ? iso(opts.before) : '9999', opts.limit ?? 10)
      .map(toEntry);
    return { total, entries };
  }

  createProject(input: ProjectInput & { name: string }): Project {
    const id = randomUUID();
    const tag = slugTag(input.tag || input.name);
    if (!tag) throw new UserError('A project needs a name with at least one letter or digit.');
    if (this.getProjectByTag(tag)) throw new UserError(`There is already a project tagged #${tag}.`);
    const order = (this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM projects').get() as Row).n;
    this.db
      .prepare(
        `INSERT INTO projects (id, name, tag, color, emoji, archived, sort_order, windows, window_strict, host_match, links, brief, area_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        input.brief ?? '',
        input.areaId ?? null,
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
         window_strict = ?, host_match = ?, links = ?, brief = ?, area_id = ?, version = version + 1 WHERE id = ?`,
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
        next.brief ?? '',
        next.areaId ?? null,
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
    return this.withActivity(this.db.prepare(sql).all(...args).map(toTask));
  }

  getTask(id: string): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return r ? this.withActivity([toTask(r)])[0] : null;
  }

  /** Puts each task's newest log entries and its entry count on it, in one query. */
  private withActivity(tasks: Task[]): Task[] {
    if (!tasks.length) return tasks;
    const one = tasks.length === 1 ? tasks[0].id : null;
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT n.*, ROW_NUMBER() OVER (PARTITION BY n.task_id ORDER BY n.at DESC, n.rowid DESC) AS rn,
                  COUNT(*) OVER (PARTITION BY n.task_id) AS total
           FROM task_notes n ${one ? 'WHERE n.task_id = ?' : ''}
         ) WHERE rn <= ${RECENT_ENTRIES} ORDER BY at DESC, rn`,
      )
      .all(...(one ? [one] : [])) as Row[];
    if (!rows.length) return tasks;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const r of rows) {
      const task = byId.get(r.task_id);
      if (!task) continue;
      task.activity.push(toNote(r));
      task.activityCount = r.total;
    }
    return tasks;
  }

  /**
   * Adds an entry to a task's activity log. Sending the same `id` again changes nothing (an
   * offline change replayed twice); with a `key`, the entry of that task already carrying it
   * is replaced (a rerun of the same check).
   */
  addTaskNote(input: { taskId: string; text: string; author: TaskNote['author']; key?: string | null; id?: string; at?: string }): TaskNote {
    const get = (id: string) => this.db.prepare('SELECT * FROM task_notes WHERE id = ?').get(id) as Row | undefined;
    const sent = input.id ? get(input.id) : undefined;
    if (sent) return toNote(sent);
    const at = input.at ? iso(input.at) : new Date().toISOString();
    const key = input.key?.trim() || null;
    const existing = key ? (this.db.prepare('SELECT id FROM task_notes WHERE task_id = ? AND key = ?').get(input.taskId, key) as Row | undefined) : undefined;
    const id = existing?.id ?? input.id ?? randomUUID();
    if (existing) {
      this.db.prepare('UPDATE task_notes SET text = ?, author = ?, at = ? WHERE id = ?').run(input.text, input.author, at, id);
    } else {
      this.db
        .prepare('INSERT INTO task_notes (id, task_id, key, at, author, text) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, input.taskId, key, at, input.author, input.text);
    }
    return toNote(get(id)!);
  }

  /** The activity log of these tasks together (one task, or every instance of a series), newest first. */
  listTaskNotes(taskIds: string[], opts: { limit?: number; before?: string } = {}): { total: number; notes: TaskNote[] } {
    if (!taskIds.length) return { total: 0, notes: [] };
    const marks = taskIds.map(() => '?').join(', ');
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM task_notes WHERE task_id IN (${marks})`).get(...taskIds) as Row).n as number;
    const notes = this.db
      .prepare(`SELECT * FROM task_notes WHERE task_id IN (${marks}) AND at < ? ORDER BY at DESC, rowid DESC LIMIT ?`)
      .all(...taskIds, opts.before ? iso(opts.before) : '9999', opts.limit ?? 20)
      .map(toNote);
    return { total, notes };
  }

  createTask(input: TaskInput & { title: string }): Task {
    const id = randomUUID();
    const status = input.status ?? 'todo';
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, notes, status, priority, estimate_min, due_at, created_at, completed_at,
           project_id, checklist, waiting_on, follow_up_at, links, contact, source, external_ref, recurrence, series_id, show_from,
           pinned_at, after_task_id, min_chunk_min, no_split, labels, goal_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        JSON.stringify(cleanLabels(input.labels)),
        input.goalId ?? null,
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
         pinned_at = ?, after_task_id = ?, min_chunk_min = ?, no_split = ?, labels = ?, goal_id = ?, version = version + 1 WHERE id = ?`,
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
        JSON.stringify(cleanLabels(next.labels)),
        next.goalId ?? null,
        id,
      );
    return this.getTask(id);
  }

  /** Adds minutes actually spent (a block marked done), or takes them back (un-marked). */
  addActualMinutes(id: string, minutes: number): void {
    this.db.prepare('UPDATE tasks SET actual_min = MAX(0, actual_min + ?) WHERE id = ?').run(Math.round(minutes), id);
  }

  /**
   * The estimate the work started with. Done blocks take their minutes off the estimate, so this
   * keeps the guess to compare the time spent with; null until then (the estimate still is it).
   */
  setFirstEstimate(id: string, minutes: number | null): void {
    this.db.prepare('UPDATE tasks SET first_estimate_min = ? WHERE id = ?').run(minutes, id);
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
           project_id, task_ids, free, source_free)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        input.free ? 1 : 0,
        input.calendarFree ? 1 : 0,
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
         task_id = ?, google_id = ?, external_id = ?, source = ?, project_id = ?, task_ids = ?, ignored = ?, free = ?, source_free = ?, outcome = ? WHERE id = ?`,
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
        next.free ? 1 : 0,
        next.calendarFree ? 1 : 0,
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
