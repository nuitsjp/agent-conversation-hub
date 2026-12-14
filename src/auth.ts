import {
  agent,
  assert,
  DAY,
  digest,
  json,
  jsonBody,
  local,
  only,
  Problem,
  random,
  readText,
  record,
  same,
  SCOPE,
} from './core';
import type { Env } from './core';
import type { Store, Grant } from './store';

const stableRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const botClient = (id: string) => 'relay-' + id;
const returnUrl = (env: Env) => env.REDIRECT_URI || stableRedirect;
const sessionName = (env: Env) => (local(env) ? 'relay_local' : '__Host-relay');

export function metadata(path: string, env: Env) {
  const issuer = env.PUBLIC_ORIGIN;
  if (path === '/.well-known/oauth-authorization-server') {
    return json({
      issuer,
      authorization_endpoint: issuer + '/oauth/authorize',
      token_endpoint: issuer + '/oauth/token',
      authorization_response_iss_parameter_supported: true,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: [SCOPE],
    });
  }
  if (
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-protected-resource/mcp'
  ) {
    return json({
      resource: issuer + '/mcp',
      authorization_servers: [issuer],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
    });
  }
  return json({ error: 'not_found' }, 404);
}

export function unauthorized(env: Env) {
  return json({ error: 'unauthorized' }, 401, {
    'WWW-Authenticate':
      'Bearer resource_metadata="' +
      env.PUBLIC_ORIGIN +
      '/.well-known/oauth-protected-resource/mcp", scope="' +
      SCOPE +
      '"',
  });
}
export function ownerOrigin(req: Request, env: Env) {
  assert(req.headers.get('origin') === env.PUBLIC_ORIGIN, 'forbidden', 403);
}
function sessionCookie(env: Env, value: string, age: number) {
  return (
    sessionName(env) +
    '=' +
    value +
    (local(env) ? '; Path=/api' : '; Path=/') +
    '; HttpOnly; SameSite=Strict; Max-Age=' +
    age +
    (local(env) ? '' : '; Secure')
  );
}

export async function login(req: Request, env: Env, db: Store) {
  db.limit('logins', 30);
  const input = await jsonBody(req);
  only(input, ['key']);
  const key = input.key;
  assert(
    typeof key === 'string' && key.length <= 128 && same(await digest(key), await digest(env.OWNER_KEY)),
    'unauthorized',
    401,
  );
  const token = random(),
    hash = await digest(env.OWNER_KEY + ':' + token);
  db.storage.transactionSync(() => {
    db.cleanup();
    db.exec('INSERT INTO sessions VALUES (?,?)', hash, Date.now() + DAY / 2);
    db.exec(
      'DELETE FROM sessions WHERE digest NOT IN (SELECT digest FROM sessions ORDER BY expires DESC LIMIT 12)',
    );
  });
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(env, token, 43200) });
}
export async function session(req: Request, env: Env, db: Store) {
  const name = sessionName(env) + '=';
  const token = (req.headers.get('Cookie') || '')
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(name))
    ?.slice(name.length);
  assert(token && /^[\w-]{43}$/.test(token), 'unauthorized', 401);
  const hash = await digest(env.OWNER_KEY + ':' + token);
  assert(
    db.one('SELECT 1 FROM sessions WHERE digest=? AND expires>?', hash, Date.now()),
    'unauthorized',
    401,
  );
  return hash;
}
export function logout(hash: string, db: Store) {
  db.exec('DELETE FROM sessions WHERE digest=?', hash);
}
export function loggedOut(env: Env) {
  return new Response(null, {
    status: 204,
    headers: { 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie(env, '', 0) },
  });
}

