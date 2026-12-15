export type Bot = { id: string; label: string; kind: 'dot' | 'muse' | 'grok' | 'orca' };
export type Env = {
  ASSETS: Fetcher;
  HUB: DurableObjectNamespace;
  PUBLIC_ORIGIN: string;
  OWNER_KEY: string;
  VAULT_KEY: string;
  BOTS: Bot[];
  OAUTH_CLIENT_SECRETS?: string;
  REDIRECT_URI?: string;
  DOT_CONNECT_ENABLED?: boolean;
  DOT_STAGE?: 'disabled' | 'onboarding';
  CALLBACK_PREFIX?: string;
  CALLBACK_MODE?: 'pinned' | 'operator-front-door' | 'loopback';
};

export class Problem extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export function assert(condition: unknown, message = 'bad_request', status = 400): asserts condition {
  if (!condition) throw new Problem(status, message);
}
export const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export function only(o: Record<string, unknown>, keys: string[]) {
  assert(
    Object.keys(o).every((k) => keys.includes(k)),
    'unexpected_field',
  );
}
export const validId = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(s) && s !== 'owner';
export const uuid = (s: unknown): s is string =>
  typeof s === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
export function bodyText(v: unknown, n = 4000) {
  assert(
    typeof v === 'string' && v.trim() && v.length <= n && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v),
    'invalid_text',
  );
  return v.trim();
}
export const local = (env: Env) =>
  env.CALLBACK_MODE === 'loopback' && /^http:\/\/127\.0\.0\.1:[1-9]\d{1,4}$/.test(env.PUBLIC_ORIGIN);
export const dotOnboarding = (env: Env) => !local(env) && env.DOT_STAGE === 'onboarding';
export const dotConnectionEnabled = (env: Env) =>
  local(env) || dotOnboarding(env) || (!env.DOT_STAGE && env.DOT_CONNECT_ENABLED === true);
export const dotDeliveryEnabled = (env: Env) => dotConnectionEnabled(env) && !dotOnboarding(env);
export const agent = (env: Env, id: string) => env.BOTS.find((b) => b.id === id && b.kind === 'dot');
export function configured(env: Env) {
  const origin = env.PUBLIC_ORIGIN;
  try {
    return (
      !!origin &&
      new URL(origin).origin === origin &&
      (local(env) || (origin.startsWith('https://') && env.CALLBACK_MODE !== 'loopback')) &&
      /^[a-zA-Z0-9_-]{40,128}$/.test(env.OWNER_KEY) &&
      !!env.VAULT_KEY &&
      /^[A-Za-z0-9+/]{43}=$/.test(env.VAULT_KEY) &&
      atob(env.VAULT_KEY).length === 32 &&
      Array.isArray(env.BOTS) &&
      env.BOTS.length > 0 &&
      env.BOTS.length <= 16 &&
      env.BOTS.every(
        (b) =>
          validId(b.id) &&
          typeof b.label === 'string' &&
          b.label.trim() &&
          b.label.length <= 40 &&
          ['dot', 'muse', 'grok', 'orca'].includes(b.kind),
      ) &&
      new Set(env.BOTS.map((b) => b.id)).size === env.BOTS.length
    );
  } catch {
    return false;
  }
}

export const bytes = (value: string) => new TextEncoder().encode(value);
export const base64 = (b: Uint8Array | ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
export const url64 = (b: Uint8Array | ArrayBuffer) =>
  base64(b).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export const decode64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const random = () => url64(crypto.getRandomValues(new Uint8Array(32)));
export const digest = async (s: string) => url64(await crypto.subtle.digest('SHA-256', bytes(s)));
export function same(a: string, b: string) {
  const x = bytes(a),
    y = bytes(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}
export class Vault {
  readonly key: Promise<CryptoKey>;
  constructor(env: Env) {
    this.key = crypto.subtle.importKey('raw', decode64(env.VAULT_KEY), 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
  }
  async seal(aad: string, data: unknown) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: bytes(aad) },
      await this.key,
      bytes(JSON.stringify(data)),
    );
    return base64(iv) + '.' + base64(ciphertext);
  }
  async open<T>(aad: string, sealed: string): Promise<T> {
    const [iv, s] = sealed.split('.');
    const unsealed = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode64(iv), additionalData: bytes(aad) },
      await this.key,
      decode64(s),
    );
    return JSON.parse(new TextDecoder().decode(unsealed));
  }
}
export async function readText(r: Request | Response, max = 32768) {
  const reader = r.body?.getReader();
  if (!reader) return '';
  let count = 0,
    s = '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return s + decoder.decode();
      count += value.byteLength;
      assert(count <= max, 'too_large', 413);
      s += decoder.decode(value, { stream: true });
    }
  } catch (e) {
    void reader.cancel().catch(() => {});
    throw e;
  }
}
export async function jsonBody(request: Request) {
  assert(
    /^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || ''),
    'unsupported_type',
    415,
  );
  const text = await readText(request);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Problem(400, 'invalid_json');
  }
  assert(record(data));
  return data;
}
export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    },
  });
}
export const noBody = (status = 204) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
export function parseMentionIds(text: string) {
  return [
    ...new Set(
      [...text.matchAll(/(?:^|[^a-zA-Z0-9_+.-])@([a-zA-Z][a-zA-Z0-9_-]*)/g)].map((m) =>
        m[1].toLowerCase(),
      ),
    ),
  ].sort();
}
export const DAY = 86400000;
export const SCOPE = 'relay:messages';
export const EVENT = 'message.addressed';
