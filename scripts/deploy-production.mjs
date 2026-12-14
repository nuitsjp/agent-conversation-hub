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

export function readDeploymentInputs(env) {
  const origin = productionOrigin(env.CLOUDFLARE_WORKERS_SUBDOMAIN);
  error(
    /^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? ''),
    'CLOUDFLARE_ACCOUNT_ID is missing or malformed.',
  );
  error(env.RELAY_WORKERS_PLAN === 'free', 'RELAY_WORKERS_PLAN must be free (operator verified).');
  error(['bootstrap', 'update'].includes(env.RELAY_DEPLOY_MODE), 'Select bootstrap or update.');
  error(
    /^cfat_[\w-]{20,150}$/.test(env.CLOUDFLARE_API_TOKEN ?? ''),
    'A scoped Account API token is required.',
  );
  error(keyPattern.test(env.RELAY_OWNER_KEY ?? ''), 'Set RELAY_OWNER_KEY (32 random bytes, Base64url).');
  error(vaultPattern.test(env.RELAY_VAULT_KEY ?? ''), 'Set RELAY_VAULT_KEY (32 random bytes, Base64).');
  error(
    Buffer.from(env.RELAY_OWNER_KEY, 'base64url').toString('base64') !== env.RELAY_VAULT_KEY,
    'Generate the owner and vault keys independently.',
  );
  return {
    origin,
    subdomain: env.CLOUDFLARE_WORKERS_SUBDOMAIN,
    account: env.CLOUDFLARE_ACCOUNT_ID,
    mode: env.RELAY_DEPLOY_MODE,
    token: env.CLOUDFLARE_API_TOKEN,
    workerSecrets: { OWNER_KEY: env.RELAY_OWNER_KEY, VAULT_KEY: env.RELAY_VAULT_KEY },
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
  const answer = await workerApi(settings, 'subdomain', send);
  error(
    answer.result?.subdomain === settings.subdomain,
    'Configured workers.dev subdomain does not match the account. No deployment was attempted.',
  );
  const inventory = await workerApi(settings, 'workers', send);
  const rows = inventory.result;
  error(
    Array.isArray(rows) &&
      rows.every((row) => typeof row?.name === 'string' && row.name.length > 0) &&
      (inventory.result_info?.total_count ?? rows.length) === rows.length &&
      (inventory.result_info?.total_pages ?? 1) <= 1,
    'Cloudflare Worker inventory was not complete. No deployment was attempted.',
  );
  // Names used by other projects in the selected account are not deployment targets.
  // Treat common Relay environment names as ambiguous rather than assume a clean bootstrap.
  const reserved = new Set([worker, worker + '-production', worker + '-preview']);
  const matches = rows.filter((row) => reserved.has(row.name.toLowerCase()));
  if (settings.mode === 'bootstrap') {
    error(matches.length === 0, 'A Relay Worker name is already in use; no overwrite allowed.');
  } else {
    error(
      settings.mode === 'update' && matches.length === 1 && matches[0].name === worker,
      'Update requires the exact existing Relay Worker and no conflicting Relay variants.',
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

async function run(dry, env) {
  error(
    dry || trustedDispatch(env),
    'Deployment is only supported by owner-dispatched GitHub Actions on main.',
  );
  const settings = dry
    ? {
        origin: productionOrigin('ci-rehearsal'),
        workerSecrets: {
          OWNER_KEY: randomBytes(32).toString('base64url'),
          VAULT_KEY: randomBytes(32).toString('base64'),
        },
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
    const args = [
      'node_modules/wrangler/bin/wrangler.js',
      'deploy',
      '--config',
      'wrangler.jsonc',
      '--no-autoconfig',
      '--strict',
      '--var',
      'PUBLIC_ORIGIN:' + settings.origin,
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
      console.log('Production bundle and secret bindings: Wrangler dry run passed. No deployment.');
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
  } catch (err) {
    // Only publish controlled messages; an OS/JSON error could interpolate sensitive input.
    if (err instanceof SyntaxError || err?.code)
      console.error('Deployment preparation or output processing failed.');
    else console.error(err.message);
    process.exitCode = 1;
  }
}
