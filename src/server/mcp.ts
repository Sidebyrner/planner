import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { UserError } from './errors.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { DateTime } from 'luxon';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PROJECT_COLORS, type CalEvent, type InboxThread, type Project, type Task } from '../shared/types.js';
import type { Planner } from './planner.js';
import { Inbox } from './inbox.js';
import { ContactSchema, LabelsSchema, LinksSchema, RecurrenceSchema, SettingsPatch } from './api.js';
import { remainingMinutes, workRanges } from './scheduler.js';
import { cleanLabels } from './store.js';
import { YearChange, type YearPlans } from './year.js';
import { spanWords } from './yearDraft.js';
import { YEAR_GUIDE } from './yearSteps.js';

const when = z.string().describe('ISO 8601 timestamp with offset, e.g. 2026-11-24T14:00:00-05:00');
const ifVersion = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe('Write only if it is still at this version (the version you read). If it has changed, nothing is written and the error names the current version.');
const priority = z.number().int().min(1).max(3).describe('1 = low, 2 = normal, 3 = high');
const projectRef = z.string().describe('Project name, #tag or id, e.g. "#career" or "Career"');
const timeWindow = z.object({
  days: z.array(z.number().int().min(1).max(7)).min(1).describe('ISO weekdays, 1 = Monday … 7 = Sunday'),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe('"06:45"'),
  end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe('"08:15"'),
});

const taskExtras = {
  links: LinksSchema.optional().describe('What the task depends on: [{label, url}], e.g. the email thread, Claude doc or contract.'),
  contact: ContactSchema.nullable()
    .optional()
    .describe('Who a waiting task is on and how to reach them: {name, email?, phone?}. waitingOn stays the display name.'),
  source: z.enum(['gmail', 'claude', 'manual']).nullable().optional().describe('Where the task came from.'),
  externalRef: z.string().max(500).nullable().optional().describe('The source\'s own id (Gmail thread id, doc id), to match records later.'),
  recurrence: RecurrenceSchema.nullable()
    .optional()
    .describe(
      'Repeat: {freq: daily|weekly|monthly, interval?, byDay? (ISO weekdays, weekly), byMonthDay? (monthly), leadTimeDays?}. ' +
        'Completing one creates the next. Give a dueAt to anchor it. E.g. mortgage by the 15th, shown from the 12th: ' +
        '{freq:"monthly", byMonthDay:[15], leadTimeDays:3}; dishes Tue and Fri: {freq:"weekly", byDay:[2,5]}.',
    ),
  pinnedAt: when.nullable().optional().describe('Do it at exactly this time: the scheduler books it there and nowhere else.'),
  afterTaskId: z.string().nullable().optional().describe('Id of a task that must be done (or booked) first; this one is scheduled after it.'),
  minChunkMin: z.number().int().min(15).max(480).nullable().optional().describe('Smallest block worth having for it. Default 30.'),
  noSplit: z.boolean().optional().describe('Book it in one sitting, never split across blocks.'),
  labels: LabelsSchema.optional().describe(
    'Areas inside a project, e.g. ["gbp", "social"]; lower-cased. Replaces the whole list. "watch" marks something to keep an eye on.',
  ),
};

const goalRef = z.string().max(200).describe('The year goal this is for (see get_year): its id or title. It then uses the year plan\'s hours and shows what the day is for.');

/** The year plan as a conversation needs it: the next question first, then a compact picture. */
function yearBrief(year: ReturnType<YearPlans['view']>, opts: { weeks?: boolean } = {}) {
  const names = new Map(year.areas.map((a) => [a.id, a.name]));
  const level = ['Off', 'Slow', 'Steady', 'Push'];
  /** "from 28 December: Steady; from 1 March: Push" beats 53 numbers. */
  const runs = (levels: number[]) =>
    levels.flatMap((l, i) => (i && levels[i - 1] === l ? [] : [`from ${spanWords(year.weeks[i].weekStart, year.weeks[i].weekStart)}: ${level[l]}`])).join('; ');
  const item = (i: (typeof year.items)[number]) => {
    const fit = year.goalFits.find((f) => f.id === i.id);
    return {
      id: i.id, type: i.kind, title: i.title,
      ...(i.areaId ? { area: names.get(i.areaId) ?? null, areaId: i.areaId } : {}),
      ...(i.why ? { why: i.why } : {}),
      ...(i.finishLine ? { finishLine: i.finishLine } : {}),
      ...(i.startDate ? { startDate: i.startDate, endDate: i.endDate } : {}),
      ...(i.neededMin ? { guessedHours: hours(i.neededMin) } : {}),
      ...(fit ? { fits: fit.fits, needsHours: Math.round(fit.needMin / 60), hasHours: Math.round(fit.haveMin / 60) } : {}),
      ...(i.firstStep ? { firstStep: i.firstStep } : {}),
      ...(i.eventId ? { onCalendar: true } : {}),
    };
  };
  const by = (status: string) => year.items.filter((i) => i.status === status).map(item);
  return {
    year: year.year,
    started: year.started,
    ...(year.welcomeBack ? { welcomeBack: year.welcomeBack } : {}),
    stop: year.stop,
    next: year.next,
    minutesLeft: year.minutesLeft,
    finished: year.finished,
    skippedQuestions: year.skipped,
    standOut: year.standOut,
    ...(year.ask ? { ask: year.ask } : {}),
    summary: year.summary,
    limits: {
      areasOnPushAtOnce: year.plan.maxPush, leaveEmptyPercent: year.plan.leaveEmptyPct, wakingHours: `${year.plan.wakingStart} to ${year.plan.wakingEnd}`, usualWeek: year.room.usualWeek,
      openHoursAWeek: year.room.openHours, everydayTaskHours: year.room.everydayHours, yearHoursAWeek: year.room.yearHours, workTakes: year.room.workTakes,
    },
    areas: year.areas.map((a) => ({ id: a.id, name: a.name, steadyHours: hours(a.steadyMin), pace: runs(year.pace[a.id].levels) })),
    thisYear: by('this_year'),
    ideas: by('idea'),
    maybe: by('maybe'),
    later: by('later'),
    notThisYear: by('not_this_year').map((i) => ({ id: i.id, title: i.title })),
    done: by('done').map((i) => ({ id: i.id, title: i.title })),
    lookBack: Object.fromEntries(year.answers.filter((a) => ['energy', 'drain', 'more'].includes(a.key) && !a.skipped).map((a) => [a.key, a.value])),
    dates: year.dates.filter((d) => d.counts !== 'hide').slice(0, 40).map((d) => ({ id: d.id, title: d.title, when: spanWords(d.startDate, d.endDate), away: d.away })),
    ...(opts.weeks
      ? {
          weeks: year.weeks.map((w) => ({
            weekStart: w.weekStart, hoursForYear: hours(w.yearMin), hoursAsked: hours(w.askedMin), fits: w.fits, ...(w.note ? { note: w.note } : {}), ...(w.daysOff ? { daysOff: w.daysOff } : {}), basis: w.basis,
          })),
          weekNotes: year.weekNotes,
        }
      : {}),
  };
}

const hours = (minutes: number) => Math.round((minutes / 60) * 10) / 10;
const minutesOf = (e: Pick<CalEvent, 'startAt' | 'endAt'>) => (Date.parse(e.endAt) - Date.parse(e.startAt)) / 60000;
const projectLabel = (p: Project | undefined) => (p ? `${p.emoji ? `${p.emoji} ` : ''}${p.name} (#${p.tag})` : 'No project');

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

