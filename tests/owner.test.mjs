import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, eventually } from './fixture.mjs';
import { key } from '../scripts/runtime.mjs';

test('owner entry points are closed by default; cookie, origin and logout are enforced', async (t) => {
  const h = await fixture(t);
  assert.equal((await h.rest('/api/state')).status, 401);
  assert.equal((await h.rest('/api/login', { key: key() })).status, 401);
  assert.equal(
    (await h.rest('/api/login', { key: h.owner }, { Origin: 'https://invalid.example' })).status,
    403,
  );
  await h.login();
  assert.equal((await h.rest('/api/messages', {}, { Origin: 'null' })).status, 403);
  assert.equal((await h.rest('/api/messages', { text: 'a'.repeat(33000) })).status, 413);
  assert.equal(
    (await h.rest('/api/rooms', { id: crypto.randomUUID(), members: ['ghost'], title: 'Denied' }))
      .status,
    400,
  );
  const headers = (await h.rest('/api/state')).headers;
  assert.equal(headers.get('cache-control'), 'no-store');
  const landing = await h.rest('/');
  assert.match(landing.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  await h.api('logout', {});
  assert.equal((await h.rest('/api/state')).status, 401);
});

test('owner can view all rooms; same-type agents see only addressed content; deliberate multi-mention fan-out', async (t) => {
  const h = await fixture(t);
  await h.login();
  await h.connect('dot');
  await h.connect('dot-2');
  const id = crypto.randomUUID(),
    title = '設計相談';
  await h.api('rooms', { id, title, members: ['dot-2', 'dot'] });
  await h.send(id, '記録のみ、メールは support@dot.example', []);
  await h.send(id, '@dot @dot 検索について');
  const first = await eventually(() => h.mock.requests[0]);
  assert.equal(first.bot, 'dot');
  assert.deepEqual(Object.keys(first.data).sort(), ['cursor', 'data', 'eventId', 'name', 'timestamp']);
  assert.equal(first.data.data.room_id, id);
  assert.equal(first.data.data.event_id, first.data.eventId);
  assert.equal(first.data.name, 'message.addressed');
  assert.equal(first.data.cursor, null);
  assert.equal(first.data.data.text, '@dot @dot 検索について');
  assert.ok(!first.raw.toString().includes('記録のみ'));
  assert.equal(h.mock.requests.length, 1);
  await h.send(id, '@DOT-2 宛て', ['dot-2']);
  await eventually(() => h.mock.requests.length === 2);
  assert.equal(h.mock.requests[1].bot, 'dot-2');
  await h.send(id, '@dot-2 と @dot に確認', ['dot', 'dot-2']);
  await eventually(() => h.mock.requests.length === 4);
  assert.deepEqual(
    h.mock.requests
      .slice(2)
      .map((x) => x.bot)
      .sort(),
    ['dot', 'dot-2'],
  );
  const group = await h.api('state?room=' + id);
  assert.equal(group.rooms.length, 3);
  assert.equal(group.messages[0].deliveries.length, 0);
  assert.equal(group.messages[3].deliveries.length, 2);
  assert.equal(new Set(h.mock.requests.map((x) => x.data.eventId)).size, 4);
  for (const forbidden of [
    h.owner,
    h.mock.client('dot').secret,
    h.mock.client('dot').url,
    h.mock.client('dot').tokens.access_token,
  ]) {
    assert(!JSON.stringify(group).includes(forbidden));
  }
});

test('non-members, forged targets, caller-supplied authors and unknown IDs are rejected without persisting messages', async (t) => {
  const h = await fixture(t);
  await h.login();
  const id = crypto.randomUUID();
  await h.api('rooms', { id, title: 'one', members: ['dot'] });
  const input = { id: crypto.randomUUID(), room: id, text: '@dot hello', targets: ['dot'] };
  for (const changes of [
    { targets: ['dot-2'] },
    { targets: [] },
    { text: '@dot-2', targets: ['dot-2'] },
    { author: 'dot' },
    { text: '   ' },
    { text: 'x'.repeat(4001) },
    { id: 'not-a-uuid' },
    { text: '@ghost' },
  ]) {
    const res = await h.rest('/api/messages', { ...input, ...changes });
    assert.equal(res.status, 400);
  }
  assert.equal((await h.rest('/api/messages', { ...input, room: 'ghost' })).status, 404);
  assert.equal((await h.api('state?room=' + id)).messages.length, 0);
});

test('concurrent owner replay is idempotent; changed payload is a conflict; offline history is not backfilled', async (t) => {
  const h = await fixture(t);
  await h.login();
  const id = crypto.randomUUID();
  const send = () => h.send('dm-dot', 'before connection', ['dot'], id);
  const results = await Promise.all([send(), send(), send()]);
  assert.equal(results.filter((r) => !r.duplicate).length, 1);
  const item = (await h.api('state')).messages[0];
  assert.equal(item.deliveries[0].status, 'offline');
  assert.equal(
    (await h.rest('/api/messages', { id, room: 'dm-dot', targets: ['dot'], text: 'different' })).status,
    409,
  );
  await h.connect();
  await send();
  await h.send('dm-dot', 'after connection');
  await eventually(() => h.mock.requests[0]);
  assert.deepEqual(
    h.mock.requests.map((x) => x.data.data.text),
    ['after connection'],
  );
  const rows = await h.api('state');
  assert.equal(rows.messages.length, 2);
});
test('older message pages use stable sequence cursors across a concurrent new message', async (t) => {
  const h = await fixture(t);
  await h.login();
  for (let i = 0; i < 52; i++) await h.send('dm-dot', 'entry ' + i);
  const page = await h.api('state');
  assert.equal(page.messages.length, 50);
  assert.equal(page.more, true);
  await h.send('dm-dot', 'newer');
  const older = await h.api('state?room=dm-dot&before=' + page.messages[0].seq);
  assert.deepEqual(
    older.messages.map((x) => x.text),
    ['entry 0', 'entry 1'],
  );
  assert.equal(older.more, false);
});
