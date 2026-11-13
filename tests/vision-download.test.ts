import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import {
  createImageDownloader, downloadImage, isPublicImageAddress, VisionDownloadError,
  type DownloadLimits, type ImageAddress, type ImageDownloadDependencies,
  type ImageMediaType, type ImageRequest, type ImageRequestOptions, type ImageResponse,
  type VisionDownloadErrorCode,
} from '../src/vision/download.js';

// Every downloader in this suite has an injected resolver AND request. No public network,
// OneBot, SnowLuma, credentials, local TLS server, real timers, dependency or raster decoder.
class FakeClock implements NonNullable<ImageDownloadDependencies['clock']> {
  time = 0;
  sequence = 0;
  readonly timers = new Map<number, { at: number; callback: () => void }>();
  now(): number { return this.time; }
  setTimeout(callback: () => void, delayMs: number): () => void {
    const key = ++this.sequence;
    this.timers.set(key, { at: this.time + delayMs, callback });
    return () => { this.timers.delete(key); };
  }
  advance(ms: number): void {
    this.time += ms;
    for (const [key, timer] of [...this.timers]) {
      if (timer.at <= this.time) { this.timers.delete(key); timer.callback(); }
    }
  }
}
class FakeResponse implements ImageResponse {
  statusCode = 200;
  headers: ImageResponse['headers'] = { 'content-type': 'image/png' };
  chunks: readonly Uint8Array[] = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])];
  destroyed = 0;
  pulls = 0;
  returned = 0;
  stallAt: number | undefined;
  onNext: (() => void) | undefined;
  nextError: unknown;
  returnHangs = false;
  readonly errors: ((error: unknown) => void)[] = [];
  on(_event: 'error', listener: (error: unknown) => void): this { this.errors.push(listener); return this; }
  destroy(): this { this.destroyed++; return this; }
  error(error: unknown): void { for (const listener of this.errors) listener(error); }
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => {
        const index = this.pulls++;
        this.onNext?.();
        if (this.nextError !== undefined) return Promise.reject(this.nextError);
        if (index === this.stallAt) return new Promise(() => {});
        const chunk = this.chunks[index];
        return Promise.resolve(chunk === undefined ? { done: true, value: undefined } : { done: false, value: chunk });
      },
      return: () => {
        this.returned++;
        return this.returnHangs ? new Promise(() => {}) : Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}
class FakeRequest implements ImageRequest {
  ended = 0;
  destroyed = 0;
  readonly errors: ((error: unknown) => void)[] = [];
  constructor(private readonly onEnd: () => void) {}
  on(_event: 'error', listener: (error: unknown) => void): this { this.errors.push(listener); return this; }
  end(): this { this.ended++; this.onEnd(); return this; }
  destroy(): this { this.destroyed++; return this; }
  error(error: unknown): void { for (const listener of this.errors) listener(error); }
}
const limits: DownloadLimits = {
  allowedHosts: ['images.example.test'], maxImageBytes: 1024, maxMessageBytes: 2048,
  maxImages: 3, maxPixels: 1_000_000, maxDimension: 2048, timeoutMs: 100,
};
const imageUrl = 'https://images.example.test/original?key=fixture-secret';
function code(expected: VisionDownloadErrorCode): (error: unknown) => boolean {
  return error => error instanceof VisionDownloadError && error.code === expected
    && error.message === expected && !('cause' in error);
}
function harness(options: {
  resolve?: ImageDownloadDependencies['resolve'];
  response?: FakeResponse;
  onEnd?: (request: FakeRequest, deliver: (response: ImageResponse) => void) => void;
} = {}) {
  const clock = new FakeClock();
  const response = options.response ?? new FakeResponse();
  const requests: FakeRequest[] = [];
  const connections: ImageRequestOptions[] = [];
  const resolutions: string[] = [];
  const controller = new AbortController();
  let checks = 0;
  let authorized = true;
  const download = createImageDownloader({
    clock,
    resolve: hostname => {
      resolutions.push(hostname);
      return options.resolve ? options.resolve(hostname) : Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    },
    request: (connection, deliver) => {
      connections.push(connection);
      const req = new FakeRequest(() => options.onEnd ? options.onEnd(req, deliver) : deliver(response));
      requests.push(req); return req;
    },
  });
  const check = () => { checks++; if (!authorized) throw new Error('sensitive authorization detail'); };
  return {
    clock, response, requests, connections, resolutions, controller, download, check,
    run: (url = imageUrl, policy = limits) => download(url, policy, controller.signal, check),
    revoke: () => { authorized = false; }, checks: () => checks,
  };
}
// Flush a fixed number of promise continuations, never wait on wall-clock time.
async function microtasks(): Promise<void> { for (let index = 0; index < 8; index++) await Promise.resolve(); }
function lookupResult(options: ImageRequestOptions, all = false, family: 0 | 4 | 6 = 0): Promise<unknown> {
  return new Promise((resolve, reject) => options.lookup(options.hostname, { all, family }, (error, address, actualFamily) => {
    if (error) reject(error); else resolve({ address, family: actualFamily });
  }));
}

