import type { Settings } from '../shared/types.js';
import { Conflict } from './errors.js';
import type { Store } from './store.js';

/**
 * A portable copy of your data: tasks, events and projects as their database rows (so nothing,
 * including server-kept fields, is lost on the way back in) and your settings. Google and Gmail
 * tokens, sync state and sign-in states in the key/value table are left out on purpose.
 */
export interface ExportData {
  app: 'planner';
  version: 1;
  exportedAt: string;
  tasks: Record<string, unknown>[];
  events: Record<string, unknown>[];
  projects: Record<string, unknown>[];
  /** Task activity logs and project journals. Exports from before they existed have neither. */
  task_notes?: Record<string, unknown>[];
  project_entries?: Record<string, unknown>[];
  /** Plan My Year: areas, plans, answers, goals, pace and the rest (since schema version 7). */
  areas?: Record<string, unknown>[];
  year_plans?: Record<string, unknown>[];
  year_answers?: Record<string, unknown>[];
  year_items?: Record<string, unknown>[];
  year_pace?: Record<string, unknown>[];
  year_weeks?: Record<string, unknown>[];
  year_cards?: Record<string, unknown>[];
  year_dates?: Record<string, unknown>[];
  settings: Settings;
}

// Order matters for import: projects and year items point at areas, tasks at year items, events
// and notes at tasks, journal entries at projects.
const TABLES = [
  'areas', 'projects', 'year_plans', 'year_answers', 'year_items', 'tasks', 'events', 'task_notes', 'project_entries',
  'year_pace', 'year_weeks', 'year_cards', 'year_dates',
] as const;
type Table = (typeof TABLES)[number];
/** Tables an older export may not have. */
const OPTIONAL = new Set<Table>([
  'task_notes', 'project_entries', 'areas', 'year_plans', 'year_answers', 'year_items', 'year_pace', 'year_weeks', 'year_cards', 'year_dates',
]);

export class ImportRefused extends Conflict {}

const columns = (store: Store, table: Table) =>
  (store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

export function exportData(store: Store, now = new Date()): ExportData {
  const rows = (table: Table) => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[];
  return {
    app: 'planner',
    version: 1,
    exportedAt: now.toISOString(),
    ...(Object.fromEntries(TABLES.map((t) => [t, rows(t)])) as Record<Table, Record<string, unknown>[]>),
    settings: store.getSettings(),
  };
}

export function hasData(store: Store): boolean {
  return TABLES.some((t) => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n > 0);
}

/**
 * Load an export into this database. Refuses if there are already tasks, events or projects,
 * unless `replace` is set, in which case those are wiped first. Settings are replaced; tokens
 * and connection state are kept as they are. All or nothing.
 */
export function importData(store: Store, data: ExportData, opts: { replace?: boolean } = {}): Record<Table, number> {
  if (data?.app !== 'planner' || data.version !== 1) throw new ImportRefused('This is not a Planner export (version 1).');
  for (const t of TABLES) {
    if (data[t] === undefined && OPTIONAL.has(t)) continue;
    if (!Array.isArray(data[t])) throw new ImportRefused(`The export has no ${t} list.`);
  }
  if (!opts.replace && hasData(store)) {
    throw new ImportRefused('This Planner already has data. Import with ?replace=true to wipe it and load the export instead.');
  }

  const counts = Object.fromEntries(TABLES.map((t) => [t, 0])) as Record<Table, number>;
  store.transaction(() => {
    // Children first when wiping.
    for (const t of [...TABLES].reverse()) store.db.exec(`DELETE FROM ${t}`);
    for (const t of TABLES) {
      const have = columns(store, t);
      for (const row of data[t] ?? []) {
        if (!row || typeof row !== 'object') throw new ImportRefused(`A row in ${t} is not an object.`);
        // Only columns this database knows, so a hand-edited file can't inject SQL through a key.
        const keys = Object.keys(row).filter((k) => have.includes(k));
        if (!keys.length) continue;
        const values = keys.map((k) => {
          const v = (row as Record<string, unknown>)[k];
          return v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : (v as string | number | null);
        });
        store.db
          .prepare(`INSERT INTO ${t} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
          .run(...values);
        counts[t]++;
      }
    }
    if (data.settings && typeof data.settings === 'object') store.setValue('settings', data.settings);
  });
  return counts;
}
