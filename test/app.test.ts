import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';

/** A stand-in for Google's token and Calendar endpoints. */
function fakeGoogle() {
  const events = new Map<string, any>();
  const mail: { id: string; from: string; internalDate: number; snippet: string }[] = [];
  /** Inbox threads: Gmail-shaped messages with headers and a base64url text body. */
  const threads = new Map<string, any>();
  const sent: any[] = [];
  const modified: { id: string; remove: string[] }[] = [];
  let grantScope = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
  const calls: string[] = [];
  let seq = 0;
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url.pathname}`);
    const json = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status });
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: grantScope });
    if (url.hostname === 'gmail.googleapis.com') {
      const path = url.pathname.replace('/gmail/v1/users/me', '');
      if (path === '/profile') return json({ emailAddress: 'me@example.com' });
      if (path === '/threads') return json({ threads: [...threads.keys()].map((id) => ({ id })) });
      const modify = /^\/threads\/([^/]+)\/modify$/.exec(path);
      if (modify) {
        modified.push({ id: decodeURIComponent(modify[1]), remove: JSON.parse(init.body).removeLabelIds });
        return json({});
      }
      const thread = /^\/threads\/([^/]+)$/.exec(path);
      if (thread) return json(threads.get(decodeURIComponent(thread[1])) ?? {});
      if (path === '/messages/send') {
        const body = JSON.parse(init.body);
        sent.push({ ...body, decoded: Buffer.from(body.raw, 'base64url').toString('utf8') });
        return json({ id: 'sent1', threadId: body.threadId });
      }
      const msgId = url.pathname.split('/messages/')[1];
      if (msgId) return json(mail.find((m) => m.id === decodeURIComponent(msgId)) ?? {});
      const q = url.searchParams.get('q') ?? '';
      const from = /from:(\S+)/.exec(q)?.[1];
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0);
      const hits = mail.filter((m) => m.from === from && m.internalDate / 1000 >= after).sort((a, b) => b.internalDate - a.internalDate);
      return json(hits.length ? { messages: hits.map((m) => ({ id: m.id })) } : {});
    }
    const id = decodeURIComponent(url.pathname.split('/events/')[1] ?? '');
    if (method === 'GET') return json({ items: [...events.values()] });
    if (method === 'POST') {
      const created = { id: `g${++seq}`, status: 'confirmed', ...JSON.parse(init.body) };
      events.set(created.id, created);
      return json(created);
    }
    if (method === 'PATCH') {
      events.set(id, { ...events.get(id), ...JSON.parse(init.body) });
      return json(events.get(id));
    }
    if (method === 'DELETE') return events.delete(id) ? json(null, 204) : json({ error: { message: 'Not Found' } }, 404);
    return json({}, 400);
  }) as typeof fetch;
  return {
    events, mail, threads, sent, modified, calls, fetchFn,
    setScope: (scope: string) => { grantScope = scope; },
  };
}

let server: Server;
let base: string;
let google: ReturnType<typeof fakeGoogle>;
let cookie = '';

async function start(auth: { password?: string; mcpToken?: string } = {}) {
  google = fakeGoogle();
  const { app, planner } = createApp({
    dbPath: ':memory:',
    auth: { ...auth, secret: 'test-secret', secureCookies: false },
    google: { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost/api/google/callback' },
    fetchFn: google.fetchFn,
  });
  planner.setSettings({ timezone: 'America/New_York' });
  server = app.listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  cookie = '';
  return planner;
}

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', cookie },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const set = res.headers.getSetCookie().map((c) => c.split(';')[0]);
  if (set.length) cookie = set.join('; ');
  return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
}

beforeEach(() => start());
afterEach(() => void server.close());

const inDays = (d: number, hour: number) => {
  const t = new Date(Date.now() + d * 86400_000);
  t.setUTCHours(hour, 0, 0, 0);
  return t.toISOString();
};

describe('web API', () => {
  it('creates tasks, proposes blocks, books them, and releases them when the task is done', async () => {
    const task = (await api('POST', '/api/tasks', { title: 'Write report', estimateMin: 90 })).body;
    const proposal = (await api('POST', '/api/schedule/propose')).body;
    expect(proposal.blocks).toHaveLength(1);
    expect(proposal.blocks[0].taskId).toBe(task.id);

    const booked = (await api('POST', '/api/schedule/apply', { blocks: proposal.blocks })).body;
    expect(booked[0]).toMatchObject({ taskId: task.id, title: 'Write report' });
    // Fully booked now, so there is nothing left to propose.
    expect((await api('POST', '/api/schedule/propose')).body.blocks).toEqual([]);

    await api('PATCH', `/api/tasks/${task.id}`, { status: 'done' });
    const state = (await api('GET', '/api/state')).body;
    expect(state.tasks[0].status).toBe('done');
    expect(state.events).toEqual([]);
  });

  it('refuses to plan until the timezone is known, then plans once it is set', async () => {
    const planner = await start();
    planner.setSettings({ timezone: 'UTC', timezoneConfirmed: false });
    await api('POST', '/api/tasks', { title: 'Write report', estimateMin: 60 });
    const refused = await api('POST', '/api/schedule/propose');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/timezone/);
    await api('PUT', '/api/settings', { timezone: 'America/New_York', timezoneConfirmed: true });
    expect((await api('POST', '/api/schedule/propose')).status).toBe(200);
  });

  it('saves per-day working hours and busy rules, and rejects a backwards range', async () => {
    await start();
    const workHours = [{ days: [7, 1, 2, 3, 4], start: '09:00', end: '10:50', mode: 'quick' }];
    const saved = (await api('PUT', '/api/settings', { workHours, busyMatch: ["Rosie's shift"] })).body;
    expect(saved.workHours).toEqual(workHours);
    expect(saved.busyMatch).toEqual(["Rosie's shift"]);
    const bad = await api('PUT', '/api/settings', { workHours: [{ days: [1], start: '17:00', end: '09:00' }] });
    expect(bad.status).toBe(400);
  });

  it('proposes for chosen tasks only and marks a block over the API', async () => {
    await start();
    const a = (await api('POST', '/api/tasks', { title: 'Top one', estimateMin: 60 })).body;
    await api('POST', '/api/tasks', { title: 'Not today', estimateMin: 60 });
    const only = (await api('POST', '/api/schedule/propose', { taskIds: [a.id] })).body;
    expect(only.blocks.map((b: any) => b.taskId)).toEqual([a.id]);
    const all = (await api('POST', '/api/schedule/propose')).body;
    expect(all.blocks).toHaveLength(2);

    const start2 = Date.now() - 2 * 3600_000;
    const [block] = (await api('POST', '/api/schedule/apply', {
      blocks: [{ taskId: a.id, startAt: new Date(start2).toISOString(), endAt: new Date(start2 + 3600_000).toISOString() }],
    })).body;
    const marked = await api('POST', `/api/events/${block.id}/outcome`, { outcome: 'done' });
    expect(marked.status).toBe(200);
    expect(marked.body.tasks[0].status).toBe('done');
    expect((await api('POST', `/api/events/${block.id}/outcome`, { outcome: 'later' })).status).toBe(400);
  });

  it('rejects bad input with a readable message', async () => {
    const r = await api('POST', '/api/events', { title: 'Backwards', startAt: inDays(1, 15), endAt: inDays(1, 14) });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/end after/);
    expect((await api('POST', '/api/tasks', { title: '' })).status).toBe(400);
    expect((await api('PATCH', '/api/tasks/nope', { title: 'x' })).status).toBe(404);
  });

  it('captures a typed line and can preview without saving', async () => {
    const preview = (await api('POST', '/api/capture', { text: 'Pay rent by tomorrow 15m', preview: true })).body;
    expect(preview.parsed).toMatchObject({ kind: 'task', title: 'Pay rent', estimateMin: 15 });
    expect((await api('GET', '/api/state')).body.tasks).toEqual([]);
    const saved = (await api('POST', '/api/capture', { text: 'Pay rent by tomorrow 15m' })).body;
    expect(saved.task.title).toBe('Pay rent');
  });
});

describe('projects, waiting-on and batches', () => {
  it('creates, renames, archives and deletes projects', async () => {
    const created = (await api('POST', '/api/projects', { name: "Mr Smith's Bar", emoji: '🍺', color: 'amber' })).body;
    expect(created).toMatchObject({ tag: 'mr-smiths-bar', archived: false, windows: [] });
    expect((await api('POST', '/api/projects', { name: 'Again', tag: 'mr-smiths-bar' })).body.error).toMatch(/already a project/);

    const renamed = (await api('PATCH', `/api/projects/${created.id}`, { tag: 'bar', windows: [{ days: [6, 7], start: '10:00', end: '12:00' }] })).body;
    expect(renamed).toMatchObject({ tag: 'bar', windows: [{ days: [6, 7], start: '10:00', end: '12:00' }] });
    expect((await api('PATCH', `/api/projects/${created.id}`, { windows: [{ days: [1], start: '12:00', end: '10:00' }] })).status).toBe(400);

    // In use: archived, not deleted.
    await api('POST', '/api/tasks', { title: 'Order kegs', projectId: created.id });
    expect((await api('DELETE', `/api/projects/${created.id}`)).body).toEqual({ result: 'archived' });
    const empty = (await api('POST', '/api/projects', { name: 'Empty' })).body;
    expect((await api('DELETE', `/api/projects/${empty.id}`)).body).toEqual({ result: 'deleted' });
    expect((await api('GET', '/api/state')).body.projects.map((p: any) => [p.tag, p.archived])).toEqual([['bar', true]]);
  });

  it('captures #tags into projects, creating unknown ones', async () => {
    const bar = (await api('POST', '/api/projects', { name: 'Bar', tag: 'bar' })).body;
    const preview = (await api('POST', '/api/capture', { text: 'Order kegs #bar 15m', preview: true })).body.parsed;
    expect(preview).toMatchObject({ title: 'Order kegs', projectId: bar.id, newProject: null, estimateMin: 15 });

    const fresh = (await api('POST', '/api/capture', { text: 'Update CV #career by Friday' })).body;
    expect(fresh.parsed).toMatchObject({ newProject: 'career', projectId: null });
    expect(fresh.project).toMatchObject({ tag: 'career' });
    expect(fresh.task.projectId).toBe(fresh.project.id);

    // A unique prefix is enough once the project exists.
    expect((await api('POST', '/api/capture', { text: 'Print menus #ba', preview: true })).body.parsed.projectId).toBe(bar.id);
  });

  it('captures @Name as a waiting task that is never scheduled and comes back on its follow-up date', async () => {
    server.close();
    const planner = await start();
    const { task } = (await api('POST', '/api/capture', { text: '@Sam send the invoice tomorrow' })).body;
    expect(task).toMatchObject({ title: 'send the invoice', status: 'waiting', waitingOn: 'Sam', dueAt: null });
    expect(Date.parse(task.followUpAt)).toBeGreaterThan(Date.now());
    expect((await api('POST', '/api/schedule/propose')).body.blocks).toEqual([]);

    planner.store.updateTask(task.id, { followUpAt: new Date(Date.now() - 60_000).toISOString() });
    // Reading state changes nothing; the server's minute-by-minute housekeeping brings it back.
    expect((await api('GET', '/api/state')).body.tasks.find((t: any) => t.id === task.id).status).toBe('waiting');
    await planner.housekeeping();
    const back = (await api('GET', '/api/state')).body.tasks.find((t: any) => t.id === task.id);
    expect(back).toMatchObject({ status: 'todo', waitingOn: 'Sam' });
  });

  it('releases booked time when a task is handed to someone else', async () => {
    const task = (await api('POST', '/api/tasks', { title: 'Write report', estimateMin: 60 })).body;
    const proposal = (await api('POST', '/api/schedule/propose')).body;
    await api('POST', '/api/schedule/apply', { blocks: proposal.blocks });
    expect((await api('GET', '/api/state')).body.events).toHaveLength(1);
    await api('PATCH', `/api/tasks/${task.id}`, { status: 'waiting', waitingOn: 'Alex' });
    const state = (await api('GET', '/api/state')).body;
    expect(state.events).toEqual([]);
    expect(state.tasks[0]).toMatchObject({ status: 'waiting', waitingOn: 'Alex' });
    expect(state.tasks[0].followUpAt).toBeTruthy();
  });

  it('books a Quick batch and removes it only when every task in it is finished', async () => {
    const bar = (await api('POST', '/api/projects', { name: 'Bar', tag: 'bar' })).body;
    const ids: string[] = [];
    for (const title of ['Order limes', 'Order mix', 'Call rep']) {
      ids.push((await api('POST', '/api/tasks', { title, estimateMin: 15, projectId: bar.id })).body.id);
    }
    const proposal = (await api('POST', '/api/schedule/propose')).body;
    expect(proposal.blocks).toHaveLength(1);
    expect(proposal.blocks[0]).toMatchObject({ title: 'Quick: 3 tasks', projectId: bar.id });

    const [batch] = (await api('POST', '/api/schedule/apply', { blocks: proposal.blocks })).body;
    expect(batch).toMatchObject({ title: 'Quick: 3 tasks', taskId: null, projectId: bar.id });
    expect(batch.taskIds.sort()).toEqual([...ids].sort());
    expect((await api('POST', '/api/schedule/propose')).body.blocks).toEqual([]);

    await api('PATCH', `/api/tasks/${ids[0]}`, { status: 'done' });
    await api('DELETE', `/api/tasks/${ids[1]}`);
    let events = (await api('GET', '/api/state')).body.events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: 'Quick: 2 tasks' });
    expect(events[0].taskIds.sort()).toEqual([ids[0], ids[2]].sort());

    await api('PATCH', `/api/tasks/${ids[2]}`, { status: 'done' });
    events = (await api('GET', '/api/state')).body.events;
    expect(events).toEqual([]);
  });

  it('keeps checklists and colours blocks by their task\'s project', async () => {
    const p = (await api('POST', '/api/projects', { name: 'Home', color: 'green' })).body;
    const t = (await api('POST', '/api/tasks', { title: 'Paint', projectId: p.id, checklist: [{ id: 'a', text: 'Primer', done: false }] })).body;
    expect(t.checklist).toEqual([{ id: 'a', text: 'Primer', done: false }]);
    const block = (await api('POST', '/api/events', { title: 'Paint', startAt: inDays(1, 15), endAt: inDays(1, 16), taskId: t.id })).body;
    expect(block.projectId).toBe(p.id);
    const other = (await api('POST', '/api/projects', { name: 'Other' })).body;
    await api('PATCH', `/api/tasks/${t.id}`, { projectId: other.id });
    expect((await api('GET', '/api/state')).body.events[0].projectId).toBe(other.id);
  });
});

describe('login', () => {
  it('locks the API behind the password when one is set', async () => {
    server.close();
    await start({ password: 'hunter2' });
    expect((await api('GET', '/api/state')).status).toBe(401);
    expect((await api('POST', '/api/login', { password: 'wrong' })).status).toBe(401);
    expect((await api('POST', '/api/login', { password: 'hunter2' })).status).toBe(200);
    expect((await api('GET', '/api/state')).status).toBe(200);
    await api('POST', '/api/logout');
    expect((await api('GET', '/api/state')).status).toBe(401);
  });
});

describe('Google Calendar sync', () => {
  async function connect() {
    const start = await api('GET', '/api/google/connect');
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const done = await api('GET', `/api/google/callback?code=abc&state=${state}`);
    expect(done.status).toBe(302);
  }

  it('refuses a callback whose state does not match', async () => {
    await api('GET', '/api/google/connect');
    await api('GET', '/api/google/callback?code=abc&state=forged');
    const { google: status } = (await api('GET', '/api/state')).body;
    expect(status.connected).toBe(false);
    expect(status.error).toMatch(/expired/);
  });

  it('mirrors Google events, writes local changes through, and follows deletions', async () => {
    google.events.set('gx', { id: 'gx', status: 'confirmed', summary: 'Team sync', start: { dateTime: inDays(1, 15) }, end: { dateTime: inDays(1, 16) } });
    google.events.set('gday', { id: 'gday', status: 'confirmed', summary: 'Holiday', start: { date: '2026-11-26' }, end: { date: '2026-11-27' } });
    await connect();

    let state = (await api('GET', '/api/state')).body;
    expect(state.google.connected).toBe(true);
    const mirrored = state.events.find((e: any) => e.googleId === 'gx');
    expect(mirrored).toMatchObject({ title: 'Team sync', source: 'google', allDay: false });
    if (Date.parse('2026-11-26') > Date.now() - 14 * 86400_000 && Date.parse('2026-11-26') < Date.now() + 60 * 86400_000) {
      expect(state.events.find((e: any) => e.googleId === 'gday')).toMatchObject({ allDay: true, startAt: '2026-11-26T05:00:00.000Z' });
    }

    // Created here -> appears in Google, tagged with its task.
    const task = (await api('POST', '/api/tasks', { title: 'Deep work' })).body;
    const block = (await api('POST', '/api/events', { title: 'Deep work', startAt: inDays(2, 15), endAt: inDays(2, 16), taskId: task.id })).body;
    expect(block.googleId).toBeTruthy();
    expect(google.events.get(block.googleId)).toMatchObject({ summary: 'Deep work', extendedProperties: { private: { plannerTaskId: task.id } } });

    // Moved here -> patched in Google.
    await api('PATCH', `/api/events/${block.id}`, { startAt: inDays(2, 17), endAt: inDays(2, 18) });
    expect(google.events.get(block.googleId).start.dateTime).toBe(inDays(2, 17));

    // Moved and deleted in Google -> followed on the next sync, keeping the task link.
    google.events.get(block.googleId).start = { dateTime: inDays(3, 15) };
    google.events.get(block.googleId).end = { dateTime: inDays(3, 16) };
    google.events.delete('gx');
    state = (await api('POST', '/api/google/sync')).body;
    expect(state.events.find((e: any) => e.googleId === 'gx')).toBeUndefined();
    expect(state.events.find((e: any) => e.id === block.id)).toMatchObject({ startAt: inDays(3, 15), taskId: task.id });

    // Deleted here -> deleted in Google.
    await api('DELETE', `/api/events/${block.id}`);
    expect(google.events.has(block.googleId)).toBe(false);
  });

  it('keeps the local change and records the problem when Google is down', async () => {
    // A server whose Google account is linked, but where every call to Google fails.
    server.close();
    const { app, planner } = createApp({
      dbPath: ':memory:',
      auth: { secret: 's', secureCookies: false },
      google: { clientId: 'id', clientSecret: 'secret', redirectUri: 'x' },
      fetchFn: (async () => new Response(JSON.stringify({ error: { message: 'Backend Error' } }), { status: 503 })) as typeof fetch,
    });
    planner.store.setValue('google_tokens', { accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000 });
    planner.store.setValue('google_last_sync', new Date().toISOString());
    server = app.listen(0);
    base = `http://localhost:${(server.address() as AddressInfo).port}`;

    const created = await api('POST', '/api/events', { title: 'Offline', startAt: inDays(1, 15), endAt: inDays(1, 16) });
    expect(created.status).toBe(200);
    expect(created.body.googleId).toBeNull();
    expect((await api('GET', '/api/state')).body.google.error).toMatch(/Backend Error/);
  });
});

