import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, eventually } from './fixture.mjs';

test('direct message: push, receipt and one event-bound reply', async (t) => {
  const h = await fixture(t);
  await h.login();
  await h.connect();
  const result = await h.send();
  const pushed = await eventually(() => h.mock.requests[0]);
  assert.equal(pushed.data.data.message_id, result.id);
  await eventually(
    async () => (await h.api('state?room=dm-dot')).messages[0].deliveries[0].status === 'accepted',
  );
  const reply = await h.mock.reply('dot', pushed.data, '返答');
  assert.equal(reply.structuredContent.duplicate, false);
  const view = await h.api('state?room=dm-dot');
  assert.equal(view.messages.length, 2);
  assert.equal(view.messages[0].deliveries[0].status, 'replied');
  assert.equal(view.messages[1].parent, result.id);
  assert.equal(view.messages[1].text, '返答');
});
