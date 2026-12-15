import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const worker = 'agent-conversation-hub';
const repo = 'nuitsjp/agent-conversation-hub';
const error = (condition, detail) => {
  if (!condition) throw new Error(detail);
};
const keyPattern = /^[a-zA-Z0-9_-]{43}$/;
const vaultPattern = /^[a-zA-Z0-9+/]{43}=$/;
const subdomainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function productionOrigin(subdomain) {
  error(subdomainPattern.test(subdomain ?? ''), 'CLOUDFLARE_WORKERS_SUBDOMAIN must be a single label.');
  return 'https://' + worker + '.' + subdomain + '.workers.dev';
}

export function onboardingRequested(env) {
  const value = env.RELAY_DOT_ONBOARDING ?? 'false';
  error(value === 'true' || value === 'false', 'dot_onboarding must be true or false.');
  return value === 'true';
}

function runtimeBindings(owner, vault, oauth) {
  return {
    OWNER_KEY: owner,
    VAULT_KEY: vault,
    ...(oauth ? { OAUTH_CLIENT_SECRETS: JSON.stringify({ dot: oauth }) } : {}),
  };
}

export function readDeploymentInputs(env) {
  const origin = productionOrigin(env.CLOUDFLARE_WORKERS_SUBDOMAIN);
  error(
    /^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? ''),
    'CLOUDFLARE_ACCOUNT_ID is missing or malformed.',
  );
  error(
    /^[0-9a-f]{32}$/.test(env.CLOUDFLARE_WORKER_ID ?? ''),
    'CLOUDFLARE_WORKER_ID must be the reserved Relay Worker ID.',
  );
  error(env.RELAY_WORKERS_PLAN === 'free', 'RELAY_WORKERS_PLAN must be free (operator verified).');
  error(['bootstrap', 'update'].includes(env.RELAY_DEPLOY_MODE), 'Select bootstrap or update.');
  error(
    /^cfat_[\w-]{20,150}$/.test(env.CLOUDFLARE_API_TOKEN ?? ''),
    'A Worker-scoped Account API token is required.',
  );
  error(keyPattern.test(env.RELAY_OWNER_KEY ?? ''), 'Set RELAY_OWNER_KEY (32 random bytes, Base64url).');
  error(vaultPattern.test(env.RELAY_VAULT_KEY ?? ''), 'Set RELAY_VAULT_KEY (32 random bytes, Base64).');
  error(
    Buffer.from(env.RELAY_OWNER_KEY, 'base64url').toString('base64') !== env.RELAY_VAULT_KEY,
    'Generate the owner and vault keys independently.',
  );
  const onboarding = onboardingRequested(env);
  const oauth = env.RELAY_DOT_OAUTH_CLIENT_SECRET;
  if (onboarding) {
    error(env.RELAY_DEPLOY_MODE === 'update', 'Dot onboarding requires a deployed Relay (update).');
    error(keyPattern.test(oauth ?? ''), 'Dot onboarding requires RELAY_DOT_OAUTH_CLIENT_SECRET.');
    error(
      oauth !== env.RELAY_OWNER_KEY &&
        Buffer.from(oauth, 'base64url').toString('base64') !== env.RELAY_VAULT_KEY,
      'Generate the OAuth client secret independently.',
    );
  }
  return {
    origin,
    onboarding,
    workerId: env.CLOUDFLARE_WORKER_ID,
    account: env.CLOUDFLARE_ACCOUNT_ID,
    mode: env.RELAY_DEPLOY_MODE,
    token: env.CLOUDFLARE_API_TOKEN,
    workerSecrets: runtimeBindings(env.RELAY_OWNER_KEY, env.RELAY_VAULT_KEY, onboarding ? oauth : null),
  };
}

export function trustedDispatch(env) {
  return (
    env.GITHUB_ACTIONS === 'true' &&
    env.GITHUB_REPOSITORY === repo &&
    env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_WORKFLOW_REF === repo + '/.github/workflows/deploy.yml@refs/heads/main' &&
    env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    env.GITHUB_ACTOR === 'nuitsjp' &&
    env.GITHUB_TRIGGERING_ACTOR === 'nuitsjp' &&
    /^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '') &&
    /^\d+$/.test(env.GITHUB_RUN_ID ?? '')
  );
}

async function workerApi({ account, token }, endpoint, send) {
  let answer, status;
  try {
    const res = await send(
      'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/' + endpoint,
      {
        method: 'GET',
        headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      },
    );
    status = res.status;
    if (res.ok) answer = await res.json();
  } catch {
    throw new Error('Cloudflare ' + endpoint + ' preflight did not return a valid response.');
  }
  error(answer?.success === true, 'Cloudflare ' + endpoint + ' preflight failed (HTTP ' + status + ').');
  return answer;
}

