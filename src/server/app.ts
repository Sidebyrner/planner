import cookieParser from 'cookie-parser';
import express, { type Express } from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { apiRouter } from './api.js';
import type { BackupConfig } from './backup.js';
import { Auth, type AuthConfig } from './auth.js';
import { Credentials, Sealer } from './credentials.js';
import { oauthRouter } from './oauth.js';
import { Gmail, GoogleCalendar, type GoogleConfig } from './google.js';
import { mcpHandler } from './mcp.js';
import { Planner } from './planner.js';
import { Store } from './store.js';
import { BlockWatcher, type WebhookConfig } from './webhook.js';

export interface AppConfig {
  dbPath: string;
  auth: AuthConfig;
  google: GoogleConfig;
  /** Folder holding the built web app, if any. */
  staticDir?: string;
  fetchFn?: typeof fetch;
  /** POST block.started here as each task block begins. */
  webhook?: WebhookConfig;
  /** Where nightly and on-demand database copies go. */
  backup?: BackupConfig;
  /** Seal Google tokens at rest with a key from this (SESSION_SECRET). Unset = stored as they come. */
  tokenSecret?: string;
}

/**
 * Headers every response gets: no sniffing, no framing, no referrer leaks, and a content policy
 * that only lets the web app load its own code (plus its Google fonts).
 */
const securityHeaders: express.RequestHandler = (req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self' https: http://localhost:* http://127.0.0.1:*",
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
};

/**
 * Tailscale Funnel marks requests from the public internet. Only the agent endpoint and its
 * sign-in are meant to be public; everything else answers 404 there, whatever the proxy says.
 */
const funnelGuard: express.RequestHandler = (req, res, next) => {
  if (!req.headers['tailscale-funnel-request']) return next();
  const p = req.path;
  if (p === '/mcp' || p.startsWith('/.well-known/oauth') || p.startsWith('/oauth/') || p === '/healthz') return next();
  res.status(404).send('Not found');
};

export function createApp(config: AppConfig): { app: Express; planner: Planner; watcher: BlockWatcher | null } {
  const store = new Store(config.dbPath);
  const google = new GoogleCalendar(store, config.google, config.fetchFn);
  const gmail = new Gmail(store, config.google, config.fetchFn);
  const planner = new Planner(store, google, gmail);
  if (config.tokenSecret) store.sealer = new Sealer(config.tokenSecret);
  const auth = new Auth(config.auth, new Credentials(store));
  // OAuth for connectors lives at the public MCP address (see AuthConfig.mcpPublicUrl).
  const mcpPublicUrl = (config.auth.mcpPublicUrl ?? 'http://localhost').replace(/\/$/, '');

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(funnelGuard);
  app.use(securityHeaders);
  // A device sync can carry a few thousand calendar events; an import carries everything.
  const json = express.json({ limit: '5mb' });
  const bigJson = express.json({ limit: '100mb' });
  app.use((req, res, next) => (req.path === '/api/import' ? bigJson : json)(req, res, next));
  app.use(cookieParser());

  app.get('/healthz', (_req, res) => void res.json({ ok: true }));
  app.use(oauthRouter(auth, store, mcpPublicUrl));
  app.all('/mcp', auth.requireMcpToken, mcpHandler(planner));
  app.use('/api', apiRouter(planner, auth, config.backup));

  if (config.staticDir && existsSync(config.staticDir)) {
    app.use(express.static(config.staticDir));
    app.get(/^(?!\/(api|mcp)\b).*/, (_req, res) => res.sendFile(join(config.staticDir!, 'index.html')));
  }

  const watcher = config.webhook?.url ? new BlockWatcher(planner, { fetchFn: config.fetchFn, ...config.webhook }) : null;
  return { app, planner, watcher };
}
