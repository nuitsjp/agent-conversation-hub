import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productionOrigin, trustedDispatch } from './deploy-production.mjs';

const need = (ok, description) => {
  if (!ok) throw new Error('Production smoke: ' + description);
};

export async function smoke(origin, key, send = fetch, tries = 7) {
  const request = (path, init = {}) =>
    send(origin + path, { ...init, redirect: 'error', signal: AbortSignal.timeout(6000) });
  const post = (path, headers, body = {}) =>
    request(path, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  let landing;
  // Allow Cloudflare route propagation, never retry an authenticated operation.
  for (let i = 0; i < tries; i++) {
    landing = await request('/').catch(() => undefined);
    if (landing?.ok) break;
    await landing?.body?.cancel().catch(() => {});
    if (i + 1 < tries) await delay(3000);
  }
  need(landing?.status === 200, 'HTTPS login page did not return 200');
  need((landing.headers.get('Content-Type') || '').includes('text/html'), 'login HTML was not served');
  need(
    (landing.headers.get('Content-Security-Policy') || '').includes("frame-ancestors 'none'"),
    'expected CSP is missing',
  );
  need((await landing.text()).includes('id="loginForm"'), 'login form missing from static asset');

  const anonymous = await request('/api/session');
  need(anonymous.status === 401, 'anonymous session should return 401');
  need(anonymous.headers.get('Cache-Control') === 'no-store', 'session status must not be cached');
  need(
    (await post('/api/login', { Origin: 'https://cross-origin.invalid' })).status === 403,
    'cross-origin login should return 403',
  );
  for (const path of ['/mcp', '/.well-known/oauth-authorization-server']) {
    const res = await request(path);
    need(
      res.status === 503 && (await res.json()).error === 'dot_connection_disabled',
      'Dot must remain disabled on the deployment',
    );
  }

  let cookie = '';
  try {
    const res = await post('/api/login', {}, { key });
    need(res.status === 200, 'owner login did not return 200');
    const header = res.headers.get('Set-Cookie') || '';
    cookie = header.split(';')[0];
    need(/^__Host-relay=[\w-]{43}$/.test(cookie), 'expected host-only owner session cookie');
    for (const directive of ['; Path=/', '; Secure', '; HttpOnly', '; SameSite=Strict'])
      need(header.includes(directive), 'missing secure session cookie attribute');
    need(
      (await request('/api/session', { headers: { Cookie: cookie } })).status === 204,
      'authenticated session should return 204',
    );
  } finally {
    if (/^__Host-relay=[\w-]{43}$/.test(cookie)) {
      need(
        (await post('/api/logout', { Cookie: cookie })).status === 204,
        'session cleanup did not return 204',
      );
    }
  }
  need(
    (await request('/api/session', { headers: { Cookie: cookie } })).status === 401,
    'revoked session should return 401',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    need(trustedDispatch(process.env), 'run this check in the trusted production workflow');
    need(/^[\w-]{43}$/.test(process.env.RELAY_OWNER_KEY ?? ''), 'owner key missing');
    await smoke(productionOrigin(process.env.CLOUDFLARE_WORKERS_SUBDOMAIN), process.env.RELAY_OWNER_KEY);
    console.log(
      'HTTPS login page, CSP, private origin, secure owner session, logout and disabled Dot verified. No conversation created or read.',
    );
  } catch (err) {
    console.error(
      err.message?.startsWith('Production smoke: ')
        ? err.message
        : 'Production smoke request could not be verified.',
    );
    process.exitCode = 1;
  }
}
