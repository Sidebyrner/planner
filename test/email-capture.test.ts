import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';
import { Inbox } from '../src/server/inbox.js';

/** A small Gmail: threads with labels, search by star/label, labels, modify and drafts. */
function fakeGmail() {
  const threads = new Map<string, { id: string; labels: Set<string>; from: string; subject: string; text: string; at: number }>();
  const labels: { id: string; name: string }[] = [];
  const drafts: any[] = [];
  let failModify = false;
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 'at', expires_in: 3600 });
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    const method = init.method ?? 'GET';
    if (path === '/profile') return json({ emailAddress: 'me@example.com' });
    if (path === '/labels' && method === 'GET') return json({ labels });
    if (path === '/labels' && method === 'POST') {
      const label = { id: `Label_${labels.length + 1}`, name: JSON.parse(init.body).name };
      labels.push(label);
      return json(label);
    }
    if (path === '/drafts') {
      drafts.push(JSON.parse(init.body));
      return json({ id: `d${drafts.length}` });
    }
    if (path === '/threads') {
      const q = url.searchParams.get('q') ?? '';
      const wantStar = q.includes('is:starred');
      const wantLabel = /label:([\w-]+)/.exec(q)?.[1];
      const labelId = labels.find((l) => l.name.toLowerCase().replace(/\s+/g, '-') === wantLabel)?.id;
      const hits = [...threads.values()].filter((t) =>
        q.includes('is:starred') || wantLabel ? (wantStar && t.labels.has('STARRED')) || (!!labelId && t.labels.has(labelId)) : t.labels.has('INBOX'),
      );
      return json({ threads: hits.map((t) => ({ id: t.id })) });
    }
    const modify = /^\/threads\/([^/]+)\/modify$/.exec(path);
    if (modify) {
      if (failModify) return json({ error: { message: 'Backend Error' } }, 500);
      const t = threads.get(decodeURIComponent(modify[1]))!;
      const body = JSON.parse(init.body);
      for (const l of body.removeLabelIds ?? []) t.labels.delete(l);
      for (const l of body.addLabelIds ?? []) t.labels.add(l);
      return json({});
    }
    const get = /^\/threads\/([^/]+)$/.exec(path);
    if (get) {
      const t = threads.get(decodeURIComponent(get[1]))!;
      return json({
        id: t.id,
        messages: [{
          id: `${t.id}-m`, internalDate: String(t.at), labelIds: [...t.labels], snippet: t.text,
          payload: {
            mimeType: 'text/plain',
            headers: [{ name: 'From', value: t.from }, { name: 'To', value: 'me@example.com' }, { name: 'Subject', value: t.subject }, { name: 'Message-ID', value: `<${t.id}@mail>` }],
            body: { data: Buffer.from(t.text).toString('base64url') },
          },
        }],
      });
    }
    return json({}, 404);
  }) as typeof fetch;
  const add = (id: string, opts: { from: string; subject: string; text?: string; labels?: string[] }) =>
    threads.set(id, { id, from: opts.from, subject: opts.subject, text: opts.text ?? 'Hello', at: Date.now() - 3600_000, labels: new Set(['INBOX', ...(opts.labels ?? [])]) });
  return { threads, labels, drafts, fetchFn, add, failModify: (v: boolean) => (failModify = v) };
}

let server: Server | undefined;
afterEach(() => server?.close());

function start() {
  const gmail = fakeGmail();
  const made = createApp({
    dbPath: ':memory:',
    auth: { secret: 's', secureCookies: false },
    google: { clientId: 'id', clientSecret: 'secret', redirectUri: 'x' },
    fetchFn: gmail.fetchFn,
  });
  const { planner } = made;
  planner.setSettings({ timezone: 'America/New_York', timezoneConfirmed: true });
  planner.store.setSecret('gmail_tokens', {
    accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000,
    scope: 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send',
  });
  return { ...made, gmail, inbox: new Inbox(planner, planner.gmail) };
}

/** Started, with the first check done (it only notes what was flagged already). */
async function started() {
  const s = start();
  await s.planner.captureEmailIfDue(new Date(), 0);
  return s;
}