/** Wrap a handler so a thrown error reaches the agent as a readable tool error. */
function tool<A>(fn: (args: A) => unknown | Promise<unknown>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return { isError: true, content: [{ type: 'text' as const, text: (err as Error).message }] };
    }
  };
}

export function buildMcpServer(planner: Planner, opts: { readOnly?: boolean } = {}): McpServer {
  const server = new McpServer(
    { name: 'planner', version: '0.1.0' },
    {
      instructions:
        'Planner holds one person\'s tasks and calendar together. Tasks carry an estimate, a due time and a priority, and ' +
        'usually belong to a project (list_projects; refer to one by name or #tag). A task gets done by reserving time ' +
        'blocks for it on the calendar; projects can have their own time windows, and short tasks of one project share a ' +
        '"Quick" block. Call get_agenda first to see the day and the user\'s timezone. All timestamps are ISO 8601; include ' +
        'an offset when you send one. Put steps in a checklist (set_checklist) rather than in the title or notes. When a ' +
        'task is waiting on someone else, set waitingOn and followUpAt instead of scheduling it; list_waiting shows them. ' +
        'To plan work, use plan_week or propose_schedule to preview blocks, then apply_schedule for the ones worth ' +
        'booking (or auto_schedule to do both); make_room moves less urgent blocks when urgent work doesn\'t fit, and ' +
        'reschedule_missed rebooks work from missed blocks. Tasks can be pinned to a time (pinnedAt), wait for another ' +
        '(afterTaskId) or stay in one piece (noSplit). weekly_review and get_insights summarise the week. With Gmail ' +
        'connected, list_inbox / read_email_thread / email_to_task work the inbox (fill in title, dates and estimates from ' +
        'the email), create_email_draft saves replies for the user to send, and starring a thread (flag_email, or in ' +
        'Gmail) makes it a task automatically; reply_to_email sends real email, so confirm the text with the user first. ' +
        'A task\'s notes field is its description; to record what happened or what you found, add a dated entry with ' +
        'add_task_note instead of rewriting notes (get_task reads the log). Ideas and parked work are status "someday": ' +
        'never scheduled, never overdue, not counted as open. A project\'s brief holds its objectives and standing ' +
        'rules (get_project), and its journal takes one dated entry per check-in or review (add_project_entry). ' +
        'For a check-in, read with list_tasks compact: true plus project, overdue or dueBefore / dueAfter, and keep ' +
        'big backlogs out with excludeProjects. Tasks and projects carry a version: pass it back as ifVersion on ' +
        'update_task, set_checklist or update_project to refuse the write if someone changed it in between.',
    },
  );

  // A read-only token (Settings, or a connector approved as read only) gets only the tools that
  // change nothing: those marked readOnlyHint.
  if (opts.readOnly) {
    const register = server.registerTool.bind(server);
    (server as { registerTool: unknown }).registerTool = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, cb: unknown) =>
      config.annotations?.readOnlyHint ? (register as (...a: unknown[]) => unknown)(name, config, cb) : undefined;
  }

  const projectsById = () => new Map(planner.listProjects({ includeArchived: true }).map((p) => [p.id, p]));
  const projectId = (ref: string | null | undefined) => (ref ? planner.resolveProject(ref).id : ref === null || ref === '' ? null : undefined);
  /** Open-task view with what's left to schedule and when it's next on the calendar. */
  /** Hide a repeating task until its lead time comes. */
  const shown = (now: number) => (t: Task) => !t.showFrom || Date.parse(t.showFrom) <= now;
  /** busy = blocks time, free = doesn't (all-day, or shown as free), ignored = the user said to leave it out. */
  const withScheduling = (e: CalEvent) => ({ ...e, scheduling: planner.schedulingStatus(e) });

  /** Waiting-on work by person: what is past its follow-up (back on the open list) and what is still pending. */
  const byPerson = (tasks: Task[], now: number) => {
    const people = new Map<string, { person: string; contact: Task['contact']; overdue: unknown[]; pending: unknown[] }>();
    for (const t of tasks) {
      if (!t.waitingOn || t.status === 'done' || t.status === 'someday') continue;
      const key = t.waitingOn.toLowerCase();
      const entry = people.get(key) ?? { person: t.waitingOn, contact: null, overdue: [], pending: [] };
      entry.contact ??= t.contact;
      const past = t.status === 'todo' || (!!t.followUpAt && Date.parse(t.followUpAt) <= now);
      const item = {
        id: t.id,
        title: t.title,
        followUpAt: t.followUpAt,
        ...(past && t.followUpAt ? { daysPast: Math.max(0, Math.floor((now - Date.parse(t.followUpAt)) / 86400_000)) } : {}),
        links: t.links,
      };
      (past ? entry.overdue : entry.pending).push(item);
      people.set(key, entry);
    }
    return [...people.values()].sort((a, b) => b.overdue.length - a.overdue.length || a.person.localeCompare(b.person));
  };

  /** One short line from the year plan; nothing at all when there isn't one. */
  const yearLine = () => {
    const line = planner.year.line();
    return line ? { year: line } : {};
  };

  const openTaskView = (t: Task, future: CalEvent[], now: number, projects: Map<string, Project>) => {
    const blocks = future.filter((e) => e.taskId === t.id || e.taskIds.includes(t.id));
    return {
      ...t,
      project: t.projectId ? projects.get(t.projectId)?.name ?? null : null,
      unscheduledMin: remainingMinutes(t, future, now),
      ...(t.recurrence ? { repeats: t.recurrence } : {}),
      nextBlockAt: blocks[0]?.startAt ?? null,
      overdue: !!t.dueAt && Date.parse(t.dueAt) < now,
      checklistProgress: t.checklist.length ? `${t.checklist.filter((c) => c.done).length}/${t.checklist.length}` : null,
    };
  };

  server.registerTool(
    'get_agenda',
    {
      title: 'Get agenda',
      description:
        'One day at a glance: the events on that day, open tasks grouped by project (with how much of each is still ' +
        'unscheduled), overdue tasks, follow-ups that are due, the user\'s timezone and working hours, and the current time. ' +
        'toReview lists finished task blocks nobody has marked done or missed (see mark_block); calendarSources says where ' +
        'the calendar comes from and when it last synced; year says what today is for in the year plan, if there is one. Start here.',
      inputSchema: { date: z.string().optional().describe('YYYY-MM-DD in the user\'s timezone. Defaults to today.') },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ date }) => {
      await planner.syncIfStale().catch(() => {});
      planner.resurfaceWaiting();
      const settings = planner.getSettings();
      const day = (date ? DateTime.fromISO(date, { zone: settings.timezone }) : DateTime.now().setZone(settings.timezone)).startOf('day');
      if (!day.isValid) throw new UserError('date must look like 2026-11-24');
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const future = planner.listEvents({ from: nowIso });
      const projects = projectsById();
      const open = planner.listTasks({ status: 'todo' }).filter(shown(now)).map((t) => openTaskView(t, future, now, projects));
      const groups = new Map<string, typeof open>();
      for (const t of open) groups.set(t.projectId ?? '', [...(groups.get(t.projectId ?? '') ?? []), t]);
      return {
        now: nowIso,
        date: day.toISODate(),
        timezone: settings.timezone,
        timezoneConfirmed: settings.timezoneConfirmed,
        workingHours: workRanges(settings).map((r) => ({ isoWeekdays: r.days, start: r.start, end: r.end, ...(r.mode ? { mode: r.mode } : {}) })),
        busyMatch: settings.busyMatch,
        events: planner.listEvents({ from: day.toUTC().toISO()!, to: day.plus({ days: 1 }).toUTC().toISO()! }).map(withScheduling),
        openTasksByProject: [...groups.entries()].map(([id, tasks]) => ({ project: projectLabel(projects.get(id)), projectId: id || null, tasks })),
        followUps: open.filter((t) => t.waitingOn).map((t) => ({ id: t.id, title: t.title, waitingOn: t.waitingOn })),
        toReview: planner.blocksToReview().map((e) => ({ id: e.id, title: e.title, startAt: e.startAt, endAt: e.endAt })),
        calendarSources: planner.calendarSources(),
        ...yearLine(),
      };
    }),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description:
        'List tasks. Defaults to open tasks; pass status "waiting", "someday" (parked), "done" or "all" for others, and ' +
        'project to filter. labels keeps tasks carrying any of them; dueAfter / dueBefore keep tasks due in that window, ' +
        'and overdue: true keeps the ones already past due. excludeProjects leaves whole projects out (e.g. the ' +
        'starred-email backlog). compact: true returns a short row per task (id, title, status, dueAt, project, ' +
        'waitingOn, labels, checklistProgress, overdue, lastNoteAt, version) inside { total, offset, tasks }, 100 at a ' +
        'time: use it for check-ins and get_task for the one you need in full. ' +
        'externalRef finds the task made from a given email thread or doc; source "gmail" lists tasks made from email ' +
        '(externalRef is then the Gmail thread id for read_email_thread). Repeating tasks still in their lead time are ' +
        'left out unless includeUpcoming. limit/offset page through long lists (the starred-email backlog).',
      inputSchema: {
        status: z.enum(['todo', 'waiting', 'done', 'someday', 'all']).optional(),
        project: projectRef.optional(),
        labels: LabelsSchema.optional().describe('Only tasks with at least one of these labels.'),
        dueBefore: when.optional().describe('Only tasks due before this.'),
        dueAfter: when.optional().describe('Only tasks due at or after this.'),
        overdue: z.boolean().optional().describe('true: only tasks past their due time. false: only tasks that are not.'),
        excludeProjects: z.array(projectRef).max(50).optional().describe('Projects to leave out: names, #tags or ids.'),
        compact: z.boolean().optional().describe('Short rows instead of full tasks.'),
        externalRef: z.string().optional(),
        source: z.enum(['gmail', 'claude', 'manual']).optional(),
        includeUpcoming: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    tool(({ status, project, labels, dueBefore, dueAfter, overdue, excludeProjects, compact, externalRef, source, includeUpcoming, limit, offset }) => {
      const wanted = cleanLabels(labels);
      const now = Date.now();
      const edge = (value: string | undefined, name: string) => {
        if (value === undefined) return null;
        const ms = Date.parse(value);
        if (Number.isNaN(ms)) throw new UserError(`${name} must be an ISO 8601 timestamp, e.g. 2026-12-07T00:00:00-05:00`);
        return ms;
      };
      const before = edge(dueBefore, 'dueBefore');
      const after = edge(dueAfter, 'dueAfter');
      const skip = new Set((excludeProjects ?? []).map((ref) => planner.resolveProject(ref).id));
      const isOverdue = (t: Task) => !!t.dueAt && Date.parse(t.dueAt) < now;
      const all = planner
        .listTasks({
          ...(status === 'all' ? {} : { status: status ?? 'todo' }),
          ...(project ? { projectId: planner.resolveProject(project).id } : {}),
          ...(externalRef ? { externalRef } : {}),
        })
        .filter((t) => !source || t.source === source)
        .filter((t) => !wanted.length || t.labels.some((l) => wanted.includes(l)))
        .filter((t) => !t.projectId || !skip.has(t.projectId))
        .filter((t) => before === null || (!!t.dueAt && Date.parse(t.dueAt) < before))
        .filter((t) => after === null || (!!t.dueAt && Date.parse(t.dueAt) >= after))
        .filter((t) => overdue === undefined || isOverdue(t) === overdue)
        .filter(includeUpcoming || externalRef ? () => true : shown(now));
      if (compact) {
        const projects = projectsById();
        const from = offset ?? 0;
        return {
          total: all.length,
          offset: from,
          tasks: all.slice(from, from + (limit ?? 100)).map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            dueAt: t.dueAt,
            project: t.projectId ? projects.get(t.projectId)?.name ?? null : null,
            waitingOn: t.waitingOn,
            labels: t.labels,
            checklistProgress: t.checklist.length ? `${t.checklist.filter((c) => c.done).length}/${t.checklist.length}` : null,
            overdue: isOverdue(t),
            lastNoteAt: t.activity[0]?.at ?? null,
            version: t.version,
          })),
        };
      }
      if (limit === undefined && offset === undefined) return all;
      const from = offset ?? 0;
      return { total: all.length, offset: from, tasks: all.slice(from, from + (limit ?? 50)) };
    }),
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create task',
      description:
        'Add a task. It is not on the calendar until a block is scheduled for it. Give it a project when one fits. ' +
        'Pass waitingOn (a person) for something someone else has to do; it is then never scheduled and comes back at followUpAt. ' +
        'Pass status "someday" for an idea or parked work: it is kept, but never scheduled or counted as open.',
      inputSchema: {
        title: z.string().min(1),
        notes: z.string().optional().describe('The description. Dated updates go in add_task_note.'),
        status: z.enum(['todo', 'someday']).optional(),
        priority: priority.optional(),
        estimateMin: z.number().int().min(5).max(24 * 60).optional().describe('How long the work takes, in minutes. Default 30.'),
        dueAt: when.optional(),
        project: projectRef.optional(),
        checklist: z.array(z.string().min(1)).max(100).optional().describe('Steps, in order.'),
        waitingOn: z.string().min(1).optional(),
        followUpAt: when.optional().describe('When to chase a waiting task. Default: in two days.'),
        goal: goalRef.optional(),
        ...taskExtras,
      },
    },
    tool(({ project, checklist, goal, ...args }) =>
      planner.createTask({
        ...args,
        ...(goal ? { goalId: planner.year.resolveGoal(goal).id } : {}),
        projectId: projectId(project),
        ...(checklist ? { checklist: checklist.map((text) => ({ id: randomUUID(), text, done: false })) } : {}),
        ...(args.waitingOn ? { status: 'waiting' as const } : {}),
      }),
    ),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description:
        'Change a task. Status "done" completes it (a repeating task then queues its next instance) and "waiting" hands ' +
        'it to someone else, and "someday" parks it (all three release its future time blocks); "todo" reopens it or ' +
        'brings it back. Pass dueAt or project null to clear them. links and labels replace the whole list. To record ' +
        'progress or a finding, use add_task_note rather than rewriting notes.',
      inputSchema: {
        id: z.string(),
        title: z.string().min(1).optional(),
        notes: z.string().optional(),
        priority: priority.optional(),
        estimateMin: z.number().int().min(5).max(24 * 60).optional(),
        dueAt: when.nullable().optional(),
        status: z.enum(['todo', 'waiting', 'done', 'someday']).optional(),
        project: projectRef.nullable().optional(),
        waitingOn: z.string().nullable().optional(),
        followUpAt: when.nullable().optional(),
        goal: goalRef.nullable().optional(),
        ...taskExtras,
        ifVersion,
      },
    },
    tool(({ id, project, goal, ifVersion, ...patch }) =>
      planner.updateTask(
        id,
        {
          ...patch,
          ...(project !== undefined ? { projectId: projectId(project) } : {}),
          ...(goal !== undefined ? { goalId: goal ? planner.year.resolveGoal(goal).id : null } : {}),
        },
        { ifVersion },
      ),
    ),
  );

  server.registerTool(
    'set_checklist',
    {
      title: 'Set checklist',
      description: 'Replace a task\'s checklist with these steps, in order. Steps already on the list keep their done state.',
      inputSchema: { id: z.string(), items: z.array(z.string().min(1)).max(100), ifVersion },
    },
    tool(async ({ id, items, ifVersion }) => {
      const task = planner.listTasks().find((t) => t.id === id);
      if (!task) throw new UserError(`No task with id ${id}`);
      const existing = new Map(task.checklist.map((c) => [c.text.toLowerCase(), c]));
      const checklist = items.map((text) => existing.get(text.toLowerCase()) ?? { id: randomUUID(), text, done: false });
      return planner.updateTask(id, { checklist }, { ifVersion });
    }),
  );

  server.registerTool(
    'check_item',
    {
      title: 'Check off a step',
      description: 'Mark one checklist step done (or not). Match by the step\'s id or the start of its text.',
      inputSchema: { id: z.string().describe('Task id'), item: z.string().min(1), done: z.boolean().optional().describe('Default true') },
    },
    tool(async ({ id, item, done }) => {
      const task = planner.listTasks().find((t) => t.id === id);
      if (!task) throw new UserError(`No task with id ${id}`);
      const needle = item.toLowerCase();
      const target = task.checklist.find((c) => c.id === item) ?? task.checklist.find((c) => c.text.toLowerCase().startsWith(needle));
      if (!target) throw new UserError(`No step matching "${item}". Steps: ${task.checklist.map((c) => c.text).join(' | ') || 'none'}`);
      return planner.updateTask(id, { checklist: task.checklist.map((c) => (c === target ? { ...c, done: done ?? true } : c)) });
    }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get task',
      description:
        'One task in full: its fields, project, how much is still unscheduled, its next block, and its activity log ' +
        '(dated entries from the user, Claude and Planner itself, newest first). activityBefore pages back through ' +
        'older entries: pass the "at" of the oldest one you have. A repeating task\'s log includes entries written on ' +
        'earlier instances (each entry carries its taskId).',
      inputSchema: {
        id: z.string(),
        activityLimit: z.number().int().min(0).max(100).optional().describe('How many log entries to return. Default 20.'),
        activityBefore: when.optional().describe('Only entries dated before this.'),
      },
      annotations: { readOnlyHint: true },
    },
    tool(({ id, activityLimit, activityBefore }) => {
      const task = planner.getTask(id);
      const now = Date.now();
      const future = planner.listEvents({ from: new Date(now).toISOString() });
      const log = planner.listTaskNotes(id, { limit: activityLimit ?? 20, before: activityBefore });
      return { ...openTaskView(task, future, now, projectsById()), activity: log.notes, activityCount: log.total };
    }),
  );

  server.registerTool(
    'add_task_note',
    {
      title: 'Add a note to a task',
      description:
        'Add a dated entry to a task\'s activity log, e.g. "[Thu 12/3 weekend check] At risk: poster not printed". ' +
        'The log only grows and never touches the task\'s notes field, so nothing the user wrote is overwritten. ' +
        'Pass key (e.g. "ck-2026-12-03") when the same run might repeat: a second note with the same key on the same ' +
        'task replaces the first instead of adding another.',
      inputSchema: {
        id: z.string().describe('Task id'),
        text: z.string().trim().min(1).max(2000),
        key: z.string().trim().min(1).max(100).optional(),
      },
    },
    tool(({ id, text, key }) => planner.addTaskNote(id, { text, key, author: 'claude' })),
  );

  server.registerTool(
    'list_waiting',
    {
      title: 'List waiting-on',
      description: 'Tasks waiting on someone else, soonest follow-up first, plus resurfaced follow-ups now back on the open list.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    tool(() => {
      planner.resurfaceWaiting();
      const projects = projectsById();
      const view = (t: Task) => ({ id: t.id, title: t.title, waitingOn: t.waitingOn, followUpAt: t.followUpAt, project: projectLabel(projects.get(t.projectId ?? '')) });
      return {
        waiting: planner.listTasks({ status: 'waiting' }).sort((a, b) => (a.followUpAt ?? '9').localeCompare(b.followUpAt ?? '9')).map(view),
        followUpNow: planner.listTasks({ status: 'todo' }).filter((t) => t.waitingOn).map(view),
      };
    }),
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'Projects with their #tag, colour, time windows and open-task count. Archived ones only when asked.',
      inputSchema: { includeArchived: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    tool(({ includeArchived }) => {
      const open = planner.listTasks({ status: 'todo' });
      return planner.listProjects({ includeArchived }).map((p) => ({ ...p, openTasks: open.filter((t) => t.projectId === p.id).length }));
    }),
  );

  const projectInput = {
    tag: z.string().optional().describe('Short handle for #tag capture. Default: from the name.'),
    color: z.enum(PROJECT_COLORS).optional(),
    emoji: z.string().max(16).optional(),
    windows: z.array(timeWindow).max(14).optional().describe('When this project\'s tasks may be scheduled. Empty = working hours.'),
    windowStrict: z.boolean().optional().describe('Never fall back to working hours when the windows are full.'),
    hostMatch: z.string().nullable().optional().describe('Calendar events whose title contains this become time for this project.'),
    links: LinksSchema.optional().describe('[{label, url}]: the project\'s doc, contract or shared folder.'),
    brief: z.string().max(10000).optional().describe('Objectives, how success is measured and standing rules, as plain text. Replaces the old brief.'),
  };

  server.registerTool(
    'create_project',
    { title: 'Create project', description: 'Add a project.', inputSchema: { name: z.string().min(1), ...projectInput } },
    tool((args) => planner.createProject(args)),
  );

  server.registerTool(
    'update_project',
    {
      title: 'Update project',
      description: 'Rename a project, change its tag, colour, emoji, time windows or brief, or archive it.',
      inputSchema: { project: projectRef, name: z.string().min(1).optional(), archived: z.boolean().optional(), ...projectInput, ifVersion },
    },
    tool(({ project, ifVersion, ...patch }) => planner.updateProject(planner.resolveProject(project).id, patch, { ifVersion })),
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get project',
      description:
        'One project: its brief (objectives and standing rules) and newest journal entries, open tasks, upcoming ' +
        'blocks, waiting-on items, how many tasks are parked for someday (list them with list_tasks status "someday"), ' +
        'and what was finished in the last 14 days.',
      inputSchema: { project: projectRef },
      annotations: { readOnlyHint: true },
    },
    tool(({ project }) => {
      const p = planner.resolveProject(project);
      const now = Date.now();
      const future = planner.listEvents({ from: new Date(now).toISOString() });
      const tasks = planner.listTasks({ projectId: p.id });
      const projects = projectsById();
      return {
        project: p,
        open: tasks.filter((t) => t.status === 'todo').map((t) => openTaskView(t, future, now, projects)),
        waiting: tasks.filter((t) => t.status === 'waiting'),
        someday: tasks.filter((t) => t.status === 'someday').length,
        upcomingBlocks: future.filter((e) => e.projectId === p.id),
        recentlyDone: tasks.filter((t) => t.status === 'done' && t.completedAt && Date.parse(t.completedAt) > now - 14 * 86400_000),
      };
    }),
  );

  server.registerTool(
    'add_project_entry',
    {
      title: 'Add a project journal entry',
      description:
        'Add a dated entry to a project\'s journal: the summary of a check-in, a review or a decision. Give each ' +
        'run a stable key (e.g. "ck-2026-12-03"): an entry with the same key in the same project is replaced, so a ' +
        'rerun updates its summary instead of adding a second entry.',
      inputSchema: {
        project: projectRef,
        summary: z.string().trim().min(1).max(5000),
        label: z.string().trim().max(100).optional().describe('A short heading, e.g. "Thursday pre-weekend check".'),
        key: z.string().trim().min(1).max(100).optional(),
        at: when.optional().describe('When it happened. Default: now.'),
      },
    },
    tool(({ project, ...entry }) => planner.addProjectEntry(planner.resolveProject(project).id, { ...entry, author: 'claude' })),
  );

  server.registerTool(
    'list_project_entries',
    {
      title: 'List project journal entries',
      description: 'A project\'s journal, newest first. before pages back: pass the "at" of the oldest entry you have.',
      inputSchema: {
        project: projectRef,
        limit: z.number().int().min(1).max(100).optional().describe('Default 10.'),
        before: when.optional(),
      },
      annotations: { readOnlyHint: true },
    },
    tool(({ project, limit, before }) => planner.listProjectEntries(planner.resolveProject(project).id, { limit, before })),
  );

  server.registerTool(
    'get_now',
    {
      title: 'What\'s on now',
      description:
        'The block happening now (its tasks, the next unchecked step as "step n of m", links and contact), any other ' +
        'event in progress (a shift), and the next block with minutes until it starts. Use it to nudge at the right moment.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    tool(async () => {
      await planner.syncIfStale().catch(() => {});
      return planner.now();
    }),
  );

  server.registerTool(
    'mark_block',
    {
      title: 'Mark a block done or missed',
      description:
        'Record how a task block went. done: its minutes come off the task\'s estimate (the task completes when none are ' +
        'left; a Quick batch completes all its tasks). missed: nothing was done; the block stays as a record and replan ' +
        'proposes new time for the work (book it with apply_schedule). clear: un-mark it (undoes a done). ' +
        'finish with done: complete every task in the block even if estimate is left (the user says it is finished). ' +
        'get_agenda lists blocks to review.',
      inputSchema: {
        id: z.string().describe('Block (event) id'),
        outcome: z.enum(['done', 'missed', 'clear']),
        finish: z.boolean().optional().describe('With done: the task is finished, whatever estimate is left.'),
      },
    },
    tool(({ id, outcome, finish }) => planner.markBlock(id, outcome, { finish })),
  );

  server.registerTool(
    'ignore_event',
    {
      title: 'Ignore an event for scheduling',
      description:
        'Have the scheduler act as if a calendar event were not there (a stale template, a duplicate gym block), for ' +
        'that one occurrence (scope "event") or every occurrence of its repeating series ("series"). ignore false undoes ' +
        'it. Works on events from the device calendar, which stay unchanged there. To ignore by title, set ignoreMatch ' +
        'with update_settings; to drop a whole calendar, untick it under busy calendars in the Planner app\'s settings.',
      inputSchema: {
        id: z.string().describe('Event id'),
        scope: z.enum(['event', 'series']).optional().describe('Default "event".'),
        ignore: z.boolean().optional().describe('Default true.'),
      },
    },
    tool(({ id, scope, ignore }) => planner.ignoreEvent(id, { scope: scope ?? 'event', ignore: ignore ?? true })),
  );

  server.registerTool(
    'set_event_free',
    {
      title: 'Show an event as free',
      description:
        'Keep a calendar event on the calendar but let other work be booked over it (a slow shift, a class you can work ' +
        'through), for that one occurrence (scope "event") or every occurrence of its series ("series"). Unlike ' +
        'ignore_event, the event still shows everywhere and still counts as its project\'s host time, so that project\'s ' +
        'tasks go there first. free false undoes it. Events the calendar itself marks Free are already free. A busyMatch ' +
        'title rule still wins.',
      inputSchema: {
        id: z.string().describe('Event id'),
        scope: z.enum(['event', 'series']).optional().describe('Default "event".'),
        free: z.boolean().optional().describe('Default true.'),
      },
    },
    tool(({ id, scope, free }) => planner.setEventFree(id, { scope: scope ?? 'event', free: free ?? true })),
  );

  server.registerTool(
    'get_settings',
    {
      title: 'Get settings',
      description: 'Timezone, working hours (per-day ranges), always-busy title rules, block length, horizon and buffers.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    tool(async () => planner.getSettings()),
  );

  server.registerTool(
    'update_settings',
    {
      title: 'Update settings',
      description:
        'Change scheduling settings. workHours is a list of {days, start, end, mode?} ranges in the user\'s timezone and ' +
        'replaces the single workStart/workEnd/workDays range (send [] to go back to it); mode "quick" ranges only take ' +
        'short tasks and Quick batches, "deep" only longer work. busyMatch lists title fragments of events that always ' +
        'block time (e.g. "Rosie\'s shift"), even all-day ones, and are never used as a project\'s host time. ' +
        'ignoreMatch lists title fragments of events the scheduler leaves out (busyMatch wins if both match). Each ' +
        'list you send replaces the old one.',
      inputSchema: SettingsPatch.shape,
    },
    tool(async (patch) => planner.setSettings(SettingsPatch.parse(patch))),
  );

  server.registerTool(
    'plan_week',
    {
      title: 'Plan the week',
      description:
        'Preview blocks for open tasks over the next 7 days, using project windows and Quick batches, with a summary per ' +
        'project (hours proposed, blocks outside their windows, what did not fit). Nothing is saved; book with apply_schedule.',
      inputSchema: { project: projectRef.optional().describe('Only this project.') },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ project }) => {
      await planner.syncIfStale().catch(() => {});
      const weekEnd = new Date(Date.now() + 7 * 86400_000).toISOString();
      const onlyProject = project ? planner.resolveProject(project).id : null;
      const taskIds = onlyProject ? planner.listTasks({ status: 'todo', projectId: onlyProject }).map((t) => t.id) : undefined;
      const proposal = planner.propose({ taskIds });
      const blocks = proposal.blocks.filter((b) => b.startAt < weekEnd);
      const projects = projectsById();
      const summary = new Map<string, { project: string; proposedHours: number; blocks: number; outsideWindow: number }>();
      for (const b of blocks) {
        const key = b.projectId ?? '';
        const s = summary.get(key) ?? { project: projectLabel(projects.get(key)), proposedHours: 0, blocks: 0, outsideWindow: 0 };
        s.proposedHours = hours(s.proposedHours * 60 + minutesOf(b));
        s.blocks += 1;
        if (b.outsideWindow) s.outsideWindow += 1;
        summary.set(key, s);
      }
      const later = proposal.blocks.filter((b) => b.startAt >= weekEnd);
      return { blocks, byProject: [...summary.values()], laterThisHorizon: later.length, unscheduled: proposal.unscheduled };
    }),
  );

  server.registerTool(
    'weekly_review',
    {
      title: 'Weekly review',
      description:
        'The week so far (from Monday in the user\'s timezone) by project: tasks finished, hours booked, plus what is overdue, ' +
        'which follow-ups are due, and open tasks with no time booked. followUpsByPerson groups everything waiting on ' +
        'someone, with how many days each follow-up is past and the contact to reach them. someday counts parked ' +
        'tasks; watching lists the parked ones labelled "watch". year is this week in the year plan, if there is one; when ' +
        'it carries an ask, put that question to the user once and record it with save_year (kind "asked").',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    tool(() => {
      planner.resurfaceWaiting();
      const settings = planner.getSettings();
      const now = Date.now();
      const weekStart = DateTime.fromMillis(now, { zone: settings.timezone }).startOf('week').toUTC().toISO()!;
      const weekEnd = DateTime.fromISO(weekStart).plus({ days: 7 }).toUTC().toISO()!;
      const projects = projectsById();
      const tasks = planner.listTasks();
      const weekEvents = planner.listEvents({ from: weekStart, to: weekEnd });
      const future = planner.listEvents({ from: new Date(now).toISOString() });
      const keys = new Set(['', ...projects.keys()]);
      const byProject = [...keys]
        .map((id) => {
          const mine = (t: Task) => (t.projectId ?? '') === id;
          const done = tasks.filter((t) => mine(t) && t.status === 'done' && t.completedAt && t.completedAt >= weekStart);
          const blocks = weekEvents.filter((e) => (e.taskId || e.taskIds.length) && (e.projectId ?? '') === id);
          const p = projects.get(id);
          return {
            project: projectLabel(p),
            archived: p?.archived ?? false,
            finished: done.map((t) => t.title),
            bookedHours: hours(blocks.reduce((s, e) => s + minutesOf(e), 0)),
            openTasks: tasks.filter((t) => mine(t) && t.status === 'todo').length,
          };
        })
        .filter((r) => !r.archived || r.finished.length || r.bookedHours);
      const open = tasks.filter((t) => t.status === 'todo');
      return {
        weekStart,
        ...yearLine(),
        byProject,
        overdue: open.filter((t) => t.dueAt && Date.parse(t.dueAt) < now).map((t) => ({ id: t.id, title: t.title, dueAt: t.dueAt })),
        followUpsDue: open.filter((t) => t.waitingOn).map((t) => ({ id: t.id, title: t.title, waitingOn: t.waitingOn })),
        followUpsByPerson: byPerson(tasks, now),
        blocksToReview: planner.blocksToReview(new Date(now)).length,
        waiting: tasks.filter((t) => t.status === 'waiting').length,
        someday: tasks.filter((t) => t.status === 'someday').length,
        watching: tasks
          .filter((t) => t.status === 'someday' && t.labels.includes('watch'))
          .map((t) => ({ id: t.id, title: t.title, project: projectLabel(projects.get(t.projectId ?? '')), lastNoteAt: t.activity[0]?.at ?? null })),
        notBooked: open.filter((t) => remainingMinutes(t, future, now) > 0).map((t) => ({ id: t.id, title: t.title, project: projectLabel(projects.get(t.projectId ?? '')) })),
      };
    }),
  );

  server.registerTool(
    'delete_task',
    {
      title: 'Delete task',
      description: 'Permanently delete a task and every time block reserved for it.',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    tool(async ({ id }) => {
      await planner.deleteTask(id);
      return { deleted: id };
    }),
  );

  server.registerTool(
    'list_events',
    {
      title: 'List events',
      description:
        'Calendar events overlapping a time range, including task blocks (those have a taskId). Defaults to the next 7 ' +
        'days. scheduling says whether each one blocks time: busy, free (all-day or shown as free) or ignored.',
      inputSchema: { from: when.optional(), to: when.optional() },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ from, to }) => {
      await planner.syncIfStale().catch(() => {});
      const start = from ?? new Date().toISOString();
      const end = to ?? new Date(Date.parse(start) + 7 * 24 * 60 * 60 * 1000).toISOString();
      return planner.listEvents({ from: start, to: end }).map(withScheduling);
    }),
  );

  server.registerTool(
    'create_event',
    {
      title: 'Create event',
      description: 'Put an event on the calendar. Pass taskId to make it a time block reserved for that task.',
      inputSchema: {
        title: z.string().min(1),
        startAt: when,
        endAt: when,
        notes: z.string().optional(),
        allDay: z.boolean().optional(),
        taskId: z.string().optional(),
        project: projectRef.optional(),
      },
    },
    tool(({ project, ...args }) => planner.createEvent({ ...args, projectId: projectId(project) })),
  );

  server.registerTool(
    'update_event',
    {
      title: 'Update event',
      description:
        'Move, resize or rename an event or task block. Events from the device\'s calendars (source "device") can only be moved or resized; the change is made in the user\'s Apple Calendar on the next sync from their Mac.',
      inputSchema: {
        id: z.string(),
        title: z.string().min(1).optional(),
        startAt: when.optional(),
        endAt: when.optional(),
        notes: z.string().optional(),
        allDay: z.boolean().optional(),
      },
    },
    tool(({ id, ...patch }) => planner.updateEvent(id, patch)),
  );

  server.registerTool(
    'delete_event',
    {
      title: 'Delete event',
      description:
        'Remove an event or task block from the calendar (and from Google Calendar when connected). The task itself stays. For an event from the device\'s calendars (source "device"), the deletion is made in the user\'s Apple Calendar on the next sync from their Mac; span "future" also deletes every later occurrence of a repeating one.',
      inputSchema: { id: z.string(), span: z.enum(['this', 'future']).optional() },
      annotations: { destructiveHint: true },
    },
    tool(async ({ id, span }) => {
      await planner.deleteEvent(id, { span });
      return { deleted: id };
    }),
  );

  server.registerTool(
    'find_free_slots',
    {
      title: 'Find free time',
      description: 'Open stretches inside working hours that no event occupies. Defaults to the next 7 days and slots of 30 minutes or more.',
      inputSchema: { from: when.optional(), to: when.optional(), minMinutes: z.number().int().min(5).optional() },
      annotations: { readOnlyHint: true },
    },
    tool(async (args) => {
      await planner.syncIfStale().catch(() => {});
      return planner.freeSlots(args);
    }),
  );

  server.registerTool(
    'propose_schedule',
    {
      title: 'Propose schedule',
      description:
        'Preview time blocks for open tasks that are not fully scheduled: earliest due first, then priority, fitted into free ' +
        'working hours. Nothing is saved. Blocks marked late end after the task is due; unscheduled lists what did not fit.',
      inputSchema: {
        taskIds: z.array(z.string()).optional().describe('Limit to these tasks. Default: all open tasks.'),
        until: when
          .optional()
          .describe('Plan only up to this time, e.g. the end of today or this week. What doesn\'t fit and isn\'t due by then is counted in deferred.'),
      },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ taskIds, until }) => {
      await planner.syncIfStale().catch(() => {});
      return planner.propose({ taskIds, until: until ? new Date(until) : undefined });
    }),
  );

  server.registerTool(
    'apply_schedule',
    {
      title: 'Apply schedule',
      description:
        'Book time blocks for tasks, usually the ones propose_schedule or plan_week returned (edited if needed). ' +
        'Pass taskIds for a Quick block shared by several short tasks.',
      inputSchema: {
        blocks: z
          .array(z.object({ taskId: z.string().optional(), taskIds: z.array(z.string()).optional(), startAt: when, endAt: when }))
          .min(1),
        release: z
          .array(z.string())
          .optional()
          .describe('Event ids to give up first: the eventIds in a make_room proposal\'s release list.'),
      },
    },
    tool(async ({ blocks, release }) => {
      if (release?.length) await planner.release(release);
      return planner.apply(blocks);
    }),
  );

  server.registerTool(
    'auto_schedule',
    {
      title: 'Auto-schedule',
      description: 'Propose and book in one step. Use when the user has asked for their tasks to be planned without reviewing each block.',
      inputSchema: { taskIds: z.array(z.string()).optional() },
    },
    tool(async (args) => {
      await planner.syncIfStale().catch(() => {});
      return planner.autoSchedule(args);
    }),
  );

  server.registerTool(
    'capture',
    {
      title: 'Quick capture',
      description:
        'Create a task or event from one plain-language line, parsed the same way as the app\'s capture bar ' +
        '("Draft proposal by Friday 2h !high #work", "Call supplier Friday 2pm 30 min", "@Sam send the invoice Friday"). ' +
        '#tag sets the project (an unknown tag creates one); +word adds a label ("Update hours +gbp"); @Name or "waiting on Name" makes a waiting-on task, ' +
        '"re: <subject>" picks the project when a word of the subject fits one, and "check Wed" sets the follow-up ' +
        '("waiting on Matt re: Salude content, check Wed"). "every Monday", "daily", "monthly on the 1st" make it repeat; ' +
        '"start Tuesday" hides it until then. Several lines add several tasks, and lines starting "- " are steps of the task above. ' +
        'A tag that looks like a typo of an existing one is refused with a suggestion unless createProject is true. ' +
        'Prefer create_task / create_event when you already know the fields.',
      inputSchema: {
        text: z.string().min(1),
        createProject: z.boolean().optional().describe('Make a new project for an unknown #tag even if it looks like a typo.'),
      },
    },
    tool(({ text, createProject }) => planner.capture(text, { createProject })),
  );

  server.registerTool(
    'make_room',
    {
      title: 'Make room for urgent work',
      description:
        'Find time for an urgent task before it is due by moving less urgent task blocks (lower priority, due later, not ' +
        'pinned) out of its way. Returns a proposal: blocks to book and release (blocks it would give up, which get new ' +
        'time in the same proposal). Nothing changes until apply_schedule with both blocks and release. Show the user ' +
        'what moves first.',
      inputSchema: { taskId: z.string() },
      annotations: { readOnlyHint: true },
    },
    tool(({ taskId }) => planner.makeRoom(taskId)),
  );

  server.registerTool(
    'reschedule_missed',
    {
      title: 'Reschedule missed work',
      description:
        'Task blocks from the past week nobody marked are treated as missed, and their work is booked again. ' +
        'Use when the user says they fell behind. olderThanHours skips blocks that ended more recently (default 0).',
      inputSchema: { olderThanHours: z.number().min(0).max(168).optional() },
    },
    tool(({ olderThanHours }) => planner.rebookUnmarked(new Date(), olderThanHours ?? 0)),
  );

  server.registerTool(
    'get_insights',
    {
      title: 'Week insights',
      description:
        'How a week went: tasks done by day and project, blocks kept and missed, on-time rate, streak, how long ' +
        'tasks in each project really take against their estimates, and one or two tips. week: any date in it (default this week).',
      inputSchema: { week: when.optional() },
      annotations: { readOnlyHint: true },
    },
    tool(({ week }) => planner.insights(week ? new Date(week) : undefined)),
  );

  server.registerTool(
    'delete_project',
    {
      title: 'Delete project',
      description: 'Remove a project. One with tasks is archived instead (its tasks keep it); an empty one is deleted.',
      inputSchema: { project: projectRef },
      annotations: { destructiveHint: true },
    },
    tool(({ project }) => planner.removeProject(planner.resolveProject(project).id)),
  );

  // ---- Gmail, when the user has connected it (Inbox in the apps).
  const inbox = new Inbox(planner, planner.gmail);
  const threadId = z.string().min(1).max(200);

  server.registerTool(
    'list_inbox',
    {
      title: 'List inbox',
      description:
        'The Gmail inbox from the last 30 days (Promotions, Social, Updates and Forums left out), grouped by person, ' +
        'newest first. Each thread says whether it is unread, flagged (starred or labelled for Planner, which makes it ' +
        'a task automatically), whether it already has a task (taskId), and whether you wrote last. People you are ' +
        'waiting on come first. filter: unread, flagged, untasked (no task yet), needs_reply (they wrote last).',
      inputSchema: { filter: z.enum(['all', 'unread', 'flagged', 'untasked', 'needs_reply']).optional() },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ filter }) => {
      const keep = (t: InboxThread) =>
        filter === 'unread' ? t.unread : filter === 'flagged' ? t.flagged : filter === 'untasked' ? !t.taskId : filter === 'needs_reply' ? !t.lastFromMe : true;
      const people = (await inbox.people())
        .map((p) => ({ ...p, threads: p.threads.filter(keep) }))
        .filter((p) => p.threads.length);
      return { people };
    }),
  );

  server.registerTool(
    'read_email_thread',
    {
      title: 'Read email thread',
      description: 'Every message in one Gmail thread (by the thread id list_inbox gives).',
      inputSchema: { threadId },
      annotations: { readOnlyHint: true },
    },
    tool(({ threadId }) => inbox.thread(threadId)),
  );

  server.registerTool(
    'reply_to_email',
    {
      title: 'Reply to email',
      description:
        'Send a reply in a Gmail thread, from the user, to the last person who wrote. This sends real email: show the ' +
        'user the exact text and get a clear yes first. Replying to someone they are waiting on counts as chasing them.',
      inputSchema: { threadId, text: z.string().trim().min(1).max(20000) },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    tool(({ threadId, text }) => inbox.reply(threadId, text)),
  );

  server.registerTool(
    'archive_email',
    {
      title: 'Archive email thread',
      description: 'Archive a Gmail thread (out of the inbox, not deleted).',
      inputSchema: { threadId },
    },
    tool(async ({ threadId }) => {
      await inbox.archive(threadId);
      return { archived: threadId };
    }),
  );

  server.registerTool(
    'email_to_task',
    {
      title: 'Email to task',
      description:
        'Make a task from a Gmail thread (kind "task"), or a waiting-on follow-up for its sender (kind "followup"), ' +
        'linked to the thread (an Email link, the sender as contact, the source in the notes). Read the thread first ' +
        'and fill in what it asks for: a clear action title (not just the subject), dueAt when the email names a ' +
        'deadline, estimateMin, priority, project, and checklist steps. The email stays in the inbox.',
      inputSchema: {
        threadId,
        kind: z.enum(['task', 'followup']).default('task'),
        title: z.string().min(1).max(300).optional().describe('What to do, e.g. "Send Ryan the revised quote". Default: the subject.'),
        notes: z.string().max(5000).optional().describe('Default: who sent it, when, and the start of the email.'),
        dueAt: when.optional(),
        estimateMin: z.number().int().min(5).max(24 * 60).optional(),
        priority: priority.optional(),
        project: projectRef.optional(),
        checklist: z.array(z.string().min(1)).max(100).optional().describe('Steps, in order.'),
        waitingOn: z.string().optional().describe('For a follow-up: who it is waiting on. Default: the sender.'),
      },
    },
    tool(({ threadId, kind, project, ...fields }) => inbox.makeTask(threadId, kind ?? 'task', { ...fields, ...(project ? { projectId: projectId(project) } : {}) })),
  );

  server.registerTool(
    'create_email_draft',
    {
      title: 'Draft an email reply',
      description:
        'Save a reply in a Gmail thread as a draft, to the last person who wrote. Nothing is sent: the user reviews ' +
        'and sends it from Gmail. Prefer this to reply_to_email unless the user has approved the exact text.',
      inputSchema: { threadId, text: z.string().trim().min(1).max(20000) },
    },
    tool(({ threadId, text }) => inbox.draft(threadId, text)),
  );

  server.registerTool(
    'keep_email',
    {
      title: 'Keep an email',
      description:
        'For a starred email that is worth keeping but is not a task: takes the star off, files it under the keep ' +
        'label (Settings gmailKeepLabel, "Kept" by default) so it stays easy to find, and removes its task. The email ' +
        'stays in the inbox. Marking an email task done also unstars and files it.',
      inputSchema: { threadId },
    },
    tool(({ threadId }) => inbox.keep(threadId)),
  );

  server.registerTool(
    'flag_email',
    {
      title: 'Star or unstar an email',
      description: 'Star a Gmail thread (Planner makes a starred thread a task within a couple of minutes), or take the star off.',
      inputSchema: { threadId, flagged: z.boolean() },
    },
    tool(async ({ threadId, flagged }) => {
      await inbox.flag(threadId, flagged);
      return { threadId, flagged };
    }),
  );

  // ---- Plan My Year

  server.registerTool(
    'get_year',
    {
      title: 'Get the year plan',
      description:
        'Plan My Year: the user\'s plan for a whole year, and the ONE question to ask next. Call this first when they want to ' +
        'plan, look at or change their year, and follow the guide it returns: ask only `next`, offer its suggestions with ' +
        'their reasons, wait, save with save_year. It resumes wherever they stopped, in the app or here. Also returns goals, ' +
        'areas with their pace, time off, dates already on the calendar and the limits. All hours come from here; never ' +
        'work out your own. question: go back to one question by key (skippedQuestions lists them). lighter (0 to 2) drafts ' +
        'a lighter pace, and check says whether a goal would fit and what to do if not; neither saves anything.',
      inputSchema: {
        year: z.number().int().optional().describe('Defaults to the plan under way, or next year from October.'),
        question: z.string().max(100).optional(),
        lighter: z.number().int().min(0).max(2).optional(),
        check: z
          .object({
            title: z.string().max(200).optional(), hours: z.number().min(0.5).max(2000).describe('Their own guess; Planner adds for how long things really take.'), areaId: z.string().optional(),
            startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          })
          .optional(),
        weeks: z.boolean().optional().describe('Add every week\'s hours and whether it fits.'),
      },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ year, question, lighter, check, weeks }) => {
      const y = year ?? planner.year.defaultYear();
      if (question) return { year: y, question: planner.year.question(y, question), guide: YEAR_GUIDE };
      if (check) return { year: y, check: planner.year.check(y, check) };
      await planner.year.refreshDates(y).catch(() => {});
      return { guide: YEAR_GUIDE, ...yearBrief(planner.year.view(y, new Date(), { lighter }), { weeks }) };
    }),
  );

  server.registerTool(
    'save_year',
    {
      title: 'Save to the year plan',
      description:
        'Save what the user just said or agreed to in their year plan, one answer at a time as you go. Never save a ' +
        'suggestion or a draft they haven\'t agreed to. For a question from get_year send {kind: "answer", key, value} with ' +
        'the value it asks for, or {kind: "answer", key, skipped: true} when they pass. The other kinds edit the plan ' +
        'directly. Each change is saved or explained on its own, and sending one twice is safe. Nothing goes on the ' +
        'calendar without onCalendar: true, which means they said yes to exactly that. If a result has a warning, tell them ' +
        'plainly and offer its choices. Returns the next question.',
      inputSchema: {
        year: z.number().int().optional().describe('The same year get_year returned.'),
        changes: z.array(YearChange).min(1).max(100),
      },
      annotations: { idempotentHint: true, destructiveHint: false },
    },
    tool(async ({ year, changes }) => {
      const y = year ?? planner.year.defaultYear();
      const results = await planner.year.applyChanges(y, changes, { source: 'claude' });
      const view = planner.year.view(y);
      return { year: y, results, stop: view.stop, next: view.next, minutesLeft: view.minutesLeft, finished: view.finished, standOut: view.standOut, summary: view.summary };
    }),
  );

  // ---- Prompts: ready-made conversations in clients that list them.

  server.registerPrompt(
    'plan_my_day',
    { title: 'Plan my day', description: 'Look at today, deal with leftovers, and book time for what matters most.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Help me plan today in Planner. Call get_agenda. Ask me about any blocks in toReview (done or missed). ' +
              'Then pick the three open tasks that matter most today (due soonest, highest priority) and tell me why, ' +
              'use propose_schedule with their taskIds, show me the blocks, and book the ones I agree to with apply_schedule. ' +
              'If something urgent doesn\'t fit before it\'s due, offer make_room.',
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'plan_my_year',
    {
      title: 'Plan my year',
      description: 'One easy question at a time, until there\'s a rough year. Stop and carry on whenever you like.',
      argsSchema: { year: z.string().regex(/^\d{4}$/).optional().describe('Which year. Default: the one under way, or the next.') },
    },
    ({ year }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Help me plan my year${year ? ` ${year}` : ''} in Planner. Call get_year${year ? ` with year ${year}` : ''} and carry on from where I stopped.\n\n${YEAR_GUIDE.map((g) => `- ${g}`).join('\n')}`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'weekly_review',
    { title: 'Weekly review', description: 'How the week went, what slipped, and next week\'s plan.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Run my weekly review in Planner. Call get_insights and weekly_review and tell me in a few lines how the ' +
              'week went, including any project whose tasks take much longer than I estimate. List overdue tasks and ' +
              'ask what to do with each (reschedule, move the date, drop). Then check list_waiting for people to chase. ' +
              'If there is a year plan, ask what next week is for (one goal, or a quiet week) and whether it should be lighter, ' +
              'as planned or heavier, and save it with save_year. Finally offer plan_week for next week.',
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'triage_inbox',
    { title: 'Triage inbox', description: 'Turn email into tasks and follow-ups, and chase people you\'re waiting on.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Go through my Planner inbox with me. Call list_inbox. Start with people I\'m waiting on who replied. ' +
              'For each person with unread mail, summarise it in a line and suggest one action: make a task ' +
              '(email_to_task, filled in from the email), a follow-up, a reply (save it with create_email_draft), or archive. ' +
              'Do nothing that sends email without my clear yes.',
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'triage_starred',
    {
      title: 'Triage starred email',
      description: 'Work through the starred-email backlog in batches: real task, done, follow-up, or keep.',
      argsSchema: { batch: z.string().optional().describe('How many to go through this time (default 15).') },
    },
    ({ batch }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Help me triage my starred email in Planner, ${batch || 15} at a time. Call list_tasks with project ` +
              '"#starred-email", limit ' + (batch || 15) + ' (these are my old starred emails, parked off the calendar). For each, ' +
              'read_email_thread with its externalRef and sort it into one of four: (1) TASK: something I still need to ' +
              'do, then update_task with a clear action title, estimate, due date if any, and a real project (moving it ' +
              'out of Starred email so it can be scheduled); (2) DONE: already handled, then update_task status "done" ' +
              '(that unstars it and files it under Kept); (3) WAITING: someone else owes me, then update_task status ' +
              '"waiting" with waitingOn; (4) KEEP: worth keeping for reference but nothing to do, then keep_email (unstars ' +
              'it, files it under Kept, removes the task). Show me the batch as a short table with your suggestion and ' +
              'one-line reason, apply only what I approve, then tell me how many are left and offer the next batch. ' +
              'Never send email or archive anything.',
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'emails_to_tasks',
    { title: 'Emails to tasks', description: 'Turn the email that needs doing into Planner tasks, with dates and estimates.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Turn my email into Planner tasks. Call list_inbox with filter "untasked", then read_email_thread for ' +
              'each thread that needs me to do something (skip newsletters, receipts and FYIs). For each, propose a task: ' +
              'an action title, due date if the email gives one, an estimate, priority, a project from list_projects, ' +
              'and steps if it has several parts; or a follow-up if I\'m waiting on them. Show me the list, then create ' +
              'the ones I approve with email_to_task. For any that need a reply, offer a short draft and save it with ' +
              'create_email_draft (never send). Finish by offering propose_schedule for the new tasks.',
          },
        },
      ],
    }),
  );

  return server;
}

/** Stateless Streamable HTTP: a fresh server per request, nothing held between calls. */
export function mcpHandler(planner: Planner) {
  return async (req: Request, res: Response) => {
    if (req.method !== 'POST') {
      res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
      return;
    }
    const server = buildMcpServer(planner, { readOnly: res.locals.mcpScope === 'read' });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('MCP request failed:', err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  };
}
