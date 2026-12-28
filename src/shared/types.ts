/**
 * 'todo' = open and schedulable, 'waiting' = on someone else (never scheduled;
 * comes back to 'todo' at followUpAt), 'done' = finished, 'someday' = parked: an idea
 * or work set aside. Never scheduled, never overdue, not counted as open.
 */
export type TaskStatus = 'todo' | 'waiting' | 'done' | 'someday';

/** One dated entry in a task's activity log. Entries are added, never edited in place. */
export interface TaskNote {
  id: string;
  taskId: string;
  at: string;
  author: 'user' | 'claude' | 'system';
  text: string;
  /** Set by the writer so a rerun replaces its own entry instead of adding another. */
  key?: string;
}

/** One dated entry in a project's journal, e.g. a weekly check-in summary. */
export interface ProjectEntry {
  id: string;
  at: string;
  label: string;
  summary: string;
  author: 'user' | 'claude' | 'system';
  key?: string;
}

/** How many log or journal entries ride along on a task or project; older ones are fetched. */
export const RECENT_ENTRIES = 3;

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

/**
 * What every occurrence of a repeating event shares. Device occurrences carry
 * "<identifier>@<start>"; dropping the start leaves the series.
 */
export function seriesKey(e: Pick<CalEvent, 'id' | 'source' | 'externalId'>): string {
  if (e.source === 'device' && e.externalId) return e.externalId.replace(/@\d{4}-\d\d-\d\dT[\d:.]+Z$/, '');
  return e.externalId ?? e.id;
}

/** The start a device occurrence id carries ("<identifier>@<start>"), or null for a one-off event. */
export function occurrenceStart(externalId: string): string | null {
  const m = /@(\d{4}-\d\d-\d\dT[\d:.]+Z)$/.exec(externalId);
  return m ? m[1] : null;
}

/**
 * A change made in Planner to an event from the device's calendars. The server applies it to
 * its copy at once and hands it to the calendar bridge, which makes it in Apple Calendar (and
 * so in Google or iCloud) on its next sync.
 *  span 'future': this occurrence and every later one in the series (deletes only).
 */
export interface DeviceEdit {
  id: string;
  externalId: string;
  title: string;
  kind: 'move' | 'delete';
  span: 'this' | 'future';
  /** The occurrence's start in the calendar when the edit was made: how the bridge finds it. */
  occurrenceStartAt: string;
  /** The new times, for a move. */
  startAt?: string;
  endAt?: string;
  createdAt: string;
}

/** A pointer to what a task or project depends on: an email thread, a doc, a contract. */
export interface Link {
  label: string;
  url: string;
}

/** The person a waiting task is on, with a way to reach them. */
export interface Contact {
  name: string;
  email?: string;
  phone?: string;
}

/** Where a task came from, so an agent can match it to its own records. */
export type TaskSource = 'gmail' | 'claude' | 'manual';

/**
 * How a task repeats, read in the user's timezone. Completing one instance
 * creates the next. byDay is ISO weekdays (1 = Monday); byMonthDay is 1–31
 * (clamped to the month's length).
 */
export interface Recurrence {
  freq: 'daily' | 'weekly' | 'monthly';
  /** Every n days / weeks / months. Default 1. */
  interval?: number;
  byDay?: number[];
  byMonthDay?: number[];
  /** Hide the next instance until this many days before it is due (a bill reminder). */
  leadTimeDays?: number;
}

