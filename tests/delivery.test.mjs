import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { fixture, eventArgs, eventually } from './fixture.mjs';
import { form, rpc, validSignature } from '../scripts/simulator.mjs';
import { vaultKey } from '../scripts/runtime.mjs';

const status = async (h, s, room = 'dm-dot') =>
  eventually(async () => {
    const d = (await h.api('state?room=' + room)).messages[0].deliveries[0];
    return d?.status === s ? d : null;
  });
const rpcError = (code) => (e) => e.rpc?.code === code;

test('signed verification, canonical refresh, rotation overlap, stale or tampered body rejected by independent receiver', async (t) => {
  const h = await fixture(t);
  await h.login();
  const { sub } = await h.connect();
  const c = h.mock.client('dot');
  assert.equal(h.mock.verifications.length, 1);
  const v = h.mock.verifications[0];
  assert.equal(v.headers['x-mcp-subscription-id'], sub.id);
  assert.ok(validSignature(c.secret, v.headers, v.raw));
  assert.ok(!validSignature(c.secret, v.headers, Buffer.from('tampered')));
  assert.ok(!validSignature(c.secret, v.headers, v.raw, Date.now() + 301000));
  const refresh = await h.mock.call('dot', 'events/subscribe', eventArgs(c));
  assert.equal(refresh.id, sub.id);
  assert.equal(h.mock.verifications.length, 1);
  const oldSecret = c.secret;
  c.secret = 'whsec_' + vaultKey();
  const rotated = await h.mock.call('dot', 'events/subscribe', eventArgs(c));
  assert.equal(rotated.id, sub.id);
  await h.send();
  const m = await eventually(() => h.mock.requests[0]);
  assert.ok(validSignature(c.secret, m.headers, m.raw));
  assert.ok(validSignature(oldSecret, m.headers, m.raw));
  assert.equal(m.headers['webhook-id'], m.data.eventId);
  assert.notEqual(m.headers['webhook-id'], v.headers['webhook-id']);
  assert.equal(m.headers['webhook-signature'].split(' ').length, 2);
  const bad = await fetch(c.url, {
    method: 'POST',
    body: m.raw,
    headers: {
      'webhook-id': m.data.eventId,
      'webhook-timestamp': m.headers['webhook-timestamp'],
      'webhook-signature': 'v1,bad',
      'X-MCP-Subscription-Id': sub.id,
    },
  });
  assert.equal(bad.status, 401);
  assert.equal(h.mock.requests.length, 1);
});

test('bad challenge, unsupported filter, malformed key, unapproved destination and redirect never activate delivery', async (t) => {
  let bad = true;
  const h = await fixture(t, {
    onVerify: () => (bad ? { challenge: 'bad' } : { status: 302, redirect: '/events/dot' }),
  });
  await h.login();
  const { exchange } = await h.consent('dot');
  const tokens = await form(h.origin, exchange);
  await assert.rejects(h.mock.enroll('dot', tokens), rpcError(-32015));
  const c = h.mock.client('dot');
  const call = (p) => h.mock.call('dot', 'events/subscribe', p);
  const p = eventArgs(c);
  for (const args of [
    { arguments: { room: 'other' } },
    { ttlMs: 0 },
    { cursor: 'unsupported' },
    { name: 'other' },
    { delivery: { ...p.delivery, secret: 'whsec_AA==' } },
  ]) {
    await assert.rejects(call({ ...p, ...args }), rpcError(-32602));
  }
  for (const url of [
    h.mock.receiver + '/admin/x',
    h.mock.receiver + '/events/../admin/x',
    h.mock.receiver + '/events/x#f',
    'http://localhost:1/events/x',
    'https://invalid.example/events/x',
  ]) {
    await assert.rejects(call({ ...p, delivery: { ...p.delivery, url } }), rpcError(-32015));
  }
  assert.equal(h.mock.verifications.length, 1);
  bad = false;
  await assert.rejects(call(p), rpcError(-32015));
  assert.equal(h.mock.verifications.length, 2);
  await h.send();
  assert.equal((await h.api('state')).messages[0].deliveries[0].status, 'offline');
});

test('expired or unsubscribed events cannot be revived by a new subscription with the same external ID', async (t) => {
  const h = await fixture(t);
  await h.login();
  const { sub } = await h.connect();
  await h.send();
  const received = await eventually(() => h.mock.requests[0]);
  const c = h.mock.client('dot'),
    p = eventArgs(c);
  const drop = { name: p.name, arguments: {}, delivery: { url: c.url, mode: 'webhook' } };
  assert.deepEqual(await h.mock.call('dot', 'events/unsubscribe', drop), {});
  assert.deepEqual(await h.mock.call('dot', 'events/unsubscribe', drop), {});
  await assert.rejects(h.mock.reply('dot', received.data), rpcError(-32602));
  const renewal = await h.mock.call('dot', 'events/subscribe', { ...p, ttlMs: 250 });
  assert.equal(renewal.id, sub.id);
  await assert.rejects(h.mock.reply('dot', received.data), rpcError(-32602));
  await sleep(300);
  await h.send('dm-dot', 'expired');
  const state = await h.api('state');
  assert.equal(state.bots[0].connection, 'authorized');
  assert.equal(state.messages[1].deliveries[0].status, 'offline');
  assert.equal(h.mock.requests.length, 1);
});

