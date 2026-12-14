import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
test('future provisioning helper stays offline, generates separate values, leaves callbacks disabled and never overwrites', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const helper = fileURLToPath(new URL('../scripts/prepare-secrets.mjs', import.meta.url));
  const invoke = (origin) =>
    spawnSync(process.execPath, [helper, origin], { cwd: dir, encoding: 'utf8' });
  const origin = 'https://agent-conversation-hub.fixture.workers.dev';
  assert.notEqual(invoke('http://localhost:80').status, 0);
  const run = invoke(origin);
  assert.equal(run.status, 0);
  const path = join(dir, '.local', 'worker-secrets.json');
  const s = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(s.PUBLIC_ORIGIN, origin);
  assert.equal(s.CALLBACK_PREFIX, undefined);
  const client = JSON.parse(s.OAUTH_CLIENT_SECRETS).dot;
  assert.equal(new Set([s.OWNER_KEY, client, s.VAULT_KEY]).size, 3);
  for (const value of [s.OWNER_KEY, client, s.VAULT_KEY]) {
    assert.equal(Buffer.from(value, 'base64').length, 32);
    assert.ok(!run.stdout.includes(value));
  }
  assert.notEqual(invoke(origin).status, 0);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), s);
});