export interface Task {
  id: string;
  title: string;
  notes: string;
  status: TaskStatus;
  /** 1 = low, 2 = normal, 3 = high */
  priority: number;
  estimateMin: number;
  dueAt: string | null;
  createdAt: string;
  completedAt: string | null;
  projectId: string | null;
  checklist: ChecklistItem[];
  /** Who the task is waiting on (status 'waiting', or a resurfaced follow-up). */
  waitingOn: string | null;
  /** When a waiting task comes back to 'todo'. */
  followUpAt: string | null;
  links: Link[];
  contact: Contact | null;
  source: TaskSource | null;
  /** The source's own id: a Gmail thread id, a Claude doc id. */
  externalRef: string | null;
  recurrence: Recurrence | null;
  /** Shared by every instance of a repeating task. */
  seriesId: string | null;
  /** Not shown or scheduled before this time (a repeating task's lead time). */
  showFrom: string | null;
  /** When the current wait (or the last chase) began; replies are looked for after this. */
  waitingSince: string | null;
  /** When the person you're waiting on emailed back, found through Gmail. */
  repliedAt: string | null;
  /** The start of that email. */
  replySnippet: string | null;
  /** Do it at exactly this time: the scheduler books it there and nowhere else. */
  pinnedAt: string | null;
  /** Can't start until this task is done (or has all its time booked earlier). */
  afterTaskId: string | null;
  /** Smallest block worth having for this task. Default 30 minutes. */
  minChunkMin: number | null;
  /** Book it in one sitting, never split across blocks. */
  noSplit: boolean;
  /** Minutes actually spent: the blocks marked done for it. Set by the server. */
  actualMin: number;
  /** The estimate before done blocks started counting it down; null until one does. Set by the server. */
  firstEstimateMin?: number | null;
  /** The year goal this is for (see YearItem), so a day's work says what it's for. */
  goalId?: string | null;
  /** Free-form areas inside a project ("gbp", "social"), lower case. "watch" marks something to keep an eye on. */
  labels: string[];
  /** Goes up by one on every change to the task itself (not its log). Pass it back as ifVersion to pin a write. */
  version: number;
  /** The newest few entries of the activity log, newest first. Set by the server. */
  activity: TaskNote[];
  /** How many entries the log has in all. */
  activityCount: number;
}

/** A weekly window, e.g. weekdays 06:45–08:15, in the user's timezone. */
export interface TimeWindow {
  /** ISO weekdays, 1 = Monday … 7 = Sunday */
  days: number[];
  start: string; // "06:45"
  end: string; // "08:15"
}

/**
 * A working-hours range. `quick` ranges only take short tasks and Quick batches
 * (the gap before a shift); `deep` ranges only take longer work. Unset takes anything.
 */
export interface WorkRange extends TimeWindow {
  mode?: 'deep' | 'quick';
}

export const PROJECT_COLORS = ['amber', 'teal', 'indigo', 'rose', 'green', 'violet', 'orange', 'slate'] as const;
export type ProjectColor = (typeof PROJECT_COLORS)[number];

export interface Project {
  id: string;
  name: string;
  /** Short handle used as #tag in capture, lower case, no spaces. */
  tag: string;
  color: ProjectColor;
  emoji: string;
  archived: boolean;
  sortOrder: number;
  /** When this project's tasks may be scheduled. Empty = working hours. */
  windows: TimeWindow[];
  /** If true, never fall back to working hours when the windows are full. */
  windowStrict: boolean;
  /**
   * Text matched against mirrored calendar event titles (case-insensitive).
   * Matching events become time for this project's tasks instead of busy time.
   */
  hostMatch: string | null;
  links: Link[];
  /** Objectives, how success is measured, standing rules. */
  brief: string;
  /** The area of life it belongs to in the year plan, if any. Several projects can share one. */
  areaId?: string | null;
  /** Goes up by one on every change to the project. Pass it back as ifVersion to pin a write. */
  version: number;
  /** The newest few journal entries, newest first. Set by the server. */
  journal: ProjectEntry[];
}

export interface CalEvent {
  id: string;
  title: string;
  notes: string;
  startAt: string;
  endAt: string;
  allDay: boolean;
  /** Set when this event is a time block reserved for a task. */
  taskId: string | null;
  googleId: string | null;
  /** Id the device calendar gave this event (source 'device' only). */
  externalId: string | null;
  /** The event's own project, or its task's project for task blocks. */
  projectId: string | null;
  /** Tasks sharing one batched block ("Quick: 3 tasks"). Empty otherwise. */
  taskIds: string[];
  /**
   * 'local' = created in Planner, 'google' = pulled from Google Calendar,
   * 'device' = mirrored from the calendars on the user's Mac or iPhone (read-only here).
   */
  source: 'local' | 'google' | 'device';
  /** Set on this one event: the scheduler treats it as if it were not there. */
  ignored: boolean;
  /**
   * "Show as free", set in Planner: the event stays on the calendar (and is still a
   * project's host time) but other work may be booked over it. For a whole series,
   * see Settings.freeSeries; listEvents folds that in.
   */
  free: boolean;
  /** The source calendar marks it Free (Apple "Show As: Free", Google "Show as available"). */
  calendarFree: boolean;
  /** For a task block once it's over: whether the work happened. */
  outcome: 'done' | 'missed' | null;
}