test('retry survives disposing and recreating workerd, preserves body & event ID, re-signs, deduplicates visible replies', async (t) => {
  let attempts = 0;
  const h = await fixture(t, { onEvent: () => ({ status: ++attempts === 1 ? 503 : 202 }) });
  await h.login();
  const { sub } = await h.connect();
  await h.send('dm-dot', '耐障害テスト');
  const failed = await status(h, 'retry');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.detail, 'HTTP 503');
  await h.stop();
  await h.start();
  // No new HTTP request to the Worker should be necessary to drive the retry.
  const second = await eventually(() => h.mock.requests[1], 9000);
  const first = h.mock.requests[0];
  assert.equal(second.headers['x-mcp-subscription-id'], sub.id);
  assert.deepEqual(first.raw, second.raw);
  assert.notEqual(first.headers['webhook-timestamp'], second.headers['webhook-timestamp']);
  assert.notEqual(first.headers['webhook-signature'], second.headers['webhook-signature']);
  const d = await status(h, 'accepted');
  assert.equal(d.attempts, 2);
  const replies = await Promise.all([
    h.mock.reply('dot', first.data, '同じ返信'),
    h.mock.reply('dot', second.data, '同じ返信'),
  ]);
  assert.deepEqual(replies.map((x) => x.structuredContent.duplicate).sort(), [false, true]);
  assert.equal(replies[0].structuredContent.message_id, replies[1].structuredContent.message_id);
  assert.equal((await h.api('state')).messages.length, 2);
  await assert.rejects(h.mock.reply('dot', second.data, '別の返信'), rpcError(-32602));
  assert.equal(h.mock.requests.length, 2);
});

test('410 retires only the affected subscription; 413 does not retry and does not revoke the other bot', async (t) => {
  const h = await fixture(t, { onEvent: (item) => ({ status: item.bot === 'dot' ? 410 : 413 }) });
  await h.login();
  await h.connect();
  await h.connect('dot-2');
  const room = crypto.randomUUID();
  await h.api('rooms', { id: room, title: '障害', members: ['dot', 'dot-2'] });
  await h.send(room, '@dot @dot-2', ['dot', 'dot-2']);
  const group = await eventually(async () => {
    const s = await h.api('state?room=' + room);
    return s.messages[0].deliveries.every((d) => d.status === 'failed') ? s : null;
  });
  assert.deepEqual(
    group.messages[0].deliveries.map((d) => d.detail),
    ['HTTP 410', 'HTTP 413'],
  );
  assert.ok(group.messages[0].deliveries.every((d) => d.next_at === null && d.attempts === 1));
  assert.deepEqual(
    group.bots.map((b) => b.connection),
    ['authorized', 'subscribed'],
  );
});

test('redirect on delivery is terminal and never followed', async (t) => {
  const h = await fixture(t, { onEvent: () => ({ status: 307, redirect: '/events/dot' }) });
  await h.login();
  await h.connect();
  await h.send();
  const d = await status(h, 'failed');
  assert.equal(d.detail, 'HTTP 307');
  assert.equal(d.next_at, null);
  assert.equal(h.mock.requests.length, 1);
});

test('same-type agent cannot use a peer event, redirect a reply, read other rooms or make a bot reply loop', async (t) => {
  const h = await fixture(t);
  await h.login();
  await h.connect();
  await h.connect('dot-2');
  const room = crypto.randomUUID();
  await h.api('rooms', { id: room, title: 'Only one mention', members: ['dot', 'dot-2'] });
  await h.send(room, '@dot 調査依頼');
  const first = await eventually(() => h.mock.requests[0]);
  await assert.rejects(h.mock.reply('dot-2', first.data, '他の Bot'), rpcError(-32602));
  await assert.rejects(
    h.mock.call('dot', 'tools/call', {
      name: 'reply_to_message',
      arguments: {
        event_id: first.data.eventId,
        room_id: 'dm-dot-2',
        text: '別室',
      },
    }),
    rpcError(-32602),
  );
  await assert.rejects(
    h.mock.call('dot', 'tools/call', { name: 'read_all', arguments: {} }),
    rpcError(-32602),
  );
  await assert.rejects(h.mock.call('dot', 'rooms/list', {}), rpcError(-32601));
  await h.mock.reply('dot', first.data, '@dot-2 自動通知は禁止');
  const s = await h.api('state?room=' + room);
  assert.equal(s.messages.length, 2);
  assert.equal(s.messages[1].author, 'dot');
  assert.deepEqual(s.messages[1].deliveries, []);
  assert.equal((await h.api('state?room=dm-dot-2')).messages.length, 0);
  assert.equal(h.mock.requests.length, 1);
});

test('lost acknowledgement after the client has already replied does not enqueue an extra attempt', async (t) => {
  let h;
  h = await fixture(t, {
    onEvent: async (x) => {
      await h.mock.reply('dot', x.data, '先に返信');
      return { status: 503 };
    },
  });
  await h.login();
  await h.connect();
  await h.send();
  const entry = await status(h, 'replied');
  assert.equal(entry.accepted_at, null);
  assert.equal(entry.next_at, null);
  assert.equal((await h.api('state')).messages.length, 2);
});

test('revoking a grant during verification discards the in-flight subscription', async (t) => {
  let h;
  h = await fixture(t, {
    onVerify: async () => {
      await h.api('revoke', { bot: 'dot' });
    },
  });
  await h.login();
  const { exchange } = await h.consent('dot');
  const tokens = await form(h.origin, exchange);
  await assert.rejects(h.mock.enroll('dot', tokens));
  await assert.rejects(rpc(h.origin, tokens.access_token, 'ping'), /unauthorized/);
  assert.equal((await h.api('state')).bots[0].connection, 'offline');
});

test('revoke while a retry is queued cancels the next attempt', async (t) => {
  const h = await fixture(t, { onEvent: () => ({ status: 429 }) });
  await h.login();
  await h.connect();
  await h.send();
  await status(h, 'retry');
  await h.api('revoke', { bot: 'dot' });
  const d = await status(h, 'stopped');
  assert.equal(d.next_at, null);
  await sleep(2100);
  assert.equal(h.mock.requests.length, 1);
});
