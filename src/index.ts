import { DurableObject } from 'cloudflare:workers';
import {
  assert,
  configured,
  dotConnectionEnabled,
  dotDeliveryEnabled,
  dotOnboarding,
  json,
  jsonBody,
  noBody,
  only,
  Problem,
  validId,
  Vault,
} from './core';
import type { Env } from './core';
import {
  authorization,
  consentPage,
  current,
  decide,
  exchange,
  loggedOut,
  login,
  logout,
  metadata,
  ownerOrigin,
  session,
} from './auth';
import { createRoom, post, state } from './conversations';
import { mcp } from './mcp';
import { Outbox } from './outbox';
import { Store } from './store';

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!/^\/(api\/|oauth\/|\.well-known\/|mcp$)/.test(path)) return env.ASSETS.fetch(request);
    if (!configured(env)) return json({ error: 'not_configured' }, 503);
    if (url.origin !== env.PUBLIC_ORIGIN) return json({ error: 'invalid_origin' }, 403);
    if (!path.startsWith('/api/') && !dotConnectionEnabled(env))
      return json({ error: 'dot_connection_disabled' }, 503);
    if (path.startsWith('/.well-known/') && request.method === 'GET') return metadata(path, env);
    const hub = env.HUB.get(env.HUB.idFromName('owner-v1'));
    return hub.fetch(request);
  },
} satisfies ExportedHandler<Env>;

export class Hub extends DurableObject<Env> {
  private db: Store;
  private vault: Vault;
  private outbox: Outbox;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new Store(ctx.storage);
    this.vault = new Vault(env);
    this.outbox = new Outbox(this.db, env, this.vault, () => this.notify());
    this.ctx.blockConcurrencyWhile(async () => {
      await this.db.scheduled(() => {
        for (const b of env.BOTS) {
          this.db.exec(
            "INSERT INTO rooms VALUES (?,?,'direct',?,0) ON CONFLICT(id) DO UPDATE SET title=excluded.title WHERE title<>excluded.title",
            'dm-' + b.id,
            b.label,
            JSON.stringify([b.id]),
          );
        }
        for (const row of this.db.all<{ bot: string }>('SELECT bot FROM grants')) {
          if (!env.BOTS.some((b) => b.id === row.bot && b.kind === 'dot')) this.db.revoke(row.bot);
        }
      });
    });
  }
  private notify(loggedOut?: string) {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const hash = ws.deserializeAttachment();
        if (
          hash === loggedOut ||
          !this.db.one('SELECT 1 FROM sessions WHERE digest=? AND expires>?', hash, Date.now())
        ) {
          ws.close(4001, 'session ended');
        } else {
          // Wake the owner UI, never put message data or credentials on this socket.
          ws.send('changed');
        }
      } catch {
        /* A closing browser is not a failed commit. */
      }
    }
  }
  private stream(hash: string) {
    assert(this.ctx.getWebSockets().length < 16, 'connection_limit', 429);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(hash);
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws: WebSocket) {
    ws.close(1008, 'receive only');
  }
  webSocketClose(ws: WebSocket, code: number, reason: string) {
    if (code !== 1006) ws.close(code, reason);
  }
  webSocketError(ws: WebSocket) {
    ws.close(1011, 'connection error');
  }
  async alarm() {
    await this.outbox.drain();
  }

  async fetch(req: Request) {
    try {
      return await this.route(req);
    } catch (e) {
      if (e instanceof Problem) return json({ error: e.message }, e.status);
      return json({ error: 'internal_error' }, 500);
    }
  }
  private async route(req: Request) {
    const url = new URL(req.url),
      path = url.pathname;
    const env = this.env,
      db = this.db,
      notify = () => this.notify();
    if (path === '/mcp') return mcp(req, env, db, this.vault, notify);
    if (path === '/oauth/token' && req.method === 'POST') return exchange(req, env, db, notify);
    if (path === '/oauth/authorize' && req.method === 'GET') return consentPage(url, env);
    assert(path.startsWith('/api/'), 'not_found', 404);
    if (req.method !== 'GET' || path === '/api/stream') ownerOrigin(req, env);
    if (path === '/api/login' && req.method === 'POST') return login(req, env, db);
    const hash = await session(req, env, db);
    if (req.method === 'GET') {
      if (path === '/api/session') return noBody();
      if (path === '/api/state') return json(state(db, env, url));
      if (path === '/api/consent') {
        assert(dotConnectionEnabled(env), 'dot_connection_disabled', 503);
        const { bot, client } = authorization(url.searchParams, env);
        return json({ bot, client });
      }
      if (path === '/api/dot-onboarding') {
        const onboarding = dotOnboarding(env);
        const grant = onboarding ? db.grant('dot') : undefined;
        const observation =
          grant && current(grant, env)
            ? db.one<{ origin: string | null; observed_at: number }>(
                'SELECT origin,observed_at FROM dot_observations WHERE bot=? AND generation=? AND observed_at>?',
                'dot',
                grant.generation,
                Date.now() - 3600000,
              )
            : undefined;
        return json({
          onboarding,
          deliveryEnabled: dotDeliveryEnabled(env),
          observation: observation ?? null,
        });
      }
      if (path === '/api/stream' && req.headers.get('Upgrade')?.toLowerCase() === 'websocket')
        return this.stream(hash);
    }
    if (req.method === 'POST') {
      if (path === '/api/logout') {
        logout(hash, db);
        this.notify(hash);
        return loggedOut(env);
      }
      if (path === '/api/consent') {
        assert(dotConnectionEnabled(env), 'dot_connection_disabled', 503);
        return decide(req, env, db);
      }
      const input = await jsonBody(req);
      assert(
        db.one('SELECT 1 FROM sessions WHERE digest=? AND expires>?', hash, Date.now()),
        'unauthorized',
        401,
      );
      if (path === '/api/rooms') {
        const result = createRoom(db, env, input);
        notify();
        return json(result, 201);
      }
      if (path === '/api/messages') {
        const result = await post(db, env, input);
        if (!result.duplicate) notify();
        return json(result, result.duplicate ? 200 : 201);
      }
      if (path === '/api/revoke') {
        only(input, ['bot']);
        const bot = input.bot;
        assert(validId(bot) && env.BOTS.some((b) => b.id === bot), 'unknown_bot');
        db.storage.transactionSync(() => db.revoke(bot));
        notify();
        return noBody();
      }
    }
    return json({ error: 'not_found' }, 404);
  }
}
