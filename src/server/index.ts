import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createApp } from './app.js';
import { randomToken } from './auth.js';
import { backupIfDue } from './backup.js';

const env = process.env;
const production = env.NODE_ENV === 'production';
const port = Number(env.PORT ?? 8787);
// Unset listens on every interface. Behind a local proxy (tailscale serve), set HOST=127.0.0.1.
const host = env.HOST || undefined;
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, '');
// Where agents and connectors reach /mcp, when that differs from where the app and its apps
// reach it (a public Tailscale Funnel address next to a tailnet-only PUBLIC_URL).
const mcpPublicUrl = (env.MCP_PUBLIC_URL || publicUrl).replace(/\/$/, '');
const dbPath = resolve(env.DATABASE_PATH ?? './data/planner.db');

if (production) {
  const missing = ['APP_PASSWORD', 'MCP_TOKEN', 'SESSION_SECRET'].filter((k) => !env[k]);
  if (missing.length) {
    console.error(`Refusing to start in production without ${missing.join(', ')}. A hosted Planner with no password would expose your calendar.`);
    process.exit(1);
  }
}

mkdirSync(dirname(dbPath), { recursive: true });
const backup = {
  dir: resolve(env.BACKUP_DIR ?? join(dirname(dbPath), 'backups')),
  keep: Math.max(1, Number(env.BACKUP_KEEP ?? 14) || 14),
};

const { app, planner, watcher } = createApp({
  dbPath,
  auth: {
    password: env.APP_PASSWORD,
    mcpToken: env.MCP_TOKEN,
    deviceToken: env.DEVICE_TOKEN,
    secret: env.SESSION_SECRET ?? randomToken(),
    secureCookies: publicUrl.startsWith('https://'),
    mcpPublicUrl,
  },
  // Without a fixed SESSION_SECRET the key would change every restart, so tokens stay as they are.
  tokenSecret: env.SESSION_SECRET,
  google: {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: `${publicUrl}/api/google/callback`,
  },
  staticDir: join(import.meta.dirname, '../web'),
  webhook: env.WEBHOOK_URL ? { url: env.WEBHOOK_URL, secret: env.WEBHOOK_SECRET } : undefined,
  backup,
});
watcher?.start();
// Follow-ups coming due, the Google Calendar pull and Gmail reply checks (see Planner.housekeeping).
let tidying = false;
const housekeeping = async () => {
  if (tidying) return;
  tidying = true;
  try {
    await planner.housekeeping();
  } catch (err) {
    console.error('Housekeeping failed:', err);
  } finally {
    tidying = false;
  }
};
void housekeeping();
setInterval(() => void housekeeping(), 60 * 1000).unref();
// A copy of the database once a day (checked hourly, so a restart can't skip one), keeping the last BACKUP_KEEP.
const runBackup = () => {
  try {
    const done = backupIfDue(planner.store, backup);
    if (done) console.log(`Backed up the database to ${done.path}${done.deleted.length ? `, removed ${done.deleted.length} old` : ''}.`);
  } catch (err) {
    console.error('Backup failed:', err);
  }
};
runBackup();
setInterval(runBackup, 60 * 60 * 1000).unref();

const onListening = () => {
  console.log(`Planner running at ${publicUrl} (listening on ${host ?? 'all interfaces'}:${port})`);
  console.log(`MCP endpoint: ${mcpPublicUrl}/mcp`);
  console.log(`Daily backups in ${backup.dir} (keeping ${backup.keep}).`);
  if (watcher) console.log('Sending block.started to WEBHOOK_URL as task blocks begin.');
  if (!env.APP_PASSWORD) console.log('No APP_PASSWORD set: the app is open to anyone who can reach this port.');
};

if (host) app.listen(port, host, onListening);
else app.listen(port, onListening);
