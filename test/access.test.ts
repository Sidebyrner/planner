import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';

let server: Server;
let base: string;
afterEach(() => server?.close());

function start(extra: { tokenSecret?: string } = {}) {
  const made = createApp({
    dbPath: ':memory:',
    auth: { password: 'pw', mcpToken: 'env-token', secret: 'test-secret', secureCookies: false, mcpPublicUrl: 'http://planner.test' },
    google: { redirectUri: 'x' },
    ...extra,
  });
  made.planner.setSettings({ timezone: 'America/New_York', timezoneConfirmed: true });
  server = made.app.listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return made;
}

async function login(): Promise<string> {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  return res.headers.getSetCookie()[0].split(';')[0];
}

const json = (cookie: string) => ({ 'content-type': 'application/json', cookie });

async function mcpTools(token: string) {
  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name);
}

describe('sessions', () => {
  it('lists sessions and ends one for good', async () => {
    start();
    const a = await login();
    const b = await login();
    const access = await (await fetch(`${base}/api/access`, { headers: json(a) })).json();
    expect(access.sessions).toHaveLength(2);
    const other = access.sessions.find((s: any) => !s.current);
    expect((await fetch(`${base}/api/access/sessions/${other.id}`, { method: 'DELETE', headers: json(a) })).status).toBe(200);
    expect((await fetch(`${base}/api/state`, { headers: json(b) })).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: json(a) })).status).toBe(200);
    // Logging out ends the session on the server, not just in the browser.
    await fetch(`${base}/api/logout`, { method: 'POST', headers: json(a) });
    expect((await fetch(`${base}/api/state`, { headers: json(a) })).status).toBe(401);
  });
});

describe('tokens', () => {
  it('gives each device its own token, which can be revoked', async () => {
    start();
    const cookie = await login();
    const made = await (await fetch(`${base}/api/access/tokens`, { method: 'POST', headers: json(cookie), body: JSON.stringify({ name: 'iPhone', kind: 'device' }) })).json();
    expect(made.token).toMatch(/^pl_dev_/);
    const bearer = { authorization: `Bearer ${made.token}` };
    expect((await fetch(`${base}/api/state`, { headers: bearer })).status).toBe(200);
    await fetch(`${base}/api/access/tokens/${made.record.id}`, { method: 'DELETE', headers: json(cookie) });
    expect((await fetch(`${base}/api/state`, { headers: bearer })).status).toBe(401);
  });

  it('gives a read-only agent token only the tools that change nothing', async () => {
    start();
    const cookie = await login();
    const made = await (await fetch(`${base}/api/access/tokens`, { method: 'POST', headers: json(cookie), body: JSON.stringify({ name: 'Reader', kind: 'mcp', scope: 'read' }) })).json();
    const readTools = await mcpTools(made.token);
    expect(readTools).toContain('get_agenda');
    expect(readTools).toContain('get_insights');
    expect(readTools).toEqual(expect.arrayContaining(['get_task', 'list_project_entries']));
    expect(readTools).not.toContain('create_task');
    expect(readTools).not.toContain('add_task_note');
    expect(readTools).not.toContain('add_project_entry');
    expect(readTools).not.toContain('reply_to_email');
    const fullTools = await mcpTools('env-token');
    expect(fullTools).toContain('create_task');
    expect(fullTools).toContain('make_room');
  });
});

describe('OAuth for connectors', () => {
  it('registers, asks for the password, and issues a working token', async () => {
    start();
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    // Every address a connector is given is on the public MCP address, not where the app is browsed.
    expect(meta.token_endpoint).toBe('http://planner.test/oauth/token');
    expect(meta.authorization_endpoint).toBe('http://planner.test/oauth/authorize');
    expect((await (await fetch(`${base}/api/me`)).json()).mcpUrl).toBe('http://planner.test/mcp');
    const unauth = await fetch(`${base}/mcp`, { method: 'POST' });
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata="http://planner.test/.well-known/oauth-protected-resource"');

    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const reg = await (await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }) })).json();
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = { response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };
    const page = await (await fetch(`${base}/oauth/authorize?${new URLSearchParams(params)}`)).text();
    expect(page).toContain('Connect Claude to Planner?');

    const post = (password: string) =>
      fetch(`${base}/oauth/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...params, access: 'read', password, decision: 'allow' }),
        redirect: 'manual',
      });
    expect((await post('wrong')).status).toBe(401);
    const ok = await post('pw');
    expect(ok.status).toBe(302);
    const back = new URL(ok.headers.get('location')!);
    expect(back.searchParams.get('state')).toBe('xyz');

    const token = await (
      await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier }),
      })
    ).json();
    expect(token.scope).toBe('planner.read');
    const tools = await mcpTools(token.access_token);
    expect(tools).not.toContain('create_task');

    const refreshed = await (
      await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: reg.client_id }),
      })
    ).json();
    expect(refreshed.access_token).toBeTruthy();
    // The old refresh token is used up.
    const again = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: reg.client_id }),
    });
    expect(again.status).toBe(400);
  });
});

describe('hardening', () => {
  it('only lets the agent endpoint through Tailscale Funnel', async () => {
    start();
    const funnel = { 'tailscale-funnel-request': '?1' };
    expect((await fetch(`${base}/api/me`, { headers: funnel })).status).toBe(404);
    expect((await fetch(`${base}/`, { headers: funnel })).status).toBe(404);
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: funnel })).status).toBe(200);
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: funnel })).status).toBe(401);
    expect((await fetch(`${base}/api/me`)).status).toBe(200);
  });

  it('sends security headers', async () => {
    start();
    const res = await fetch(`${base}/api/me`);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('seals Google tokens at rest, and seals ones saved before', () => {
    const { planner } = start({ tokenSecret: 'secret-1' });
    planner.store.setSecret('google_tokens', { refreshToken: 'rt-123' });
    expect(JSON.stringify(planner.store.getValue('google_tokens'))).not.toContain('rt-123');
    expect(planner.store.getSecret<{ refreshToken: string }>('google_tokens')?.refreshToken).toBe('rt-123');
    planner.store.setValue('gmail_tokens', { refreshToken: 'old-plain' });
    expect(planner.store.getSecret<{ refreshToken: string }>('gmail_tokens')?.refreshToken).toBe('old-plain');
    expect(JSON.stringify(planner.store.getValue('gmail_tokens'))).not.toContain('old-plain');
  });
});
