import { occurrenceStart, seriesKey, type CalEvent, type DeviceEdit, type Captured, type FreeSlot, type Project, type ProjectEntry, type ScheduleProposal, type Settings, type Task, type TaskNote } from '../shared/types.js';
import { matchProject, parseCapture, parseCaptureLines } from './capture.js';
import { randomUUID } from 'node:crypto';
import { Conflict, NotFound, UserError } from './errors.js';
import type { Gmail, GoogleCalendar } from './google.js';
import { Inbox } from './inbox.js';
import { suggestedEstimate, weekInsights } from './insights.js';
import { nextDue, showFromFor } from './recurrence.js';
import { batchTitle, busyMatcher, findFreeSlots, freeMatcher, ignoreMatcher, proposeSchedule } from './scheduler.js';
import { YearPlans } from './year.js';
import { iso, type EventInput, type ProjectInput, type Store, type TaskInput } from './store.js';

/** A block to book: one task, or a batch of short tasks sharing one block. */
export type Booking = { startAt: string; endAt: string; taskId?: string; taskIds?: string[] };

/** What a block is for, with what's needed to start on it right away. */
export interface BlockDetail {
  block: CalEvent;
  minutesUntilStart: number;
  minutesLeft: number;
  tasks: {
    id: string;
    title: string;
    notes: string;
    /** "Step 2 of 5: tape the trim" */
    nextStep: { id: string; text: string; number: number; of: number } | null;
    checklist: Task['checklist'];
    links: Task['links'];
    contact: Task['contact'];
    project: { id: string; name: string; tag: string; links: Project['links'] } | null;
  }[];
}

/** Statuses that hold no reserved time: finishing, handing off or parking gives future blocks back. */
const RELEASES_TIME = new Set<Task['status']>(['done', 'waiting', 'someday']);

export { NotFound } from './errors.js';

/**
 * A write pinned with ifVersion: refused, with nothing written, when the task or project has
 * changed since the caller read it. No ifVersion means "write regardless", as before.
 */
function checkVersion(kind: 'task' | 'project', current: { version: number }, ifVersion: number | undefined): void {
  if (ifVersion === undefined || ifVersion === current.version) return;
  throw new Conflict(
    `This ${kind} has changed since you read it: it is at version ${current.version}, and you sent ifVersion ${ifVersion}. ` +
      'Nothing was written. Read it again and retry with the current version.',
    { code: 'stale_version', details: { currentVersion: current.version } },
  );
}
/** Asked to plan time before anyone has told Planner which timezone the user is in. */
export class TimezoneUnset extends Conflict {}

/**
 * Everything the app can do, in one place. The web API and the MCP server
 * both call this, so people and agents get identical behaviour.
 */
/** What adding one captured line made. */
export type CapturedResult = { parsed: Captured; task?: Task; event?: CalEvent; project?: Project };

export class Planner {
  constructor(
    readonly store: Store,
    readonly google: GoogleCalendar,
    readonly gmail?: Gmail,
  ) {
    this.year = new YearPlans(this);
  }

  /** Plan My Year: goals, pace and time off for a whole year. */
  readonly year: YearPlans;

  // Google is best-effort: a failed write-through never loses the local change.
  private async withGoogle(fn: () => Promise<void>): Promise<void> {
    if (!this.google.connected) return;
    try {
      await fn();
    } catch (err) {
      this.store.setValue('google_error', (err as Error).message);
    }
  }

  // ---- projects

  listProjects(opts: { includeArchived?: boolean } = {}): Project[] {
    return this.store.listProjects(opts);
  }

  createProject(input: ProjectInput & { name: string }): Project {
    this.checkArea(input.areaId);
    return this.store.createProject(input);
  }

  updateProject(id: string, patch: ProjectInput, opts: { ifVersion?: number } = {}): Project {
    const before = this.store.getProject(id);
    if (before) checkVersion('project', before, opts.ifVersion);
    this.checkArea(patch.areaId);
    const project = this.store.updateProject(id, patch);
    if (!project) throw new NotFound(`No project with id ${id}`);
    return project;
  }

  removeProject(id: string): { result: 'deleted' | 'archived' } {
    const result = this.store.removeProject(id);
    if (!result) throw new NotFound(`No project with id ${id}`);
    return { result };
  }

