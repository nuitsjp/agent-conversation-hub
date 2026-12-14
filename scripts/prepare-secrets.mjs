// Optional offline helper for a future deployment. Never talks to Cloudflare,
// never echoes secrets, and refuses to replace an existing file.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const origin = process.argv[2];
if (!origin || !/^https:\/\/agent-conversation-hub\.[a-z0-9-]+\.workers\.dev$/.test(origin))
  throw new Error('Specify the exact https://agent-conversation-hub.<subdomain>.workers.dev origin.');
const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const clientSecrets = Object.fromEntries(
  config.vars.BOTS.filter((b) => b.kind === 'dot').map((b) => [
    b.id,
    randomBytes(32).toString('base64url'),
  ]),
);
const entries = {
  PUBLIC_ORIGIN: origin,
  OWNER_KEY: randomBytes(32).toString('base64url'),
  VAULT_KEY: randomBytes(32).toString('base64'),
  OAUTH_CLIENT_SECRETS: JSON.stringify(clientSecrets),
};
const dir = resolve('.local');
await mkdir(dir, { recursive: true, mode: 0o700 });
await writeFile(resolve(dir, 'worker-secrets.json'), JSON.stringify(entries, null, 2) + '\n', {
  flag: 'wx',
  mode: 0o600,
});
console.log(
  'Created .local/worker-secrets.json. Callback delivery remains disabled. No deployment was performed.',
);
