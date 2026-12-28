import { DateTime } from 'luxon';
import type { Insights, Task } from '../shared/types.js';
import type { Store } from './store.js';

/** At least this many finished tasks before a project's timing says anything. */
const MIN_SAMPLES = 3;

/**
 * How a week went, worked out on the server so the web app, the apps and agents agree, and so
 * it covers every week rather than the fortnight a device keeps.
 */
export function weekInsights(store: Store, weekOf = new Date(), now = new Date()): Insights {
  const settings = store.getSettings();
  const zone = settings.timezone;
  const start = DateTime.fromJSDate(weekOf, { zone }).startOf('week');
  const end = start.plus({ weeks: 1 });
  const lastStart = start.minus({ weeks: 1 });
  const inRange = (iso: string | null, a: DateTime, b: DateTime) => !!iso && iso >= a.toUTC().toISO()! && iso < b.toUTC().toISO()!;

  const tasks = store.listTasks({});
  const projects = new Map(store.listProjects({ includeArchived: true }).map((p) => [p.id, p]));
  const done = tasks.filter((t) => t.status === 'done' && inRange(t.completedAt, start, end));
  const blocks = store
    .listEvents({ from: start.toUTC().toISO()!, to: end.toUTC().toISO()! })
    .filter((e) => (e.taskId || e.taskIds.length) && e.outcome);

  const days = Array.from({ length: 7 }, (_, i) => {
    const day = start.plus({ days: i });
    return { date: day.toISODate()!, count: done.filter((t) => inRange(t.completedAt, day, day.plus({ days: 1 }))).length };
  });

  type Row = Insights['byProject'][number];
  const rows = new Map<string, Row>();
  const row = (projectId: string | null) => {
    const key = projectId ?? '';
    if (!rows.has(key)) rows.set(key, { projectId, name: projectId ? (projects.get(projectId)?.name ?? null) : null, count: 0, minutes: 0, kept: 0, missed: 0 });
    return rows.get(key)!;
  };
  for (const t of done) {
    const r = row(t.projectId);
    r.count++;
    r.minutes += t.actualMin || t.estimateMin;
  }
  for (const b of blocks) {
    const r = row(b.projectId);
    if (b.outcome === 'done') r.kept++;
    else r.missed++;
  }

  const withDue = done.filter((t) => t.dueAt);
  const overdue = tasks.filter((t) => t.status === 'todo' && t.dueAt && Date.parse(t.dueAt) < now.getTime());
  const estimates = estimateAccuracy(tasks, projects, now);
  const insights: Insights = {
    weekStart: start.toISODate()!,
    days,
    total: done.length,
    lastWeekTotal: tasks.filter((t) => t.status === 'done' && inRange(t.completedAt, lastStart, start)).length,
    minutesDone: done.reduce((s, t) => s + (t.actualMin || t.estimateMin), 0),
    byProject: [...rows.values()].sort((a, b) => b.count - a.count || b.minutes - a.minutes),
    blocksKept: blocks.filter((b) => b.outcome === 'done').length,
    blocksMissed: blocks.filter((b) => b.outcome === 'missed').length,
    withDue: withDue.length,
    onTime: withDue.filter((t) => t.completedAt! <= t.dueAt!).length,
    carriedOver: overdue.length,
    streak: streak(tasks, zone, now),
    estimates,
    tips: [],
  };
  insights.tips = tips(insights);
  return insights;
}

/** The guess before any work was done: finished blocks take their minutes off estimateMin. */
export const firstEstimate = (t: Pick<Task, 'estimateMin' | 'firstEstimateMin'>): number => t.firstEstimateMin ?? t.estimateMin;

/** Per project, how long finished tasks really took against their estimates (last 90 days). */
export function estimateAccuracy(tasks: Task[], projects: Map<string, { name: string }>, now = new Date()): Insights['estimates'] {
  const since = new Date(now.getTime() - 90 * 86400_000).toISOString();
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    if (t.status !== 'done' || !t.actualMin || !t.completedAt || t.completedAt < since) continue;
    const key = t.projectId ?? '';
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups.entries()]
    .filter(([, ts]) => ts.length >= MIN_SAMPLES)
    .map(([key, ts]) => {
      const estimatedMin = ts.reduce((s, t) => s + firstEstimate(t), 0);
      const actualMin = ts.reduce((s, t) => s + t.actualMin, 0);
      return {
        projectId: key || null,
        name: key ? (projects.get(key)?.name ?? null) : null,
        tasks: ts.length,
        estimatedMin,
        actualMin,
        ratio: Math.round((actualMin / estimatedMin) * 100) / 100,
        typicalMin: median(ts.map((t) => t.actualMin)),
      };
    })
    .sort((a, b) => Math.abs(b.ratio - 1) - Math.abs(a.ratio - 1));
}

/** What a new task in this project usually takes, when there's enough history to say. */
export function suggestedEstimate(store: Store, projectId: string | null): number | null {
  const projects = new Map(store.listProjects({ includeArchived: true }).map((p) => [p.id, p]));
  const hit = estimateAccuracy(store.listTasks({ status: 'done' }), projects).find((e) => e.projectId === projectId);
  return hit ? Math.max(15, Math.round(hit.typicalMin / 15) * 15) : null;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function streak(tasks: Task[], zone: string, now: Date): number {
  const doneDays = new Set(tasks.filter((t) => t.status === 'done' && t.completedAt).map((t) => DateTime.fromISO(t.completedAt!, { zone }).toISODate()));
  let day = DateTime.fromJSDate(now, { zone }).startOf('day');
  if (!doneDays.has(day.toISODate())) day = day.minus({ days: 1 });
  let count = 0;
  while (doneDays.has(day.toISODate())) {
    count++;
    day = day.minus({ days: 1 });
  }
  return count;
}

/** One or two things worth acting on, plainly worded. */
function tips(i: Insights): string[] {
  const out: string[] = [];
  const worst = i.byProject.filter((r) => r.missed >= 2 && r.missed > r.kept).sort((a, b) => b.missed - a.missed)[0];
  if (worst) out.push(`You missed ${worst.missed} of ${worst.missed + worst.kept} blocks for ${worst.name ?? 'unfiled work'}. Give it its own hours, or shorter blocks?`);
  const slow = i.estimates.find((e) => e.ratio >= 1.3);
  if (slow) out.push(`Tasks in ${slow.name ?? 'no project'} take about ${slow.ratio}× your estimate. New ones there start at ${slow.typicalMin} min.`);
  if (i.withDue >= 3 && i.onTime / i.withDue < 0.6) {
    out.push(`Only ${Math.round((100 * i.onTime) / i.withDue)}% of tasks with a due date were done on time. Plan My Day each morning puts due work first.`);
  }
  if (i.carriedOver >= 3) out.push(`${i.carriedOver} tasks are overdue going into next week.`);
  if (!out.length && i.lastWeekTotal > 0 && i.total > i.lastWeekTotal) out.push(`Up ${i.total - i.lastWeekTotal} on last week. Keep the rhythm going.`);
  return out.slice(0, 2);
}
