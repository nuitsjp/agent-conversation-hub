import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

test('provisioning helper generates only owner and vault keys, stays offline and never overwrites', async (t) => {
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
  assert.deepEqual(Object.keys(s).sort(), ['OWNER_KEY', 'PUBLIC_ORIGIN', 'VAULT_KEY']);
  assert.equal(s.PUBLIC_ORIGIN, origin);
  assert.notEqual(Buffer.from(s.OWNER_KEY, 'base64url').toString('base64'), s.VAULT_KEY);
  for (const value of [s.OWNER_KEY, s.VAULT_KEY]) {
    assert.equal(Buffer.from(value, 'base64').length, 32);
    assert.ok(!run.stdout.includes(value));
  }
  const second = invoke(origin);
  assert.notEqual(second.status, 0);
  assert.ok(!second.stderr.includes(s.OWNER_KEY) && !second.stderr.includes(s.VAULT_KEY));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), s);
});
