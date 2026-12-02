import { serve } from '@hono/node-server';
import type { PrivateKeyAccount } from 'viem/accounts';
import { createApp } from '../../../src/app.ts';
import type { AppDeps } from '../../../src/app-deps.ts';
import { formatPvpLoginMessage } from '../../../src/auth/pvp-session.ts';
import { casinoShoe } from '../../../src/game/shoe.ts';
import type { E2eDatabase } from './db.ts';

export interface StartedHttpServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startE2eHttpServer(
  db: E2eDatabase,
  opts: {
    staticDir?: string;
    rpsRpcUrl?: string;
    pvpRpcUrl?: string;
    cookieSecure?: boolean;
    shoeSource?: AppDeps['shoeSource'];
  } = {},
): Promise<StartedHttpServer> {
  const app = createApp({
    leaderboard: db.leaderboardPool,
    admin: db.adminPool,
    pvp: db.pvpPool,
    shoeSource: opts.shoeSource ?? casinoShoe,
    cookieSecure: opts.cookieSecure ?? false,
    ...(opts.staticDir ? { staticDir: opts.staticDir } : {}),
    ...(opts.rpsRpcUrl ? { rpsRpcUrl: opts.rpsRpcUrl } : {}),
    ...(opts.pvpRpcUrl ? { pvpRpcUrl: opts.pvpRpcUrl } : {}),
  });

  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
      resolve({
        baseUrl: `http://127.0.0.1:${info.port}`,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
    server.on('error', reject);
  });
}

export class CookieHttpClient {
  readonly baseUrl: string;
  cookie = '';

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  async request(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      rawBody?: string;
    } = {},
  ): Promise<{ response: Response; text: string; json: Record<string, unknown> | null }> {
    const headers: Record<string, string> = {
      ...(init.headers ?? {}),
    };
    if (this.cookie) {
      headers.cookie = this.cookie;
    }
    let bodyStr: string | undefined;
    if (init.rawBody !== undefined) {
      bodyStr = init.rawBody;
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    } else if (init.body !== undefined) {
      bodyStr = JSON.stringify(init.body);
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: init.method ?? (bodyStr !== undefined ? 'POST' : 'GET'),
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    });

    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const raw of setCookies) {
      const pair = raw.split(';')[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const name = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      if (!val || raw.toLowerCase().includes('max-age=0')) {
        if (this.cookie.startsWith(`${name}=`)) this.cookie = '';
      } else {
        this.cookie = pair;
      }
    }

    const text = await response.text();
    let json: Record<string, unknown> | null = null;
    if (text) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        json = null;
      }
    }
    return { response, text, json };
  }

  async loginPvp(account: PrivateKeyAccount): Promise<{ wallet: string }> {
    const issuedAt = new Date().toISOString();
    const message = formatPvpLoginMessage(issuedAt);
    const signature = await account.signMessage({ message });
    const { response, json, text } = await this.request('/api/pvp/session', {
      body: { address: account.address, message, signature, issuedAt },
    });
    if (!response.ok || !json || typeof json.wallet !== 'string') {
      throw new Error(`PvP login failed (${response.status}): ${text}`);
    }
    return { wallet: json.wallet };
  }
}
