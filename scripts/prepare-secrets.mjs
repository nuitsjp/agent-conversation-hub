// Offline only. Keep the owner value in an owner-controlled password manager.
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { productionOrigin } from './deploy-production.mjs';

const origin = process.argv[2];
const pattern = /^https:\/\/agent-conversation-hub\.([a-z0-9-]+)\.workers\.dev$/;
const match = (origin || '').match(pattern);
if (process.argv.length !== 3 || !match || origin !== productionOrigin(match[1]))
  throw new Error('Specify the exact https://agent-conversation-hub.<subdomain>.workers.dev origin.');

const entries = {
  PUBLIC_ORIGIN: origin,
  OWNER_KEY: randomBytes(32).toString('base64url'),
  VAULT_KEY: randomBytes(32).toString('base64'),
};
const dir = resolve('.local');
await mkdir(dir, { recursive: true, mode: 0o700 });
await writeFile(resolve(dir, 'worker-secrets.json'), JSON.stringify(entries, null, 2) + '\n', {
  flag: 'wx',
  mode: 0o600,
});
console.log('Created .local/worker-secrets.json. Dot remains disabled. No deployment was performed.');
