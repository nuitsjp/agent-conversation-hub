import { connect } from 'cloudflare:sockets';
import { assert, base64, bytes, decode64, local, random, readText, record, same } from './core';
import type { Env } from './core';
import { destination, resolvePublic } from './destination';
import { parseReply, requestBytes } from './wire';

export type Secrets = { url: string; secret: string; previous?: string; until?: number };
export function signingKey(s: unknown) {
  assert(typeof s === 'string' && /^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(s), 'invalid_secret');
  let key: Uint8Array;
  try {
    key = decode64(s.slice(6));
  } catch {
    throw new Error('invalid_secret');
  }
  const canonical = 'whsec_' + base64(key);
  assert(
    key.length >= 24 && key.length <= 64 && (canonical === s || canonical.replace(/=+$/, '') === s),
    'invalid_secret',
  );
  return key;
}
export async function signature(secret: string, id: string, time: string, body: string) {
  const key = await crypto.subtle.importKey(
    'raw',
    signingKey(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, bytes(id + '.' + time + '.' + body));
  return 'v1,' + base64(signature);
}

async function pinned(
  url: URL,
  ip: string,
  headers: Record<string, string>,
  body: string,
  verify: boolean,
  signal: AbortSignal,
  stillAuthorized: () => boolean,
) {
  // Keep the original hostname both in TLS and the HTTP Host header. Never re-resolve
  // the chosen literal IP. There is no fallback from this path to unpinned fetch().
  const raw = connect(
    { hostname: ip, port: 443 },
    { secureTransport: 'starttls', allowHalfOpen: false },
  );
  let connection = raw;
  const close = () => {
    void connection.close().catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    await raw.opened;
    const tls = raw.startTls({ expectedServerHostname: url.hostname });
    connection = tls;
    await tls.opened;
    const writer = tls.writable.getWriter();
    assert(stillAuthorized(), 'access_changed');
    await writer.write(requestBytes(url, headers, body));
    writer.releaseLock();
    const reader = tls.readable.getReader();
    let input = '';
    for (;;) {
      const chunk = await reader.read();
      if (!chunk.done) {
        assert(input.length + chunk.value.byteLength <= 16384, 'oversized_reply');
        input += String.fromCharCode(...chunk.value);
      }
      const reply = parseReply(input, chunk.done, verify);
      if (reply) return reply;
      assert(!chunk.done, 'incomplete_reply');
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

export async function deliver(
  env: Env,
  subId: string,
  secrets: Secrets,
  id: string,
  event: unknown,
  verify: boolean,
  stillAuthorized: () => boolean,
) {
  const url = destination(env, secrets.url);
  const body = JSON.stringify(event);
  assert(bytes(body).length <= 256 * 1024, 'too_large');
  const signal = AbortSignal.timeout(10000);
  const ips = local(env) ? [] : await resolvePublic(url.hostname, signal);
  const time = String(Math.floor(Date.now() / 1000));
  const sigs = [await signature(secrets.secret, id, time, body)];
  if (secrets.previous && (secrets.until ?? 0) > Date.now())
    sigs.push(await signature(secrets.previous, id, time, body));
  const headers = {
    'Content-Type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': time,
    'webhook-signature': sigs.join(' '),
    'X-MCP-Subscription-Id': subId,
  };
  assert(stillAuthorized(), 'access_changed');
  if (env.CALLBACK_MODE === 'pinned') {
    const ip = ips.find((addr) => !addr.includes(':'));
    assert(ip, 'ipv4_required');
    return pinned(url, ip, headers, body, verify, signal, stillAuthorized);
  }
  // This explicit exception must never be selected automatically. A front-door
  // provider answers behind its own DNS; fetch resolves again, not address pinning.
  assert(local(env) || env.CALLBACK_MODE === 'operator-front-door', 'callback_disabled');
  const response = await fetch(url, { body, headers, signal, method: 'POST', redirect: 'manual' });
  if (verify && response.ok) return { status: response.status, body: await readText(response, 4096) };
  void response.body?.cancel().catch(() => {});
  return { status: response.status, body: '' };
}

export async function challenge(env: Env, id: string, secrets: Secrets, guard: () => boolean) {
  const token = random();
  const reply = await deliver(
    env,
    id,
    secrets,
    'verify_' + random(),
    { type: 'verification', challenge: token },
    true,
    guard,
  );
  assert(reply.status >= 200 && reply.status < 300, 'challenge_failed');
  const data: unknown = JSON.parse(reply.body);
  assert(
    record(data) && typeof data.challenge === 'string' && same(token, data.challenge),
    'challenge_failed',
  );
}
