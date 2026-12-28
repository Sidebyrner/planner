import { Router, type NextFunction, type Request, type Response } from 'express';
import { NotFound, UserError } from './errors.js';
import { z } from 'zod';
import { PROJECT_COLORS, type AppState } from '../shared/types.js';
import { randomToken, type Auth, type Caller } from './auth.js';
import { backupDatabase, type BackupConfig } from './backup.js';
import { checkBridge, DeviceSync, syncDevice } from './device.js';
import { exportData, importData, type ExportData } from './export.js';
import { Inbox } from './inbox.js';
import type { Planner } from './planner.js';

const when = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Not a valid date');
const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const ChecklistSchema = z
  .array(z.object({ id: z.string().min(1).max(100), text: z.string().trim().min(1).max(500), done: z.boolean() }))
  .max(100);

// Only schemes that are safe to render as a link in the web app.
export const LinkSchema = z.object({
  label: z.string().trim().min(1).max(100),
  url: z
    .string()
    .trim()
    .max(2000)
    .refine((u) => /^(https?:\/\/|mailto:|tel:)/i.test(u), 'Links must start with https://, http://, mailto: or tel:'),
});
export const LinksSchema = z.array(LinkSchema).max(20);
export const LabelsSchema = z.array(z.string().trim().min(1).max(40)).max(20);
export const ContactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(200).optional(),
  phone: z.string().trim().min(3).max(40).optional(),
});
export const RecurrenceSchema = z
  .object({
    freq: z.enum(['daily', 'weekly', 'monthly']),
    interval: z.number().int().min(1).max(52).optional(),
    byDay: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
    byMonthDay: z.array(z.number().int().min(1).max(31)).min(1).max(31).optional(),
    leadTimeDays: z.number().int().min(0).max(60).optional(),
  })
  .refine((r) => !(r.byDay && r.freq !== 'weekly'), 'byDay only applies to weekly repeats')
  .refine((r) => !(r.byMonthDay && r.freq !== 'monthly'), 'byMonthDay only applies to monthly repeats');

const taskFields = {
  title: z.string().trim().min(1).max(300),
  notes: z.string().max(5000),
  priority: z.number().int().min(1).max(3),
  estimateMin: z.number().int().min(5).max(24 * 60),
  dueAt: when.nullable(),
  status: z.enum(['todo', 'waiting', 'done', 'someday']),
  projectId: z.string().nullable(),
  checklist: ChecklistSchema,
  waitingOn: z.string().trim().max(100).nullable(),
  followUpAt: when.nullable(),
  links: LinksSchema,
  contact: ContactSchema.nullable(),
  source: z.enum(['gmail', 'claude', 'manual']).nullable(),
  externalRef: z.string().trim().max(500).nullable(),
  recurrence: RecurrenceSchema.nullable(),
  pinnedAt: when.nullable(),
  afterTaskId: z.string().nullable(),
  minChunkMin: z.number().int().min(15).max(480).nullable(),
  noSplit: z.boolean(),
  labels: LabelsSchema,
  goalId: z.string().nullable(),
};
const TaskCreate = z.object(taskFields).partial().required({ title: true });
export const EmailTask = z.object({
  kind: z.enum(['task', 'followup']).default('task'),
  title: z.string().trim().min(1).max(300).optional(),
  notes: z.string().max(5000).optional(),
  dueAt: when.nullable().optional(),
  estimateMin: z.number().int().min(5).max(24 * 60).optional(),
  priority: z.number().int().min(1).max(3).optional(),
  projectId: z.string().nullable().optional(),
  checklist: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
  waitingOn: z.string().trim().min(1).max(100).optional(),
});
const TaskPatch = z.object(taskFields).partial();

const eventFields = {
  title: z.string().trim().min(1).max(300),
  notes: z.string().max(5000),
  startAt: when,
  endAt: when,
  allDay: z.boolean(),
  taskId: z.string().nullable(),
  projectId: z.string().nullable(),
};
const EventCreate = z.object(eventFields).partial().required({ title: true, startAt: true, endAt: true });
const EventPatch = z.object(eventFields).partial().omit({ taskId: true });