test('public API returns original MIME-screened bytes with direct verified HTTPS and no auth/cookies', async () => {
  assert.equal(typeof downloadImage, 'function');
  const h = harness();
  const result = await h.run();
  assert.deepEqual(result.data, h.response.chunks[0]);
  assert.equal(result.mediaType, 'image/png');
  const options = h.connections[0]!;
  assert.deepEqual(h.resolutions, ['images.example.test']);
  assert.equal(options.protocol, 'https:'); assert.equal(options.port, 443);
  assert.equal(options.method, 'GET'); assert.equal(options.hostname, 'images.example.test');
  assert.equal(options.path, '/original?key=fixture-secret');
  assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false);
  assert.equal(options.maxHeaderSize, 16_384);
  assert.deepEqual(options.headers, { Accept: 'image/jpeg, image/png, image/webp, image/gif', 'Accept-Encoding': 'identity' });
  assert.ok(Object.isFrozen(options.headers));
  assert.ok(h.checks() >= 8);
  assert.equal(h.requests[0]!.ended, 1); assert.ok(h.requests[0]!.destroyed > 0);
  assert.ok(h.response.destroyed > 0); assert.equal(h.clock.timers.size, 0);
});

test('strict HTTPS URL validation and exact lowercase allowlist reject before DNS or request', async () => {
  for (const url of [
    'http://images.example.test/x', 'file:///etc/passwd', 'https://user:secret@images.example.test/x',
    'https://@images.example.test/x', 'https://images.example.test:444/x',
    'https://images.example.test/x#secret', 'https://images.example.test/x#',
    'https://images.example.test.evil.test/x', 'https://evil.images.example.test/x',
    'https://images.example.test./x', ' https://images.example.test/x',
    'https://images.example.test/\nsecret', 'https://images.example.test\\@evil.test/x',
  ]) {
    const h = harness();
    await assert.rejects(h.run(url), error => error instanceof VisionDownloadError);
    assert.equal(h.resolutions.length, 0, url); assert.equal(h.requests.length, 0, url);
  }
  const h = harness();
  await assert.rejects(h.run(imageUrl, { ...limits, allowedHosts: ['Images.example.test'] }), code('INVALID_LIMITS'));
  await assert.rejects(h.run(imageUrl, { ...limits, allowedHosts: ['*.example.test'] }), code('INVALID_LIMITS'));
  await assert.rejects(h.run(imageUrl, { ...limits, allowedHosts: [] }), code('HOST_NOT_ALLOWED'));
  await h.run('HTTPS://IMAGES.EXAMPLE.TEST:443/x'); // canonical DNS hostname matches exactly
});

