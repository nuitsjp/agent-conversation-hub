import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { smoke } from '../scripts/smoke-production.mjs';
import { fixture } from './fixture.mjs';

const origin = 'https://agent-conversation-hub.pilot-test.workers.dev';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const scope = 'relay:messages';

test('onboarding proves OAuth and MCP discovery with no action, callback contact, or credential disclosure', async (t) => {
  const outbound = [];
  const h = await fixture(t, {
    // A real provider-shaped URL exercises the gate, but this test cannot contact the network.
    outbound: (req) => {
      outbound.push(new URL(req.url).origin);
      return new Response(null, { status: 502 });
    },
    overrides: {
      PUBLIC_ORIGIN: origin,
      DOT_STAGE: 'onboarding',
      DOT_CONNECT_ENABLED: true,
      CALLBACK_MODE: 'pinned',
      CALLBACK_PREFIX: 'https://chatgpt.com/events/',
      REDIRECT_URI: '',
    },
  });
  const send = (url, init) => h.app.mf.dispatchFetch(url, init);
  await smoke(origin, h.owner, send, 1, true);
  const req = (path, init) => send(origin + path, init);
  const post = (path, data, headers = {}, originHeader = origin) =>
    req(path, {
      method: 'POST',
      headers: { Origin: originHeader, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data),
    });
  const login = await post('/api/login', { key: h.owner });
  const header = { Cookie: login.headers.get('Set-Cookie').split(';')[0] };
  const verifier = randomBytes(32).toString('base64url');
  const params = {
    client_id: 'relay-dot',
    resource: origin + '/mcp',
    redirect_uri: redirect,
    scope,
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: 'synthetic-oauth-check',
  };
  const query = new URLSearchParams(params).toString();
  const wrong = await req(
    '/oauth/authorize?' + new URLSearchParams({ ...params, redirect_uri: redirect + '/unknown' }),
  );
  assert.equal(wrong.status, 400);
  const authorize = await req('/oauth/authorize?' + query, { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  assert.equal(new URL(authorize.headers.get('Location')).origin, origin);
  const consent = await post('/api/consent', { query, approve: true }, header);
  const done = new URL((await consent.json()).redirect);
  assert.equal(done.origin + done.pathname, redirect);
  assert.equal(done.searchParams.get('iss'), origin);
  assert.equal(done.searchParams.get('state'), params.state);
  const token = await req('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      resource: params.resource,
      client_id: params.client_id,
      client_secret: h.clients.dot,
      redirect_uri: redirect,
      grant_type: 'authorization_code',
      code: done.searchParams.get('code'),
      code_verifier: verifier,
    }),
  });
  assert.equal(token.status, 200);
  const authorization = { Authorization: 'Bearer ' + (await token.json()).access_token };
  let id = 0;
  const rpc = async (method, params) =>
    (
      await post(
        '/mcp',
        { jsonrpc: '2.0', id: ++id, method, params },
        authorization,
        'https://chatgpt.com',
      )
    ).json();
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.deepEqual(initialized.result.capabilities, { tools: {}, events: {} });
  assert.deepEqual(
    (await rpc('events/list')).result.events.map((e) => e.name),
    ['message.addressed'],
  );
  const onboardingTools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(
    onboardingTools.map((v) => v.name),
    ['check_connection'],
  );
  assert.equal(onboardingTools[0].annotations.readOnlyHint, true);
  assert.deepEqual((await rpc('tools/call', { name: 'check_connection' })).result.structuredContent, {
    oauth: 'authorized',
    delivery: 'disabled',
  });
  assert.equal((await rpc('tools/call', { name: 'reply_to_message' })).error.code, -32602);
  const callbackUrl = 'https://chatgpt.com/events/SYNTHETIC_NOT_REAL_ID?value=NEVER_RETURN';
  const webhookSecret = 'whsec_' + randomBytes(32).toString('base64');
  const event = {
    name: 'message.addressed',
    arguments: {},
    cursor: null,
    delivery: { mode: 'webhook', url: callbackUrl, secret: webhookSecret },
  };
  const rejected = await rpc('events/subscribe', event);
  assert.deepEqual(rejected.error, {
    code: -32015,
    message: 'CallbackEndpointError',
    data: { reason: 'callback_disabled' },
  });
  const observation = async () => (await req('/api/dot-onboarding', { headers: header })).json();
  const view = await observation();
  assert.equal(view.deliveryEnabled, false);
  assert.deepEqual(Object.keys(view.observation).sort(), ['observed_at', 'origin']);
  assert.equal(view.observation.origin, 'https://chatgpt.com');
  for (const sensitive of [callbackUrl, 'SYNTHETIC_NOT_REAL_ID', 'NEVER_RETURN', webhookSecret])
    assert.ok(!JSON.stringify(view).includes(sensitive));
  await rpc('events/subscribe', {
    ...event,
    delivery: { ...event.delivery, url: 'https://unverified.invalid/events/FAKE' },
  });
  assert.equal((await observation()).observation.origin, null);
  const posted = await post(
    '/api/messages',
    { id: crypto.randomUUID(), room: 'dm-dot', text: 'synthetic local test', targets: ['dot'] },
    header,
  );
  assert.equal(posted.status, 201);
  const state = await (await req('/api/state?room=dm-dot', { headers: header })).json();
  assert.equal(state.messages[0].deliveries[0].status, 'offline');
  assert.equal(state.messages[0].deliveries[0].attempts, 0);
  assert.deepEqual(outbound, []);
  assert.equal((await post('/api/revoke', { bot: 'dot' }, header)).status, 204);
  assert.equal((await observation()).observation, null);
});
