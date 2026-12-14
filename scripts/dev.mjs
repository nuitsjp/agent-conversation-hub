import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { key, vaultKey, launch } from './runtime.mjs';
import { simulator } from './simulator.mjs';
const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
const bots = [...config.vars.BOTS];
const two = process.argv.includes('--two');
if (two) bots.push({ id: 'dot-2', kind: 'dot', label: 'Dot 2' });
const dir = resolve('.local', two ? 'two' : 'single');
await mkdir(dir, { recursive: true, mode: 0o700 });
async function get(name, newKey) {
  const file = resolve(dir, name);
  try {
    await writeFile(file, newKey() + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  return (await readFile(file, 'utf8')).trim();
}
const owner = await get('owner-key.txt', key),
  secret = await get('vault-key.txt', vaultKey);
const clients = {};
for (const b of bots) clients[b.id] = await get('oauth-' + b.id + '.txt', key);
// Claim the simulated callback port before starting an outbox that may resume
// persisted deliveries. Never hand a local notification to a pre-existing listener.
const mock = await simulator({
  origin: 'http://127.0.0.1:8787',
  port: 8788,
  bots,
  clients,
  persist: resolve(dir, 'simulator.json'),
});
let app;
try {
  app = await launch({
    port: 8787,
    receiver: 8788,
    owner,
    secret,
    clients,
    bots,
    storage: resolve(dir, 'state'),
  });
} catch (e) {
  await mock.close();
  throw e;
}
console.log('Relay / ローカル専用（実際の Bot には送信しません）');
console.log('  ' + app.origin);
console.log('  ログインキーを開く: ' + resolve(dir, 'owner-key.txt'));
console.log('  ログイン後「接続と権限」→「模擬接続」→「許可する」。終了は Ctrl+C。');
const stop = async () => {
  await Promise.allSettled([app.close(), mock.close()]);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