function param(p: URLSearchParams, name: string) {
  const items = p.getAll(name);
  assert(items.length === 1 && items[0].length > 0, 'invalid_request');
  return items[0];
}
function readClient(p: URLSearchParams, env: Env) {
  const client = param(p, 'client_id');
  const bot = env.BOTS.find((b) => b.kind === 'dot' && botClient(b.id) === client);
  assert(bot, 'invalid_client');
  const resource = param(p, 'resource');
  assert(resource === env.PUBLIC_ORIGIN + '/mcp', 'invalid_target');
  if (p.has('scope')) assert(param(p, 'scope') === SCOPE, 'invalid_scope');
  return { bot, client, resource };
}
export function authorization(p: URLSearchParams, env: Env) {
  const { bot, client, resource } = readClient(p, env);
  const redirect = param(p, 'redirect_uri');
  assert(redirect === returnUrl(env), 'invalid_redirect_uri');
  assert(
    local(env)
      ? /^http:\/\/127\.0\.0\.1:[1-9]\d{1,4}\/callback$/.test(redirect)
      : /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[\w-]+)$/.test(
          redirect,
        ),
    'invalid_redirect_uri',
  );
  const state = param(p, 'state');
  const challenge = param(p, 'code_challenge');
  assert(
    state.length <= 2048 &&
      /^[\w-]{43}$/.test(challenge) &&
      param(p, 'response_type') === 'code' &&
      param(p, 'code_challenge_method') === 'S256',
    'invalid_request',
  );
  return { bot, client, resource, redirect, state, challenge };
}
export function consentPage(url: URL, env: Env) {
  authorization(url.searchParams, env);
  return new Response(null, {
    status: 302,
    headers: {
      Location: env.PUBLIC_ORIGIN + '/consent' + url.search,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
export async function decide(req: Request, env: Env, db: Store) {
  const input = await jsonBody(req);
  only(input, ['query', 'approve']);
  assert(typeof input.approve === 'boolean' && typeof input.query === 'string');
  const { bot, client, resource, redirect, state, challenge } = authorization(
    new URLSearchParams(input.query),
    env,
  );
  const out = new URL(redirect);
  out.searchParams.set('state', state);
  out.searchParams.set('iss', env.PUBLIC_ORIGIN);
  if (input.approve) {
    const code = random(),
      hash = await digest(code);
    await session(req, env, db);
    db.storage.transactionSync(() => {
      db.cleanup();
      db.exec('DELETE FROM codes WHERE bot=?', bot.id);
      db.exec(
        'INSERT INTO codes VALUES (?,?,?,?,?,?,?)',
        hash,
        bot.id,
        client,
        challenge,
        redirect,
        resource,
        Date.now() + 60000,
      );
    });
    out.searchParams.set('code', code);
  } else {
    out.searchParams.set('error', 'access_denied');
  }
  return json({ redirect: out.href });
}

async function authenticateClient(req: Request, env: Env, p: URLSearchParams) {
  // Pre-registered, confidential clients. PKCE remains mandatory; the client
  // secret authenticates the application, not the owner or the resource.
  const auth = req.headers.get('Authorization');
  let secret: string;
  if (auth !== null) {
    assert(!p.has('client_secret') && /^Basic [a-zA-Z0-9+/]+=*$/i.test(auth), 'invalid_client', 401);
    let pair: string[];
    try {
      pair = atob(auth.slice(6))
        .split(':')
        .map((s) => decodeURIComponent(s));
    } catch {
      throw new Problem(401, 'invalid_client');
    }
    assert(
      pair.length === 2 && (!p.has('client_id') || param(p, 'client_id') === pair[0]),
      'invalid_client',
      401,
    );
    if (!p.has('client_id')) p.set('client_id', pair[0]);
    secret = pair[1];
  } else {
    assert(p.has('client_secret'), 'invalid_client', 401);
    secret = param(p, 'client_secret');
  }
  const parsed = readClient(p, env);
  let map: unknown;
  try {
    map = JSON.parse(env.OAUTH_CLIENT_SECRETS || '{}');
  } catch {
    throw new Problem(503, 'temporarily_unavailable');
  }
  assert(record(map), 'temporarily_unavailable', 503);
  const ids = env.BOTS.filter((b) => b.kind === 'dot').map((b) => b.id);
  const values = ids.map((id) => (Object.hasOwn(map, id) ? map[id] : null));
  assert(
    values.every((s) => typeof s === 'string' && /^[\w-]{40,128}$/.test(s) && s !== env.OWNER_KEY) &&
      new Set(values).size === ids.length,
    'temporarily_unavailable',
    503,
  );
  const expected = map[parsed.bot.id];
  assert(
    typeof expected === 'string' && same(await digest(secret), await digest(expected)),
    'invalid_client',
    401,
  );
  return parsed;
}

export async function exchange(req: Request, env: Env, db: Store, notify: () => void) {
  try {
    db.limit('exchange', 90);
    assert(
      /^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers.get('Content-Type') || ''),
      'invalid_request',
    );
    const p = new URLSearchParams(await readText(req, 8192));
    const { bot, client, resource } = await authenticateClient(req, env, p);
    const grantType = param(p, 'grant_type');
    const access = random(),
      refresh = random();
    const [ah, rh] = await Promise.all([digest(access), digest(refresh)]);
    const now = Date.now();
    if (grantType === 'authorization_code') {
      const code = param(p, 'code'),
        verifier = param(p, 'code_verifier'),
        redirect = param(p, 'redirect_uri');
      assert(/^[a-zA-Z0-9._~-]{43,128}$/.test(verifier), 'invalid_grant');
      const [ch, proof] = await Promise.all([digest(code), digest(verifier)]);
      db.storage.transactionSync(() => {
        const row = db.one('SELECT * FROM codes WHERE digest=? AND expires>?', ch, Date.now());
        assert(
          row &&
            row.bot === bot.id &&
            row.client === client &&
            row.redirect === redirect &&
            redirect === returnUrl(env) &&
            row.resource === resource &&
            row.challenge === proof,
          'invalid_grant',
        );
        db.revoke(bot.id);
        db.exec(
          'INSERT INTO grants VALUES (?,?,?,?,?,?,?,?)',
          bot.id,
          random(),
          resource,
          SCOPE,
          ah,
          now + 3600000,
          rh,
          now + 30 * DAY,
        );
      });
      notify();
    } else if (grantType === 'refresh_token') {
      const old = await digest(param(p, 'refresh_token'));
      const ok = db.storage.transactionSync(() => {
        const g = db.grant(bot.id);
        if (!g || g.expires <= Date.now() || g.resource !== resource || g.scope !== SCOPE) return false;
        if (g.refresh_hash !== old) {
          // Reject replay and revoke only the family that issued the spent token.
          if (
            db.one(
              'SELECT 1 FROM spent WHERE digest=? AND bot=? AND generation=?',
              old,
              bot.id,
              g.generation,
            )
          )
            db.revoke(bot.id);
          return false;
        }
        db.exec('INSERT INTO spent VALUES (?,?,?,?)', old, bot.id, g.generation, g.expires);
        db.exec(
          'UPDATE grants SET access_hash=?,access_until=?,refresh_hash=? WHERE bot=?',
          ah,
          now + 3600000,
          rh,
          bot.id,
        );
        return true;
      });
      if (!ok) {
        notify();
        throw new Problem(400, 'invalid_grant');
      }
    } else {
      throw new Problem(400, 'unsupported_grant_type');
    }
    return json({
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.min(3600, Math.floor((db.grant(bot.id)!.expires - Date.now()) / 1000)),
      refresh_token: refresh,
      scope: SCOPE,
      resource,
    });
  } catch (e) {
    if (e instanceof Problem) return json({ error: e.message }, e.status);
    throw e;
  }
}
export function current(g: Grant | undefined, env: Env) {
  return (
    !!g &&
    !!agent(env, g.bot) &&
    g.expires > Date.now() &&
    g.resource === env.PUBLIC_ORIGIN + '/mcp' &&
    g.scope === SCOPE
  );
}
export async function bearer(req: Request, env: Env, db: Store) {
  const match = /^Bearer ([\w-]{43})$/i.exec(req.headers.get('Authorization') || '');
  if (!match) return;
  const hash = await digest(match[1]);
  const g = db.one<Grant>(
    'SELECT * FROM grants WHERE access_hash=? AND access_until>?',
    hash,
    Date.now(),
  );
  if (g && current(g, env)) return g;
}
export function sameGrant(g: Grant, env: Env, db: Store) {
  const live = db.grant(g.bot);
  assert(
    live &&
      current(live, env) &&
      live.generation === g.generation &&
      live.access_hash === g.access_hash &&
      live.access_until > Date.now(),
    'unauthorized',
    401,
  );
}
