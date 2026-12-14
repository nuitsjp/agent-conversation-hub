// Loopback-only stand-in for the client. Deliberately uses Node's crypto and
// HTTP server, not the Worker's implementation, to verify the wire protocol.
import { createServer } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { key, vaultKey } from './runtime.mjs';

export function proof(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}
export function validSignature(secret, headers, bytes, now = Date.now()) {
  const id = headers['webhook-id'],
    ts = headers['webhook-timestamp'],
    sig = headers['webhook-signature'];
  if (!id || !ts || !sig || !/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return false;
  const mac = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(id + '.' + ts + '.')
    .update(bytes)
    .digest('base64');
  const expected = Buffer.from('v1,' + mac);
  return sig
    .split(' ')
    .some((s) => Buffer.byteLength(s) === expected.length && timingSafeEqual(Buffer.from(s), expected));
}

export async function form(origin, params) {
  const res = await fetch(origin + '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams(params),
    redirect: 'error',
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
export async function rpc(origin, access, method, params = {}) {
  const res = await fetch(origin + '/mcp', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + access,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    redirect: 'error',
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  if (data.error) throw Object.assign(new Error(data.error.message), { rpc: data.error });
  return data.result;
}
export function authorization(origin, receiver, bot) {
  const verifier = key(),
    state = key();
  const params = {
    client_id: 'relay-' + bot,
    resource: origin + '/mcp',
    redirect_uri: receiver + '/callback',
    scope: 'relay:messages',
    response_type: 'code',
    state,
    code_challenge: proof(verifier),
    code_challenge_method: 'S256',
  };
  return {
    params,
    verifier,
    state,
    bot,
    start: origin + '/oauth/authorize?' + new URLSearchParams(params),
  };
}

export async function simulator({
  origin,
  port,
  bots,
  clients,
  persist,
  onEvent,
  onVerify,
  autoReply = true,
}) {
  const receiver = 'http://127.0.0.1:' + port;
  const pending = new Map(),
    executions = new Map(),
    requests = [],
    verifications = [],
    errors = [];
  let credentials = {};
  if (persist) {
    try {
      credentials = JSON.parse(await readFile(persist, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  const save = async () => {
    if (persist) await writeFile(persist, JSON.stringify(credentials), { mode: 0o600 });
  };
  const client = (bot) => credentials[bot];
  async function call(bot, method, params) {
    const cred = client(bot);
    if (!cred) throw new Error('not_authorized');
    if (cred.validUntil <= Date.now()) {
      cred.refreshing ??= form(origin, {
        client_id: 'relay-' + bot,
        client_secret: clients[bot],
        resource: origin + '/mcp',
        grant_type: 'refresh_token',
        refresh_token: cred.tokens.refresh_token,
      })
        .then(async (tokens) => {
          cred.tokens = tokens;
          cred.validUntil = Date.now() + (tokens.expires_in - 60) * 1000;
        })
        .finally(() => {
          delete cred.refreshing;
        });
      await cred.refreshing;
      await save();
    }
    return rpc(origin, cred.tokens.access_token, method, params);
  }
  async function enroll(bot, tokens, secret = 'whsec_' + vaultKey()) {
    const url = receiver + '/events/' + bot;
    const c = { tokens, validUntil: Date.now() + (tokens.expires_in - 60) * 1000, secret, url };
    credentials[bot] = c;
    const initialized = await call(bot, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'relay-local', version: '0.1.0' },
    });
    if (!initialized.capabilities.events) throw new Error('missing_events');
    const { events } = await call(bot, 'events/list');
    if (!events.some((e) => e.name === 'message.addressed')) throw new Error('missing_event');
    const sub = await call(bot, 'events/subscribe', {
      name: 'message.addressed',
      arguments: {},
      delivery: { mode: 'webhook', url, secret },
      cursor: null,
    });
    c.id = sub.id;
    await save();
    return sub;
  }
  async function reply(
    bot,
    event,
    text = 'ローカルで通知を受信しました。実際の Dot には送っていません。',
  ) {
    return call(bot, 'tools/call', {
      name: 'reply_to_message',
      arguments: { event_id: event.eventId, text },
    });
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    const finish = (status, body = '') => {
      res.writeHead(status);
      res.end(body);
    };
    const redirect = (to) => {
      res.setHeader('Location', to);
      finish(302);
    };
    try {
      if (req.headers.host !== '127.0.0.1:' + port) return finish(403);
      const url = new URL(req.url, receiver);
      if (url.origin !== receiver) return finish(403);
      const [, action, bot] = url.pathname.split('/');
      if (
        action === 'start' &&
        req.method === 'GET' &&
        bots.some((b) => b.id === bot && b.kind === 'dot')
      ) {
        for (const [state, v] of pending) if (v.expiry < Date.now()) pending.delete(state);
        if (pending.size >= 30) return finish(429);
        const auth = authorization(origin, receiver, bot);
        pending.set(auth.state, { ...auth, expiry: Date.now() + 300000 });
        return redirect(auth.start);
      }
      if (url.pathname === '/callback' && req.method === 'GET') {
        const p = url.searchParams,
          state = p.get('state'),
          request = pending.get(state);
        if (!request || request.expiry < Date.now() || p.get('iss') !== origin) return finish(403);
        pending.delete(state);
        if (p.has('error')) return redirect(origin + '/#connections');
        if (!p.has('code')) return finish(400);
        const { client_id, redirect_uri, resource } = request.params;
        const tokens = await form(origin, {
          client_id,
          client_secret: clients[request.bot],
          redirect_uri,
          resource,
          grant_type: 'authorization_code',
          code: p.get('code'),
          code_verifier: request.verifier,
        });
        await enroll(request.bot, tokens);
        return redirect(origin + '/#connections');
      }
      if (action !== 'events' || req.method !== 'POST' || !Object.hasOwn(credentials, bot))
        return finish(404);
      const c = credentials[bot];
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 262144) return finish(413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks),
        headers = req.headers;
      if (!validSignature(c.secret, headers, raw)) return finish(401);
      const data = JSON.parse(raw.toString('utf8'));
      const item = { bot, data, headers, at: Date.now(), raw };
      if (data.type === 'verification') {
        if (!headers['x-mcp-subscription-id'] || !data.challenge) return finish(400);
        verifications.push(item);
        const answer = await onVerify?.(item);
        if (answer?.redirect) res.setHeader('Location', answer.redirect);
        res.setHeader('Content-Type', 'application/json');
        return finish(
          answer?.status ?? 200,
          JSON.stringify({ challenge: answer?.challenge ?? data.challenge }),
        );
      }
      if (
        data.eventId !== headers['webhook-id'] ||
        headers['x-mcp-subscription-id'] !== c.id ||
        data.data?.target_id !== bot ||
        data.name !== 'message.addressed'
      )
        return finish(403);
      requests.push(item);
      const answer = await onEvent?.(item);
      if (answer?.redirect) res.setHeader('Location', answer.redirect);
      const status = answer?.status ?? 202;
      finish(status);
      if (autoReply && status >= 200 && status < 300 && !executions.has(data.eventId)) {
        executions.set(data.eventId, 1);
        setTimeout(() => reply(bot, data).catch(() => errors.push('reply_failed')), 350);
      }
    } catch {
      errors.push('request_failed');
      if (!res.headersSent)
        finish(500, 'ローカル受信処理に失敗しました。接続画面からもう一度許可してください。');
    }
  });
  await new Promise((res, rej) => server.once('error', rej).listen(port, '127.0.0.1', res));
  return {
    receiver,
    enroll,
    reply,
    call,
    client,
    requests,
    verifications,
    executions,
    errors,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