export const WindowSchema = z
  .object({ days: z.array(z.number().int().min(1).max(7)).min(1), start: hm, end: hm })
  .refine((w) => w.end > w.start, 'A window must end after it starts');
const projectFields = {
  name: z.string().trim().min(1).max(80),
  tag: z.string().trim().min(1).max(40),
  color: z.enum(PROJECT_COLORS),
  emoji: z.string().max(16),
  archived: z.boolean(),
  sortOrder: z.number().int(),
  windows: z.array(WindowSchema).max(14),
  windowStrict: z.boolean(),
  hostMatch: z.string().trim().max(100).nullable(),
  links: LinksSchema,
  brief: z.string().max(10000),
  areaId: z.string().nullable(),
};
const ProjectCreate = z.object(projectFields).partial().required({ name: true });
const ProjectPatch = z.object(projectFields).partial();
/** Optional on a PATCH: write only if the task or project is still at this version (409 stale_version otherwise). */
const IfVersion = { ifVersion: z.number().int().min(1).optional() };

const Booking = z
  .object({ taskId: z.string().optional(), taskIds: z.array(z.string()).min(1).max(20).optional(), startAt: when, endAt: when })
  .refine((b) => b.taskId || b.taskIds, 'Each block needs a taskId or taskIds');

const HM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const WorkRange = z
  .object({
    days: z.array(z.number().int().min(1).max(7)).min(1),
    start: HM,
    end: HM,
    mode: z.enum(['deep', 'quick']).optional(),
  })
  .refine((r) => r.end > r.start, 'A working-hours range must end after it starts');

export const SettingsPatch = z
  .object({
    timezone: z.string().refine((tz) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'Unknown timezone'),
    timezoneConfirmed: z.boolean(),
    workStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    workEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    workDays: z.array(z.number().int().min(1).max(7)),
    maxBlockMin: z.number().int().min(30).max(480),
    horizonDays: z.number().int().min(1).max(60),
    bufferMin: z.number().int().min(0).max(120),
    bufferMinEventMin: z.number().int().min(15).max(24 * 60),
    workHours: z.array(WorkRange).max(28),
    busyMatch: z.array(z.string().trim().min(1).max(100)).max(20),
    ignoreMatch: z.array(z.string().trim().min(1).max(100)).max(50),
    ignoredSeries: z.array(z.string().min(1).max(500)).max(200),
    freeSeries: z.array(z.string().min(1).max(500)).max(200),
    rebookAfterHours: z.number().int().min(0).max(72),
    breaks: z.array(WindowSchema).max(14),
    dailyCapMin: z.number().int().min(0).max(24 * 60),
    gmailCapture: z.object({ starred: z.boolean(), label: z.boolean() }),
    gmailLabel: z.string().trim().min(1).max(60),
    gmailKeepLabel: z.string().trim().max(60),
  })
  .partial();

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  Promise.resolve()
    .then(() => fn(req, res))
    .then((out) => {
      if (!res.headersSent) res.json(out ?? { ok: true });
    })
    .catch(next);
};