describe('capturing starred and labelled email', () => {
  it('makes one task per starred thread, linked back to the email', async () => {
    const { planner, gmail } = await started();
    gmail.add('t1', { from: 'Ryan Lee <ryan@farms.com>', subject: 'Re: Quote for the walk-in', text: 'Can you confirm by Friday?', labels: ['STARRED'] });
    gmail.add('t2', { from: 'Ana <ana@studio.io>', subject: 'Logo files' });

    const made = await planner.captureEmailIfDue(new Date(), 0);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({
      title: 'Quote for the walk-in',
      source: 'gmail',
      externalRef: 't1',
      contact: { name: 'Ryan Lee', email: 'ryan@farms.com' },
      links: [{ label: 'Email', url: 'https://mail.google.com/mail/#all/t1' }],
    });
    expect(made[0].notes).toContain('From Ryan Lee <ryan@farms.com>');
    expect(made[0].notes).toContain('Can you confirm by Friday?');

    // Checking again makes nothing new, and the email stays in the inbox.
    expect(await planner.captureEmailIfDue(new Date(), 0)).toEqual([]);
    expect(gmail.threads.get('t1')!.labels.has('INBOX')).toBe(true);
  });

  it('makes the Planner label in Gmail and captures threads that carry it', async () => {
    const { planner, gmail } = start();
    gmail.add('t3', { from: 'Sam <sam@x.com>', subject: 'Invoice' });
    await planner.captureEmailIfDue(new Date(), 0); // creates the label
    expect(gmail.labels.map((l) => l.name)).toEqual(['Planner']);
    gmail.threads.get('t3')!.labels.add(gmail.labels[0].id);
    const made = await planner.captureEmailIfDue(new Date(), 0);
    expect(made.map((t) => t.externalRef)).toEqual(['t3']);
  });

  it('takes the star and label off when the task is done, so a new star makes a new task', async () => {
    const { planner, gmail } = await started();
    gmail.add('t1', { from: 'Ryan <ryan@farms.com>', subject: 'Quote', labels: ['STARRED'] });
    const [task] = await planner.captureEmailIfDue(new Date(), 0);
    await planner.updateTask(task.id, { status: 'done' });
    expect(gmail.threads.get('t1')!.labels.has('STARRED')).toBe(false);

    gmail.threads.get('t1')!.labels.add('STARRED');
    const again = await planner.captureEmailIfDue(new Date(), 0);
    expect(again).toHaveLength(1);
    expect(again[0].id).not.toBe(task.id);
  });

  it('still finishes the task when Gmail fails, and says why', async () => {
    const { planner, gmail } = await started();
    gmail.add('t1', { from: 'Ryan <ryan@farms.com>', subject: 'Quote', labels: ['STARRED'] });
    const [task] = await planner.captureEmailIfDue(new Date(), 0);
    gmail.failModify(true);
    expect((await planner.updateTask(task.id, { status: 'done' })).status).toBe('done');
    expect(planner.gmail!.status().error).toMatch(/Couldn.t take the star off/);
  });

  it('does nothing when capture is turned off', async () => {
    const { planner, gmail } = start();
    planner.setSettings({ gmailCapture: { starred: false, label: false } });
    gmail.add('t1', { from: 'Ryan <ryan@farms.com>', subject: 'Quote', labels: ['STARRED'] });
    expect(await planner.captureEmailIfDue(new Date(), 0)).toEqual([]);
  });

  it('checks at most every two minutes on its own', async () => {
    const { planner, gmail } = start();
    await planner.captureEmailIfDue(new Date(Date.now() - 10 * 60_000)); // the first check, a while ago
    gmail.add('t1', { from: 'Ryan <ryan@farms.com>', subject: 'Quote', labels: ['STARRED'] });
    const now = Date.now();
    expect(await planner.captureEmailIfDue(new Date(now))).toHaveLength(1);
    gmail.add('t2', { from: 'Ana <ana@studio.io>', subject: 'Files', labels: ['STARRED'] });
    expect(await planner.captureEmailIfDue(new Date(now + 60_000))).toEqual([]);
    expect(await planner.captureEmailIfDue(new Date(now + 121_000))).toHaveLength(1);
  });

  it('leaves what was starred before the first check alone, until it is starred again', async () => {
    const { planner, gmail } = start();
    gmail.add('old', { from: 'Old <old@x.com>', subject: 'From last year', labels: ['STARRED'] });
    expect(await planner.captureEmailIfDue(new Date(), 0)).toEqual([]);
    gmail.add('new', { from: 'New <new@x.com>', subject: 'Fresh', labels: ['STARRED'] });
    expect((await planner.captureEmailIfDue(new Date(), 0)).map((t) => t.externalRef)).toEqual(['new']);
    gmail.threads.get('old')!.labels.delete('STARRED');
    await planner.captureEmailIfDue(new Date(), 0);
    gmail.threads.get('old')!.labels.add('STARRED');
    expect((await planner.captureEmailIfDue(new Date(), 0)).map((t) => t.externalRef)).toEqual(['old']);
  });
});

