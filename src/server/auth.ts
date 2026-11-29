import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AccessToken, Credentials } from './credentials.js';

const COOKIE = 'planner_session';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Requests a minute one device token, agent token or address may make before getting 429s. */
const RATE_LIMIT = 300;

export function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'cmp').update(a).digest();
  const hb = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export interface AuthConfig {
  /** Password for the web app. Unset = no login (local development only). */
  password?: string;
  /** Bearer token agents send to /mcp, with full access. Unset = only tokens made in Settings (or open, in development). */
  mcpToken?: string;
  /** A shared bearer token for the iOS and macOS apps. Per-device tokens from Settings work too. */
  deviceToken?: string;
  secret: string;
  secureCookies: boolean;
  /**
   * The public address agents and connectors reach /mcp at (MCP_PUBLIC_URL, else PUBLIC_URL).
   * OAuth sign-in and token addresses are built from it, so it must be reachable from the
   * internet for claude.ai connectors (the Tailscale Funnel address, not the tailnet-only one).
   */
  mcpPublicUrl?: string;
}

/** Who a request is from. */
export type Caller =
  | { kind: 'dev' }
  | { kind: 'session'; key: string }
  | { kind: 'device'; token: AccessToken | null };

export class Auth {
  private attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private config: AuthConfig,
    readonly credentials: Credentials,
  ) {}

  /** Where agents and connectors reach /mcp, as shown in Settings. */
  get mcpUrl(): string | null {
    return this.config.mcpPublicUrl ? `${this.config.mcpPublicUrl.replace(/\/$/, '')}/mcp` : null;
  }

  get loginRequired(): boolean {
    return !!this.config.password;
  }

  private sign(value: string): string {
    return createHmac('sha256', this.config.secret).update(`session:${value}`).digest('base64url');
  }

  /** The session or device behind a request, or null. */
  caller(req: Request): Caller | null {
    if (!this.loginRequired) return { kind: 'dev' };
    const header = req.headers.authorization ?? '';
    if (header.startsWith('Bearer ')) {
      const given = header.slice(7);
      if (this.config.deviceToken && safeEqual(given, this.config.deviceToken)) return { kind: 'device', token: null };
      const token = this.credentials.checkToken(given, 'device');
      return token ? { kind: 'device', token } : null;
    }
    const [id, sig] = String(req.cookies?.[COOKIE] ?? '').split('.');
    if (!id || !sig || !safeEqual(sig, this.sign(id))) return null;
    return this.credentials.session(id) ? { kind: 'session', key: this.credentials.sessionKey(id) } : null;
  }

  isSignedIn(req: Request): boolean {
    return this.caller(req) !== null;
  }

  /** The password check, throttled per address: 10 wrong tries locks it out for 15 minutes. */
  checkPassword(req: Request, password: string): 'ok' | 'wrong' | 'throttled' {
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const entry = this.attempts.get(key);
    if (entry && entry.resetAt > now && entry.count >= 10) return 'throttled';
    if (!this.config.password || !safeEqual(password, this.config.password)) {
      this.attempts.set(key, entry && entry.resetAt > now ? { ...entry, count: entry.count + 1 } : { count: 1, resetAt: now + 15 * 60 * 1000 });
      return 'wrong';
    }
    this.attempts.delete(key);
    return 'ok';
  }

  login(req: Request, res: Response, password: string): 'ok' | 'wrong' | 'throttled' {
    const result = this.checkPassword(req, password);
    if (result !== 'ok') return result;
    const session = this.credentials.createSession(String(req.headers['user-agent'] ?? ''), req.ip ?? '');
    res.cookie(COOKIE, `${session.id}.${this.sign(session.id)}`, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.config.secureCookies,
      maxAge: MAX_AGE_MS,
    });
    return 'ok';
  }

  /** Ends this session on the server too, so the cookie is no good even if copied. */
  logout(req: Request, res: Response): void {
    const caller = this.caller(req);
    if (caller?.kind === 'session') this.credentials.revokeSession(caller.key);
    res.clearCookie(COOKIE);
  }

  requireSession = (req: Request, res: Response, next: NextFunction): void => {
    const caller = this.caller(req);
    if (!caller) return void res.status(401).json({ error: 'Sign in to continue.' });
    if (caller.kind === 'device' && !this.credentials.allow(`device:${caller.token?.id ?? 'shared'}`, RATE_LIMIT)) {
      return void res.status(429).json({ error: 'Too many requests. Wait a minute and try again.' });
    }
    res.locals.caller = caller;
    next();
  };

  /** Agents on /mcp: the MCP_TOKEN, an agent token from Settings, or one from signing in a connector. */
  requireMcpToken = (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    let scope: AccessToken['scope'] | null = null;
    let key = '';
    if (given && this.config.mcpToken && safeEqual(given, this.config.mcpToken)) {
      scope = 'full';
      key = 'mcp:env';
    } else if (given) {
      const token = this.credentials.checkToken(given, 'mcp');
      if (token) {
        scope = token.scope;
        key = `mcp:${token.id}`;
      }
    } else if (!this.config.mcpToken && !this.loginRequired) {
      // Local development with nothing configured: open.
      scope = 'full';
      key = `mcp:${req.ip}`;
    }
    if (!scope) {
      const metadata = this.config.mcpPublicUrl ? `, resource_metadata="${this.config.mcpPublicUrl}/.well-known/oauth-protected-resource"` : '';
      return void res
        .status(401)
        .set('WWW-Authenticate', `Bearer realm="planner"${metadata}`)
        .json({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid bearer token.' }, id: null });
    }
    if (!this.credentials.allow(key, RATE_LIMIT)) {
      return void res.status(429).json({ jsonrpc: '2.0', error: { code: -32002, message: 'Too many requests. Wait a minute and try again.' }, id: null });
    }
    res.locals.mcpScope = scope;
    next();
  };
}

export function randomToken(): string {
  return randomBytes(24).toString('base64url');
}
