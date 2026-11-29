import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './store.js';

/** A device's or agent's key. Only a hash is stored; the token itself is shown once. */
export interface AccessToken {
  id: string;
  name: string;
  /** device: the iPhone/Mac apps on /api. mcp: an agent on /mcp. */
  kind: 'device' | 'mcp' | 'refresh';
  /** read: an agent can look but not change anything. */
  scope: 'full' | 'read';
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  /** Made by signing in a connector (claude.ai) rather than by hand. */
  oauthClient: string | null;
}

export interface Session {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  userAgent: string;
  ip: string;
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const SESSION_DAYS = 30;

/** Web sessions and access tokens, kept in the database so they can be listed and revoked. */
export class Credentials {
  private hits = new Map<string, { count: number; resetAt: number }>();

  constructor(private store: Store) {}

  // ---- sessions

  createSession(userAgent: string, ip: string): Session {
    const id = randomBytes(24).toString('base64url');
    const now = new Date();
    const expires = new Date(now.getTime() + SESSION_DAYS * 86400_000);
    this.store.db
      .prepare('INSERT INTO sessions (id, created_at, last_seen_at, expires_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash(id), now.toISOString(), now.toISOString(), expires.toISOString(), userAgent.slice(0, 300), ip);
    return { id, createdAt: now.toISOString(), lastSeenAt: now.toISOString(), expiresAt: expires.toISOString(), userAgent, ip };
  }

  /** The live session for a cookie value, touched at most once a minute. */
  session(id: string): Session | null {
    const row = this.store.db.prepare('SELECT * FROM sessions WHERE id = ? AND revoked_at IS NULL').get(hash(id)) as Record<string, string> | undefined;
    if (!row || row.expires_at <= new Date().toISOString()) return null;
    if (Date.now() - Date.parse(row.last_seen_at) > 60_000) {
      this.store.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    }
    return toSession(row);
  }

  sessionKey(id: string): string {
    return hash(id);
  }

  listSessions(): Session[] {
    return (this.store.db
      .prepare('SELECT * FROM sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC')
      .all(new Date().toISOString()) as Record<string, string>[]).map(toSession);
  }

  /** `key` is the stored (hashed) id, as listSessions shows it. */
  revokeSession(key: string): boolean {
    return this.store.db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), key).changes > 0;
  }

  // ---- tokens

  createToken(input: { name: string; kind: AccessToken['kind']; scope?: AccessToken['scope']; expiresAt?: string | null; oauthClient?: string | null }): {
    token: string;
    record: AccessToken;
  } {
    const token = `pl_${input.kind === 'device' ? 'dev' : input.kind === 'mcp' ? 'mcp' : 'rt'}_${randomBytes(24).toString('base64url')}`;
    const id = randomUUID();
    const now = new Date().toISOString();
    this.store.db
      .prepare('INSERT INTO tokens (id, name, kind, scope, hash, created_at, expires_at, oauth_client) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.name.slice(0, 100), input.kind, input.scope ?? 'full', hash(token), now, input.expiresAt ?? null, input.oauthClient ?? null);
    return { token, record: this.getToken(id)! };
  }

  getToken(id: string): AccessToken | null {
    const row = this.store.db.prepare('SELECT * FROM tokens WHERE id = ?').get(id) as Record<string, string> | undefined;
    return row ? toToken(row) : null;
  }

  /** The live token of this kind matching `token`, marked as used. */
  checkToken(token: string, kind: AccessToken['kind']): AccessToken | null {
    const row = this.store.db
      .prepare('SELECT * FROM tokens WHERE hash = ? AND kind = ? AND revoked_at IS NULL')
      .get(hash(token), kind) as Record<string, string> | undefined;
    if (!row || (row.expires_at && row.expires_at <= new Date().toISOString())) return null;
    if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
      this.store.db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    }
    return toToken(row);
  }

  listTokens(): AccessToken[] {
    return (this.store.db
      .prepare('SELECT * FROM tokens WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC')
      .all(new Date().toISOString()) as Record<string, string>[]).map(toToken);
  }

  revokeToken(id: string): boolean {
    return this.store.db.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), id).changes > 0;
  }

  // ---- rate limiting

  /** False once `key` has made `limit` requests in the current minute. */
  allow(key: string, limit: number): boolean {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + 60_000 });
      if (this.hits.size > 5000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
      return true;
    }
    entry.count++;
    return entry.count <= limit;
  }
}

const toSession = (r: Record<string, string>): Session => ({
  id: r.id,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  expiresAt: r.expires_at,
  userAgent: r.user_agent,
  ip: r.ip,
});

const toToken = (r: Record<string, string>): AccessToken => ({
  id: r.id,
  name: r.name,
  kind: r.kind as AccessToken['kind'],
  scope: r.scope as AccessToken['scope'],
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at ?? null,
  expiresAt: r.expires_at ?? null,
  oauthClient: r.oauth_client ?? null,
});

/**
 * Seals secrets (Google refresh tokens) before they go in the database, with AES-256-GCM and a
 * key derived from SESSION_SECRET. A copy of the database file alone no longer opens your Google account.
 */
export class Sealer {
  private key: Buffer;

  constructor(secret: string) {
    this.key = Buffer.from(hkdfSync('sha256', secret, 'planner', 'google-tokens', 32));
  }

  seal(value: unknown): { enc: string } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return { enc: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') };
  }

  open<T>(sealed: { enc: string }): T | null {
    try {
      const raw = Buffer.from(sealed.enc, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as T;
    } catch {
      return null; // a different SESSION_SECRET: reconnect Google
    }
  }
}
