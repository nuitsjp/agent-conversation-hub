import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

export const key = () => randomBytes(32).toString('base64url');
export const vaultKey = () => randomBytes(32).toString('base64');
export async function freePort() {
  const s = createServer();
  await new Promise((res, rej) => s.once('error', rej).listen(0, '127.0.0.1', res));
  const port = s.address().port;
  await new Promise((res) => s.close(res));
  return port;
}
export async function launch({
  port,
  receiver,
  owner,
  secret,
  clients,
  bots,
  storage,
  overrides = {},
  outbound,
}) {
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  const bundled = await build({
    entryPoints: [config.main],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:*'],
  });
  const origin = 'http://127.0.0.1:' + port;
  const dest = 'http://127.0.0.1:' + receiver;
  const vars = {
    PUBLIC_ORIGIN: origin,
    OWNER_KEY: owner,
    VAULT_KEY: secret,
    OAUTH_CLIENT_SECRETS: JSON.stringify(clients),
    BOTS: bots ?? config.vars.BOTS,
    CALLBACK_MODE: 'loopback',
    CALLBACK_PREFIX: dest + '/events/',
    REDIRECT_URI: dest + '/callback',
    ...overrides,
  };
  const mf = new Miniflare({
    host: '127.0.0.1',
    port,
    cf: false,
    logRequests: false,
    telemetry: { enabled: false },
    resourcePersistencePath: storage,
    enableDevRegistry: false,
    workers: [
      {
        ...(outbound ? { dev: { outboundService: { type: 'fetcher', handler: outbound } } } : {}),
        config: {
          name: config.name,
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          manifest: {
            mainModule: 'index.mjs',
            modulesRoot: resolve('.'),
            modules: { 'index.mjs': { type: 'esm', contents: bundled.outputFiles[0].text } },
          },
          exports: { Hub: { type: 'durable-object', storage: 'sqlite' } },
          assets: {
            directory: resolve('public'),
            hasUserWorker: true,
            runWorkerFirst: config.assets.run_worker_first,
          },
          env: {
            ...Object.fromEntries(
              Object.entries(vars).map(([k, value]) => [
                k,
                { type: typeof value === 'string' ? 'text' : 'json', value },
              ]),
            ),
            HUB: { type: 'durable-object', worker: config.name, exportName: 'Hub' },
            ASSETS: { type: 'assets' },
          },
        },
      },
    ],
  });
  try {
    await mf.ready;
  } catch (e) {
    await mf.dispose();
    throw e;
  }
  return { origin, mf, close: () => mf.dispose() };
}
