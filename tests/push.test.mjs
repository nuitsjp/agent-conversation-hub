import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, eventually } from './fixture.mjs';

test('one burst of 24 messages drains multiple bounded alarm batches without an agent poll', async (t) => {
  const h = await fixture(t);
  await h.login();
  await h.connect();
  const sent = await Promise.all(
    Array.from({ length: 24 }, (_, i) => h.send('dm-dot', 'synthetic-' + i)),
  );
  // Observe the receiver’s own in-memory ledger, not the hub's HTTP endpoints.
  await eventually(() => h.mock.requests.length >= sent.length, 10000);
  const ids = h.mock.requests.map((m) => m.data.data.message_id).sort();
  assert.deepEqual(ids, sent.map((m) => m.id).sort());
  assert.equal(new Set(h.mock.requests.map((m) => m.data.eventId)).size, 24);
  const ms = h.mock.requests.map((m) => m.at - Date.parse(m.data.timestamp)).sort((a, b) => a - b);
  t.diagnostic(
    'LOCAL ONLY · event timestamp to loopback receiver, 24 posts, nearest-rank p50=' +
      ms[11] +
      ' ms, p95=' +
      ms[22] +
      ' ms, max=' +
      ms[23] +
      ' ms (no model execution)',
  );
});

test('MCP lifecycle and discovery support the documented Streamable HTTP methods and only the reply tool', async (t) => {
  const h = await fixture(t);
  await h.login();
  const { tokens } = await h.connect();
  const init = await h.mock.call('dot', 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.protocolVersion, '2025-03-26');
  assert.deepEqual(init.capabilities, { tools: {}, events: {} });
  const headers = {
    Authorization: 'Bearer ' + tokens.access_token,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const notification = await fetch(h.origin + '/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notification.status, 202);
  assert.equal((await fetch(h.origin + '/mcp', { headers })).status, 405);
  const { events } = await h.mock.call('dot', 'events/list');
  assert.deepEqual(
    events.map((x) => x.name),
    ['message.addressed'],
  );
  assert.deepEqual(events[0].delivery, ['webhook']);
  const { tools } = await h.mock.call('dot', 'tools/list');
  assert.deepEqual(
    tools.map((x) => x.name),
    ['reply_to_message'],
  );
  assert.deepEqual(tools[0].inputSchema.required, ['event_id', 'text']);
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.equal(tools[0].annotations.readOnlyHint, false);
  const bad = await fetch(h.origin + '/mcp', { method: 'POST', headers, body: '{' });
  assert.equal((await bad.json()).error.code, -32700);
});
