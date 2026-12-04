import { createHash, randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Pool } from 'pg';
import type { AppDeps, AppEnv } from '../app-deps.ts';
import { cookieOptions, PVP_COOKIE } from '../http/cookies.ts';
import { HttpError } from '../http/errors.ts';
import { clearFailures, noteFailure, tooManyFailures } from '../http/rate-limit.ts';
import { isValidAddress, normalizeAddress, recoverEip191Address } from './eip191.ts';
import { parsePvpSiweMessage } from './siwe-message.ts';

const PVP_SESSION_HOURS = 12;
const PVP_SESSION_MAX_AGE_SECONDS = 60 * 60 * PVP_SESSION_HOURS;
const LOGIN_SKEW_MS = 5 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 20;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('hex');
}

export function formatPvpLoginMessage(issuedAt: string): string {
  return `freebj:pvp:login\n${issuedAt}`;
}

export async function createPvpSession(pool: Pool, wallet: string, hours = PVP_SESSION_HOURS): Promise<string> {
  const token = newToken();
  const normalized = normalizeAddress(wallet);
  await pool.query(
    `INSERT INTO pvp_sessions (token_hash, wallet, expires_at)
     VALUES ($1, $2, now() + ($3::int * interval '1 hour'))`,
    [hashToken(token), normalized, hours],
  );
  return token;
}

export async function readPvpSession(pool: Pool, token: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/i.test(token)) return null;
  const result = await pool.query<{ wallet: string }>(
    'SELECT wallet FROM pvp_sessions WHERE token_hash = $1 AND expires_at > now()',
    [hashToken(token)],
  );
  return result.rows[0]?.wallet ?? null;
}

export async function deletePvpSession(pool: Pool, token: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/i.test(token)) return;
  await pool.query('DELETE FROM pvp_sessions WHERE token_hash = $1', [hashToken(token)]);
}

export function mountPvpAuth(app: Hono<AppEnv>, deps: AppDeps): void {
  app.post('/api/pvp/session', async (c) => {
    const key = `pvp-login:${clientKey(c)}`;
    if (tooManyFailures(key, LOGIN_FAILURE_LIMIT, LOGIN_WINDOW_MS)) {
      throw new HttpError(429, 'Too many sign-in attempts. Wait and try again.');
    }

    const body = await readJson(c);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'Expected a JSON object');
    }
    const record = body as Record<string, unknown>;
    const address = record.address;
    const message = record.message;
    const signature = record.signature;
    const issuedAt = record.issuedAt;

    if (
      typeof address !== 'string' ||
      typeof message !== 'string' ||
      typeof signature !== 'string' ||
      typeof issuedAt !== 'string'
    ) {
      throw new HttpError(400, 'address, message, signature, and issuedAt are required');
    }

    if (!isValidAddress(address)) {
      throw new HttpError(400, 'Invalid wallet address');
    }
    const wallet = normalizeAddress(address);
    if (wallet === ZERO_ADDRESS) {
      throw new HttpError(400, 'Invalid wallet address');
    }

    if (!ISO_TIMESTAMP_RE.test(issuedAt)) {
      noteFailure(key, LOGIN_WINDOW_MS);
      throw new HttpError(401, 'Invalid login timestamp');
    }
    const issuedMs = Date.parse(issuedAt);
    if (!Number.isFinite(issuedMs) || Math.abs(Date.now() - issuedMs) > LOGIN_SKEW_MS) {
      noteFailure(key, LOGIN_WINDOW_MS);
      throw new HttpError(401, 'Login timestamp is expired or too far in the future');
    }

    if (message !== formatPvpLoginMessage(issuedAt)) {
      const siwe = parsePvpSiweMessage(message);
      if (
        !siwe ||
        siwe.issuedAt !== issuedAt ||
        siwe.address.toLowerCase() !== wallet ||
        !siweDomainAllowed(c, siwe.domain, siwe.uri)
      ) {
        noteFailure(key, LOGIN_WINDOW_MS);
        throw new HttpError(401, 'Invalid login message');
      }
    }

    let recovered: string;
    try {
      recovered = recoverEip191Address(message, signature);
    } catch {
      noteFailure(key, LOGIN_WINDOW_MS);
      throw new HttpError(401, 'Invalid signature');
    }
    if (recovered !== wallet) {
      noteFailure(key, LOGIN_WINDOW_MS);
      throw new HttpError(401, 'Invalid signature');
    }

    clearFailures(key);
    const token = await createPvpSession(deps.pvp, wallet);
    setCookie(c, PVP_COOKIE, token, cookieOptions(deps.cookieSecure, PVP_SESSION_MAX_AGE_SECONDS));
    return c.json({ wallet });
  });

  app.post('/api/pvp/logout', async (c) => {
    const token = getCookie(c, PVP_COOKIE);
    if (token) await deletePvpSession(deps.pvp, token);
    deleteCookie(c, PVP_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.use('/api/pvp/*', async (c, next) => {
    if (c.req.path === '/api/pvp/session' || c.req.path === '/api/pvp/logout') {
      return next();
    }
    const token = getCookie(c, PVP_COOKIE);
    if (!token) throw new HttpError(401, 'Sign in required');
    const wallet = await readPvpSession(deps.pvp, token);
    if (!wallet) throw new HttpError(401, 'Sign in required');
    c.set('pvpWallet', wallet);
    await next();
  });
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new HttpError(400, 'Expected a JSON body');
  }
}

function clientKey(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (!forwarded) return 'local';
  return forwarded.split(',')[0]?.trim() || 'local';
}

/**
 * The SIWE domain must be the host this request arrived on, so a signature
 * collected by some other site cannot be replayed here. The URI must be that
 * same host's origin.
 */
function siweDomainAllowed(c: Context, domain: string, uri: string): boolean {
  const hosts = new Set<string>();
  for (const raw of [c.req.header('x-forwarded-host'), c.req.header('host')]) {
    for (const part of (raw ?? '').split(',')) {
      const h = part.trim().toLowerCase();
      if (h) hosts.add(h);
    }
  }
  try {
    hosts.add(new URL(c.req.url).host.toLowerCase());
  } catch {
    // Ignore unparsable request URLs.
  }
  const d = domain.toLowerCase();
  if (!hosts.has(d)) return false;
  return uri === `https://${domain}` || uri === `http://${domain}`;
}