test('all numeric limits are positive safe integers and timer overflow is rejected', async () => {
  const h = harness();
  for (const key of ['maxImageBytes', 'maxMessageBytes', 'maxImages', 'maxPixels', 'maxDimension', 'timeoutMs'] as const) {
    for (const value of [0, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(h.run(imageUrl, { ...limits, [key]: value }), code('INVALID_LIMITS'));
    }
  }
  await assert.rejects(h.run(imageUrl, { ...limits, timeoutMs: 2_147_483_648 }), code('INVALID_LIMITS'));
  assert.equal(h.requests.length, 0); assert.equal(h.resolutions.length, 0);
});

test('IPv4 CIDR checks cover reserved ranges and non-naive prefix boundaries', () => {
  for (const address of [
    '0.1.2.3', '10.255.255.255', '100.64.0.0', '100.127.255.255', '127.42.1.1',
    '169.254.123.4', '172.16.0.0', '172.31.255.255', '192.0.0.9', '192.0.2.44',
    '192.31.196.1', '192.52.193.1', '192.88.99.1', '192.168.0.1', '192.175.48.1',
    '198.18.0.0', '198.19.255.255', '198.51.100.33', '203.0.113.1',
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    '127.1', '2130706433', '0x7f000001', '0177.0.0.1', '8.8.8.8 ',
  ]) assert.equal(isPublicImageAddress(address), false, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '100.63.255.255',
    '100.128.0.0', '172.15.255.255', '172.32.0.0', '198.17.255.255', '198.20.0.0']) {
    assert.equal(isPublicImageAddress(address), true, address);
  }
});

test('IPv6 rejects mapped/compatible, reserved, translation, tunnels, documentation and scoped addresses', () => {
  for (const address of [
    '::', '::1', '::ffff:127.0.0.1', '::FFFF:7f00:1', '0:0:0:0:0:ffff:a00:1',
    '::ffff:8.8.8.8', '::ffff:808:808', '::127.0.0.1', '64:ff9b::7f00:1',
    '64:ff9b:1::a00:1', '100::1', 'fc00::1', 'fd12::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:1ff::1',
    '2001:db8::1', '2001:0DB8:0:0:0:0:0:1', '2002:7f00:1::', '3ffe::1', '3fff::1', '3fff:fff::1',
    '5f00::1', '4000::1', '2001:4860:4860::8888%eth0', 'not-an-address',
  ]) assert.equal(isPublicImageAddress(address), false, address);
  for (const address of ['2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450:4009:822::200e']) {
    assert.equal(isPublicImageAddress(address), true, address);
  }
});