export interface Settings {
  /** IANA zone used for working hours and for reading typed dates. */
  timezone: string;
  timezoneConfirmed: boolean;
  workStart: string; // "09:00"
  workEnd: string; // "17:00"
  /** ISO weekdays, 1 = Monday … 7 = Sunday */
  workDays: number[];
  maxBlockMin: number;
  horizonDays: number;
  /** Minutes kept free before and after long fixed events. 0 = off. */
  bufferMin: number;
  /** Events at least this long get the buffer. */
  bufferMinEventMin: number;
  /**
   * Per-day working hours. When non-empty it replaces workStart/workEnd/workDays,
   * so each day can have its own hours (or none).
   */
  workHours: WorkRange[];
  /**
   * Title fragments (case-insensitive) of events that always block time, even
   * all-day ones, and are never used as a project's host time. E.g. "Rosie's shift".
   */
  busyMatch: string[];
  /** Title fragments of events the scheduler ignores (a stale template, a reminder-only event). */
  ignoreMatch: string[];
  /** Series keys (see seriesKey) of repeating events the scheduler ignores. */
  ignoredSeries: string[];
  /** Series keys of repeating events shown as free: on the calendar, but not blocking time. */
  freeSeries: string[];
  /** Kept free inside working hours, e.g. lunch on weekdays 12:00–13:00. */
  breaks: TimeWindow[];
  /** Most minutes of task blocks in one day. 0 = no limit. */
  dailyCapMin: number;
  /** Gmail threads that become tasks on their own: starred ones, and ones with gmailLabel. */
  gmailCapture: { starred: boolean; label: boolean };
  /** The Gmail label that sends an email to Planner. Made in Gmail if it doesn't exist. */
  gmailLabel: string;
  /**
   * When Planner takes a star off (the task is done, or dropped in triage), the email is filed
   * under this label, so emails that were worth starring stay easy to find. Empty = don't.
   */
  gmailKeepLabel: string;
  /**
   * Task blocks still unmarked this many hours after they end count as missed, and
   * their work is booked again automatically. 0 = off: they wait for you to review.
   */
  rebookAfterHours: number;
}

export interface ProposedBlock {
  /** The task, or the first task of a batch. */
  taskId: string;
  /** Set for a batched block covering several short tasks. */
  taskIds?: string[];
  title: string;
  startAt: string;
  endAt: string;
  /** True when the block ends after the task's due time. */
  late: boolean;
  projectId: string | null;
  /** True when the project's windows were full and working hours were used instead. */
  outsideWindow?: boolean;
}

/** A task block the scheduler would move to make room for something more urgent. */
export interface BlockMove {
  eventId: string;
  title: string;
  from: { startAt: string; endAt: string };
}

export interface ScheduleProposal {
  blocks: ProposedBlock[];
  /** Tasks that did not fit inside the planning horizon, with why when it isn't just "no room". */
  unscheduled: { taskId: string; title: string; remainingMin: number; reason?: string }[];
  /** Days booked past dailyCapMin, or other things worth knowing about the plan. */
  warnings?: string[];
  /** Planning up to a date: open tasks left for later because they didn't fit and aren't due by then. */
  deferred?: number;
  /** Booked blocks to give up so the new ones fit (make room). Applying removes them first. */
  release?: BlockMove[];
}

export interface FreeSlot {
  startAt: string;
  endAt: string;
  minutes: number;
}

export interface Captured {
  kind: 'task' | 'event';
  title: string;
  priority: number;
  estimateMin: number | null;
  dueAt: string | null;
  startAt: string | null;
  endAt: string | null;
  /** The #tag as typed, without the #. */
  projectTag: string | null;
  /** The matching project, if the tag matched one. */
  projectId: string | null;
  /** Set when the tag matched nothing: a project with this tag is created on save. */
  newProject: string | null;
  /** "@Sam …" makes a waiting-on task. */
  waitingOn: string | null;
  /** "+gbp +print": labels for the task. Only present when some were typed. */
  labels?: string[];
  followUpAt: string | null;
  /** "every Monday", "daily", "every month on the 15th". Only present when the line repeats. */
  recurrence?: Recurrence;
  /** "start Tuesday": the task stays out of the lists until then. */
  showFrom?: string;
  /** Lines under it starting with "- ", "* " or "[ ]". */
  checklist?: string[];
  /** The #tag matched nothing but looks like a typo of this existing project's tag. */
  didYouMean?: string;
  /** No estimate typed: what tasks in this project usually take (used when it's added). */
  suggestedEstimateMin?: number;
}

