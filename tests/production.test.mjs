import { test } from 'node:test';
import assert from 'node:assert/strict';
import { key, vaultKey } from '../scripts/runtime.mjs';
import {
  preflightTarget,
  productionOrigin,
  readDeploymentInputs,
  readDeployRecord,
  trustedDispatch,
} from '../scripts/deploy-production.mjs';
import { smoke } from '../scripts/smoke-production.mjs';
import { fixture } from './fixture.mjs';

const origin = productionOrigin('relay-ci-fixture');
const valid = () => ({
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_WORKER_ID: 'b'.repeat(32),
  CLOUDFLARE_WORKERS_SUBDOMAIN: 'relay-ci-fixture',
  RELAY_WORKERS_PLAN: 'free',
  RELAY_DEPLOY_MODE: 'bootstrap',
  CLOUDFLARE_API_TOKEN: 'cfat_ci-test-only-abcdefghijklmnopqrstuv',
  RELAY_OWNER_KEY: key(),
  RELAY_VAULT_KEY: vaultKey(),
});
const context = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REPOSITORY: 'nuitsjp/agent-conversation-hub',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: 'nuitsjp/agent-conversation-hub/.github/workflows/deploy.yml@refs/heads/main',
  GITHUB_ACTOR: 'nuitsjp',
  GITHUB_TRIGGERING_ACTOR: 'nuitsjp',
  GITHUB_SHA: '0'.repeat(40),
  GITHUB_RUN_ID: '31415',
};

test('only an owner-dispatched main Actions run is a production deploy context', () => {
  assert.equal(trustedDispatch(context), true);
  for (const override of [
    { GITHUB_ACTIONS: 'false' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_REPOSITORY: 'different/agent-conversation-hub' },
    { GITHUB_REF: 'refs/heads/experiment' },
    { GITHUB_REF: 'refs/tags/main' },
    {
      GITHUB_WORKFLOW_REF: 'nuitsjp/agent-conversation-hub/.github/workflows/verify.yml@refs/heads/main',
    },
    { GITHUB_TRIGGERING_ACTOR: 'other' },
    { GITHUB_ACTOR: 'other' },
    { GITHUB_SHA: 'main' },
  ])
    assert.equal(trustedDispatch({ ...context, ...override }), false);
});

test('production settings fail closed on missing keys, an unconfirmed Free plan or a cross-origin target', () => {
  const env = valid();
  assert.equal(readDeploymentInputs(env).origin, origin);
  assert.deepEqual(Object.keys(readDeploymentInputs(env).workerSecrets).sort(), [
    'OWNER_KEY',
    'VAULT_KEY',
  ]);
  for (const subdomain of [
    '',
    'https://other.net',
    '-start',
    'a.workers.dev',
    'x/other',
    'a'.repeat(64),
  ])
    assert.throws(() => productionOrigin(subdomain), /single label/);
  for (const k of Object.keys(env)) assert.throws(() => readDeploymentInputs({ ...env, [k]: '' }));
  assert.throws(() => readDeploymentInputs({ ...env, RELAY_WORKERS_PLAN: 'paid' }));
  assert.throws(() => readDeploymentInputs({ ...env, CLOUDFLARE_API_TOKEN: 'cfoat_' + 'z'.repeat(40) }));
  assert.throws(
    () =>
      readDeploymentInputs({
        ...env,
        RELAY_VAULT_KEY: Buffer.from(env.RELAY_OWNER_KEY, 'base64url').toString('base64'),
      }),
    /independently/,
  );
});

test('only explicit update onboarding places an independently generated confidential client secret', () => {
  const env = valid();
  const oauth = key();
  assert.throws(() => readDeploymentInputs({ ...env, RELAY_DOT_ONBOARDING: 'on' }), /true or false/);
  const request = { ...env, RELAY_DOT_ONBOARDING: 'true', RELAY_DOT_OAUTH_CLIENT_SECRET: oauth };
  assert.throws(() => readDeploymentInputs(request), /requires a deployed Relay/);
  const update = { ...request, RELAY_DEPLOY_MODE: 'update' };
  assert.throws(
    () => readDeploymentInputs({ ...update, RELAY_DOT_OAUTH_CLIENT_SECRET: '' }),
    /requires RELAY_DOT/,
  );
  assert.throws(
    () => readDeploymentInputs({ ...update, RELAY_DOT_OAUTH_CLIENT_SECRET: update.RELAY_OWNER_KEY }),
    /independently/,
  );
  assert.deepEqual(JSON.parse(readDeploymentInputs(update).workerSecrets.OAUTH_CLIENT_SECRETS), {
    dot: oauth,
  });
  assert.equal(
    readDeploymentInputs({ ...update, RELAY_DOT_ONBOARDING: 'false' }).workerSecrets
      .OAUTH_CLIENT_SECRETS,
    undefined,
  );
});