export async function preflightTarget(settings, send = fetch) {
  // A single Worker Editor token needs no access to the account's other Workers.
  const { result } = await workerApi(settings, 'workers/' + settings.workerId, send);
  error(
    result?.id === settings.workerId &&
      result.name === worker &&
      result.subdomain?.url === settings.origin &&
      Array.isArray(result.references?.domains ?? []) &&
      !result.references?.domains?.length,
    'Worker ID, name, origin or route configuration does not match Relay. No deployment was attempted.',
  );
  if (settings.mode === 'bootstrap') {
    error(
      result.deployed_on === null && result.subdomain.enabled === false,
      'Bootstrap requires the reserved, never-deployed Relay Worker with its route disabled.',
    );
  } else {
    error(
      settings.mode === 'update' &&
        typeof result.deployed_on === 'string' &&
        Number.isFinite(Date.parse(result.deployed_on)),
      'Update requires an existing Relay deployment.',
    );
  }
}

export function readDeployRecord(lines) {
  const records = lines
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const rec = records.findLast((row) => row.type === 'deploy' && row.worker_name === worker);
  error(
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(rec?.version_id ?? ''),
    'Wrangler did not record the expected Worker version. Check Cloudflare before retrying.',
  );
  return rec.version_id;
}

async function run(dry, env, onboardingDryRun = false) {
  error(
    dry || trustedDispatch(env),
    'Deployment is only supported by owner-dispatched GitHub Actions on main.',
  );
  const settings = dry
    ? {
        origin: productionOrigin('ci-rehearsal'),
        onboarding: onboardingDryRun,
        workerSecrets: runtimeBindings(
          randomBytes(32).toString('base64url'),
          randomBytes(32).toString('base64'),
          onboardingDryRun ? randomBytes(32).toString('base64url') : null,
        ),
      }
    : readDeploymentInputs(env);
  if (!dry) await preflightTarget(settings);
  const temp = await mkdtemp(join(env.RUNNER_TEMP || tmpdir(), 'relay-deploy-'));
  const secrets = join(temp, 'bindings.json');
  const output = join(temp, 'wrangler.ndjson');
  const log = join(temp, 'wrangler.log');
  try {
    await writeFile(secrets, JSON.stringify(settings.workerSecrets), { flag: 'wx', mode: 0o600 });
    // The child gets no owner/vault keys in its environment or argv. Wrangler reads the JSON
    // only for upload. Never publish its raw stdout, stderr, debug logs, or serialized Worker.
    const childEnv = {
      ...env,
      CLOUDFLARE_API_TOKEN: settings.token,
      CLOUDFLARE_ACCOUNT_ID: settings.account,
      WRANGLER_SEND_METRICS: 'false',
      WRANGLER_HIDE_BANNER: 'true',
      WRANGLER_LOG_PATH: log,
      WRANGLER_OUTPUT_FILE_PATH: output,
    };
    delete childEnv.RELAY_OWNER_KEY;
    delete childEnv.RELAY_VAULT_KEY;
    delete childEnv.RELAY_DOT_OAUTH_CLIENT_SECRET;
    const args = [
      'node_modules/wrangler/bin/wrangler.js',
      'deploy',
      '--config',
      'wrangler.jsonc',
      '--name',
      worker,
      '--no-autoconfig',
      '--strict',
      '--var',
      'PUBLIC_ORIGIN:' + settings.origin,
      '--var',
      'DOT_STAGE:' + (settings.onboarding ? 'onboarding' : 'disabled'),
      '--secrets-file',
      secrets,
    ];
    if (dry) args.push('--dry-run');
    else
      args.push(
        '--tag',
        'sha-' + env.GITHUB_SHA,
        '--message',
        'GitHub Actions run ' + env.GITHUB_RUN_ID,
      );
    const completed = spawnSync(process.execPath, args, {
      env: childEnv,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (completed.status !== 0) {
      const codes = [...new Set((completed.stderr ?? '').match(/\[code: \d{3,8}\]/g) ?? [])];
      throw new Error(
        'Wrangler ' +
          (dry ? 'dry run' : 'deployment') +
          ' failed' +
          (codes.length ? ': ' + codes.join(' ') : '.') +
          (dry ? '' : ' Check the Worker and the CI token scope before retrying.'),
      );
    }
    if (dry) {
      error(
        completed.stdout.includes('--dry-run: exiting now.'),
        'Wrangler did not confirm the dry run.',
      );
      console.log(
        'Production bundle and secret bindings (' +
          (settings.onboarding ? 'onboarding' : 'disabled') +
          '): Wrangler dry run passed. No deployment.',
      );
      return;
    }
    const version = readDeployRecord(await readFile(output, 'utf8'));
    await appendFile(env.GITHUB_OUTPUT, 'url=' + settings.origin + '\nversion=' + version + '\n');
    await appendFile(
      env.GITHUB_STEP_SUMMARY,
      'Cloudflare accepted Worker version `' + version + '` for ' + settings.origin + '.\n',
    );
  } finally {
    await Promise.all([secrets, log, output].map((file) => rm(file, { force: true })));
    await rmdir(temp);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    error(
      !args.length || (args.length === 1 && args[0] === '--dry-run'),
      'Use no argument or --dry-run.',
    );
    await run(args.length === 1, process.env);
    if (args.length) await run(true, process.env, true);
  } catch (err) {
    // Only publish controlled messages; an OS/JSON error could interpolate sensitive input.
    if (err instanceof SyntaxError || err?.code)
      console.error('Deployment preparation or output processing failed.');
    else console.error(err.message);
    process.exitCode = 1;
  }
}