describe('MCP server', () => {
  async function connectClient(token?: string) {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
      }),
    );
    return client;
  }
  const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content[0].text;
    return res.isError ? { error: text } : JSON.parse(text);
  };

  it('reads a check-in with compact, filtered lists and pins writes with ifVersion', async () => {
    const client = await connectClient();
    await call(client, 'create_project', { name: "Rosie's" });
    await call(client, 'create_project', { name: 'Starred email' });
    const late = await call(client, 'create_task', { title: 'Halloween poster', project: '#rosies', dueAt: inDays(-1, 12), labels: ['print'] });
    const soon = await call(client, 'create_task', { title: 'Holiday hours', project: '#rosies', dueAt: inDays(2, 12), labels: ['gbp'] });
    await call(client, 'create_task', { title: 'No date', project: '#rosies' });
    await call(client, 'create_task', { title: 'Old newsletter', project: '#starred-email', dueAt: inDays(-3, 12) });
    await call(client, 'add_task_note', { id: late.id, text: 'At risk' });
    await call(client, 'set_checklist', { id: late.id, items: ['Proof', 'Print'] });

    // The default shape is unchanged: a bare list of full tasks.
    const plain = await call(client, 'list_tasks', { project: '#rosies' });
    expect(Array.isArray(plain)).toBe(true);
    expect(plain[0].notes).toBeDefined();

    const overdue = await call(client, 'list_tasks', { overdue: true, compact: true, excludeProjects: ['#starred-email'] });
    expect(overdue.total).toBe(1);
    expect(Object.keys(overdue.tasks[0]).sort()).toEqual(
      ['checklistProgress', 'dueAt', 'id', 'labels', 'lastNoteAt', 'overdue', 'project', 'status', 'title', 'version', 'waitingOn'],
    );
    expect(overdue.tasks[0]).toMatchObject({ id: late.id, project: "Rosie's", overdue: true, checklistProgress: '0/2', labels: ['print'], version: 2 });
    expect(overdue.tasks[0].lastNoteAt).toBeTruthy();
    expect((await call(client, 'list_tasks', { overdue: true, compact: true })).total).toBe(2);

    const window = await call(client, 'list_tasks', { dueAfter: inDays(0, 0), dueBefore: inDays(7, 0), compact: true });
    expect(window.tasks.map((t: any) => t.id)).toEqual([soon.id]);
    expect((await call(client, 'list_tasks', { project: '#rosies', overdue: false, compact: true })).total).toBe(2);
    expect((await call(client, 'list_tasks', { dueBefore: 'next week' })).error).toMatch(/ISO 8601/);
    expect((await call(client, 'list_tasks', { excludeProjects: ['#nope'] })).error).toBeTruthy();

    // A write pinned to a version that has moved on is refused and changes nothing.
    const stale = await call(client, 'update_task', { id: late.id, notes: 'Overwrite', ifVersion: 1 });
    expect(stale.error).toMatch(/version 2/);
    expect((await call(client, 'get_task', { id: late.id })).notes).toBe('');
    expect((await call(client, 'set_checklist', { id: late.id, items: ['Only'], ifVersion: 1 })).error).toMatch(/version 2/);
    const ok = await call(client, 'update_task', { id: late.id, notes: 'Printer has it', ifVersion: 2 });
    expect(ok).toMatchObject({ notes: 'Printer has it', version: 3 });
    expect((await call(client, 'set_checklist', { id: late.id, items: ['Proof', 'Print', 'Hang'], ifVersion: 3 })).version).toBe(4);

    const project = (await call(client, 'get_project', { project: '#rosies' })).project;
    await call(client, 'update_project', { project: '#rosies', brief: 'Win back regulars', ifVersion: project.version });
    expect((await call(client, 'update_project', { project: '#rosies', brief: 'Stale', ifVersion: project.version })).error).toMatch(/Nothing was written/);
    expect((await call(client, 'get_project', { project: '#rosies' })).project.brief).toBe('Win back regulars');

    const captured = await call(client, 'capture', { text: 'Reply to reviews +gbp #rosies' });
    expect(captured.task.labels).toEqual(['gbp']);
    await client.close();
  });

  it('runs a board check-in: notes, parked and watched cards, labels, brief and journal', async () => {
    const client = await connectClient();
    const project = await call(client, 'create_project', { name: "Rosie's", brief: 'Win back lapsed regulars.' });
    expect(project.brief).toBe('Win back lapsed regulars.');
    const card = await call(client, 'create_task', { title: 'Halloween poster', project: '#rosies', labels: ['Halloween'], notes: 'A3' });
    const watch = await call(client, 'create_task', { title: 'Review count on GBP', project: '#rosies', status: 'someday', labels: ['gbp', 'watch'] });
    expect(card.labels).toEqual(['halloween']);
    expect(watch.status).toBe('someday');

    // A rerun of the same check replaces its own note and its own journal entry.
    for (const text of ['[Thu 12/3] At risk: not printed', '[Thu 12/3] At risk: printing Friday']) {
      const note = await call(client, 'add_task_note', { id: card.id, text, key: 'ck-2026-12-03' });
      expect(note).toMatchObject({ author: 'claude', taskId: card.id, key: 'ck-2026-12-03' });
      await call(client, 'add_project_entry', { project: "Rosie's", key: 'ck-2026-12-03', label: 'Thursday check', summary: text });
    }
    const read = await call(client, 'get_task', { id: card.id });
    expect(read).toMatchObject({ notes: 'A3', project: "Rosie's", activityCount: 1, overdue: false, labels: ['halloween'] });
    expect(read.activity.map((n: any) => n.text)).toEqual(['[Thu 12/3] At risk: printing Friday']);
    expect((await call(client, 'get_task', { id: 'missing' })).error).toMatch(/No task/);

    const parked = await call(client, 'update_task', { id: card.id, status: 'someday' });
    expect(parked.status).toBe('someday');
    expect((await call(client, 'list_tasks', { project: '#rosies' })).map((t: any) => t.id)).toEqual([]);
    expect((await call(client, 'list_tasks', { status: 'someday', labels: ['WATCH'] })).map((t: any) => t.id)).toEqual([watch.id]);
    expect((await call(client, 'get_agenda')).openTasksByProject).toEqual([]);

    const got = await call(client, 'get_project', { project: '#rosies' });
    expect(got).toMatchObject({ project: { brief: 'Win back lapsed regulars.' }, someday: 2, open: [] });
    expect(got.project.journal).toMatchObject([{ label: 'Thursday check', summary: '[Thu 12/3] At risk: printing Friday', author: 'claude' }]);
    const journal = await call(client, 'list_project_entries', { project: '#rosies' });
    expect(journal.total).toBe(1);
    expect((await call(client, 'update_project', { project: '#rosies', brief: 'New brief' })).brief).toBe('New brief');

    const review = await call(client, 'weekly_review');
    expect(review).toMatchObject({ someday: 2, watching: [{ id: watch.id, title: 'Review count on GBP' }], overdue: [] });
  });

  it('lets the apps read and add to a task log and read a project journal', async () => {
    const task = (await api('POST', '/api/tasks', { title: 'Order kegs', labels: ['Bar'] })).body;
    expect(task).toMatchObject({ labels: ['bar'], activity: [], activityCount: 0 });
    const sent = { text: 'Rep says Thursday', id: 'phone-note-0001' };
    expect((await api('POST', `/api/tasks/${task.id}/notes`, sent)).body).toMatchObject({ author: 'user', text: 'Rep says Thursday' });
    await api('POST', `/api/tasks/${task.id}/notes`, sent);
    expect((await api('POST', `/api/tasks/${task.id}/notes`, { text: '  ' })).status).toBe(400);
    expect((await api('POST', '/api/tasks/nope/notes', { text: 'Hi' })).status).toBe(404);
    expect((await api('GET', `/api/tasks/${task.id}/notes?limit=5`)).body).toMatchObject({ total: 1, notes: [{ id: 'phone-note-0001' }] });

    const parked = (await api('PATCH', `/api/tasks/${task.id}`, { status: 'someday' })).body;
    expect(parked.status).toBe('someday');
    const state = (await api('GET', '/api/state')).body;
    expect(state.tasks.find((t: any) => t.id === task.id)).toMatchObject({ status: 'someday', activityCount: 2 });

    const project = (await api('POST', '/api/projects', { name: 'Bar', brief: 'Keep the taps full.' })).body;
    expect(project.brief).toBe('Keep the taps full.');
    expect((await api('PATCH', `/api/projects/${project.id}`, { brief: '' })).body.brief).toBe('');
    expect((await api('GET', `/api/projects/${project.id}/entries`)).body).toEqual({ total: 0, entries: [] });
  });

  it('lets an agent capture, plan and complete work end to end', async () => {
    const client = await connectClient();
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['get_agenda', 'create_task', 'propose_schedule', 'apply_schedule', 'find_free_slots', 'capture', 'get_now', 'ignore_event', 'set_event_free', 'update_settings']));

    const task = await call(client, 'create_task', { title: 'Prep tasting menu', estimateMin: 60, priority: 3 });
    const proposal = await call(client, 'propose_schedule');
    expect(proposal.blocks[0].taskId).toBe(task.id);
    const booked = await call(client, 'apply_schedule', { blocks: proposal.blocks });
    expect(booked).toHaveLength(1);

    const agenda = await call(client, 'get_agenda');
    expect(agenda.timezone).toBe('America/New_York');
    expect(agenda.openTasksByProject[0].tasks[0]).toMatchObject({ id: task.id, unscheduledMin: 0 });

    await call(client, 'update_task', { id: task.id, status: 'done' });
    expect(await call(client, 'list_tasks')).toEqual([]);
    expect(await call(client, 'list_events')).toEqual([]);

    expect(await call(client, 'delete_event', { id: 'missing' })).toEqual({ error: 'No event with id missing' });
    // The web app sees what the agent did.
    expect((await api('GET', '/api/state')).body.tasks[0].status).toBe('done');
  });

  it('groups follow-ups by person and marks blocks over MCP', async () => {
    const client = await connectClient();
    const past = new Date(Date.now() - 3 * 86400_000).toISOString();
    const later = new Date(Date.now() + 3 * 86400_000).toISOString();
    await call(client, 'create_task', { title: 'Salude content', waitingOn: 'Matt', followUpAt: past, contact: { name: 'Matt', email: 'matt@example.com' } });
    await call(client, 'create_task', { title: 'Menu photos', waitingOn: 'matt', followUpAt: later });
    await call(client, 'create_task', { title: 'Quote', waitingOn: 'Daryl', followUpAt: later });
    const review = await call(client, 'weekly_review');
    expect(review.followUpsByPerson.map((p: any) => [p.person, p.overdue.length, p.pending.length])).toEqual([
      ['Matt', 1, 1],
      ['Daryl', 0, 1],
    ]);
    expect(review.followUpsByPerson[0]).toMatchObject({ contact: { email: 'matt@example.com' } });
    expect(review.followUpsByPerson[0].overdue[0].daysPast).toBe(3);

    const task = await call(client, 'create_task', { title: 'Draft deck', estimateMin: 90 });
    const start = Date.now() - 2 * 3600_000;
    const [block] = await call(client, 'apply_schedule', {
      blocks: [{ taskId: task.id, startAt: new Date(start).toISOString(), endAt: new Date(start + 3600_000).toISOString() }],
    });
    expect((await call(client, 'get_agenda')).toReview.map((b: any) => b.id)).toEqual([block.id]);
    const marked = await call(client, 'mark_block', { id: block.id, outcome: 'done' });
    expect(marked.tasks[0].estimateMin).toBe(30);
  });

  it('works with projects, checklists and waiting-on by name', async () => {
    const client = await connectClient();
    const project = await call(client, 'create_project', { name: 'Side work', emoji: '💼', color: 'indigo' });
    expect(project).toMatchObject({ tag: 'side-work', color: 'indigo' });

    const task = await call(client, 'create_task', { title: 'Send proposal', project: '#side-work', checklist: ['Draft', 'Price it', 'Send'] });
    expect(task.projectId).toBe(project.id);
    expect(task.checklist.map((c: any) => c.text)).toEqual(['Draft', 'Price it', 'Send']);
    const checked = await call(client, 'check_item', { id: task.id, item: 'price' });
    expect(checked.checklist.map((c: any) => c.done)).toEqual([false, true, false]);

    const ask = await call(client, 'create_task', { title: 'Confirm the invoice', waitingOn: 'Sam', project: 'Side work' });
    expect(ask).toMatchObject({ status: 'waiting', waitingOn: 'Sam' });
    expect(ask.followUpAt).toBeTruthy();
    expect((await call(client, 'list_waiting')).waiting.map((t: any) => t.id)).toEqual([ask.id]);

    const overview = await call(client, 'get_project', { project: 'side' });
    expect(overview.open.map((t: any) => t.id)).toEqual([task.id]);
    expect(overview.waiting.map((t: any) => t.id)).toEqual([ask.id]);
    expect((await call(client, 'get_project', { project: '#nope' })).error).toMatch(/No project matches/);

    const week = await call(client, 'plan_week');
    expect(week.byProject[0]).toMatchObject({ project: '💼 Side work (#side-work)', blocks: 1 });
    expect((await call(client, 'weekly_review')).waiting).toBe(1);
  });

  it('requires the bearer token when one is configured', async () => {
    server.close();
    await start({ mcpToken: 'agent-token' });
    await expect(connectClient()).rejects.toThrow();
    await expect(connectClient('wrong')).rejects.toThrow();
    const client = await connectClient('agent-token');
    expect((await client.listTools()).tools.length).toBeGreaterThan(10);
  });
});