const reserved = (settings) => ({
  name: 'agent-conversation-hub',
  id: settings.workerId,
  deployed_on: null,
  subdomain: { url: settings.origin, enabled: false },
  references: { domains: [] },
});

test('Cloudflare preflight reads only the exact Worker resource and refuses foreign origins or redirects', async () => {
  const env = valid();
  const settings = readDeploymentInputs(env);
  let calls = 0;
  const send = async (url, init) => {
    calls++;
    assert.equal(
      url,
      'https://api.cloudflare.com/client/v4/accounts/' +
        env.CLOUDFLARE_ACCOUNT_ID +
        '/workers/workers/' +
        env.CLOUDFLARE_WORKER_ID,
    );
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + env.CLOUDFLARE_API_TOKEN);
    return Response.json({ success: true, result: reserved(settings) });
  };
  await preflightTarget(settings, send);
  assert.equal(calls, 1);
  await assert.rejects(
    preflightTarget({ ...settings, origin: productionOrigin('different-account') }, send),
    /does not match/,
  );
  assert.equal(calls, 2);
  await assert.rejects(
    preflightTarget(settings, async () => new Response('', { status: 403 })),
    /403/,
  );
});

test('bootstrap only deploys a reserved Worker, and update requires its existing deployment', async () => {
  const settings = readDeploymentInputs(valid());
  const vacant = reserved(settings);
  const live = { ...vacant, deployed_on: '2026-12-15T00:10:00Z' };
  const send = (row) => async () => Response.json({ success: true, result: row });
  await preflightTarget(settings, send(vacant));
  for (const abnormal of [
    live,
    { ...vacant, deployed_on: undefined },
    {
      ...vacant,
      subdomain: { ...vacant.subdomain, enabled: true },
    },
  ])
    await assert.rejects(preflightTarget(settings, send(abnormal)), /never-deployed/);
  for (const abnormal of [
    { ...vacant, id: 'c'.repeat(32) },
    { ...vacant, name: 'agent-conversation-hub-preview' },
    { ...vacant, name: 'other-worker' },
    { ...vacant, references: { domains: ['other.example'] } },
  ])
    await assert.rejects(preflightTarget(settings, send(abnormal)), /does not match/);
  await preflightTarget({ ...settings, mode: 'update' }, send(live));
  await assert.rejects(
    preflightTarget({ ...settings, mode: 'update' }, send(vacant)),
    /existing Relay deployment/,
  );
});

test('capture the actual version only for the intended Worker from Wrangler structured output', () => {
  const version = 'fcc60244-eaf2-412d-8912-1cf8acdb1c9f';
  const record = { type: 'deploy', worker_name: 'agent-conversation-hub', version_id: version };
  assert.equal(
    readDeployRecord(JSON.stringify({ type: 'unrelated' }) + '\n' + JSON.stringify(record)),
    version,
  );
  assert.throws(
    () => readDeployRecord(JSON.stringify({ ...record, worker_name: 'unrelated' })),
    /expected Worker/,
  );
  assert.throws(
    () => readDeployRecord(JSON.stringify({ ...record, version_id: undefined })),
    /expected Worker/,
  );
});

test('the production smoke checks HTTPS static assets and session lifecycle without reading a room', async (t) => {
  const h = await fixture(t, {
    overrides: {
      PUBLIC_ORIGIN: origin,
      CALLBACK_MODE: 'pinned',
      DOT_CONNECT_ENABLED: false,
      // This local fixture still supplies OAuth credentials and a mock URL. A disabled Dot
      // may not take either inbound or outbound action even if such values exist.
    },
  });
  const paths = [];
  await smoke(
    origin,
    h.owner,
    (url, options) => {
      paths.push(new URL(url).pathname);
      return h.app.mf.dispatchFetch(url, options);
    },
    1,
  );
  assert.deepEqual(paths, [
    '/',
    '/api/session',
    '/api/login',
    '/mcp',
    '/.well-known/oauth-authorization-server',
    '/api/login',
    '/api/session',
    '/api/logout',
    '/api/session',
  ]);
});