describe('making a task from an email', () => {
  it('takes the fields given, and marks the thread in the inbox', async () => {
    const { inbox, gmail, planner } = start();
    const project = planner.createProject({ name: 'Kitchen', tag: 'kitchen' });
    gmail.add('t1', { from: 'Ryan <ryan@farms.com>', subject: 'Quote', text: 'Need the order by Friday' });
    const task = await inbox.makeTask('t1', 'task', {
      title: 'Send Ryan the produce order', dueAt: '2026-12-04T22:00:00.000Z', estimateMin: 20, priority: 3, projectId: project.id,
      checklist: ['Check stock', 'Send order'],
    });
    expect(task).toMatchObject({ title: 'Send Ryan the produce order', estimateMin: 20, priority: 3, projectId: project.id, dueAt: '2026-12-04T22:00:00.000Z' });
    expect(task.checklist.map((c) => c.text)).toEqual(['Check stock', 'Send order']);
    const [person] = await inbox.people();
    expect(person.threads[0]).toMatchObject({ id: 't1', taskId: task.id, flagged: false, lastFromMe: false });
  });

  it('makes a follow-up waiting on the sender', async () => {
    const { inbox, gmail } = start();
    gmail.add('t1', { from: 'Ryan Lee <ryan@farms.com>', subject: 'Quote' });
    expect(await inbox.makeTask('t1', 'followup')).toMatchObject({ status: 'waiting', waitingOn: 'Ryan Lee' });
  });

  it('stars and unstars, and saves a reply as a draft without sending', async () => {
    const { inbox, gmail } = start();
    gmail.add('t1', { from: 'Ryan Lee <ryan@farms.com>', subject: 'Quote' });
    await inbox.flag('t1', true);
    expect(gmail.threads.get('t1')!.labels.has('STARRED')).toBe(true);
    await inbox.flag('t1', false);
    expect(gmail.threads.get('t1')!.labels.has('STARRED')).toBe(false);

    const d = await inbox.draft('t1', 'Thanks Ryan, will do.');
    expect(d).toMatchObject({ draftId: 'd1', threadId: 't1', to: 'ryan@farms.com' });
    const raw = Buffer.from(gmail.drafts[0].message.raw, 'base64url').toString('utf8');
    expect(gmail.drafts[0].message.threadId).toBe('t1');
    expect(raw).toContain('Subject: Re: Quote');
    expect(raw).toContain('Thanks Ryan, will do.');
  });

  it('works through the API and through Claude (MCP)', async () => {
    const made = start();
    made.gmail.add('t1', { from: 'Ryan <ryan@farms.com>', subject: 'Quote', text: 'Please send by Friday' });
    made.gmail.add('t2', { from: 'Ana <ana@studio.io>', subject: 'Files' });
    made.planner.createProject({ name: 'Kitchen', tag: 'kitchen' });
    server = made.app.listen(0);
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;

    const res = await fetch(`${base}/api/inbox/threads/t1/task`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Send quote', estimateMin: 15 }),
    });
    expect(await res.json()).toMatchObject({ title: 'Send quote', estimateMin: 15, externalRef: 't1' });

    const client = new Client({ name: 't', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    const untasked = await call('list_inbox', { filter: 'untasked' });
    expect(untasked.people.flatMap((p: any) => p.threads.map((t: any) => t.id))).toEqual(['t2']);
    const task = await call('email_to_task', { threadId: 't2', title: 'Review Ana\'s logo files', project: '#kitchen', checklist: ['Open files'] });
    expect(task).toMatchObject({ title: 'Review Ana\'s logo files', externalRef: 't2' });
    expect(task.projectId).toBeTruthy();
    expect(await call('create_email_draft', { threadId: 't2', text: 'Looks great!' })).toMatchObject({ draftId: 'd1' });
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toContain('emails_to_tasks');
    await client.close();
  });
});