test('DNS validates every IPv4/IPv6 answer before request, including mixed public/private answers', async () => {
  const unsafe: readonly ImageAddress[][] = [
    [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
    [{ address: '2606:4700:4700::1111', family: 6 }, { address: '::ffff:a9fe:a9fe', family: 6 }],
    [{ address: '198.19.10.2', family: 4 }], [{ address: '2001:db8::1', family: 6 }],
    [{ address: '8.8.8.8', family: 6 }],
  ];
  for (const answers of unsafe) {
    const h = harness({ resolve: async () => answers });
    await assert.rejects(h.run(), code('UNSAFE_ADDRESS'));
    assert.equal(h.requests.length, 0); assert.equal(h.clock.timers.size, 0);
  }
  const empty = harness({ resolve: async () => [] });
  await assert.rejects(empty.run(), code('DNS_FAILED'));
  const failed = harness({ resolve: async () => { throw new Error('DNS detail fixture-secret'); } });
  await assert.rejects(failed.run(), code('DNS_FAILED'));
});

test('fixed lookup snapshots validated ALL answers and never resolves again (DNS rebinding)', async () => {
  const answers: ImageAddress[] = [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
  const lookups: unknown[] = [];
  let pendingLookups: Promise<void> | undefined;
  const h = harness({
    resolve: async () => answers,
    onEnd: (_req, deliver) => {
      // Simulate DNS records changing immediately after the first validated resolution.
      answers[0] = { address: '127.0.0.1', family: 4 };
      pendingLookups = (async () => {
        lookups.push(await lookupResult(h.connections[0]!, true));
        lookups.push(await lookupResult(h.connections[0]!, false, 4));
        lookups.push(await lookupResult(h.connections[0]!, false, 6));
        deliver(h.response);
      })();
    },
  });
  await h.run(); await pendingLookups;
  assert.deepEqual(lookups, [
    { address: [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }], family: undefined },
    { address: '93.184.216.34', family: 4 }, { address: '2606:4700:4700::1111', family: 6 },
  ]);
  assert.equal(h.resolutions.length, 1);
});

test('fixed lookup refuses an unexpected host or unavailable family without DNS fallback', async () => {
  for (const mismatch of ['host', 'family'] as const) {
    let checked: Promise<void> | undefined;
    const h = harness({ onEnd: () => {
      const options = h.connections[0]!;
      const pending = new Promise((resolve, reject) => options.lookup(
        mismatch === 'host' ? 'other.example.test' : options.hostname,
        { all: true, family: mismatch === 'family' ? 6 : 0 },
        (error, value) => error ? reject(error) : resolve(value),
      ));
      checked = assert.rejects(pending, code('DNS_FAILED'));
    } });
    await assert.rejects(h.run(), code('DNS_FAILED')); await checked;
    assert.equal(h.resolutions.length, 1); assert.ok(h.requests[0]!.destroyed > 0);
  }
});

test('IP literal URLs are public-only even when explicitly allowlisted; numeric aliases cannot bypass', async () => {
  for (const [host, authority] of [
    ['127.0.0.1', '2130706433'], ['127.0.0.1', '0x7f000001'], ['[::ffff:7f00:1]', '[::ffff:127.0.0.1]'],
    ['[2001:db8::1]', '[2001:db8::1]'],
  ]) {
    const h = harness();
    await assert.rejects(h.run(`https://${authority}/x`, { ...limits, allowedHosts: [host!] }), code('UNSAFE_ADDRESS'));
    assert.equal(h.requests.length, 0); assert.equal(h.resolutions.length, 0);
  }
  const h = harness();
  await h.run('https://8.8.8.8/x', { ...limits, allowedHosts: ['8.8.8.8'] });
  assert.equal(h.resolutions.length, 0); assert.equal(h.connections[0]!.hostname, '8.8.8.8');
});

test('redirect and non-200 bodies are never read, followed, or leaked', async () => {
  for (const statusCode of [301, 302, 303, 307, 308, 400, 401, 403, 500]) {
    const response = new FakeResponse(); response.statusCode = statusCode;
    response.headers = { location: 'http://127.0.0.1/fixture-secret', 'content-type': 'text/html' };
    response.chunks = [Buffer.from('private upstream error fixture-secret')];
    const h = harness({ response });
    await assert.rejects(h.run(), code(statusCode < 400 ? 'REDIRECT' : 'HTTP_STATUS'));
    assert.equal(response.pulls, 0); assert.ok(response.destroyed > 0);
    assert.equal(h.requests.length, 1); assert.equal(h.resolutions.length, 1);
  }
});

test('MIME, identity encoding and matching magic are required; SVG/HTML/mismatches reject before host', async () => {
  for (const [headers, bytes, expected] of [
    [{ 'content-type': 'text/html' }, '<html>fixture-secret', 'UNSUPPORTED_MEDIA_TYPE'],
    [{ 'content-type': 'image/svg+xml' }, '<svg/>', 'UNSUPPORTED_MEDIA_TYPE'],
    [{}, 'GIF89a', 'UNSUPPORTED_MEDIA_TYPE'],
    [{ 'content-type': ['image/png', 'text/html'] }, 'GIF89a', 'UNSUPPORTED_MEDIA_TYPE'],
    [{ 'content-type': 'image/png', 'content-encoding': 'gzip' }, 'GIF89a', 'UNSUPPORTED_MEDIA_TYPE'],
    [{ 'content-type': 'image/png' }, '<html>fixture-secret', 'INVALID_IMAGE'],
    [{ 'content-type': 'image/jpeg' }, 'GIF89a', 'INVALID_IMAGE'],
    [{ 'content-type': 'image/gif' }, '', 'INVALID_IMAGE'],
    [{ 'content-type': 'image/png' }, '\x89PNG', 'INVALID_IMAGE'],
  ] as const) {
    const response = new FakeResponse(); response.headers = headers; response.chunks = [Buffer.from(bytes, 'latin1')];
    const h = harness({ response });
    await assert.rejects(h.run(), code(expected));
    if (expected === 'UNSUPPORTED_MEDIA_TYPE') assert.equal(response.pulls, 0);
  }
  // ASCII decoding must not mask high bits and accidentally accept spoofed GIF/WEBP signatures.
  const response = new FakeResponse(); response.headers = { 'content-type': 'image/gif' };
  response.chunks = [Buffer.from([...Buffer.from('GIF89a')].map(value => value | 0x80))];
  await assert.rejects(harness({ response }).run(), code('INVALID_IMAGE'));
});

test('all four image types accept split magic only as pre-decode screening, not full raster validation', async () => {
  const signatures: readonly [ImageMediaType, Buffer][] = [
    ['image/jpeg', Buffer.from([255, 216, 255])],
    ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
    ['image/gif', Buffer.from('GIF89a')],
    ['image/webp', Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')],
  ];
  for (const [type, bytes] of signatures) {
    const response = new FakeResponse(); response.headers = { 'content-type': `${type.toUpperCase()}; charset=binary` };
    response.chunks = [...bytes].map(value => Buffer.from([value]));
    const result = await harness({ response }).run(imageUrl, { ...limits, maxPixels: 1, maxDimension: 1 });
    assert.equal(result.mediaType, type); assert.deepEqual(result.data, bytes);
    // These intentionally truncated byte strings are NOT valid complete images. The host
    // MUST reject them during actual decode and enforce pixels/dimensions/frame limits there.
  }
});

test('content-length fails closed and byte streaming cap works without trusting length', async () => {
  for (const length of ['1025', '999999999999999999999999', '-1', '1.5', '11, 11']) {
    const response = new FakeResponse(); response.headers = { 'content-type': 'image/png', 'content-length': length };
    const h = harness({ response });
    await assert.rejects(h.run(), code(/^\d+$/.test(length) ? 'TOO_LARGE' : 'INVALID_RESPONSE'));
    assert.equal(response.pulls, 0);
  }
  const response = new FakeResponse();
  response.chunks = [response.chunks[0]!, Buffer.alloc(6), Buffer.from('must never be pulled')];
  const h = harness({ response });
  await assert.rejects(h.run(imageUrl, { ...limits, maxImageBytes: 16 }), code('TOO_LARGE'));
  assert.equal(response.pulls, 2); assert.ok(response.destroyed > 0); assert.equal(response.returned, 1);
  const messageCap = harness();
  await assert.rejects(messageCap.run(imageUrl, { ...limits, maxMessageBytes: 10 }), code('TOO_LARGE'));
});

test('exact byte boundary succeeds; declared-length truncation is rejected', async () => {
  const h = harness();
  h.response.headers = { 'content-type': 'image/png', 'content-length': '11' };
  const result = await h.run(imageUrl, { ...limits, maxImageBytes: 11 });
  assert.equal(result.data.length, 11);
  const truncated = harness(); truncated.response.headers = { 'content-type': 'image/png', 'content-length': '12' };
  await assert.rejects(truncated.run(), code('INVALID_RESPONSE'));
});

test('absolute deadline covers stalled DNS and discards late DNS without opening a request', async () => {
  let finish!: (answers: readonly ImageAddress[]) => void;
  const h = harness({ resolve: () => new Promise(resolve => { finish = resolve; }) });
  const failed = assert.rejects(h.run(), code('TIMEOUT'));
  h.clock.advance(100); await failed;
  finish([{ address: '93.184.216.34', family: 4 }]); await microtasks();
  assert.equal(h.requests.length, 0); assert.equal(h.clock.timers.size, 0);
});

test('absolute deadline covers request/TLS/header wait and destroys late responses', async () => {
  let deliver!: (response: ImageResponse) => void;
  const h = harness({ onEnd: (_req, callback) => { deliver = callback; } });
  const failed = assert.rejects(h.run(), code('TIMEOUT'));
  await microtasks(); assert.equal(h.requests.length, 1);
  h.clock.advance(100); await failed;
  assert.ok(h.requests[0]!.destroyed > 0);
  deliver(h.response); assert.ok(h.response.destroyed > 0); assert.equal(h.response.pulls, 0);
});

test('one deadline includes DNS + streaming, not a reset-on-chunk inactivity timeout', async () => {
  const response = new FakeResponse(); response.stallAt = 1; response.returnHangs = true;
  const h = harness({ response, resolve: async () => { h.clock.advance(60); return [{ address: '93.184.216.34', family: 4 }]; } });
  const failed = assert.rejects(h.run(), code('TIMEOUT'));
  await microtasks(); assert.equal(response.pulls, 2);
  h.clock.advance(40); await failed;
  assert.ok(response.destroyed > 0); assert.equal(response.returned, 1);
  assert.equal(h.clock.timers.size, 0);
});

test('already aborted, DNS abort, stream abort and arbitrary abort reasons are fixed-code cancellation', async () => {
  const pre = harness(); pre.controller.abort(new Error('fixture-secret'));
  await assert.rejects(pre.run(), code('ABORTED')); assert.equal(pre.resolutions.length, 0);
  const dns = harness({ resolve: () => new Promise(() => {}) });
  const dnsFailed = assert.rejects(dns.run(), code('ABORTED'));
  dns.controller.abort('fixture-secret'); await dnsFailed; assert.equal(dns.requests.length, 0);
  const stream = harness(); stream.response.stallAt = 0;
  const streamFailed = assert.rejects(stream.run(), code('ABORTED'));
  await microtasks(); stream.controller.abort({ url: imageUrl }); await streamFailed;
  assert.ok(stream.requests[0]!.destroyed > 0); assert.ok(stream.response.destroyed > 0);
  assert.equal(stream.clock.timers.size, 0);
});

test('authorization rechecked after DNS, before submit, after stream await and before returning', async () => {
  const dns = harness({ resolve: async () => { dns.revoke(); return [{ address: '93.184.216.34', family: 4 }]; } });
  await assert.rejects(dns.run(), code('AUTHORIZATION_CHANGED')); assert.equal(dns.requests.length, 0);
  const stream = harness(); stream.response.onNext = () => stream.revoke();
  await assert.rejects(stream.run(), code('AUTHORIZATION_CHANGED'));
  assert.equal(stream.response.pulls, 1); assert.ok(stream.response.destroyed > 0);
  const final = harness();
  final.response.onNext = () => { if (final.response.pulls === 2) final.revoke(); };
  await assert.rejects(final.run(), code('AUTHORIZATION_CHANGED'));
  assert.equal(final.response.pulls, 2);
  // The final check before req.end() is independent of creation of the request handle.
  let effects = 0;
  let allowed = true;
  const download = createImageDownloader({
    clock: new FakeClock(), resolve: async () => [{ address: '8.8.8.8', family: 4 }],
    request: () => { allowed = false; return new FakeRequest(() => { effects++; }); },
  });
  await assert.rejects(download(imageUrl, limits, new AbortController().signal, () => { if (!allowed) throw new Error('secret'); }), code('AUTHORIZATION_CHANGED'));
  assert.equal(effects, 0);
});

test('request/stream/TLS errors, check failures and abort reasons cannot expose URL/body/secret causes', async () => {
  const secret = `sensitive body, auth cookie and URL ${imageUrl}`;
  const cases = [
    harness({ resolve: async () => { throw new Error(secret); } }),
    harness({ onEnd: request => request.error(new Error(secret)) }),
    harness(), harness(),
  ];
  cases[2]!.response.nextError = new Error(secret);
  cases[3]!.revoke();
  for (const h of cases) {
    await assert.rejects(h.run(), error => {
      assert.ok(error instanceof VisionDownloadError);
      const exposed = `${String(error)} ${JSON.stringify(error)} ${error.stack}`;
      assert.ok(!exposed.includes('fixture-secret')); assert.ok(!exposed.includes('sensitive body'));
      assert.ok(!exposed.includes('https://')); assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(h.clock.timers.size, 0);
  }
  const forged = new VisionDownloadError('not-a-fixed-code' as VisionDownloadErrorCode);
  assert.equal(forged.code, 'NETWORK'); assert.equal(forged.message, 'NETWORK');
});

test('synchronous deadline checks catch delayed timer dispatch after DNS', async () => {
  const clock = new FakeClock(); let requests = 0;
  const download = createImageDownloader({
    clock,
    resolve: async () => { clock.time = 101; return [{ address: '8.8.8.8', family: 4 }]; },
    request: () => { requests++; return new FakeRequest(() => {}); },
  });
  await assert.rejects(download(imageUrl, limits, new AbortController().signal, () => {}), code('TIMEOUT'));
  assert.equal(requests, 0); assert.equal(clock.timers.size, 0);
});
