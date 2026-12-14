import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { vaultKey, key } from '../scripts/runtime.mjs';
import { validSignature } from '../scripts/simulator.mjs';

// Exercise the production branch without making a network connection. The
// injected socket records the selected literal, TLS name and HTTP bytes; it is
// not evidence of production DNS, SNI, PKI or Workers egress behavior.
const bundled = await build({
  stdin: {
    contents:
      "export * from './src/core'; export * from './src/destination'; export * from './src/transport'; export * from './src/wire';",
    resolveDir: process.cwd(),
  },
  write: false,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  plugins: [
    {
      name: 'local-socket',
      setup(b) {
        b.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'socket', namespace: 'local' }));
        b.onLoad({ filter: /.*/, namespace: 'local' }, () => ({
          contents: 'export const connect=(...args)=>globalThis.connectFixture(...args)',
        }));
      },
    },
  ],
});
const mod = await import(
  'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].contents).toString('base64')
);
const prefix = 'https://fixture.chatgpt.com/test-callback/';
const env = {
  PUBLIC_ORIGIN: 'https://relay.invalid',
  CALLBACK_PREFIX: prefix,
  CALLBACK_MODE: 'pinned',
  DOT_CONNECT_ENABLED: true,
};
const url = prefix + 'addressed';
const secret = 'whsec_' + vaultKey();
const run = (settings = env, guard = () => true) =>
  mod.deliver(settings, 'sub_id', { url, secret }, 'evt_id', { text: '通知テスト' }, false, guard);

test('deployment fails closed on missing settings and on any production use of the local callback mode', () => {
  const valid = {
    ...env,
    OWNER_KEY: key(),
    VAULT_KEY: vaultKey(),
    BOTS: [{ id: 'dot', kind: 'dot', label: 'Dot' }],
  };
  assert.equal(mod.configured(valid), true);
  for (const overrides of [
    { PUBLIC_ORIGIN: '' },
    { CALLBACK_MODE: 'loopback' },
    { OWNER_KEY: 'test' },
    { VAULT_KEY: key() },
    { BOTS: [...valid.BOTS, ...valid.BOTS] },
  ]) {
    assert.equal(mod.configured({ ...valid, ...overrides }), false);
  }
  assert.throws(() => mod.destination({ ...env, CALLBACK_PREFIX: undefined }, url));
  assert.throws(() => mod.destination({ ...env, DOT_CONNECT_ENABLED: false }, url), /callback_disabled/);
  assert.throws(
    () => mod.destination({ ...env, DOT_CONNECT_ENABLED: undefined }, url),
    /callback_disabled/,
  );
  assert.equal(mod.destination(env, url).href, url);
  for (const bad of [
    prefix + '../other',
    prefix + '%2e%2e/other',
    prefix + 'x%2Fy',
    prefix + 'x#secret',
    'https://fixture.chatgpt.com.evil.invalid/test-callback/t',
    'https://u:p@fixture.chatgpt.com/test-callback/t',
    'http://fixture.chatgpt.com/test-callback/t',
    'https://fixture.chatgpt.com:8443/test-callback/t',
    'https://other.chatgpt.com/test-callback/t',
    'https://fixture.chatgpt.com/other/t',
  ]) {
    assert.throws(() => mod.destination(env, bad));
  }
});

test('private, documentation, link-local, mapped and non-global IPs are denied', () => {
  for (const ip of [
    '::1',
    '::',
    '10.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '127.0.0.1',
    '0.0.0.0',
    '192.0.2.1',
    '172.31.25.1',
    '192.168.1.1',
    '198.51.100.1',
    '203.0.113.2',
    '224.0.0.1',
    '240.1.2.3',
    '::ffff:127.0.0.1',
    '2001:db8::1',
    '2002:c000:0201::',
    'fd00::1',
    'fe80::1',
    '3fff::1',
    'x',
  ]) {
    assert.equal(mod.isPublic(ip), false, ip);
  }
  assert.equal(mod.isPublic('8.8.8.8'), true);
  assert.equal(mod.isPublic('2606:4700:4700::1111'), true);
});
test('a single nonpublic result among public answers blocks the whole attempt', async (t) => {
  t.mock.method(globalThis, 'fetch', async (u) =>
    Response.json({
      Status: 0,
      Answer: [{ type: 1, data: u.endsWith('AAAA') ? '127.0.0.1' : '8.8.8.8' }],
    }),
  );
  await assert.rejects(run(), /nonpublic_address/);
});

