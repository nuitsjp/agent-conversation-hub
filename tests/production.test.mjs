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

test('Cloudflare preflight reads only the scoped account, refuses redirects, and stops on subdomain mismatch', async () => {
  const env = valid();
  const settings = readDeploymentInputs(env);
  const calls = [];
  const send = async (url, init) => {
    calls.push(url);
    const root =
      'https://api.cloudflare.com/client/v4/accounts/' + env.CLOUDFLARE_ACCOUNT_ID + '/workers/';
    assert.ok(url === root + 'subdomain' || url === root + 'workers');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + env.CLOUDFLARE_API_TOKEN);
    return Response.json({
      success: true,
      result: url === root + 'subdomain' ? { subdomain: env.CLOUDFLARE_WORKERS_SUBDOMAIN } : [],
    });
  };
  await preflightTarget(settings, send);
  assert.equal(calls.length, 2);
  await assert.rejects(
    preflightTarget({ ...settings, subdomain: 'not-the-account-subdomain' }, send),
    /does not match/,
  );
  assert.equal(calls.length, 3);
  await assert.rejects(
    preflightTarget(settings, async () => new Response('', { status: 403 })),
    /403/,
  );
});

test('bootstrap and update only consider Relay names in an otherwise shared account', async () => {
  const settings = readDeploymentInputs(valid());
  const relay = { name: 'agent-conversation-hub', id: 'fixture-only-worker' };
  const other = { name: 'different-worker' };
  const simulate =
    (rows, total = rows.length) =>
    async (url) =>
      Response.json({
        success: true,
        result: url.endsWith('subdomain') ? { subdomain: settings.subdomain } : rows,
        result_info: {
          count: rows.length,
          total_count: total,
          total_pages: rows.length === total ? 1 : 2,
        },
      });
  const alt = { name: 'agent-conversation-hub-preview' };
  const wrongCase = { name: 'Agent-Conversation-Hub' };
  for (const rows of [[], [other]]) await preflightTarget(settings, simulate(rows));
  for (const rows of [[relay], [alt, other], [wrongCase]])
    await assert.rejects(preflightTarget(settings, simulate(rows)), /no overwrite/);
  const update = { ...settings, mode: 'update' };
  for (const rows of [[relay], [relay, other]]) await preflightTarget(update, simulate(rows));
  for (const rows of [[], [other], [alt], [relay, alt], [wrongCase]])
    await assert.rejects(preflightTarget(update, simulate(rows)), /exact existing Relay Worker/);
  await assert.rejects(preflightTarget(update, simulate([relay], 2)), /not complete/);
  await assert.rejects(preflightTarget(update, simulate([relay, {}])), /not complete/);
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