/** How a week went (GET /api/insights). */
export interface Insights {
  /** Monday, YYYY-MM-DD in the user's timezone. */
  weekStart: string;
  days: { date: string; count: number }[];
  total: number;
  lastWeekTotal: number;
  /** Time actually spent where blocks were marked, else the estimates. */
  minutesDone: number;
  byProject: { projectId: string | null; name: string | null; count: number; minutes: number; kept: number; missed: number }[];
  blocksKept: number;
  blocksMissed: number;
  withDue: number;
  onTime: number;
  carriedOver: number;
  streak: number;
  /** Per project: how long finished tasks really took against their estimates. */
  estimates: { projectId: string | null; name: string | null; tasks: number; estimatedMin: number; actualMin: number; ratio: number; typicalMin: number }[];
  tips: string[];
}

export interface GoogleStatus {
  configured: boolean;
  connected: boolean;
  lastSyncAt: string | null;
  error: string | null;
}

export interface GmailStatus {
  configured: boolean;
  connected: boolean;
  lastCheckAt: string | null;
  error: string | null;
  /** Allowed to reply, mark read and archive (an older read-only connection is not). */
  canReply: boolean;
}

export interface InboxThread {
  id: string;
  subject: string;
  snippet: string;
  lastAt: string;
  unread: boolean;
  messageCount: number;
  /** Starred, or carrying the capture label: Planner makes it a task. */
  flagged: boolean;
  /** Gmail marked it Important: the app's Priority view shows these. */
  important: boolean;
  /** The open task made from this thread, if any. */
  taskId: string | null;
  /** You wrote the last message (so it isn't waiting on your reply). */
  lastFromMe: boolean;
}

/** Everyone who emailed lately, with their threads, like a Messages list. */
export interface InboxPerson {
  email: string;
  name: string;
  lastAt: string;
  unread: number;
  threads: InboxThread[];
  /** Open tasks with this person as their contact. */
  taskIds: string[];
}

export interface InboxMessage {
  id: string;
  from: { name: string; email: string };
  fromMe: boolean;
  at: string;
  text: string;
}

export interface InboxConversation {
  id: string;
  subject: string;
  messages: InboxMessage[];
}

export interface AppState {
  tasks: Task[];
  events: CalEvent[];
  projects: Project[];
  settings: Settings;
  google: GoogleStatus;
  gmail: GmailStatus;
  /** Guided routines (Plan My Day, Wrap Up…) and the day each was last finished, YYYY-MM-DD. */
  routinesDone?: Record<string, string>;
  /** From the year plan. Missing on servers without one built in; null until a plan is started. */
  year?: YearToday | null;
}

/** The working-hour ranges in force: per-day workHours when set, else the one weekly range. */
export function workRanges(settings: Pick<Settings, 'workHours' | 'workDays' | 'workStart' | 'workEnd'>): WorkRange[] {
  if (settings.workHours?.length) return settings.workHours;
  return [{ days: settings.workDays, start: settings.workStart, end: settings.workEnd }];
}

// ---- Plan My Year. Dates here are local days ("2027-03-01"); weeks are named by their Monday.

/** A part of life the year covers (Making, Home, People). Projects can belong to one. */
export interface YearArea {
  id: string;
  name: string;
  color: ProjectColor;
  emoji: string;
  sortOrder: number;
  archived: boolean;
  /** Minutes a week at Steady. Slow is half of it, Push is double. */
  steadyMin: number;
}

/** 0 Off, 1 Slow, 2 Steady, 3 Push. */
export type PaceLevel = 0 | 1 | 2 | 3;
export const PACE_NAMES = ['Off', 'Slow', 'Steady', 'Push'] as const;

/** What already fills an ordinary week, inside waking hours. */
export interface UsualWeek {
  /** Shifts and other long blocks. */
  workMin: number;
  /** Everything else on the calendar. */
  otherMin: number;
}

