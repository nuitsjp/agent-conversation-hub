import ipaddr from 'ipaddr.js';
import { assert, dotConnectionEnabled, local, readText, record } from './core';
import type { Env } from './core';

// Operator chooses ONE exact provider origin and path prefix before a subscription
// is accepted. The account cannot turn its event subscription into a generic proxy.
export function destination(env: Env, value: unknown) {
  assert(
    typeof value === 'string' && value.length <= 2048 && !/[\s\\#]/.test(value),
    'invalid_callback',
  );
  assert(dotConnectionEnabled(env) && env.CALLBACK_PREFIX, 'callback_disabled');
  let url: URL, prefix: URL;
  try {
    url = new URL(value);
    prefix = new URL(env.CALLBACK_PREFIX);
  } catch {
    throw new Error('invalid_callback');
  }
  assert(
    prefix.href === env.CALLBACK_PREFIX &&
      prefix.pathname.endsWith('/') &&
      prefix.pathname !== '/' &&
      !prefix.search &&
      !prefix.hash &&
      !prefix.username &&
      !prefix.password &&
      value === url.href &&
      url.origin === prefix.origin &&
      !url.username &&
      !url.password &&
      url.pathname.startsWith(prefix.pathname) &&
      url.pathname.length > prefix.pathname.length &&
      /^\/[a-zA-Z0-9_~./-]+$/.test(url.pathname) &&
      !url.pathname.includes('//'),
    'invalid_callback',
  );
  if (local(env)) {
    assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port, 'invalid_callback');
  } else {
    const provider = /^(?:[a-z0-9-]+\.)*(?:chatgpt\.com|openai\.com)$/;
    assert(url.protocol === 'https:' && !url.port && provider.test(url.hostname), 'invalid_callback');
    assert(
      env.CALLBACK_MODE === 'pinned' || env.CALLBACK_MODE === 'operator-front-door',
      'callback_disabled',
    );
  }
  return url;
}
export function isPublic(ip: string) {
  try {
    const a = ipaddr.parse(ip);
    if (a.range() !== 'unicast' || ip.includes('%')) return false;
    if (a instanceof ipaddr.IPv4) return a.toString() === ip;
    return (
      a.match(ipaddr.IPv6.parse('2000::'), 3) &&
      !['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'].some((cidr) =>
        a.match(ipaddr.IPv6.parseCIDR(cidr)),
      )
    );
  } catch {
    return false;
  }
}
export async function resolvePublic(host: string, signal: AbortSignal) {
  const answers = await Promise.all(
    ['A', 'AAAA'].map(async (kind) => {
      const response = await fetch(
        'https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(host) + '&type=' + kind,
        { redirect: 'error', headers: { accept: 'application/dns-json' }, signal },
      );
      assert(response.ok, 'dns_error');
      const data: unknown = JSON.parse(await readText(response, 16384));
      assert(record(data) && data.Status === 0 && data.TC !== true, 'dns_error');
      const list = data.Answer ?? [];
      assert(Array.isArray(list), 'dns_error');
      return list.filter((a) => a.type === 1 || a.type === 28).map((a) => String(a.data));
    }),
  );
  const ips = answers.flat();
  assert(ips.length && ips.every(isPublic), 'nonpublic_address');
  return [...new Set(ips)];
}
