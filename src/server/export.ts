import type { Settings } from '../shared/types.js';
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
  settings: Settings;
}

// Order matters for import: events point at tasks.
const TABLES = ['projects', 'tasks', 'events'] as const;
type Table = (typeof TABLES)[number];

export class ImportRefused extends Error {}

const columns = (store: Store, table: Table) =>
  (store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

export function exportData(store: Store, now = new Date()): ExportData {
  const rows = (table: Table) => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[];
  return {
    app: 'planner',
    version: 1,
    exportedAt: now.toISOString(),
    projects: rows('projects'),
    tasks: rows('tasks'),
    events: rows('events'),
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
    if (!Array.isArray(data[t])) throw new ImportRefused(`The export has no ${t} list.`);
  }
  if (!opts.replace && hasData(store)) {
    throw new ImportRefused('This Planner already has data. Import with ?replace=true to wipe it and load the export instead.');
  }

  const counts = { projects: 0, tasks: 0, events: 0 };
  store.db.exec('BEGIN');
  try {
    // Children first when wiping.
    for (const t of [...TABLES].reverse()) store.db.exec(`DELETE FROM ${t}`);
    for (const t of TABLES) {
      const have = columns(store, t);
      for (const row of data[t]) {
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
    store.db.exec('COMMIT');
  } catch (err) {
    store.db.exec('ROLLBACK');
    throw err;
  }
  return counts;
}