  /** Find a project by id, #tag, tag or name (what an agent or a person would type). */
  resolveProject(ref: string): Project {
    const all = this.store.listProjects({ includeArchived: true });
    const byId = all.find((p) => p.id === ref);
    const byName = all.find((p) => p.name.toLowerCase() === ref.trim().toLowerCase());
    const found = byId ?? byName ?? matchProject(ref.replace(/^#/, ''), all);
    if (!found) throw new NotFound(`No project matches "${ref}". Known: ${all.filter((p) => !p.archived).map((p) => `#${p.tag}`).join(', ') || 'none yet'}.`);
    return found;
  }

  private checkArea(areaId: string | null | undefined): void {
    if (areaId && !this.year.hasArea(areaId)) throw new NotFound(`No area with id ${areaId}`);
  }

  private checkGoal(goalId: string | null | undefined): void {
    if (goalId && !this.year.getItem(goalId)) throw new NotFound(`No year goal with id ${goalId}`);
  }

  private checkProject(projectId: string | null | undefined): void {
    if (projectId && !this.store.getProject(projectId)) throw new NotFound(`No project with id ${projectId}`);
  }

  /** Adds a dated entry to a project's journal; the same key again replaces that entry. */
  addProjectEntry(projectId: string, input: { summary: string; label?: string; key?: string | null; at?: string; author: ProjectEntry['author'] }): ProjectEntry {
    this.checkProject(projectId);
    const summary = input.summary.trim();
    if (!summary) throw new UserError('A journal entry needs a summary.');
    return this.store.addProjectEntry({ ...input, summary, label: input.label?.trim() ?? '', projectId });
  }

  listProjectEntries(projectId: string, opts: { limit?: number; before?: string } = {}): { total: number; entries: ProjectEntry[] } {
    this.checkProject(projectId);
    return this.store.listProjectEntries(projectId, opts);
  }

  // ---- task activity log

  /**
   * Adds a dated entry to a task's activity log. The log only grows: `notes` stays the
   * editable description. The same key again replaces that entry.
   */
  addTaskNote(taskId: string, input: { text: string; author: TaskNote['author']; key?: string | null; id?: string }): TaskNote {
    if (!this.store.getTask(taskId)) throw new NotFound(`No task with id ${taskId}`);
    const text = input.text.trim();
    if (!text) throw new UserError('A note needs some text.');
    return this.store.addTaskNote({ ...input, text, taskId });
  }

  /**
   * A task's log, newest first. A repeating task's log reads through the whole series (each
   * entry says which instance it was written on), since every completion starts a new task.
   */
  listTaskNotes(taskId: string, opts: { limit?: number; before?: string } = {}): { total: number; notes: TaskNote[] } {
    const task = this.store.getTask(taskId);
    if (!task) throw new NotFound(`No task with id ${taskId}`);
    const series = task.seriesId ? this.store.listTasks({ seriesId: task.seriesId }).map((t) => t.id) : [];
    return this.store.listTaskNotes([...new Set([taskId, ...series])], opts);
  }

  /** A line in the log when a task changes hands or is parked, so the history says when. */
  private logStatusChange(before: Task, task: Pick<Task, 'id' | 'status' | 'waitingOn'>, why?: string): void {
    if (before.status === task.status || task.status === 'done') return;
    const text =
      why ??
      (task.status === 'someday'
        ? 'Parked for someday.'
        : task.status === 'waiting'
          ? `Waiting on ${task.waitingOn ?? 'someone else'}.`
          : before.status === 'done'
            ? 'Reopened.'
            : before.status === 'someday'
              ? 'Brought back from someday.'
              : 'Back on the list.');
    this.store.addTaskNote({ taskId: task.id, text, author: 'system' });
  }

  // ---- tasks

  listTasks(filter: { status?: string; projectId?: string; externalRef?: string; seriesId?: string } = {}): Task[] {
    return this.store.listTasks(filter);
  }

  getTask(id: string): Task {
    const task = this.store.getTask(id);
    if (!task) throw new NotFound(`No task with id ${id}`);
    return task;
  }

  createTask(input: TaskInput & { title: string }): Task {
    this.checkProject(input.projectId);
    this.checkGoal(input.goalId);
    if (input.status === 'waiting' && !input.followUpAt) {
      input = { ...input, followUpAt: new Date(Date.now() + 2 * 86400_000).toISOString() };
    }
    if (input.recurrence && input.showFrom === undefined) {
      input = { ...input, showFrom: showFromFor(input.recurrence, input.dueAt, this.store.getSettings().timezone) };
    }
    const task = this.store.createTask(input);
    return task.status === 'waiting' ? this.store.setFollowUpState(task.id, { waitingSince: task.createdAt })! : task;
  }

  async updateTask(id: string, patch: TaskInput, opts: { keepBlockId?: string; ifVersion?: number } = {}): Promise<Task> {
    if ('projectId' in patch) this.checkProject(patch.projectId);
    this.checkGoal(patch.goalId);
    const before = this.store.getTask(id);
    if (before) checkVersion('task', before, opts.ifVersion);
    if (before && patch.status === 'waiting' && !patch.followUpAt && !before.followUpAt) {
      patch = { ...patch, followUpAt: new Date(Date.now() + 2 * 86400_000).toISOString() };
    }
    let task = this.store.updateTask(id, patch);
    if (!before || !task) throw new NotFound(`No task with id ${id}`);
    task = this.trackWaiting(before, task);
    if (task.status !== before.status) {
      this.logStatusChange(before, task);
      task = this.store.getTask(id)!;
    }

    const now = new Date().toISOString();
    const blocks = this.store.blocksForTask(id, { from: now });
    if (task.status === 'done' && before.status !== 'done') {
      this.repeat(task);
      await this.unflagEmail(task);
    }
    if (RELEASES_TIME.has(task.status) && !RELEASES_TIME.has(before.status)) {
      // Finishing early, or handing it to someone else, gives the reserved time back.
      await this.releaseBlocks(id, blocks.filter((b) => b.startAt > now && b.id !== opts.keepBlockId));
    } else if (task.title !== before.title) {
      for (const b of blocks.filter((b) => b.taskId === id)) await this.updateEvent(b.id, { title: task.title });
    }
    return task;
  }

  /**
   * A task made from an email is done or dropped: take the star and capture label off, and file
   * the email under the keep label (it was worth starring, so it stays easy to find). Best
   * effort; the task is done or gone either way.
   */
  private async unflagEmail(task: Task): Promise<void> {
    if (task.source !== 'gmail' || !task.externalRef || !this.gmail?.canReply) return;
    try {
      await this.unflagThread(task.externalRef);
    } catch (err) {
      this.store.setValue('gmail_error', `Couldn't take the star off “${task.title}” in Gmail: ${(err as Error).message}`);
    }
  }

  /** Star and capture label off a thread; with `keep` (the default), filed under the keep label. */
  async unflagThread(threadId: string, opts: { keep?: boolean } = {}): Promise<void> {
    if (!this.gmail?.canReply) return;
    const { gmailLabel, gmailKeepLabel } = this.store.getSettings();
    const capture = this.gmail.knownLabel(gmailLabel);
    const keep = opts.keep !== false && gmailKeepLabel.trim() ? await this.gmail.labelId(gmailKeepLabel.trim()) : null;
    await this.gmail.modifyThread(threadId, ['STARRED', ...(capture ? [capture] : [])], keep ? [keep] : []);
  }

  /**
   * Where the starred emails brought in at first wait to be triaged: a project that keeps to
   * its own hours and has none, so Plan never books them (see isHoldingArea in the scheduler).
   */
  starredBacklog(): Project {
    const existing = this.store.getProjectByTag('starred-email');
    if (existing) return existing;
    return this.store.createProject({ name: 'Starred email', tag: 'starred-email', emoji: '⭐', windows: [], windowStrict: true });
  }

  /**
   * Completing a repeating task queues the next one. Done instances stay as
   * history (weekly_review counts them). Nothing new if the series already has
   * an open instance, so reopening and re-completing doesn't double up.
   */
  private repeat(task: Task): Task | null {
    if (!task.recurrence) return null;
    const seriesId = task.seriesId ?? task.id;
    const open = this.store.listTasks({ seriesId }).some((t) => t.id !== task.id && t.status !== 'done');
    if (open) return null;
    const zone = this.store.getSettings().timezone;
    const dueAt = nextDue(task.recurrence, task.dueAt, new Date(), zone);
    return this.store.createTask({
      title: task.title,
      notes: task.notes,
      priority: task.priority,
      // What the whole task takes, not what was left after its last block.
      estimateMin: task.firstEstimateMin ?? task.estimateMin,
      dueAt,
      projectId: task.projectId,
      checklist: task.checklist.map((c) => ({ ...c, done: false })),
      labels: task.labels,
      links: task.links,
      contact: task.contact,
      source: task.source,
      recurrence: task.recurrence,
      seriesId,
      showFrom: showFromFor(task.recurrence, dueAt, zone),
      goalId: task.goalId,
    });
  }

  /** Drop this task's future blocks; a batch is removed only once none of its tasks still need it. */
  private async releaseBlocks(taskId: string, blocks: CalEvent[]): Promise<void> {
    for (const b of blocks) {
      if (b.taskId === taskId) {
        await this.deleteEvent(b.id);
        continue;
      }
      const stillOpen = b.taskIds.filter((t) => t !== taskId && this.store.getTask(t)?.status === 'todo');
      if (stillOpen.length === 0) await this.deleteEvent(b.id);
    }
  }

  async deleteTask(id: string): Promise<void> {
    const blocks = this.store.blocksForTask(id);
    for (const b of blocks) {
      if (b.taskId === id) {
        await this.deleteEvent(b.id);
        continue;
      }
      const rest = b.taskIds.filter((t) => t !== id);
      if (rest.length === 0) await this.deleteEvent(b.id);
      else this.store.updateEvent(b.id, { taskIds: rest, title: batchTitle(rest.length) });
    }
    const task = this.store.getTask(id);
    if (!this.store.deleteTask(id)) throw new NotFound(`No task with id ${id}`);
    // Dropping a task made from an email: unstar it and file it under the keep label.
    if (task) await this.unflagEmail(task);
  }

  /**
   * A new wait starts when a task is handed to someone or chased again (pushed back while
   * waiting): look for replies from then on, and forget any earlier one. Finishing or no
   * longer waiting on anyone clears it.
   */
  private trackWaiting(before: Task, task: Task): Task {
    if (!task.waitingOn || task.status === 'done') {
      return task.waitingSince || task.repliedAt
        ? this.store.setFollowUpState(task.id, { waitingSince: null, repliedAt: null, replySnippet: null })!
        : task;
    }
    const startedWaiting = task.status === 'waiting' && before.status !== 'waiting';
    const chasedAgain = task.status === 'waiting' && before.status === 'waiting' && task.followUpAt !== before.followUpAt;
    if (startedWaiting || chasedAgain) {
      return this.store.setFollowUpState(task.id, { waitingSince: new Date().toISOString(), repliedAt: null, replySnippet: null })!;
    }
    return task;
  }

  /**
   * Look in Gmail for an email from each person you're waiting on (those with an email
   * address) since the wait began. Returns the tasks that just got a reply.
   */
  async checkReplies(now = new Date()): Promise<Task[]> {
    const gmail = this.gmail;
    if (!gmail?.connected) return [];
    const waiting = this.store
      .listTasks()
      .filter((t) => t.waitingOn && t.status !== 'done' && !t.repliedAt && t.contact?.email?.includes('@'))
      .slice(0, 40);
    const found: Task[] = [];
    try {
      for (const t of waiting) {
        const reply = await gmail.findReply(t.contact!.email!.trim(), t.waitingSince ?? t.createdAt);
        if (reply) found.push(this.store.setFollowUpState(t.id, { repliedAt: reply.at, replySnippet: reply.snippet })!);
      }
      this.store.setValue('gmail_error', null);
    } catch (err) {
      this.store.setValue('gmail_error', (err as Error).message);
    }
    this.store.setValue('gmail_last_check', now.toISOString());
    return found;
  }

  /** Check replies if the last check is older than `maxAgeMs`. */
  async checkRepliesIfStale(maxAgeMs = 10 * 60 * 1000): Promise<void> {
    if (!this.gmail?.connected) return;
    const last = this.gmail.status().lastCheckAt;
    if (last && Date.now() - Date.parse(last) < maxAgeMs) return;
    await this.checkReplies();
  }

  /**
   * The background upkeep the server runs every minute, so reading state never has to:
   * follow-ups that came due go back on the list, the calendar is pulled when it is more
   * than five minutes old, and replies are checked every ten. Failures are kept in the
   * Google and Gmail status (and shown in the apps), never thrown.
   */
  async housekeeping(now = new Date()): Promise<void> {
    this.resurfaceWaiting(now);
    await this.syncIfStale().catch(() => {});
    await this.captureEmailIfDue(now);
    await this.rebookUnmarked(now).catch((err) => console.error('Rebooking unmarked blocks failed:', err));
    await this.checkRepliesIfStale().catch(() => {});
    await this.year.housekeeping(now).catch((err) => console.error('Reading the year\'s dates failed:', err));
  }

  /**
   * With rebookAfterHours set: task blocks from the past week still unmarked that long
   * after they ended count as missed, and their work gets new time straight away.
   */
  async rebookUnmarked(now = new Date(), afterHours?: number): Promise<{ missed: CalEvent[]; booked: CalEvent[] }> {
    const settings = this.store.getSettings();
    const done = { missed: [] as CalEvent[], booked: [] as CalEvent[] };
    const hours = afterHours ?? settings.rebookAfterHours;
    if ((afterHours === undefined && !hours) || !settings.timezoneConfirmed) return done;
    const cutoff = now.getTime() - hours * 3600_000;
    for (const block of this.blocksToReview(now).filter((b) => Date.parse(b.endAt) <= cutoff)) {
      const { block: marked, replan } = await this.markBlock(block.id, 'missed');
      done.missed.push(marked);
      if (replan?.blocks.length) {
        done.booked.push(...(await this.apply(replan.blocks.map(({ taskId, taskIds, startAt, endAt }) => ({ taskId, taskIds, startAt, endAt })))));
      }
    }
    return done;
  }

  private lastCapture = 0;

  /**
   * Starred or labelled Gmail threads become tasks, checked every two minutes. A failure is kept
   * as the Gmail error (shown in Settings and the Inbox), never thrown.
   */
  async captureEmailIfDue(now = new Date(), everyMs = 2 * 60_000): Promise<Task[]> {
    if (!this.gmail?.canReply || now.getTime() - this.lastCapture < everyMs) return [];
    // One at a time: the first run brings in every starred email and can take a while.
    if (this.capturing) return this.capturing;
    this.lastCapture = now.getTime();
    this.capturing = new Inbox(this, this.gmail)
      .captureFlagged()
      .catch((err) => {
        this.store.setValue('gmail_error', (err as Error).message);
        return [] as Task[];
      })
      .finally(() => (this.capturing = null));
    return this.capturing;
  }

  private capturing: Promise<Task[]> | null = null;

  /** Waiting tasks whose follow-up time has come go back on the open list. */
  resurfaceWaiting(now = new Date()): Task[] {
    const due = this.store.listTasks({ status: 'waiting' }).filter((t) => t.followUpAt && Date.parse(t.followUpAt) <= now.getTime());
    return due.map((t) => {
      this.logStatusChange(t, { ...t, status: 'todo' }, 'Follow-up due: back on the list.');
      return this.store.updateTask(t.id, { status: 'todo' })!;
    });
  }

  // ---- events

  /** Events in the range, with a series shown as free folded into each occurrence's `free`. */
  listEvents(range: { from?: string; to?: string } = {}): CalEvent[] {
    const events = this.store.listEvents(range);
    const series = new Set(this.store.getSettings().freeSeries);
    if (!series.size) return events;
    return events.map((e) => (!e.free && !e.taskId && !e.taskIds.length && series.has(seriesKey(e)) ? { ...e, free: true } : e));
  }

  async createEvent(input: EventInput & { title: string; startAt: string; endAt: string }): Promise<CalEvent> {
    if (input.taskId && !this.store.getTask(input.taskId)) throw new NotFound(`No task with id ${input.taskId}`);
    for (const t of input.taskIds ?? []) if (!this.store.getTask(t)) throw new NotFound(`No task with id ${t}`);
    this.checkProject(input.projectId);
    let event = this.store.createEvent({ ...input, googleId: null, externalId: null, source: 'local' });
    await this.withGoogle(async () => {
      const googleId = await this.google.push(event);
      event = this.store.updateEvent(event.id, { googleId })!;
    });
    return event;
  }

  private getEditable(id: string): CalEvent {
    const event = this.store.getEvent(id);
    if (!event) throw new NotFound(`No event with id ${id}`);
    return event;
  }

  async updateEvent(id: string, patch: EventInput): Promise<CalEvent> {
    const current = this.getEditable(id);
    const { googleId: _g, externalId: _x, source: _s, ...safe } = patch;
    if (current.source === 'device') return this.updateDeviceEvent(current, safe);
    const event = this.store.updateEvent(id, safe)!;
    await this.withGoogle(async () => {
      const googleId = await this.google.push(event);
      if (!event.googleId) this.store.updateEvent(id, { googleId });
    });
    return this.store.getEvent(id)!;
  }

  /**
   * Delete an event. For one from the device's calendars, `span: 'future'` also deletes every
   * later occurrence of its series; the calendar bridge makes the change in Apple Calendar.
   */
  async deleteEvent(id: string, opts: { span?: 'this' | 'future' } = {}): Promise<void> {
    const event = this.getEditable(id);
    if (event.source === 'device') return this.deleteDeviceEvent(event, opts.span ?? 'this');
    this.store.deleteEvent(id);
    if (event.googleId) await this.withGoogle(() => this.google.remove(event.googleId!));
  }

  // MARK: Edits to events from the device's calendars

  /** Edits waiting for the calendar bridge to make them in Apple Calendar, oldest first. */
  pendingDeviceEdits(): DeviceEdit[] {
    return this.store.getValue<DeviceEdit[]>('device_edits') ?? [];
  }

  private savePendingDeviceEdits(edits: DeviceEdit[]): void {
    this.store.setValue('device_edits', edits);
  }

  /**
   * Only the time goes back to the calendar. The project is Planner's own note on the event, so
   * it can change too; anything else is refused rather than silently lost on the next sync.
   */
  private updateDeviceEvent(event: CalEvent, patch: EventInput): CalEvent {
    const changed = (Object.keys(patch) as (keyof EventInput)[]).filter(
      (k) => patch[k] !== undefined && patch[k] !== event[k as keyof CalEvent],
    );
    const other = changed.filter((k) => !['startAt', 'endAt', 'projectId'].includes(k));
    if (other.length) {
      throw new UserError('Only the time of an event from your calendar can be changed in Planner. Change the rest in the Calendar app.');
    }
    const moves = changed.includes('startAt') || changed.includes('endAt');
    if (moves && event.allDay) throw new UserError('All-day events from your calendar can only be moved in the Calendar app.');
    const startAt = iso(patch.startAt ?? event.startAt);
    const endAt = iso(patch.endAt ?? event.endAt);
    if (moves && endAt <= startAt) throw new UserError('An event must end after it starts.');
    this.store.transaction(() => {
      if (changed.includes('projectId')) {
        this.checkProject(patch.projectId);
        this.store.updateEvent(event.id, { projectId: patch.projectId ?? null });
      }
      if (!moves) return;
      this.store.updateEvent(event.id, { startAt, endAt });
      const edits = this.pendingDeviceEdits();
      const earlier = edits.find((e) => e.kind === 'move' && e.externalId === event.externalId);
      const rest = edits.filter((e) => e !== earlier);
      rest.push({
        id: randomUUID(),
        externalId: event.externalId!,
        title: event.title,
        kind: 'move',
        span: 'this',
        // A second move before the bridge got to the first still starts from where the calendar has it.
        occurrenceStartAt: earlier?.occurrenceStartAt ?? event.startAt,
        startAt,
        endAt,
        createdAt: new Date().toISOString(),
      });
      this.savePendingDeviceEdits(rest);
    });
    return this.store.getEvent(event.id)!;
  }

  private deleteDeviceEvent(event: CalEvent, span: 'this' | 'future'): void {
    const edits = this.pendingDeviceEdits();
    const earlier = edits.find((e) => e.kind === 'move' && e.externalId === event.externalId);
    const occurrenceStartAt = earlier?.occurrenceStartAt ?? event.startAt;
    const key = seriesKey(event);
    const from = Date.parse(occurrenceStartAt);
    const gone =
      span === 'future'
        ? this.store
            .listEvents({ from: occurrenceStartAt })
            .filter((e) => e.source === 'device' && seriesKey(e) === key && Date.parse(occurrenceStartOf(e)) >= from)
        : [event];
    if (!gone.some((e) => e.id === event.id)) gone.push(event);
    const goneIds = new Set(gone.map((e) => e.externalId));
    this.store.transaction(() => {
      gone.forEach((e) => this.store.deleteEvent(e.id));
      this.savePendingDeviceEdits([
        // A move of something now deleted has nothing left to do.
        ...edits.filter((e) => !(e.kind === 'move' && goneIds.has(e.externalId))),
        {
          id: randomUUID(),
          externalId: event.externalId!,
          title: event.title,
          kind: 'delete',
          span,
          occurrenceStartAt,
          createdAt: new Date().toISOString(),
        },
      ]);
    });
  }

  /**
   * The bridge reports back on the edits it was handed: drop the ones it made, and the ones it
   * couldn't (their events come back with the next mirror). Returns why the failed ones failed.
   */
  settleDeviceEdits(applied: string[], failed: { id: string; reason: string }[]): { id: string; reason: string }[] {
    const done = new Set([...applied, ...failed.map((f) => f.id)]);
    const edits = this.pendingDeviceEdits();
    if (!edits.some((e) => done.has(e.id))) return [];
    this.savePendingDeviceEdits(edits.filter((e) => !done.has(e.id)));
    return failed.flatMap((f) => {
      const edit = edits.find((e) => e.id === f.id);
      return edit ? [{ id: f.id, reason: `Couldn't ${edit.kind === 'delete' ? 'delete' : 'move'} "${edit.title}" in your calendar: ${f.reason}` }] : [];
    });
  }

  /**
   * Record how a task block went.
   *  done: the block's time counts as work done. A one-task block takes its
   *    minutes off the task's estimate and completes the task once nothing is
   *    left; a Quick batch completes all its tasks. With `finish`, every task in
   *    the block is completed whatever is left (ticking it off on the calendar);
   *    the block itself stays as the record, other future blocks are released.
   *  missed: nothing was done. The block stays as a record and the tasks are
   *    proposed fresh time (not booked; apply_schedule books it).
   *  clear: un-mark it. Undoes a done (gives the minutes back, reopens what it
   *    finished) and forgets a missed.
   */
  async markBlock(
    id: string,
    outcome: 'done' | 'missed' | 'clear',
    opts: { finish?: boolean } = {},
  ): Promise<{ block: CalEvent; tasks: Task[]; replan: ScheduleProposal | null }> {
    const block = this.store.getEvent(id);
    if (!block) throw new NotFound(`No event with id ${id}`);
    const ids = block.taskIds.length ? block.taskIds : block.taskId ? [block.taskId] : [];
    if (!ids.length) throw new UserError('Only task blocks can be marked done or missed.');
    if (outcome === 'clear' && !block.outcome) throw new UserError('That block is not marked yet.');
    if (outcome !== 'clear' && block.outcome === outcome) throw new UserError(`That block is already marked ${outcome}.`);
    const minutes = Math.round((Date.parse(block.endAt) - Date.parse(block.startAt)) / 60000);
    this.store.updateEvent(id, { outcome: outcome === 'clear' ? null : outcome });
    const keep = { keepBlockId: id };
    // Time actually spent: what done blocks add up to, split across a Quick block's tasks.
    const spent = Math.round(minutes / ids.length);
    if (outcome === 'done') ids.forEach((t) => this.store.addActualMinutes(t, spent));
    else if (block.outcome === 'done') ids.forEach((t) => this.store.addActualMinutes(t, -spent));

    const tasks: Task[] = [];
    for (const taskId of ids) {
      const task = this.store.getTask(taskId);
      if (!task) continue;
      if (outcome === 'done') {
        if (ids.length > 1 || opts.finish) {
          tasks.push(task.status === 'done' ? task : await this.updateTask(task.id, { status: 'done' }, keep));
          continue;
        }
        const left = Math.max(0, task.estimateMin - minutes);
        // The estimate now counts down to what's left; remember what the guess was.
        if (left > 0 && task.firstEstimateMin == null) this.store.setFirstEstimate(task.id, task.estimateMin);
        tasks.push(
          left === 0 && task.status !== 'done'
            ? await this.updateTask(task.id, { status: 'done' }, keep)
            : this.store.updateTask(task.id, { estimateMin: Math.max(left, 5) })!,
        );
      } else {
        // Taking back a "done": give the minutes back and reopen what it finished.
        if (block.outcome === 'done') {
          if (task.status === 'done') await this.updateTask(task.id, { status: 'todo' });
          else if (ids.length === 1) this.store.updateTask(task.id, { estimateMin: task.estimateMin + minutes });
          if (!task.actualMin) this.store.setFirstEstimate(task.id, null);
        }
        tasks.push(this.store.getTask(task.id)!);
      }
    }
    const open = tasks.filter((t) => t.status === 'todo').map((t) => t.id);
    const replan = outcome === 'missed' && open.length && this.store.getSettings().timezoneConfirmed ? this.propose({ taskIds: open }) : null;
    return { block: this.store.getEvent(id)!, tasks, replan };
  }

  /** Task blocks that have ended in the last `days` days and nobody has marked yet. */
  blocksToReview(now = new Date(), days = 7): CalEvent[] {
    const from = new Date(now.getTime() - days * 86400_000).toISOString();
    return this.store
      .listEvents({ from, to: now.toISOString() })
      .filter((e) => (e.taskId || e.taskIds.length) && !e.outcome && Date.parse(e.endAt) <= now.getTime())
      .filter((e) => (e.taskIds.length ? e.taskIds : [e.taskId!]).some((t) => this.store.getTask(t)?.status === 'todo'));
  }

  /** Where Planner's picture of the calendar comes from, and how fresh it is. */
  calendarSources(): {
    sourceOfTruth: 'google' | 'device' | 'none';
    device: { lastSyncAt: string | null; minutesAgo: number | null; name: string | null; pendingEdits: number };
    google: ReturnType<GoogleCalendar['status']>;
  } {
    const device = this.store.getValue<{ at: string }>('device_last_sync');
    const bridge = this.store.getValue<{ name: string }>('device_bridge');
    const google = this.google.status();
    return {
      sourceOfTruth: google.connected ? 'google' : device ? 'device' : 'none',
      device: {
        lastSyncAt: device?.at ?? null,
        minutesAgo: device ? Math.round((Date.now() - Date.parse(device.at)) / 60000) : null,
        name: bridge?.name ?? null,
        pendingEdits: this.pendingDeviceEdits().length,
      },
      google,
    };
  }

  /** Forget the device's calendar mirror and bridge, when Google becomes the calendar source. */
  dropDeviceMirror(): number {
    const ids = this.store.listEvents({}).filter((e) => e.source === 'device').map((e) => e.id);
    this.store.transaction(() => ids.forEach((id) => this.store.deleteEvent(id)));
    this.store.setValue('device_bridge', null);
    this.store.setValue('device_last_sync', null);
    this.store.setValue('device_edits', null);
    return ids.length;
  }

  /**
   * Have the scheduler ignore an event (scope "event"), every occurrence of its
   * series ("series"), or undo either. Works on device events too:
   * the flag lives in Planner, not in the calendar.
   */
  ignoreEvent(id: string, opts: { scope: 'event' | 'series'; ignore: boolean }): { event: CalEvent; ignoredSeries: string[] } {
    const event = this.store.getEvent(id);
    if (!event) throw new NotFound(`No event with id ${id}`);
    if (event.taskId || event.taskIds.length) throw new UserError('That is a Planner task block; delete it or move it instead.');
    let settings = this.store.getSettings();
    if (opts.scope === 'event') {
      this.store.updateEvent(id, { ignored: opts.ignore });
    } else {
      const key = seriesKey(event);
      const rest = settings.ignoredSeries.filter((s) => s !== key);
      settings = this.store.setSettings({ ignoredSeries: opts.ignore ? [...rest, key] : rest });
      // Undoing a series also clears any one-off flags inside it.
      if (!opts.ignore) {
        for (const e of this.store.listEvents()) if (e.ignored && seriesKey(e) === key) this.store.updateEvent(e.id, { ignored: false });
      }
    }
    return { event: this.store.getEvent(id)!, ignoredSeries: settings.ignoredSeries };
  }

  /**
   * Show an event as free (scope "event"), every occurrence of its series ("series"), or
   * undo either. It stays on the calendar, and is still its project's host time, but
   * other work may be booked over it. The flag lives in Planner, not in the calendar.
   */
  setEventFree(id: string, opts: { scope: 'event' | 'series'; free: boolean }): { event: CalEvent; freeSeries: string[] } {
    const event = this.store.getEvent(id);
    if (!event) throw new NotFound(`No event with id ${id}`);
    if (event.taskId || event.taskIds.length) throw new UserError('That is a Planner task block; it always counts as busy.');
    let settings = this.store.getSettings();
    const key = seriesKey(event);
    if (opts.scope === 'event') {
      this.store.updateEvent(id, { free: opts.free });
    } else {
      const rest = settings.freeSeries.filter((s) => s !== key);
      settings = this.store.setSettings({ freeSeries: opts.free ? [...rest, key] : rest });
      // Undoing a series also clears any one-off flags inside it.
      if (!opts.free) {
        for (const e of this.store.listEvents()) if (e.free && seriesKey(e) === key) this.store.updateEvent(e.id, { free: false });
      }
    }
    const updated = this.store.getEvent(id)!;
    if (!opts.free && updated.calendarFree) {
      throw new UserError('Your calendar marks this event as free. Change it to busy in the calendar app instead.');
    }
    return { event: { ...updated, free: updated.free || settings.freeSeries.includes(key) }, freeSeries: settings.freeSeries };
  }

  /** Whether the scheduler counts this event as busy, and why not if it doesn't. */
  schedulingStatus(e: CalEvent): 'busy' | 'free' | 'ignored' {
    const settings = this.store.getSettings();
    if (busyMatcher(settings)(e)) return 'busy';
    if (ignoreMatcher(settings)(e)) return 'ignored';
    if (freeMatcher(settings)(e)) return 'free';
    return e.allDay ? 'free' : 'busy';
  }

  // ---- now

  blockDetail(block: CalEvent, now = Date.now()): BlockDetail {
    const ids = block.taskIds.length ? block.taskIds : block.taskId ? [block.taskId] : [];
    const tasks = ids.map((id) => this.store.getTask(id)).filter((t): t is Task => !!t);
    return {
      block,
      minutesUntilStart: Math.max(0, Math.round((Date.parse(block.startAt) - now) / 60000)),
      minutesLeft: Math.max(0, Math.round((Date.parse(block.endAt) - Math.max(now, Date.parse(block.startAt))) / 60000)),
      tasks: tasks.map((t) => {
        const index = t.checklist.findIndex((c) => !c.done);
        const p = t.projectId ? this.store.getProject(t.projectId) : null;
        return {
          id: t.id,
          title: t.title,
          notes: t.notes,
          nextStep: index < 0 ? null : { id: t.checklist[index].id, text: t.checklist[index].text, number: index + 1, of: t.checklist.length },
          checklist: t.checklist,
          links: t.links,
          contact: t.contact,
          project: p ? { id: p.id, name: p.name, tag: p.tag, links: p.links } : null,
        };
      }),
    };
  }

  /** What's happening right now: the current block and event, and what's next. */
  now(at = new Date()): {
    now: string;
    currentBlock: BlockDetail | null;
    currentEvents: CalEvent[];
    nextBlock: BlockDetail | null;
    nextEvent: (CalEvent & { minutesUntilStart: number }) | null;
  } {
    const t = at.getTime();
    const nowIso = at.toISOString();
    const ahead = this.store.listEvents({ from: nowIso, to: new Date(t + 7 * 86400_000).toISOString() });
    const counts = (e: CalEvent) => this.schedulingStatus(e) !== 'ignored' && !e.allDay;
    const isBlock = (e: CalEvent) => !!e.taskId || e.taskIds.length > 0;
    const current = ahead.filter((e) => Date.parse(e.startAt) <= t && counts(e));
    const upcoming = ahead.filter((e) => Date.parse(e.startAt) > t && counts(e));
    const block = current.find(isBlock);
    const next = upcoming.find(isBlock);
    const nextEvent = upcoming[0];
    return {
      now: nowIso,
      currentBlock: block ? this.blockDetail(block, t) : null,
      currentEvents: current.filter((e) => !isBlock(e)),
      nextBlock: next ? this.blockDetail(next, t) : null,
      nextEvent: nextEvent ? { ...nextEvent, minutesUntilStart: Math.round((Date.parse(nextEvent.startAt) - t) / 60000) } : null,
    };
  }

  // ---- capture

  preview(text: string): Captured {
    return parseCapture(text, {
      timezone: this.store.getSettings().timezone,
      projects: this.store.listProjects({ includeArchived: true }),
    });
  }

  /** Every line of `text`: steps ("- …") belong to the task above them. */
  previewLines(text: string): Captured[] {
    const items = parseCaptureLines(text, {
      timezone: this.store.getSettings().timezone,
      projects: this.store.listProjects({ includeArchived: true }),
    });
    // No estimate typed: start from what this project's tasks usually take.
    for (const item of items) {
      if (item.kind !== 'task' || item.estimateMin || item.waitingOn) continue;
      const suggested = suggestedEstimate(this.store, item.projectId);
      if (suggested) item.suggestedEstimateMin = suggested;
    }
    return items;
  }

  insights(weekOf?: Date): ReturnType<typeof weekInsights> {
    return weekInsights(this.store, weekOf);
  }

  /** Guided routines finished, by name: the day each was last done. */
  routinesDone(): Record<string, string> {
    return this.store.getValue<Record<string, string>>('routines_done') ?? {};
  }

  finishRoutine(name: string, day: string): Record<string, string> {
    const done = { ...this.routinesDone(), [name]: day };
    this.store.setValue('routines_done', done);
    return done;
  }

  /**
   * Adds each line. The first line's result is returned as before; the rest are in `also`.
   * A #tag one or two letters off an existing project's is refused (with a suggestion) unless
   * `createProject` says the new project is meant.
   */
  async capture(
    text: string,
    opts: { createProject?: boolean } = {},
  ): Promise<{ parsed: Captured; task?: Task; event?: CalEvent; project?: Project; also?: CapturedResult[] }> {
    const items = this.previewLines(text);
    if (!items.length) throw new UserError('Nothing to add.');
    const typo = items.find((i) => i.didYouMean && !i.projectId);
    if (typo && !opts.createProject) {
      throw new UserError(`There's no project #${typo.newProject}. Did you mean #${typo.didYouMean}? Fix the tag, or add it again to make a new project.`, {
        code: 'unknown_project',
        details: { tag: typo.newProject, didYouMean: typo.didYouMean },
      });
    }
    const results: CapturedResult[] = [];
    for (const parsed of items) results.push(await this.captureOne(parsed));
    const [first, ...also] = results;
    return { ...first, ...(also.length ? { also } : {}) };
  }

  private async captureOne(parsed: Captured): Promise<CapturedResult> {
    let projectId = parsed.projectId;
    let project: Project | undefined;
    if (!projectId && parsed.newProject) {
      // An earlier line may have made it already ("#garden" on every line).
      project = this.store.getProjectByTag(parsed.newProject) ?? this.store.createProject({ name: parsed.projectTag ?? parsed.newProject, tag: parsed.newProject });
      projectId = project.id;
    }
    if (parsed.kind === 'event') {
      const event = await this.createEvent({ title: parsed.title, startAt: parsed.startAt!, endAt: parsed.endAt!, projectId });
      return { parsed, event, ...(project ? { project } : {}) };
    }
    const task = this.createTask({
      title: parsed.title,
      priority: parsed.priority,
      dueAt: parsed.dueAt,
      projectId,
      ...(parsed.estimateMin || parsed.suggestedEstimateMin ? { estimateMin: parsed.estimateMin ?? parsed.suggestedEstimateMin } : {}),
      ...(parsed.recurrence ? { recurrence: parsed.recurrence } : {}),
      ...(parsed.showFrom ? { showFrom: parsed.showFrom } : {}),
      ...(parsed.checklist?.length ? { checklist: parsed.checklist.map((text) => ({ id: randomUUID(), text, done: false })) } : {}),
      ...(parsed.waitingOn ? { status: 'waiting' as const, waitingOn: parsed.waitingOn, followUpAt: parsed.followUpAt } : {}),
      ...(parsed.labels?.length ? { labels: parsed.labels } : {}),
    });
    return { parsed, task, ...(project ? { project } : {}) };
  }

  // ---- scheduling

  /**
   * Working hours mean nothing until the timezone is known: with the UTC default,
   * "09:00" would book 4 AM in New York. Refuse instead of guessing.
   */
  requireTimezone(): void {
    if (!this.store.getSettings().timezoneConfirmed) {
      throw new TimezoneUnset(
        'Planner does not know your timezone yet, so working hours would be read as UTC. Open the Planner app once, ' +
          'or set it with update_settings (e.g. timezone "America/New_York"), then try again.',
      );
    }
  }

  freeSlots(opts: { from?: string; to?: string; minMinutes?: number }): FreeSlot[] {
    this.requireTimezone();
    const from = opts.from ? new Date(opts.from) : new Date();
    const to = opts.to ? new Date(opts.to) : new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000);
    const events = this.store.listEvents({ from: from.toISOString(), to: to.toISOString() });
    return findFreeSlots(events, this.store.getSettings(), { from, to, minMinutes: opts.minMinutes });
  }

  propose(opts: { taskIds?: string[]; now?: Date; until?: Date } = {}): ScheduleProposal {
    this.requireTimezone();
    const now = opts.now ?? new Date();
    return proposeSchedule({
      // Every task, so "after X" can see an X that's waiting on someone or already done.
      tasks: this.store.listTasks({}),
      events: this.store.listEvents({ from: now.toISOString() }),
      settings: this.store.getSettings(),
      projects: this.store.listProjects(),
      now,
      taskIds: opts.taskIds,
      until: opts.until,
      year: this.year.scheduling(now),
    });
  }

  /**
   * Room for an urgent task before it's due: books it as if less urgent task blocks (lower
   * priority, due later or not at all, not pinned) weren't there, then finds new time for the
   * ones it displaced. Nothing changes until the proposal is applied with its `release` list.
   */
  makeRoom(taskId: string, now = new Date()): ScheduleProposal {
    this.requireTimezone();
    const task = this.store.getTask(taskId);
    if (!task) throw new NotFound(`No task with id ${taskId}`);
    if (!task.dueAt) throw new UserError('Make room is for a task with a due date: give it one first.');
    const due = Date.parse(task.dueAt);
    const settings = this.store.getSettings();
    const projects = this.store.listProjects();
    const tasks = this.store.listTasks({});
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const events = this.store.listEvents({ from: now.toISOString() });

    const lessUrgent = (id: string) => {
      const other = byId.get(id);
      if (!other || other.id === task.id || other.pinnedAt) return false;
      const laterDue = !other.dueAt || Date.parse(other.dueAt) > due;
      return laterDue && other.priority <= task.priority;
    };
    const movable = events.filter(
      (e) =>
        e.source === 'local' && !e.outcome && Date.parse(e.startAt) > now.getTime() && Date.parse(e.startAt) < due &&
        (e.taskId ? lessUrgent(e.taskId) : e.taskIds.length > 0 && e.taskIds.every(lessUrgent)),
    );
    const movableIds = new Set(movable.map((e) => e.id));
    const year = this.year.scheduling(now);
    const first = proposeSchedule({ tasks, events: events.filter((e) => !movableIds.has(e.id)), settings, projects, now, taskIds: [task.id], batch: false, year });
    const overlaps = (e: CalEvent) => first.blocks.some((b) => b.startAt < e.endAt && b.endAt > e.startAt);
    const release = movable.filter(overlaps);
    if (!release.length) {
      return first.blocks.length || first.unscheduled.length ? first : { ...first, warnings: ['It already has all its time booked.'] };
    }

    // Now the displaced work gets new time, around everything including the new blocks.
    const releaseIds = new Set(release.map((e) => e.id));
    const asEvents: CalEvent[] = first.blocks.map((b, i) => ({
      id: `proposed-${i}`, title: b.title, notes: '', startAt: b.startAt, endAt: b.endAt, allDay: false,
      taskId: b.taskId, googleId: null, externalId: null, source: 'local', projectId: b.projectId ?? null,
      taskIds: b.taskIds ?? [], ignored: false, free: false, calendarFree: false, outcome: null,
    }));
    const displaced = [...new Set(release.flatMap((e) => (e.taskId ? [e.taskId] : e.taskIds)))];
    const second = proposeSchedule({
      tasks, events: [...events.filter((e) => !releaseIds.has(e.id)), ...asEvents], settings, projects, now, taskIds: displaced, year,
    });
    return {
      blocks: [...first.blocks, ...second.blocks].sort((a, b) => a.startAt.localeCompare(b.startAt)),
      unscheduled: [...first.unscheduled, ...second.unscheduled],
      release: release.map((e) => ({ eventId: e.id, title: e.title, from: { startAt: e.startAt, endAt: e.endAt } })),
      ...(first.warnings || second.warnings ? { warnings: [...(first.warnings ?? []), ...(second.warnings ?? [])] } : {}),
    };
  }

  /** Gives up booked blocks (a make-room proposal's `release`) before booking new ones. */
  async release(eventIds: string[]): Promise<void> {
    for (const id of eventIds) {
      const e = this.store.getEvent(id);
      if (e && e.source === 'local' && (e.taskId || e.taskIds.length)) await this.deleteEvent(id);
    }
  }

  async apply(blocks: Booking[]): Promise<CalEvent[]> {
    const created: CalEvent[] = [];
    for (const b of blocks) {
      if (b.taskIds && b.taskIds.length > 1) {
        for (const id of b.taskIds) if (!this.store.getTask(id)) throw new NotFound(`No task with id ${id}`);
        created.push(await this.createEvent({ title: batchTitle(b.taskIds.length), startAt: b.startAt, endAt: b.endAt, taskIds: b.taskIds }));
        continue;
      }
      const taskId = b.taskId ?? b.taskIds?.[0];
      const task = taskId ? this.store.getTask(taskId) : null;
      if (!task) throw new NotFound(`No task with id ${taskId}`);
      created.push(await this.createEvent({ title: task.title, startAt: b.startAt, endAt: b.endAt, taskId: task.id }));
    }
    return created;
  }

  /** Propose and book in one step, for agents told to "just plan it". */
  async autoSchedule(opts: { taskIds?: string[] } = {}): Promise<{ created: CalEvent[]; unscheduled: ScheduleProposal['unscheduled'] }> {
    const proposal = this.propose(opts);
    return { created: await this.apply(proposal.blocks), unscheduled: proposal.unscheduled };
  }

  // ---- settings and sync

  getSettings(): Settings {
    return this.store.getSettings();
  }

  setSettings(patch: Partial<Settings>): Settings {
    return this.store.setSettings(patch);
  }

  /** Pull from Google if connected and the mirror is older than `maxAgeMs`. */
  async syncIfStale(maxAgeMs = 5 * 60 * 1000): Promise<void> {
    if (!this.google.connected) return;
    const last = this.google.status().lastSyncAt;
    if (last && Date.now() - Date.parse(last) < maxAgeMs) return;
    await this.sync();
  }

  async sync(): Promise<void> {
    try {
      await this.google.pull();
    } catch (err) {
      this.store.setValue('google_error', (err as Error).message);
      throw err;
    }
  }
}

/** Where a device occurrence sits in its series: the start its id carries, else its own start. */
export function occurrenceStartOf(e: Pick<CalEvent, 'externalId' | 'startAt'>): string {
  return (e.externalId && occurrenceStart(e.externalId)) || e.startAt;
}