export interface YearPlan {
  year: number;
  /** How many areas may be on Push in one week. */
  maxPush: number;
  /** The share of open time kept free, 0–90. */
  leaveEmptyPct: number;
  wakingStart: string;
  wakingEnd: string;
  /** The challenge, adventure and habit spots are shown. */
  showSlots: boolean;
  /** Null until it's confirmed; a guess is used until then. */
  usualWeek: UsualWeek | null;
}

/** goal, the one big challenge, a small adventure, a quarter's habit, time off, or a fixed date. */
export type YearItemKind = 'goal' | 'big' | 'adventure' | 'habit' | 'off' | 'date';
export type YearItemStatus = 'idea' | 'this_year' | 'maybe' | 'not_this_year' | 'later' | 'done' | 'let_go';

export interface YearItem {
  id: string;
  year: number;
  kind: YearItemKind;
  status: YearItemStatus;
  title: string;
  /** Where it came from: something you said, or something on your calendar. */
  why: string;
  areaId: string | null;
  /** How you'll know it's done. */
  finishLine: string;
  startDate: string | null;
  /** Last day, inclusive. */
  endDate: string | null;
  /** Which spot it fills: an adventure's two months ("1"–"6"), a habit's quarter ("q1"–"q4"). */
  slot: string | null;
  /** Your own guess at the work, before Planner adds for how long things really take. */
  neededMin: number | null;
  firstStep: string;
  sortOrder: number;
  /** Who wrote it: you, Planner's rules, the model on the device, or Claude. */
  origin: 'me' | 'planner' | 'model' | 'claude';
  /** The calendar event made for it, once you said yes to that. */
  eventId: string | null;
  updatedAt: string;
}

export interface YearAnswer {
  key: string;
  value: unknown;
  skipped: boolean;
  source: 'app' | 'claude';
  answeredAt: string;
}

/** An all-day or multi-day event somewhere in the year, read apart from the 60-day calendar. */
export interface YearDate {
  source: 'google' | 'device';
  id: string;
  title: string;
  startDate: string;
  endDate: string;
  /** Your call on it: away days take the time out, "note" keeps them, "hide" drops it. Null = Planner's guess. */
  counts: 'away' | 'note' | 'hide' | null;
}

/** One week's room and pace, worked out on the server so every client agrees. */
export interface YearWeek {
  weekStart: string;
  /** 'calendar' = your real events; 'estimate' = your usual week. */
  basis: 'calendar' | 'estimate';
  daysOff: number;
  openMin: number;
  /** What the year may use, after everyday tasks and the share left empty. */
  yearMin: number;
  /** What the pace asks for. */
  askedMin: number;
  pushAreas: string[];
  fits: boolean;
  /** Said plainly when it doesn't fit; null when it does. */
  note: string | null;
}

export interface YearSuggestion {
  title: string;
  /** The reason, always from an answer or the calendar. Never empty. */
  because: string;
  /** Send this as the answer's value to choose it. */
  value: unknown;
}

/** One question, with everything a screen or a chat needs to ask it. */
export interface YearQuestion {
  key: string;
  step: string;
  sitting: number;
  sittingName: string;
  title: string;
  text: string;
  /** The one obvious button. */
  main: string;
  /** What the main button answers, when it can be pressed without typing anything. */
  accept?: unknown;
  /** Other buttons, with the value each one answers. */
  others: { label: string; value?: unknown }[];
  /** At most three. */
  suggestions: YearSuggestion[];
  /** Typing or saying your own answer is welcome. */
  somethingElse: boolean;
  /** Every question can be skipped. */
  canSkip: true;
  minutes: number;
  itemId?: string;
  /** What the answer's value looks like, in words. */
  answerWith: string;
  /** What the screen shows: the usual week, the dates, the areas, the ideas. */
  show?: unknown;
}

/** The year, as small as /api/state can carry it. Null when there's no plan yet. */
export interface YearToday {
  year: number;
  /** "Today is for: Raised beds · 1 h at 7 PM." */
  today: string;
  focus: string | null;
  goals: { id: string; title: string; areaId: string | null }[];
  card: YearCard | null;
}

/** One small step from the year, offered once a day. */
export interface YearCard {
  id: string;
  itemId: string;
  title: string;
  because: string;
  minutes: number;
  startAt: string;
  endAt: string;
}
