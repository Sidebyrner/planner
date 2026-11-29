import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './store.js';

const NAME = /^planner-(\d{4}-\d{2}-\d{2}T\d{6}Z)(-\d+)?\.db$/;

export interface BackupConfig {
  dir: string;
  /** How many backup files to keep; older ones are deleted. */
  keep: number;
}

export interface BackupResult {
  file: string;
  path: string;
  deleted: string[];
}

/** planner-2026-11-29T031500Z.db: sorts by time as plain text. */
const stamp = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '');

/** Backup files in the folder, oldest first. */
export function listBackups(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  // By time, then by the -2, -3 suffix given to a second copy in the same second.
  const key = (n: string) => {
    const m = NAME.exec(n)!;
    return `${m[1]}#${(m[2] ? Number(m[2].slice(1)) : 1).toString().padStart(6, '0')}`;
  };
  return names.filter((n) => NAME.test(n)).sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

/** When the newest backup was taken, from its file name. */
export function lastBackupAt(dir: string): Date | null {
  const newest = listBackups(dir).at(-1);
  const m = newest && NAME.exec(newest);
  if (!m) return null;
  const s = m[1];
  return new Date(`${s.slice(0, 13)}:${s.slice(13, 15)}:${s.slice(15, 17)}Z`);
}

/**
 * Write a consistent copy of the database with VACUUM INTO (safe while the app is writing in
 * WAL mode, unlike copying the file), then keep only the newest `keep` copies.
 */
export function backupDatabase(store: Store, config: BackupConfig, now = new Date()): BackupResult {
  // A copy holds everything, Google and Gmail refresh tokens included: owner only.
  mkdirSync(config.dir, { recursive: true, mode: 0o700 });
  const base = `planner-${stamp(now)}`;
  const taken = new Set(listBackups(config.dir));
  let file = `${base}.db`;
  for (let i = 2; taken.has(file); i++) file = `${base}-${i}.db`;
  const path = join(config.dir, file);
  store.db.prepare('VACUUM INTO ?').run(path);
  chmodSync(path, 0o600);

  const all = listBackups(config.dir);
  const deleted = all.slice(0, Math.max(0, all.length - Math.max(1, config.keep)));
  for (const old of deleted) rmSync(join(config.dir, old), { force: true });
  return { file, path, deleted };
}

/**
 * Called hourly. Backs up once in the small hours (02:00-05:59 server time), straight away
 * if there is no backup yet, and in any hour once the newest is over 30 hours old, so a server
 * that is off at night or restarts still gets one a day.
 */
export function backupIfDue(store: Store, config: BackupConfig, now = new Date()): BackupResult | null {
  const last = lastBackupAt(config.dir);
  const age = last ? now.getTime() - last.getTime() : Infinity;
  const night = now.getHours() >= 2 && now.getHours() < 6;
  const due = age > 30 * 3600_000 || (night && age > 6 * 3600_000);
  return due ? backupDatabase(store, config, now) : null;
}