describe('device sync (iOS and macOS apps)', () => {
  const window = () => ({ from: inDays(-1, 0), to: inDays(30, 0) });
  const sync = (body: Record<string, unknown>, token = 'device-token') =>
    fetch(`${base}/api/device/events`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...window(), events: [], ...body }),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  beforeEach(async () => {
    server.close();
    await start({ password: 'pw' });
  });

  it('accepts only the device token, and only when one is configured', async () => {
    expect((await sync({})).status).toBe(401); // no DEVICE_TOKEN on this server
    server.close();
    await startWithDevice();
    expect((await sync({}, 'wrong')).status).toBe(401);
    expect((await sync({})).status).toBe(200);
  });

  async function startWithDevice() {
    google = fakeGoogle();
    const { app, planner } = createApp({
      dbPath: ':memory:',
      auth: { password: 'pw', deviceToken: 'device-token', secret: 's', secureCookies: false },
      google: { redirectUri: 'x' },
      fetchFn: google.fetchFn,
    });
    planner.setSettings({ timezone: 'UTC', workDays: [1, 2, 3, 4, 5, 6, 7], workStart: '00:00', workEnd: '23:59' });
    server = app.listen(0);
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    return planner;
  }

  it('mirrors device events, updates and removes them, and refuses title changes', async () => {
    const planner = await startWithDevice();
    const dentist = { externalId: 'ek-1', title: 'Dentist', startAt: inDays(1, 15), endAt: inDays(1, 16) };
    let r = await sync({ events: [dentist, { externalId: 'ek-2', title: 'Gym', startAt: inDays(2, 7), endAt: inDays(2, 8) }] });
    expect(r.body).toMatchObject({ upserted: 2, removed: 0, blocks: [] });
    let mirrored = planner.listEvents().filter((e) => e.source === 'device');
    expect(mirrored.map((e) => e.title).sort()).toEqual(['Dentist', 'Gym']);

    // Moved on the phone, Gym deleted on the phone.
    r = await sync({ events: [{ ...dentist, startAt: inDays(1, 17), endAt: inDays(1, 18) }] });
    expect(r.body).toMatchObject({ upserted: 1, removed: 1 });
    mirrored = planner.listEvents().filter((e) => e.source === 'device');
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toMatchObject({ title: 'Dentist', startAt: inDays(1, 17), externalId: 'ek-1' });

    // Only the time goes back to the calendar; a title change is refused, not lost.
    await expect(planner.updateEvent(mirrored[0].id, { title: 'x' })).rejects.toThrow(/Change the rest in the Calendar app/);
  });

  it('moves and deletes device events in Planner, and hands the change to the bridge until it reports back', async () => {
    const planner = await startWithDevice();
    const dentist = { externalId: 'ek-1', title: 'Dentist', startAt: inDays(1, 15), endAt: inDays(1, 16) };
    const gym = { externalId: 'ek-2', title: 'Gym', startAt: inDays(2, 7), endAt: inDays(2, 8) };
    await sync({ events: [dentist, gym] });
    const find = (title: string) => planner.listEvents().find((e) => e.source === 'device' && e.title === title);

    await planner.updateEvent(find('Dentist')!.id, { startAt: inDays(1, 18), endAt: inDays(1, 19) });
    await planner.deleteEvent(find('Gym')!.id);
    expect(find('Dentist')).toMatchObject({ startAt: inDays(1, 18) });
    expect(find('Gym')).toBeUndefined();

    // The bridge hasn't made the changes yet: its mirror still has the old times and the deleted event.
    let r = await sync({ events: [dentist, gym] });
    expect(find('Dentist')).toMatchObject({ startAt: inDays(1, 18) });
    expect(find('Gym')).toBeUndefined();
    const edits = r.body.deviceEdits as any[];
    expect(edits.map((e) => [e.kind, e.externalId, e.span])).toEqual([['move', 'ek-1', 'this'], ['delete', 'ek-2', 'this']]);
    expect(edits[0]).toMatchObject({ occurrenceStartAt: dentist.startAt, startAt: inDays(1, 18), endAt: inDays(1, 19) });

    // It made the move but couldn't delete Gym: the edits clear and Gym comes back with a reason.
    r = await sync({
      events: [{ ...dentist, startAt: inDays(1, 18), endAt: inDays(1, 19) }, gym],
      appliedEdits: [edits[0].id],
      failedEdits: [{ id: edits[1].id, reason: 'The calendar is read-only.' }],
    });
    expect(r.body.deviceEdits).toEqual([]);
    expect(r.body.rejected).toEqual([{ id: edits[1].id, reason: 'Couldn\'t delete "Gym" in your calendar: The calendar is read-only.' }]);
    expect(find('Gym')).toBeDefined();
    expect(find('Dentist')).toMatchObject({ startAt: inDays(1, 18) });
    expect(planner.calendarSources().device.pendingEdits).toBe(0);
  });

  it('deletes the rest of a repeating device event from one occurrence on', async () => {
    const planner = await startWithDevice();
    const mow = (day: number) => ({ externalId: `ek-mow@${inDays(day, 18)}`, title: 'Mow Lawn', startAt: inDays(day, 18), endAt: inDays(day, 19) });
    const all = [mow(1), mow(8), mow(15), mow(22)];
    await sync({ events: all });
    const mows = () => planner.listEvents().filter((e) => e.title === 'Mow Lawn').map((e) => e.startAt);
    const second = planner.listEvents().find((e) => e.externalId === mow(8).externalId)!;

    await planner.deleteEvent(second.id, { span: 'future' });
    expect(mows()).toEqual([inDays(1, 18)]);
    const r = await sync({ events: all });
    expect(mows()).toEqual([inDays(1, 18)]);
    expect(r.body.deviceEdits).toMatchObject([{ kind: 'delete', span: 'future', externalId: mow(8).externalId, occurrenceStartAt: inDays(8, 18) }]);

    // Over the API too, with the span in the query.
    await api('POST', '/api/login', { password: 'pw' });
    const first = planner.listEvents().find((e) => e.externalId === mow(1).externalId)!;
    expect((await api('DELETE', `/api/events/${first.id}?span=future`)).status).toBeLessThan(300);
    expect(mows()).toEqual([]);
  });

  it('keeps device event edits to the time, and not for all-day events', async () => {
    const planner = await startWithDevice();
    await sync({ events: [{ externalId: 'ek-hol', title: 'Holiday', startAt: inDays(3, 0), endAt: inDays(4, 0), allDay: true }] });
    const hol = planner.listEvents().find((e) => e.title === 'Holiday')!;
    await expect(planner.updateEvent(hol.id, { startAt: inDays(5, 0), endAt: inDays(6, 0) })).rejects.toThrow(/All-day events/);
    // Sending back unchanged fields with the move is fine (the web dialog does).
    await sync({ events: [{ externalId: 'ek-3', title: 'Call', startAt: inDays(1, 9), endAt: inDays(1, 10) }] });
    const call = planner.listEvents().find((e) => e.title === 'Call')!;
    await planner.updateEvent(call.id, { title: 'Call', notes: '', allDay: false, startAt: inDays(1, 11), endAt: inDays(1, 12) });
    expect(planner.pendingDeviceEdits()).toHaveLength(1);
  });

  it('shows device events as free from the calendar, one at a time or by series, and keeps the flag across syncs', async () => {
    const planner = await startWithDevice();
    const shift = (day: number, extra: Record<string, unknown> = {}) => ({
      externalId: `shift@${inDays(day, 15)}`, title: "Rosie's shift", startAt: inDays(day, 15), endAt: inDays(day, 23), ...extra,
    });
    await sync({ events: [shift(1, { free: true }), shift(2)] });
    await api('POST', '/api/login', { password: 'pw' });
    const status = () => planner.listEvents().filter((e) => e.source === 'device').map((e) => [e.startAt, e.free || e.calendarFree, planner.schedulingStatus(e)]);
    expect(status()).toEqual([[inDays(1, 15), true, 'free'], [inDays(2, 15), false, 'busy']]);

    const second = planner.listEvents().find((e) => e.startAt === inDays(2, 15))!;
    let r = await api('POST', `/api/events/${second.id}/free`, { scope: 'event', free: true });
    expect(r.status).toBe(200);
    expect(r.body.event).toMatchObject({ free: true });
    await sync({ events: [shift(1, { free: true }), shift(2)] }); // a later sync keeps it
    expect(status().map((s) => s[2])).toEqual(['free', 'free']);

    // A series covers occurrences that arrive later.
    r = await api('POST', `/api/events/${second.id}/free`, { scope: 'series', free: true });
    expect(r.body.freeSeries).toEqual(['shift']);
    await sync({ events: [shift(1, { free: true }), shift(2), shift(3)] });
    expect(status().map((s) => s[2])).toEqual(['free', 'free', 'free']);
    expect((await api('GET', '/api/state')).body.events.every((e: any) => e.free || e.calendarFree)).toBe(true);

    r = await api('POST', `/api/events/${second.id}/free`, { scope: 'series', free: false });
    expect(status().map((s) => s[2])).toEqual(['free', 'busy', 'busy']);
    // The calendar's own Free can only be changed in the calendar.
    const first = planner.listEvents().find((e) => e.startAt === inDays(1, 15))!;
    expect((await api('POST', `/api/events/${first.id}/free`, { scope: 'event', free: false })).status).toBe(400);
  });

  it('schedules around device events and returns blocks for the Planner calendar', async () => {
    const planner = await startWithDevice();
    // Starts in the past so no sliver of time before it is free.
    const busyStart = new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - 3600_000);
    const busyEnd = new Date(busyStart.getTime() + 30 * 86400_000);
    // The device says the next 30 days are booked solid except a gap starting 2 days out.
    const gap = new Date(busyStart.getTime() + 2 * 86400_000);
    await sync({
      events: [
        { externalId: 'a', title: 'Busy', startAt: busyStart.toISOString(), endAt: gap.toISOString() },
        { externalId: 'b', title: 'Busy', startAt: new Date(gap.getTime() + 3600_000).toISOString(), endAt: busyEnd.toISOString() },
      ],
    });
    const task = planner.createTask({ title: 'Write report', estimateMin: 60 });
    const { created } = await planner.autoSchedule();
    expect(created).toHaveLength(1);
    expect(created[0].startAt).toBe(gap.toISOString());

    const r = await sync({});
    // The mirror is now empty, but the booked block is still reported for the app to write.
    expect(r.body.blocks).toHaveLength(1);
    expect(r.body.blocks[0]).toMatchObject({ taskId: task.id, title: 'Write report' });
  });

  it('returns events created in Planner, not only task blocks, for the Planner calendar', async () => {
    const planner = await startWithDevice();
    const task = planner.createTask({ title: 'Deep work', estimateMin: 60 });
    const block = await planner.createEvent({ title: 'Deep work', startAt: inDays(1, 9), endAt: inDays(1, 10), taskId: task.id });
    const { event: dentist } = await planner.capture('Dentist tomorrow 3pm');
    await sync({ events: [{ externalId: 'ek-1', title: 'From the phone', startAt: inDays(2, 9), endAt: inDays(2, 10) }] });

    const r = await sync({ events: [{ externalId: 'ek-1', title: 'From the phone', startAt: inDays(2, 9), endAt: inDays(2, 10) }] });
    expect(r.body.blocks.map((e: any) => e.id).sort()).toEqual([block.id, dentist!.id].sort());
    expect(r.body.blocks.find((e: any) => e.id === dentist!.id)).toMatchObject({ title: 'Dentist', taskId: null, source: 'local' });
  });

  it('applies Planner events the user moved or deleted in Apple Calendar', async () => {
    const planner = await startWithDevice();
    const task = planner.createTask({ title: 'Deep work', estimateMin: 120 });
    const a = await planner.createEvent({ title: 'Deep work', startAt: inDays(1, 9), endAt: inDays(1, 10), taskId: task.id });
    const b = await planner.createEvent({ title: 'Deep work', startAt: inDays(2, 9), endAt: inDays(2, 10), taskId: task.id });
    const lunch = await planner.createEvent({ title: 'Lunch', startAt: inDays(1, 12), endAt: inDays(1, 13) });
    const call = await planner.createEvent({ title: 'Call Sam', startAt: inDays(3, 12), endAt: inDays(3, 13) });
    await sync({ events: [{ externalId: 'ek-1', title: 'Phone event', startAt: inDays(4, 9), endAt: inDays(4, 10) }] });
    const mirrored = planner.listEvents().find((e) => e.source === 'device')!;

    const r = await sync({
      events: [{ externalId: 'ek-1', title: 'Phone event', startAt: inDays(4, 9), endAt: inDays(4, 10) }],
      blockChanges: [
        { id: a.id, startAt: inDays(1, 14), endAt: inDays(1, 15) },
        { id: b.id, deleted: true },
        { id: lunch.id, deleted: true },
        { id: call.id, startAt: inDays(3, 16), endAt: inDays(3, 17) },
        { id: mirrored.id, deleted: true },
        { id: 'gone', deleted: true },
      ],
    });
    expect(r.body.blocks.map((e: any) => [e.id, e.startAt]).sort()).toEqual(
      [
        [a.id, inDays(1, 14)],
        [call.id, inDays(3, 16)],
      ].sort(),
    );
    expect(r.body.rejected).toEqual([{ id: mirrored.id, reason: 'Not an event created in Planner.' }]);
    expect(planner.listEvents().find((e) => e.id === lunch.id)).toBeUndefined();
    expect(planner.listEvents().find((e) => e.id === mirrored.id)).toBeTruthy();
  });

  it('rejects malformed input', async () => {
    await startWithDevice();
    expect((await sync({ events: [{ title: 'no id', startAt: inDays(1, 1), endAt: inDays(1, 2) }] })).status).toBe(400);
    expect((await sync({ from: inDays(2, 0), to: inDays(1, 0) })).status).toBe(400);
  });
});

