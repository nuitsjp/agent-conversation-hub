import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, eventArgs } from './fixture.mjs';
import { authorization, form, rpc } from '../scripts/simulator.mjs';
import { key } from '../scripts/runtime.mjs';

test('OAuth discovery, PKCE S256, fixed redirect and audience, explicit owner rejection', async (t) => {
  const h = await fixture(t);
  const unauth = await h.rest('/mcp', {});
  assert.equal(unauth.status, 401);
  assert.ok(
    unauth.headers
      .get('www-authenticate')
      .includes(h.origin + '/.well-known/oauth-protected-resource/mcp'),
  );
  const meta = await (await h.rest('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(meta.resource, h.origin + '/mcp');
  assert.deepEqual(meta.authorization_servers, [h.origin]);
  const server = await (await h.rest('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, [
    'client_secret_basic',
    'client_secret_post',
  ]);
  await h.login();
  const a = authorization(h.origin, h.mock.receiver, 'dot');
  for (const [field, value] of Object.entries({
    redirect_uri: 'https://invalid.example/cb',
    resource: h.origin + '/other',
    client_id: 'relay-ghost',
    code_challenge_method: 'plain',
    code_challenge: 'bad',
    scope: 'owner',
  })) {
    assert.equal(
      (await h.rest('/oauth/authorize?' + new URLSearchParams({ ...a.params, [field]: value }))).status,
      400,
    );
  }
  const denial = await h.consent('dot', false);
  assert.equal(denial.p.get('error'), 'access_denied');
  assert.equal(denial.p.has('code'), false);
});

test('authorization code and refresh token are one-use, bound to app secret, verifier, resource and redirect', async (t) => {
  const h = await fixture(t);
  await h.login();
  const { exchange } = await h.consent('dot');
  for (const changes of [
    { client_secret: key() },
    { client_secret: '' },
    { client_id: 'relay-dot-2' },
    { code_verifier: key() },
    { resource: h.origin + '/bad' },
    { redirect_uri: h.origin + '/callback' },
  ]) {
    await assert.rejects(form(h.origin, { ...exchange, ...changes }));
  }
  const tokens = await form(h.origin, exchange);
  assert.equal(tokens.scope, 'relay:messages');
  assert.equal(tokens.resource, h.origin + '/mcp');
  await assert.rejects(form(h.origin, exchange), /invalid_grant/);
  await h.mock.enroll('dot', tokens);
  const refresh = {
    grant_type: 'refresh_token',
    resource: exchange.resource,
    client_id: exchange.client_id,
    client_secret: exchange.client_secret,
    refresh_token: tokens.refresh_token,
  };
  const next = await form(h.origin, refresh);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  await assert.rejects(rpc(h.origin, tokens.access_token, 'ping'), /unauthorized/);
  await rpc(h.origin, next.access_token, 'ping');
  await assert.rejects(form(h.origin, refresh), /invalid_grant/);
  await assert.rejects(rpc(h.origin, next.access_token, 'ping'), /unauthorized/);
  assert.equal((await h.api('state')).bots[0].connection, 'offline');
});

test('confidential OAuth client_secret_basic works; mixed methods and cross-app secrets do not', async (t) => {
  const h = await fixture(t);
  await h.login();
  const { exchange } = await h.consent('dot');
  const { client_id, client_secret, ...rest } = exchange;
  const basic = async (secret, p = rest) =>
    fetch(h.origin + '/oauth/token', {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(client_id + ':' + secret).toString('base64') },
      body: new URLSearchParams(p),
    });
  assert.equal((await basic(h.clients['dot-2'])).status, 401);
  assert.equal((await basic(client_secret, exchange)).status, 401);
  const response = await basic(client_secret);
  assert.equal(response.status, 200);
  await rpc(h.origin, (await response.json()).access_token, 'ping');
});

test('owner and agent capabilities never cross, revocation invalidates future delivery, token and refresh', async (t) => {
  const h = await fixture(t);
  await h.login();
  const { tokens, exchange } = await h.connect();
  const auth = { Authorization: 'Bearer ' + tokens.access_token };
  assert.equal((await fetch(h.origin + '/api/state', { headers: auth })).status, 401);
  assert.equal((await h.rest('/mcp', {})).status, 401);
  assert.equal((await h.rest('/mcp', {}, { ...auth, Origin: 'https://invalid.example' })).status, 403);
  const bot = h.mock.client('dot');
  const subscription = eventArgs(bot);
  await h.api('revoke', { bot: 'dot' });
  await assert.rejects(h.mock.call('dot', 'events/subscribe', subscription), /unauthorized/);
  await assert.rejects(
    form(h.origin, {
      client_id: exchange.client_id,
      client_secret: exchange.client_secret,
      resource: exchange.resource,
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
    }),
    /invalid_grant/,
  );
  await h.send();
  assert.equal((await h.api('state')).messages[0].deliveries[0].status, 'offline');
  assert.equal(h.mock.requests.length, 0);
});
