import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { freePort, key, vaultKey, launch } from '../scripts/runtime.mjs';
import { simulator, form, authorization } from '../scripts/simulator.mjs';

export const bots = [
  { id: 'dot', kind: 'dot', label: 'Dot' },
  { id: 'dot-2', kind: 'dot', label: 'Dot 2' },
];
export const eventArgs = (c) => ({
  name: 'message.addressed',
  arguments: {},
  delivery: { mode: 'webhook', url: c.url, secret: c.secret },
  cursor: null,
});
export async function eventually(fn, until = 6500) {
  const end = Date.now() + until;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(35);
  } while (Date.now() < end);
  assert.fail('Expected condition did not become true before timeout');
}
export async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-test-'));
  const port = await freePort(),
    receiver = await freePort(),
    owner = key();
  const clients = Object.fromEntries(bots.map((b) => [b.id, key()]));
  const args = {
    port,
    receiver,
    owner,
    secret: vaultKey(),
    clients,
    bots,
    storage: dir,
    overrides: options.overrides,
    outbound: options.outbound,
  };
  let app = await launch(args);
  const origin = app.origin;
  const mock = await simulator({ origin, port: receiver, bots, clients, autoReply: false, ...options });
  t.after(async () => {
    await Promise.allSettled([app.close(), mock.close()]);
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  let cookie = '';
  async function rest(path, body, extra = {}) {
    const headers = {
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
      'Content-Type': 'application/json',
      ...extra,
    };
    return fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
  }
  async function api(path, body) {
    const res = await rest('/api/' + path, body);
    const value = res.status === 204 ? undefined : await res.json();
    assert.ok(res.ok, path + ': ' + res.status + ' ' + (value?.error ?? ''));
    return value;
  }
  async function login() {
    const res = await rest('/api/login', { key: owner });
    assert.equal(res.status, 200);
    cookie = res.headers.get('set-cookie').split(';')[0];
  }
  async function consent(bot, approve = true) {
    const a = authorization(origin, mock.receiver, bot);
    const query = new URL(a.start).search;
    const route = await rest('/oauth/authorize' + query);
    assert.equal(route.status, 302);
    assert.equal(route.headers.get('Location'), origin + '/consent' + query);
    const { redirect } = await api('consent', { query, approve });
    const p = new URL(redirect).searchParams;
    assert.equal(p.get('iss'), origin);
    assert.equal(p.get('state'), a.state);
    return {
      a,
      p,
      exchange: {
        grant_type: 'authorization_code',
        client_id: a.params.client_id,
        client_secret: clients[bot],
        redirect_uri: a.params.redirect_uri,
        code: p.get('code'),
        code_verifier: a.verifier,
        resource: a.params.resource,
      },
    };
  }
  async function connect(bot = 'dot') {
    const { exchange } = await consent(bot);
    const tokens = await form(origin, exchange);
    const sub = await mock.enroll(bot, tokens);
    return { tokens, sub, exchange };
  }
  async function send(room = 'dm-dot', text = 'hello', targets = ['dot'], id = crypto.randomUUID()) {
    return api('messages', { id, room, text, targets });
  }
  return {
    origin,
    app,
    owner,
    clients,
    mock,
    rest,
    api,
    login,
    consent,
    connect,
    send,
    cookie: () => cookie,
    stop: async () => app.close(),
    start: async () => {
      app = await launch(args);
    },
  };
}