describe('Gmail replies', () => {
  async function connectGmail() {
    const begin = await api('GET', '/api/gmail/connect');
    const state = new URL(begin.headers.get('location')!).searchParams.get('state')!;
    expect(state.startsWith('gmail.')).toBe(true);
    const done = await api('GET', `/api/google/callback?code=abc&state=${state}`);
    expect(done.status).toBe(302);
  }

  async function waitingTask(email = 'sam@example.com') {
    const { body } = await api('POST', '/api/tasks', {
      title: 'Quote for the backsplash',
      status: 'waiting',
      waitingOn: 'Sam',
      contact: { name: 'Sam', email },
    });
    expect(body.waitingSince).toBeTruthy();
    return body;
  }

  it('connects on its own, leaving the calendar alone', async () => {
    await connectGmail();
    const { body } = await api('GET', '/api/state');
    expect(body.gmail.connected).toBe(true);
    expect(body.google.connected).toBe(false);
  });

  it('marks a follow-up replied when the person emails back, and forgets it when chased again', async () => {
    await connectGmail();
    const task = await waitingTask();
    google.mail.push({ id: 'old', from: 'sam@example.com', internalDate: Date.parse(task.waitingSince) - 3600_000, snippet: 'An older thread' });
    google.mail.push({ id: 'm1', from: 'sam@example.com', internalDate: Date.now() + 1000, snippet: 'Here&#39;s the quote &amp; dates' });
    google.mail.push({ id: 'm2', from: 'someone@else.com', internalDate: Date.now() + 2000, snippet: 'Not Sam' });

    const { body: state } = await api('POST', '/api/gmail/check');
    const replied = state.tasks.find((t: any) => t.id === task.id);
    expect(replied.repliedAt).toBeTruthy();
    expect(replied.replySnippet).toBe("Here's the quote & dates");
    expect(state.gmail.lastCheckAt).toBeTruthy();

    // Chasing again (a new follow-up date while still waiting) starts a fresh wait. A day past the
    // current one: "now + 2 days" can land on the same millisecond as the date set at creation.
    const { body: chased } = await api('PATCH', `/api/tasks/${task.id}`, { followUpAt: new Date(Date.parse(task.followUpAt) + 86400_000).toISOString() });
    expect(chased.repliedAt).toBeNull();
    expect(Date.parse(chased.waitingSince)).toBeGreaterThan(Date.parse(task.waitingSince) - 1);

    // Done clears it all.
    const { body: done } = await api('PATCH', `/api/tasks/${task.id}`, { status: 'done' });
    expect(done.waitingSince).toBeNull();
  });

  it('ignores mail from before the wait began and follow-ups without an email', async () => {
    await connectGmail();
    const task = await waitingTask();
    google.mail.push({ id: 'old', from: 'sam@example.com', internalDate: Date.parse(task.waitingSince) - 3600_000, snippet: 'Earlier' });
    const noEmail = (await api('POST', '/api/tasks', { title: 'Call back', status: 'waiting', waitingOn: 'Ana' })).body;
    const { body: state } = await api('POST', '/api/gmail/check');
    expect(state.tasks.find((t: any) => t.id === task.id).repliedAt).toBeNull();
    expect(state.tasks.find((t: any) => t.id === noEmail.id).repliedAt).toBeNull();
    expect(google.calls.some((c) => c.includes('/messages'))).toBe(true);
  });

  it('does nothing when Gmail is not connected', async () => {
    await waitingTask();
    const { body: state } = await api('POST', '/api/gmail/check');
    expect(state.gmail.connected).toBe(false);
    expect(google.calls.some((c) => c.includes('/messages'))).toBe(false);
  });
});

