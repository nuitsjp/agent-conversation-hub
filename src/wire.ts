import { assert, bytes } from './core';

// Minimal, single-use HTTP/1.1 exchange. No connection reuse, compression,
// proxies or redirect following. Only a short ASCII JSON echo is consumed.
export function requestBytes(url: URL, headers: Record<string, string>, body: string) {
  const lines = [
    'POST ' + url.pathname + url.search + ' HTTP/1.1',
    'Host: ' + url.hostname,
    'Connection: close',
    'Accept-Encoding: identity',
    'Content-Length: ' + bytes(body).length,
    ...Object.entries(headers).map(([k, v]) => k + ': ' + v),
  ];
  assert(
    lines.every((line) => /^[\x20-\x7e]+$/.test(line)),
    'bad_header',
  );
  return bytes(lines.join('\r\n') + '\r\n\r\n' + body);
}
export function parseReply(input: string, done: boolean, verify: boolean) {
  const split = input.indexOf('\r\n\r\n');
  if (split < 0) return;
  const lines = input.slice(0, split).split('\r\n');
  const status = Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(lines.shift()!)?.[1]);
  assert(status >= 200 && status < 600, 'bad_status');
  if (!verify || status >= 300) return { status, body: '' };
  const body = input.slice(split + 4);
  const lengths = lines.filter((s) => /^content-length:/i.test(s));
  const enc = lines.filter((s) => /^transfer-encoding:/i.test(s));
  assert(lengths.length + enc.length <= 1, 'ambiguous_response');
  if (enc.length) {
    assert(/^transfer-encoding:\s*chunked\s*$/i.test(enc[0]), 'unsupported_encoding');
    let i = 0,
      result = '';
    for (;;) {
      const end = body.indexOf('\r\n', i);
      if (end < 0) return;
      const n = body.slice(i, end).split(';')[0];
      assert(/^[0-9a-f]{1,8}$/i.test(n), 'invalid_chunk');
      const size = parseInt(n, 16);
      assert(result.length + size <= 4096, 'oversized_reply');
      i = end + 2;
      if (i + size + 2 > body.length) return;
      assert(body.slice(i + size, i + size + 2) === '\r\n', 'invalid_chunk');
      if (size === 0) return { status, body: result };
      result += body.slice(i, i + size);
      i += size + 2;
    }
  }
  if (lengths.length) {
    const n = Number(/^content-length:\s*(\d+)\s*$/i.exec(lengths[0])?.[1]);
    assert(n <= 4096, 'oversized_reply');
    if (body.length >= n) return { status, body: body.slice(0, n) };
  } else if (done) {
    assert(body.length <= 4096, 'oversized_reply');
    return { status, body };
  }
}
