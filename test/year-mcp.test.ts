import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { NOW, robinsCalendar, robinSays } from './year-robin.js';

let server: Server;
let base: string;
let cookie: string;
let client: Client;
let planner: ReturnType<typeof createApp>['planner'];

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: (await res.json()) as any };
};
const connect = async (token: string) => {
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
};
const call = async (name: string, args: object = {}) => {
  const r = (await client.callTool({ name, arguments: args as Record<string, unknown> })) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content[0].text, isError: r.isError ?? false, json: r.isError ? null : JSON.parse(r.content[0].text) };
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  const made = createApp({ dbPath: ':memory:', auth: { password: 'pw', mcpToken: 'env-token', secret: 'test-secret', secureCookies: false }, google: { redirectUri: 'x' } });
  planner = made.planner;
  planner.setSettings({ timezone: 'America/New_York', timezoneConfirmed: true });
  robinsCalendar(planner);
  server = made.app.listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = login.headers.getSetCookie()[0].split(';')[0];
  client = await connect('env-token');
});
afterEach(async () => {
  await client.close();
  server.close();
  vi.useRealTimers();
});

describe('one plan, two ways in', () => {
  it('starts with Claude, carries on in the app, and finishes with Claude', async () => {
    let asked = 0;
    for (let n = 0; n < 80; n++, asked++) {
      const viaClaude = n % 6 < 3;
      const year = viaClaude ? (await call('get_year', { year: 2027 })).json : (await api('GET', '/year/2027')).body;
      if (!year.next) break;
      const change = { kind: 'answer', key: year.next.key, value: robinSays(year.next) };
      const saved = viaClaude ? (await call('save_year', { year: 2027, changes: [change] })).json : (await api('POST', '/year/2027/changes', { changes: [change] })).body;
      expect(saved.results[0], year.next.key).toMatchObject({ ok: true });
      vi.setSystemTime(Date.now() + 20_000);
    }
    expect(asked).toBeGreaterThan(20);
    const { body } = await api('GET', '/year/2027');
    expect(body.finished).toBe(true);
    expect(new Set(body.answers.map((a: any) => a.source))).toEqual(new Set(['app', 'claude']));
  });

  it('gives Claude and the app the same limits and the same "does it fit?"', async () => {
    await call('save_year', { year: 2027, changes: [{ kind: 'answer', key: 'usualWeek', value: { workHours: 40, otherHours: 5 } }, { kind: 'area', name: 'Home', steadyHours: 4 }] });
    const app = (await api('GET', '/year/2027')).body;
    const claude = (await call('get_year', { year: 2027, weeks: true })).json;
    expect(app.room.yearHours).toBe(27);
    expect(claude.limits.yearHoursAWeek).toBe(27);
    expect(claude.weeks.map((w: any) => w.hoursForYear)).toEqual(app.weeks.map((w: any) => Math.round((w.yearMin / 60) * 10) / 10));
    const check = { title: 'Raised beds', hours: 40, areaId: 'area-home', startDate: '2027-03-01', endDate: '2027-05-30' };
    const [a, b] = [(await api('POST', '/year/2027/draft', { check })).body, (await call('get_year', { year: 2027, check })).json.check];
    expect(b).toEqual(a);
    expect(a.needHours).toBe(60);
    expect((await api('GET', '/year/2027')).body.items).toEqual([]); // asking saved nothing
  });
});