/** A Gmail message as the API returns it. */
function gmailMessage(id: string, opts: { from: string; to: string; subject: string; text: string; at: number; unread?: boolean; messageId?: string }) {
  return {
    id,
    internalDate: String(opts.at),
    labelIds: ['INBOX', ...(opts.unread ? ['UNREAD'] : [])],
    snippet: opts.text.slice(0, 60),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: opts.from },
        { name: 'To', value: opts.to },
        { name: 'Subject', value: opts.subject },
        { name: 'Message-ID', value: opts.messageId ?? `<${id}@mail>` },
      ],
      parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(opts.text).toString('base64url') } }],
    },
  };
}

describe('Gmail inbox', () => {
  async function connectFromApp() {
    const { body } = await api('POST', '/api/gmail/link');
    const start = new URL(body.url);
    expect(start.pathname).toBe('/api/gmail/start');
    cookie = ''; // Google's page opens in a browser sheet with no Planner session
    const go = await api('GET', start.pathname + start.search);
    expect(go.status).toBe(302);
    const state = new URL(go.headers.get('location')!).searchParams.get('state')!;
    const done = await api('GET', `/api/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(done.status).toBe(302);
    return done.headers.get('location');
  }

  function seedThreads() {
    const now = Date.now();
    google.threads.set('t1', {
      id: 't1',
      messages: [
        gmailMessage('m1', { from: 'Me <me@example.com>', to: 'Ryan Lee <ryan@farms.com>', subject: 'Prairie Farms quote', text: 'Hi Ryan, can you send the quote?', at: now - 7200_000 }),
        gmailMessage('m2', {
          from: 'Ryan Lee <ryan@farms.com>', to: 'me@example.com', subject: 'Re: Prairie Farms quote', unread: true, at: now - 3600_000,
          text: 'Here it is, $1,200.\n\nSent from my iPhone\n\nOn Tue, Nov 24, 2026 at 9:00 AM Me <me@example.com> wrote:\n> Hi Ryan, can you send the quote?',
        }),
      ],
    });
    google.threads.set('t2', {
      id: 't2',
      messages: [gmailMessage('m3', { from: '"Ana Ruiz" <ana@studio.io>', to: 'me@example.com', subject: 'Logo files', text: 'Attached.\n-- \nAna Ruiz | Studio', at: now - 60_000 })],
    });
  }

  it('connects from the app with a one-time link and comes back to the app', async () => {
    expect(await connectFromApp()).toBe('planner://gmail-connected');
    const { body } = await api('GET', '/api/state');
    expect(body.gmail).toMatchObject({ connected: true, canReply: true });
    expect(body.google.connected).toBe(false);
  });

  it('refuses a reused or unknown app link', async () => {
    const { body } = await api('POST', '/api/gmail/link');
    const start = new URL(body.url);
    const state = start.searchParams.get('state')!;
    cookie = '';
    await api('GET', `/api/google/callback?code=abc&state=${encodeURIComponent(state)}`); // uses it up
    const again = await api('GET', `/api/google/callback?code=abc&state=${encodeURIComponent(state)}`);
    expect(again.headers.get('location')).toBe('/');
    expect((await api('GET', '/api/gmail/start?state=gmail.app.nope')).status).toBe(400);
  });

  it('says so when Gmail is not connected', async () => {
    const res = await api('GET', '/api/inbox');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Gmail is not connected/);
  });

  it('groups threads by person, people you are waiting on first', async () => {
    await connectFromApp();
    seedThreads();
    const waiting = (await api('POST', '/api/tasks', { title: 'Quote from Ryan', status: 'waiting', waitingOn: 'Ryan', contact: { name: 'Ryan', email: 'ryan@farms.com' } })).body;
    const { body } = await api('GET', '/api/inbox');
    expect(body.people.map((p: any) => p.email)).toEqual(['ryan@farms.com', 'ana@studio.io']);
    expect(body.people[0]).toMatchObject({ name: 'Ryan Lee', unread: 1, taskIds: [waiting.id] });
    expect(body.people[0].threads[0]).toMatchObject({ id: 't1', subject: 'Prairie Farms quote', unread: true, messageCount: 2 });
    expect(body.people[1]).toMatchObject({ name: 'Ana Ruiz', unread: 0, taskIds: [] });
  });

  it('reads a thread as clean text without quotes or signatures', async () => {
    await connectFromApp();
    seedThreads();
    const { body } = await api('GET', '/api/inbox/threads/t1');
    expect(body.subject).toBe('Prairie Farms quote');
    expect(body.messages.map((m: any) => [m.fromMe, m.text])).toEqual([
      [true, 'Hi Ryan, can you send the quote?'],
      [false, 'Here it is, $1,200.'],
    ]);
    expect((await api('GET', '/api/inbox/threads/t2')).body.messages[0].text).toBe('Attached.');
  });

  it('replies in the thread and counts it as chasing a waiting follow-up', async () => {
    await connectFromApp();
    seedThreads();
    const waiting = (await api('POST', '/api/tasks', { title: 'Quote from Ryan', status: 'waiting', waitingOn: 'Ryan', contact: { name: 'Ryan', email: 'ryan@farms.com' } })).body;
    await api('PATCH', `/api/tasks/${waiting.id}`, { status: 'todo' }); // follow-up came due
    const res = await api('POST', '/api/inbox/threads/t1/reply', { text: 'Thanks Ryan, booking it now.' });
    expect(res.status).toBe(200);
    expect(google.sent).toHaveLength(1);
    expect(google.sent[0].threadId).toBe('t1');
    expect(google.sent[0].decoded).toContain('To: "Ryan Lee" <ryan@farms.com>');
    expect(google.sent[0].decoded).toContain('Subject: Re: Prairie Farms quote');
    expect(google.sent[0].decoded).toContain('In-Reply-To: <m2@mail>');
    expect(google.sent[0].decoded).toContain('Thanks Ryan, booking it now.');
    const task = (await api('GET', '/api/state')).body.tasks.find((t: any) => t.id === waiting.id);
    expect(task.status).toBe('waiting');
    expect(Date.parse(task.followUpAt)).toBeGreaterThan(Date.now() + 86400_000);
  });

  it('marks read, archives, and files email as a task or a follow-up', async () => {
    await connectFromApp();
    seedThreads();
    expect((await api('POST', '/api/inbox/threads/t1/read')).body).toEqual({ ok: true });
    expect((await api('POST', '/api/inbox/threads/t2/archive')).body).toEqual({ ok: true });
    expect(google.modified).toEqual([{ id: 't1', remove: ['UNREAD'] }, { id: 't2', remove: ['INBOX'] }]);

    const task = (await api('POST', '/api/inbox/threads/t1/task', { kind: 'task' })).body;
    expect(task).toMatchObject({ title: 'Prairie Farms quote', source: 'gmail', externalRef: 't1', status: 'todo', contact: { name: 'Ryan Lee', email: 'ryan@farms.com' } });
    const followUp = (await api('POST', '/api/inbox/threads/t2/task', { kind: 'followup' })).body;
    expect(followUp).toMatchObject({ title: 'Logo files', status: 'waiting', waitingOn: 'Ana Ruiz' });
  });

  it('asks an older read-only connection to reconnect before replying', async () => {
    google.setScope('https://www.googleapis.com/auth/gmail.readonly');
    await connectFromApp();
    seedThreads();
    expect((await api('GET', '/api/state')).body.gmail.canReply).toBe(false);
    const res = await api('POST', '/api/inbox/threads/t1/reply', { text: 'hi' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Reconnect Gmail/);
  });
});