export function apiRouter(planner: Planner, auth: Auth, backup?: BackupConfig): Router {
  const r = Router();
  const inbox = new Inbox(planner, planner.gmail);

  r.get('/me', h((req) => ({ signedIn: auth.isSignedIn(req), loginRequired: auth.loginRequired, mcpUrl: auth.mcpUrl })));

  r.post('/login', h((req, res) => {
    const { password } = z.object({ password: z.string() }).parse(req.body);
    const result = auth.login(req, res, password);
    if (result === 'throttled') return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    if (result === 'wrong') return res.status(401).json({ error: 'That password is not right.' });
    return { ok: true };
  }));

  r.post('/logout', h((req, res) => auth.logout(req, res)));

  // ---- Google sign-in callback: Calendar and Gmail, from the web (cookie) or the app (a
  // one-time state kept on the server). Reached from Google's page, so no session is needed.

  const appStates = () => planner.store.getValue<Record<string, number>>('gmail_app_states') ?? {};
  const takeAppState = (state: string): boolean => {
    const states = appStates();
    const expires = states[state];
    if (!expires) return false;
    delete states[state];
    planner.store.setValue('gmail_app_states', states);
    return expires > Date.now();
  };

  r.get('/gmail/start', (req, res) => {
    const state = String(req.query.state ?? '');
    const expires = appStates()[state];
    if (!planner.gmail?.configured) return void res.status(400).send('Google is not set up on this server.');
    if (!expires || expires < Date.now()) return void res.status(400).send('This sign-in link has expired. Start again from the app.');
    res.redirect(planner.gmail.authUrl(state));
  });

  r.get('/google/callback', async (req, res) => {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const fromApp = !!state && state.startsWith('gmail.app.') && takeAppState(state);
    const cookieOk = !!state && state === req.cookies?.planner_oauth;
    res.clearCookie('planner_oauth');
    const back = (message?: string) =>
      fromApp
        ? res.redirect(`planner://gmail-connected${message ? `?error=${encodeURIComponent(message)}` : ''}`)
        : res.redirect('/');
    try {
      if (error) throw new UserError(`Google declined the connection (${error}).`);
      if (!code || !state || !(fromApp || cookieOk)) throw new UserError('The connection attempt expired. Start again from Settings.');
      if (state.startsWith('gmail.') && planner.gmail) {
        await planner.gmail.exchangeCode(code);
        inbox.clearCache();
        await planner.checkReplies().catch(() => {});
      } else {
        await planner.google.exchangeCode(code);
        // Google is the calendar now: drop the device's mirror so nothing shows twice.
        planner.dropDeviceMirror();
        await planner.sync();
      }
      back();
    } catch (err) {
      const message = (err as Error).message;
      planner.store.setValue(state?.startsWith('gmail.') ? 'gmail_error' : 'google_error', message);
      back(message);
    }
  });

  r.use(auth.requireSession);

  const state = (): AppState => ({
    tasks: planner.listTasks(),
    projects: planner.listProjects({ includeArchived: true }),
    // The client keeps a generous window so week-to-week navigation needs no refetch.
    events: planner.listEvents({
      from: new Date(Date.now() - 45 * 86400_000).toISOString(),
      to: new Date(Date.now() + 120 * 86400_000).toISOString(),
    }),
    settings: planner.getSettings(),
    gmail: planner.gmail?.status() ?? { configured: false, connected: false, lastCheckAt: null, error: null, canReply: false },
    google: planner.google.status(),
    routinesDone: planner.routinesDone(),
    year: planner.year.today(),
  });

  // Read-only: syncing and resurfacing follow-ups happen in Planner.housekeeping, on a timer.
  r.get('/state', h(() => state()));

  r.get('/projects', h(() => planner.listProjects({ includeArchived: true })));
  r.post('/projects', h((req) => planner.createProject(ProjectCreate.parse(req.body))));
  r.patch('/projects/:id', h((req) => {
    const { ifVersion, ...patch } = ProjectPatch.extend(IfVersion).parse(req.body);
    return planner.updateProject(String(req.params.id), patch, { ifVersion });
  }));
  r.delete('/projects/:id', h((req) => planner.removeProject(String(req.params.id))));
  const page = z.object({ before: when.optional(), limit: z.coerce.number().int().min(1).max(100).optional() });
  r.get('/projects/:id/entries', h((req) => planner.listProjectEntries(String(req.params.id), page.parse(req.query))));

  r.post('/tasks', h((req) => planner.createTask(TaskCreate.parse(req.body))));
  r.patch('/tasks/:id', h((req) => {
    const { ifVersion, ...patch } = TaskPatch.extend(IfVersion).parse(req.body);
    return planner.updateTask(String(req.params.id), patch, { ifVersion });
  }));
  r.delete('/tasks/:id', h((req) => planner.deleteTask(String(req.params.id))));
  // The activity log: entries are added, never edited. `id` is made by the app, so a change
  // queued offline and sent twice lands once.
  r.get('/tasks/:id/notes', h((req) => planner.listTaskNotes(String(req.params.id), page.parse(req.query))));
  r.post('/tasks/:id/notes', h((req) => {
    const { text, id } = z.object({ text: z.string().trim().min(1).max(2000), id: z.string().min(8).max(100).optional() }).parse(req.body);
    return planner.addTaskNote(String(req.params.id), { text, id, author: 'user' });
  }));

  r.post('/events', h((req) => planner.createEvent(EventCreate.parse(req.body))));
  r.patch('/events/:id', h((req) => planner.updateEvent(String(req.params.id), EventPatch.parse(req.body))));
  // ?span=future on an event from the device's calendars also deletes the rest of its series.
  r.delete('/events/:id', h((req) => {
    const { span } = z.object({ span: z.enum(['this', 'future']).optional() }).parse(req.query);
    return planner.deleteEvent(String(req.params.id), { span });
  }));
  // How a task block went: done takes its time off the estimate (finish completes its tasks),
  // missed proposes new time, clear un-marks it.
  r.post('/events/:id/outcome', h((req) => {
    const { outcome, finish } = z
      .object({ outcome: z.enum(['done', 'missed', 'clear']), finish: z.boolean().optional() })
      .parse(req.body);
    return planner.markBlock(String(req.params.id), outcome, { finish });
  }));

  // Leave a calendar event (or its whole series) out of planning, or bring it back.
  r.post('/events/:id/ignore', h((req) => {
    const { scope, ignore } = z.object({ scope: z.enum(['event', 'series']), ignore: z.boolean() }).parse(req.body);
    return planner.ignoreEvent(String(req.params.id), { scope, ignore });
  }));

  // Show a calendar event (or its whole series) as free: it stays on the calendar, other work can go over it.
  r.post('/events/:id/free', h((req) => {
    const { scope, free } = z.object({ scope: z.enum(['event', 'series']), free: z.boolean() }).parse(req.body);
    return planner.setEventFree(String(req.params.id), { scope, free });
  }));

  r.post('/capture', h((req) => {
    const { text, preview, createProject } = z
      .object({ text: z.string().trim().min(1).max(4000), preview: z.boolean().optional(), createProject: z.boolean().optional() })
      .parse(req.body);
    if (preview) {
      const items = planner.previewLines(text);
      return { parsed: items[0] ?? planner.preview(text), ...(items.length > 1 ? { items } : {}) };
    }
    return planner.capture(text, { createProject });
  }));

  r.post('/schedule/propose', h((req) => {
    // Optional: only these tasks ("plan my top 3"), and only up to a date ("the next 3 days").
    const { taskIds, until } = z
      .object({ taskIds: z.array(z.string()).max(200).optional(), until: when.optional() })
      .parse(req.body ?? {});
    return planner.propose({ taskIds, until: until ? new Date(until) : undefined });
  }));
  r.post('/schedule/apply', h(async (req) => {
    const { blocks, release } = z
      .object({ blocks: z.array(Booking).min(1), release: z.array(z.string()).max(100).optional() })
      .parse(req.body);
    if (release?.length) await planner.release(release);
    return planner.apply(blocks);
  }));
  // ---- Who can get in: web sessions, device tokens, agent tokens and connected connectors.

  r.get('/access', h((_req, res) => {
    const caller = res.locals.caller as Caller | undefined;
    return {
      sessions: auth.credentials.listSessions().map((s) => ({ ...s, current: caller?.kind === 'session' && caller.key === s.id })),
      tokens: auth.credentials.listTokens().filter((t) => t.kind !== 'refresh'),
    };
  }));
  r.post('/access/tokens', h((req) => {
    const input = z
      .object({ name: z.string().trim().min(1).max(100), kind: z.enum(['device', 'mcp']), scope: z.enum(['full', 'read']).optional() })
      .parse(req.body);
    // The token is shown this once; only its hash is kept.
    return auth.credentials.createToken(input);
  }));
  r.delete('/access/tokens/:id', h((req) => {
    const token = auth.credentials.getToken(String(req.params.id));
    if (!token) throw new NotFound('No such token.');
    auth.credentials.revokeToken(token.id);
    // Disconnecting a connector also ends its refresh token.
    if (token.oauthClient) {
      for (const t of auth.credentials.listTokens()) if (t.oauthClient === token.oauthClient) auth.credentials.revokeToken(t.id);
    }
  }));
  r.delete('/access/sessions/:id', h((req) => {
    if (!auth.credentials.revokeSession(String(req.params.id))) throw new NotFound('No such session.');
  }));

  r.get('/insights', h((req) => {
    const { week } = z.object({ week: when.optional() }).parse(req.query);
    return planner.insights(week ? new Date(week) : undefined);
  }));
  r.post('/routines/:name/done', h((req) => {
    const name = z.string().regex(/^[a-zA-Z]{1,40}$/).parse(req.params.name);
    const { day } = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    return planner.finishRoutine(name, day);
  }));

  // New time for an urgent task, moving less urgent blocks out of its way (see Planner.makeRoom).
  r.post('/schedule/make-room', h((req) => planner.makeRoom(z.object({ taskId: z.string() }).parse(req.body).taskId)));

  // ---- Plan My Year. The whole plan is only here, never in /state.

  const yearOf = (req: Request) => z.coerce.number().int().parse(req.params.year);
  const localDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

  r.get('/year/:year', h(async (req) => {
    const year = yearOf(req);
    // The first look at a year reads its dates; after that they're at most a day old.
    await planner.year.refreshDates(year).catch(() => {});
    return planner.year.view(year);
  }));
  r.get('/year/:year/question', h((req) => planner.year.question(yearOf(req), z.string().parse(req.query.key))));
  // Small changes, each saved or explained on its own, and safe to send twice.
  r.post('/year/:year/changes', h(async (req) => {
    const { changes, sentAt } = z.object({ changes: z.array(z.unknown()).min(1).max(200), sentAt: z.string().optional() }).parse(req.body);
    const year = yearOf(req);
    const results = await planner.year.applyChanges(year, changes, { source: 'app', sentAt });
    return { results, year: planner.year.view(year) };
  }));
  // A draft, or "would this fit?". Saves nothing.
  r.post('/year/:year/draft', h((req) => {
    const { lighter, check } = z
      .object({
        lighter: z.number().int().min(0).max(2).optional(),
        check: z
          .object({ title: z.string().max(200).optional(), hours: z.number().min(0.5).max(2000), areaId: z.string().nullable().optional(), startDate: localDay.optional(), endDate: localDay.optional() })
          .optional(),
      })
      .parse(req.body ?? {});
    return check ? planner.year.check(yearOf(req), check) : planner.year.view(yearOf(req), new Date(), { lighter: lighter ?? 0 });
  }));
  // Without Google, the device that syncs your calendar sends the year's all-day and multi-day events.
  r.put('/year/:year/dates', h((req) => {
    const { dates, device } = z
      .object({
        device: z.object({ id: z.string().min(1).max(100), name: z.string().max(100) }),
        dates: z.array(z.object({ id: z.string().min(1).max(500), title: z.string().max(500), startDate: localDay, endDate: localDay })).max(2000),
      })
      .parse(req.body);
    checkBridge(planner, { device });
    return planner.year.putDates(yearOf(req), 'device', dates);
  }));
  r.post('/year/cards/:id', h((req) => {
    const input = z.object({ response: z.enum(['book', 'move', 'skip']), startAt: when.optional(), endAt: when.optional() }).parse(req.body);
    return planner.year.answerCard(String(req.params.id), input);
  }));

  r.put('/device/events', h((req) => syncDevice(planner, DeviceSync.parse(req.body))));

  r.put('/settings', h((req) => planner.setSettings(SettingsPatch.parse(req.body))));

  // ---- Your data: export, import, backups

  r.get('/export', h((_req, res) => {
    const data = exportData(planner.store);
    res.setHeader('Content-Disposition', `attachment; filename="planner-export-${data.exportedAt.slice(0, 10)}.json"`);
    return data;
  }));

  r.post('/import', h((req, res) => {
    const body = req.body as ExportData;
    const settings = SettingsPatch.parse(body?.settings ?? {});
    const imported = importData(planner.store, { ...body, settings: { ...planner.getSettings(), ...settings } }, {
      replace: req.query.replace === 'true',
    });
    return { ok: true, imported };
  }));

  r.post('/backup', h((_req, res) => {
    if (!backup) return res.status(400).json({ error: 'Backups are not set up on this server.' });
    const { file, deleted } = backupDatabase(planner.store, backup);
    return { ok: true, file, deleted };
  }));

  // ---- Google Calendar

  r.get('/google/connect', (req, res) => {
    if (!planner.google.configured) return void res.status(400).send('Google Calendar is not set up on this server. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
    const state = randomToken();
    res.cookie('planner_oauth', state, { httpOnly: true, sameSite: 'lax', maxAge: 10 * 60 * 1000 });
    res.redirect(planner.google.authUrl(state));
  });

  // Gmail uses the same Google app and callback; the state says which sign-in it was.
  r.get('/gmail/connect', (req, res) => {
    if (!planner.gmail?.configured) return void res.status(400).send('Google is not set up on this server. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
    const state = `gmail.${randomToken()}`;
    res.cookie('planner_oauth', state, { httpOnly: true, sameSite: 'lax', maxAge: 10 * 60 * 1000 });
    res.redirect(planner.gmail.authUrl(state));
  });

  r.post('/gmail/check', h(async () => {
    await planner.checkReplies();
    return state();
  }));

  r.post('/gmail/disconnect', h(() => {
    inbox.clearCache();
    planner.gmail?.disconnect();
  }));

  // The app asks for a one-time link, opens it in Google's sign-in sheet, and comes back to
  // planner://gmail-connected.
  r.post('/gmail/link', h((req) => {
    if (!planner.gmail?.configured) throw new UserError('Google is not set up on this server. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
    const state = `gmail.app.${randomToken()}`;
    const states = Object.fromEntries(Object.entries(appStates()).filter(([, exp]) => exp > Date.now()));
    states[state] = Date.now() + 10 * 60 * 1000;
    planner.store.setValue('gmail_app_states', states);
    return { url: `${req.protocol}://${req.get('host')}/api/gmail/start?state=${encodeURIComponent(state)}` };
  }));

  // ---- Inbox

  const threadId = (req: Request) => z.string().min(1).max(200).parse(req.params.id);

  r.get('/inbox', h(async () => ({ people: await inbox.people() })));
  r.get('/inbox/threads/:id', h((req) => inbox.thread(threadId(req))));
  r.post('/inbox/threads/:id/reply', h((req) => inbox.reply(threadId(req), z.object({ text: z.string().trim().min(1).max(20000) }).parse(req.body).text)));
  r.post('/inbox/threads/:id/read', h(async (req) => {
    await inbox.markRead(threadId(req));
    return { ok: true };
  }));
  r.post('/inbox/threads/:id/archive', h(async (req) => {
    await inbox.archive(threadId(req));
    return { ok: true };
  }));
  // An email to a task, linked back to it; the fields override what's taken from the email.
  r.post('/inbox/threads/:id/task', h((req) => {
    const { kind, ...fields } = EmailTask.parse(req.body);
    return inbox.makeTask(threadId(req), kind, fields);
  }));
  r.post('/inbox/threads/:id/flag', h(async (req) => {
    await inbox.flag(threadId(req), z.object({ flagged: z.boolean() }).parse(req.body).flagged);
    return { ok: true };
  }));
  // Worth keeping, not worth a task: unstar, file under the keep label, remove its task.
  r.post('/inbox/threads/:id/keep', h((req) => inbox.keep(threadId(req))));
  r.post('/inbox/threads/:id/draft', h((req) => inbox.draft(threadId(req), z.object({ text: z.string().trim().min(1).max(20000) }).parse(req.body).text)));
  // Look for starred and labelled email now, instead of at the next two-minute check.
  r.post('/inbox/capture', h(async () => ({ tasks: await planner.captureEmailIfDue(new Date(), 0) })));

  r.post('/google/sync', h(async () => {
    await planner.sync();
    return state();
  }));

  r.post('/google/disconnect', h(() => planner.google.disconnect()));

  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      return void res.status(400).json({ error: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    }
    if (err instanceof UserError) {
      return void res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...err.details });
    }
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return r;
}