describe("Claude's tools", () => {
  it('hands over one question and how to ask it, small enough to read', async () => {
    const r = await call('get_year');
    expect(r.json).toMatchObject({ year: 2027, started: false, next: { key: 'start' } });
    expect(r.json.guide.join(' ')).toMatch(/ONE question at a time/);
    expect(r.text.length).toBeLessThan(20_000);
    const prompt = await client.getPrompt({ name: 'plan_my_year', arguments: { year: '2027' } });
    const text = (prompt.messages[0].content as { text: string }).text;
    for (const line of r.json.guide) expect(text).toContain(line);
  });

  it('puts nothing on the calendar without onCalendar: true', async () => {
    await call('save_year', { year: 2027, changes: [{ kind: 'answer', key: 'rest', value: [{ startDate: '2027-05-17', endDate: '2027-05-23' }] }] });
    const r = (await call('save_year', { year: 2027, changes: [{ kind: 'answer', key: 'timeOff', value: { itemIds: ['off-2027-2027-05-17'] } }] })).json;
    expect(r.results[0]).toMatchObject({ ok: false, code: 'needs_yes' });
    expect(planner.listEvents({}).filter((e) => e.source === 'local')).toHaveLength(0);
  });

  it('lets a read-only token look but not save', async () => {
    const { body } = await api('POST', '/access/tokens', { name: 'reader', kind: 'mcp', scope: 'read' });
    const reader = await connect(body.token);
    const names = (await reader.listTools()).tools.map((t) => t.name);
    expect(names).toContain('get_year');
    expect(names).not.toContain('save_year');
    await reader.close();
  });

  it('links a task to a goal by name, and says so in the agenda without repeating private answers', async () => {
    await call('save_year', { year: 2027, changes: [
      { kind: 'item', id: 'beds', type: 'goal', title: 'Raised beds' }, { kind: 'item', type: 'goal', title: 'Learn to sail' },
      { kind: 'answer', key: 'drain', value: 'A private thing' },
    ] });
    const task = (await call('create_task', { title: 'Buy timber', estimateMin: 60, goal: 'raised' })).json;
    expect(task.goalId).toBe('beds');
    expect((await call('update_task', { id: task.id, goal: null })).json.goalId).toBeNull();
    expect((await call('update_task', { id: task.id, goal: 'beds' })).json.goalId).toBe('beds');
    expect((await call('create_task', { title: 'X', goal: 'nothing like it' })).isError).toBe(true);

    await planner.apply([{ taskId: task.id, startAt: '2026-12-29T00:00:00Z', endAt: '2026-12-29T01:00:00Z' }]);
    const agenda = await call('get_agenda');
    expect(agenda.json.year.today).toBe('Today is for: Raised beds · 1 h at 7 PM.');
    const review = await call('weekly_review');
    expect(review.json.year.thisWeek).toBeTruthy();
    for (const r of [agenda, review]) expect(r.text).not.toContain('A private thing');
    expect((await call('get_year')).json.lookBack.drain).toBe('A private thing');
  });

  it('says nothing about a year when there is no plan', async () => {
    expect((await call('get_agenda')).json).not.toHaveProperty('year');
    expect((await call('weekly_review')).json).not.toHaveProperty('year');
  });
});

describe('the API', () => {
  it('keeps the plan out of /state, apart from a small today', async () => {
    expect((await api('GET', '/state')).body.year).toBeNull();
    await api('POST', '/year/2027/changes', { changes: [{ kind: 'item', type: 'goal', title: 'Raised beds', firstStep: 'Measure the garden' }, { kind: 'answer', key: 'energy', value: 'Rivers' }] });
    const { year } = (await api('GET', '/state')).body;
    expect(year.card.title).toBe('Measure the garden');
    expect(JSON.stringify(year).length).toBeLessThan(2048);
    expect(JSON.stringify(year)).not.toContain('Rivers');
    const card = await api('POST', `/year/cards/${encodeURIComponent(year.card.id)}`, { response: 'skip' });
    expect(card.body).toMatchObject({ response: 'skipped' });
    expect((await api('GET', '/state')).body.year.card).toBeNull();
  });

  it('never refuses a whole batch, so an app can always empty its queue', async () => {
    const r = await api('POST', '/year/2027/changes', { changes: [{ kind: 'hologram' }, 'nonsense', { kind: 'answer', key: 'energy', value: 'Rivers' }] });
    expect(r.status).toBe(200);
    expect(r.body.results.map((x: any) => x.ok)).toEqual([false, false, true]);
  });

  it('takes the year\'s dates from one device only', async () => {
    const send = (id: string) => api('PUT', '/year/2027/dates', { device: { id, name: id }, dates: [{ id: 'camp', title: 'Camping', startDate: '2027-07-02', endDate: '2027-07-05' }] });
    const events = { from: NOW.toISOString(), to: '2027-02-20T00:00:00Z', events: [], device: { id: 'mac', name: 'Mac' } };
    expect((await api('PUT', '/device/events', events)).status).toBe(200);
    expect((await send('mac')).body).toMatchObject({ kept: 1 });
    expect((await send('ipad')).status).toBe(409);
    expect((await api('GET', '/year/2027')).body.dates).toMatchObject([{ id: 'camp', away: true }]);
  });

  it('checks that a linked goal and area exist', async () => {
    expect((await api('POST', '/tasks', { title: 'X', goalId: 'nope' })).status).toBe(404);
    const project = planner.listProjects({})[0];
    expect((await api('PATCH', `/projects/${project.id}`, { areaId: 'nope' })).status).toBe(404);
  });
});