test('validated address, TLS host, byte count and HMAC stay bound; a different DNS result cannot be silently substituted', async (t) => {
  const dns = t.mock.method(globalThis, 'fetch', async (u) =>
    Response.json({ Status: 0, Answer: u.endsWith('AAAA') ? [] : [{ type: 1, data: '8.8.8.8' }] }),
  );
  const written = [];
  let dialed, hostname;
  globalThis.connectFixture = (target, options) => {
    assert.equal(options.secureTransport, 'starttls');
    dialed = target.hostname;
    return {
      opened: Promise.resolve(),
      startTls(opts) {
        hostname = opts.expectedServerHostname;
        return {
          opened: Promise.resolve(),
          writable: new WritableStream({ write: (chunk) => written.push(chunk) }),
          readable: new ReadableStream({
            start(controller) {
              controller.enqueue(Buffer.from('HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n'));
              controller.close();
            },
          }),
          close: async () => {},
        };
      },
    };
  };
  t.after(() => {
    delete globalThis.connectFixture;
  });
  assert.equal((await run()).status, 202);
  assert.equal(dns.mock.callCount(), 2);
  assert.equal(dialed, '8.8.8.8');
  assert.equal(hostname, 'fixture.chatgpt.com');
  const [head, body] = Buffer.concat(written).toString().split('\r\n\r\n');
  assert.ok(head.startsWith('POST /test-callback/addressed HTTP/1.1\r\nHost: fixture.chatgpt.com'));
  const h = Object.fromEntries(
    head
      .split('\r\n')
      .slice(1)
      .map((line) =>
        line
          .toLowerCase()
          .split(': ')
          .map((s, i) => (i ? line.slice(line.indexOf(': ') + 2) : s)),
      ),
  );
  assert.equal(Number(h['content-length']), Buffer.byteLength(body));
  assert.ok(validSignature(secret, h, Buffer.from(body)));
  let checks = 0;
  await assert.rejects(
    run(env, () => ++checks === 1),
    /access_changed/,
  );
  assert.equal(written.length, 1);
});

test('a denied TCP connection is not downgraded to an unpinned fetch', async (t) => {
  const dns = t.mock.method(globalThis, 'fetch', async (u) => {
    assert.ok(u.startsWith('https://cloudflare-dns.com/dns-query?'));
    return Response.json({ Status: 0, Answer: [{ type: 1, data: '8.8.8.8' }] });
  });
  globalThis.connectFixture = () => {
    throw new Error('socket blocked');
  };
  t.after(() => {
    delete globalThis.connectFixture;
  });
  await assert.rejects(run(), /socket blocked/);
  assert.equal(dns.mock.callCount(), 2);
});
test('only explicitly selected operator-front-door mode uses exact origin fetch with redirects disabled', async (t) => {
  const stub = t.mock.method(globalThis, 'fetch', async (u, opts) => {
    if (String(u).startsWith('https://cloudflare-dns.com/'))
      return Response.json({ Status: 0, Answer: [{ type: 1, data: '8.8.8.8' }] });
    assert.equal(u.href, url);
    assert.equal(opts.redirect, 'manual');
    return new Response('', { status: 307, headers: { Location: 'https://invalid.example/' } });
  });
  const r = await run({ ...env, CALLBACK_MODE: 'operator-front-door' });
  assert.equal(r.status, 307);
  assert.equal(stub.mock.callCount(), 3);
});
test('bounded HTTP parser accepts partial or chunked challenges and rejects ambiguous lengths', () => {
  const check = (s, done = true) => mod.parseReply('HTTP/1.1 200 OK\r\n' + s, done, true);
  assert.equal(check('Content-Length: 4\r\n\r\nabc', false), undefined);
  assert.equal(check('Content-Length: 3\r\n\r\nabc').body, 'abc');
  assert.equal(
    check('Transfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n').body,
    'abcde',
  );
  assert.throws(
    () => check('Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n'),
    /ambiguous_response/,
  );
  assert.throws(() => check('Content-Length: 1000000\r\n\r\n'), /oversized_reply/);
  assert.throws(() => mod.requestBytes(new URL(url), { x: 'bad\r\nbad' }, '{}'), /bad_header/);
});
