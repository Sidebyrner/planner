import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Auth } from './auth.js';
import type { Store } from './store.js';

/**
 * OAuth 2.1 for MCP connectors (claude.ai, the Claude apps): the connector registers itself,
 * sends you to a page here to approve it with your Planner password, and gets a token for
 * /mcp, full or read-only. Every connector shows in Settings and can be revoked there.
 */

interface Client {
  name: string;
  redirectUris: string[];
  createdAt: string;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: 'full' | 'read';
  expiresAt: number;
}

const ACCESS_DAYS = 30;
const REFRESH_DAYS = 365;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function oauthRouter(auth: Auth, store: Store, publicUrl: string): Router {
  const r = Router();
  const codes = new Map<string, PendingCode>();
  const clients = () => store.getValue<Record<string, Client>>('oauth_clients') ?? {};
  const form = express.urlencoded({ extended: false, limit: '20kb' });

  const resource = {
    resource: `${publicUrl}/mcp`,
    authorization_servers: [publicUrl],
    scopes_supported: ['planner', 'planner.read'],
    bearer_methods_supported: ['header'],
  };
  r.get('/.well-known/oauth-protected-resource', (_req, res) => void res.json(resource));
  r.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => void res.json(resource));
  r.get('/.well-known/oauth-authorization-server', (_req, res) =>
    void res.json({
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      registration_endpoint: `${publicUrl}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['planner', 'planner.read'],
    }),
  );

  // Dynamic client registration (RFC 7591): public clients, PKCE only.
  r.post('/oauth/register', express.json({ limit: '20kb' }), (req, res) => {
    const parsed = z
      .object({
        client_name: z.string().max(100).optional(),
        redirect_uris: z.array(z.string().url().max(500)).min(1).max(10),
      })
      .safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: 'invalid_client_metadata', error_description: 'redirect_uris are required.' });
    const uris = parsed.data.redirect_uris.filter((u) => u.startsWith('https://') || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u));
    if (uris.length !== parsed.data.redirect_uris.length) {
      return void res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Redirect addresses must be https (or localhost).' });
    }
    const all = clients();
    if (Object.keys(all).length >= 50) return void res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Too many registered connectors.' });
    const id = randomUUID();
    all[id] = { name: parsed.data.client_name?.trim() || 'MCP connector', redirectUris: uris, createdAt: new Date().toISOString() };
    store.setValue('oauth_clients', all);
    res.status(201).json({
      client_id: id,
      client_name: all[id].name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  });

  const Authorize = z.object({
    response_type: z.literal('code'),
    client_id: z.string(),
    redirect_uri: z.string(),
    code_challenge: z.string().min(43).max(128),
    code_challenge_method: z.literal('S256'),
    state: z.string().max(1000).optional(),
    scope: z.string().max(200).optional(),
  });

  const page = (body: string, status = 200) => (res: Response) =>
    res
      .status(status)
      .type('html')
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to Planner</title>
<style>body{font:16px/1.45 system-ui,sans-serif;background:#f4f1ea;color:#14213d;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border-radius:14px;padding:28px;max-width:420px;width:calc(100% - 32px);box-shadow:0 8px 30px #14213d1f}
h1{font-size:22px;margin:0 0 8px}p{margin:0 0 16px}label{display:block;margin:10px 0}input[type=password]{width:100%;padding:10px;font-size:16px;border:1px solid #bbb;border-radius:8px;box-sizing:border-box}
.row{display:flex;gap:10px;margin-top:18px}button{flex:1;padding:11px;font-size:16px;border-radius:9px;border:0;cursor:pointer}.go{background:#14213d;color:#fff}.no{background:#e9e6df}.err{color:#b3261e}</style></head>
<body><main>${body}</main></body></html>`);

  const check = (q: unknown): { ok: true; data: z.infer<typeof Authorize>; client: Client } | { ok: false; message: string } => {
    const parsed = Authorize.safeParse(q);
    if (!parsed.success) return { ok: false, message: 'This sign-in link is missing something (PKCE with S256 is required).' };
    const client = clients()[parsed.data.client_id];
    if (!client) return { ok: false, message: 'This connector isn’t registered with Planner. Remove it and add it again.' };
    if (!client.redirectUris.includes(parsed.data.redirect_uri)) return { ok: false, message: 'This connector asked to return to an address it didn’t register.' };
    return { ok: true, data: parsed.data, client };
  };

  r.get('/oauth/authorize', (req, res) => {
    const c = check(req.query);
    if (!c.ok) return void page(`<h1>Can't connect</h1><p class="err">${esc(c.message)}</p>`, 400)(res);
    const hidden = Object.entries(c.data)
      .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v ?? ''))}">`)
      .join('');
    const wantsRead = c.data.scope?.split(' ').includes('planner.read');
    page(`<h1>Connect ${esc(c.client.name)} to Planner?</h1>
<p>It will be able to read your tasks and calendar${wantsRead ? '' : ', and add or change them'}. You can disconnect it any time in Planner's Settings.</p>
<form method="post" action="/oauth/authorize">${hidden}
<label><input type="radio" name="access" value="full"${wantsRead ? '' : ' checked'}> Read and change (plan, add tasks, book time)</label>
<label><input type="radio" name="access" value="read"${wantsRead ? ' checked' : ''}> Read only</label>
${auth.loginRequired ? '<label>Planner password<input type="password" name="password" autocomplete="current-password" required autofocus></label>' : ''}
<div class="row"><button class="no" name="decision" value="deny">Cancel</button><button class="go" name="decision" value="allow">Connect</button></div></form>`)(res);
  });

  r.post('/oauth/authorize', form, (req, res) => {
    const c = check(req.body);
    if (!c.ok) return void page(`<h1>Can't connect</h1><p class="err">${esc(c.message)}</p>`, 400)(res);
    const back = new URL(c.data.redirect_uri);
    if (c.data.state) back.searchParams.set('state', c.data.state);
    if (req.body.decision !== 'allow') {
      back.searchParams.set('error', 'access_denied');
      return void res.redirect(302, back.toString());
    }
    if (auth.loginRequired) {
      const result = auth.checkPassword(req, String(req.body.password ?? ''));
      if (result !== 'ok') {
        const message = result === 'throttled' ? 'Too many tries. Wait 15 minutes.' : 'That password is not right.';
        const retry = `/oauth/authorize?${new URLSearchParams(Object.entries(c.data).filter(([, v]) => v != null) as [string, string][])}`;
        return void page(`<h1>Can't connect</h1><p class="err">${message}</p><p><a href="${esc(retry)}">Try again</a></p>`, 401)(res);
      }
    }
    const code = randomBytes(32).toString('base64url');
    codes.set(code, {
      clientId: c.data.client_id,
      redirectUri: c.data.redirect_uri,
      challenge: c.data.code_challenge,
      scope: req.body.access === 'read' ? 'read' : 'full',
      expiresAt: Date.now() + 10 * 60_000,
    });
    back.searchParams.set('code', code);
    res.redirect(302, back.toString());
  });

  const issue = (clientId: string, scope: 'full' | 'read') => {
    const name = clients()[clientId]?.name ?? 'MCP connector';
    const at = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();
    const access = auth.credentials.createToken({ name, kind: 'mcp', scope, expiresAt: at(ACCESS_DAYS), oauthClient: clientId });
    const refresh = auth.credentials.createToken({ name, kind: 'refresh', scope, expiresAt: at(REFRESH_DAYS), oauthClient: clientId });
    return {
      access_token: access.token,
      token_type: 'Bearer',
      expires_in: ACCESS_DAYS * 86400,
      refresh_token: refresh.token,
      scope: scope === 'read' ? 'planner.read' : 'planner',
    };
  };

  r.post('/oauth/token', form, express.json({ limit: '20kb' }), (req, res) => {
    const body = req.body ?? {};
    const fail = (error: string, description: string) => void res.status(400).json({ error, error_description: description });
    res.set('Cache-Control', 'no-store');
    if (body.grant_type === 'authorization_code') {
      const pending = codes.get(String(body.code ?? ''));
      codes.delete(String(body.code ?? ''));
      if (!pending || pending.expiresAt < Date.now()) return fail('invalid_grant', 'The code expired or was already used.');
      if (pending.clientId !== body.client_id || pending.redirectUri !== body.redirect_uri) return fail('invalid_grant', 'The code was issued to another client.');
      const challenge = createHash('sha256').update(String(body.code_verifier ?? '')).digest('base64url');
      if (challenge !== pending.challenge) return fail('invalid_grant', 'PKCE verification failed.');
      return void res.json(issue(pending.clientId, pending.scope));
    }
    if (body.grant_type === 'refresh_token') {
      const old = auth.credentials.checkToken(String(body.refresh_token ?? ''), 'refresh');
      if (!old || old.oauthClient !== body.client_id) return fail('invalid_grant', 'Sign in again.');
      // Rotate: the old refresh token stops working once it has been used.
      auth.credentials.revokeToken(old.id);
      return void res.json(issue(old.oauthClient!, old.scope));
    }
    fail('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  });

  return r;
}
