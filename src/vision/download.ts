import { Buffer } from 'node:buffer';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { performance } from 'node:perf_hooks';

export interface DownloadLimits {
  readonly allowedHosts: readonly string[];
  readonly maxImageBytes: number;
  readonly maxMessageBytes: number;
  readonly maxImages: number;
  /** HOST attachment decoding/normalization MUST enforce this; magic bytes do not measure pixels. */
  readonly maxPixels: number;
  readonly timeoutMs: number;
  /** HOST attachment decoding/normalization MUST enforce this, including animated images. */
  readonly maxDimension: number;
}
export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
export interface DownloadedImage { readonly data: Uint8Array; readonly mediaType: ImageMediaType }
const errorCodes = [
  'INVALID_LIMITS', 'INVALID_URL', 'HOST_NOT_ALLOWED', 'UNSAFE_ADDRESS', 'DNS_FAILED',
  'NETWORK', 'HTTP_STATUS', 'REDIRECT', 'TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE',
  'INVALID_IMAGE', 'INVALID_RESPONSE', 'TIMEOUT', 'ABORTED', 'AUTHORIZATION_CHANGED',
] as const;
export type VisionDownloadErrorCode = typeof errorCodes[number];
/** Fixed codes ONLY: no URL, body, DNS/TLS message, cancellation reason, credentials or cause. */
export class VisionDownloadError extends Error {
  override readonly name = 'VisionDownloadError';
  readonly code: VisionDownloadErrorCode;
  constructor(code: VisionDownloadErrorCode) {
    const safe = errorCodes.includes(code) ? code : 'NETWORK';
    super(safe); this.code = safe;
  }
}
function fail(code: VisionDownloadErrorCode): never { throw new VisionDownloadError(code); }

export interface ImageAddress { readonly address: string; readonly family: 4 | 6 }
export interface ImageResponse extends AsyncIterable<Uint8Array> {
  readonly statusCode?: number | undefined;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  destroy(): unknown;
}
export interface ImageRequest {
  on(event: 'error', listener: (error: unknown) => void): unknown;
  end(): unknown;
  destroy(): unknown;
}
/** Explicit direct HTTPS transport; no global agent/proxy, auth, cookies, redirect or retry port. */
export interface ImageRequestOptions {
  readonly protocol: 'https:';
  readonly hostname: string;
  readonly port: 443;
  readonly path: string;
  readonly method: 'GET';
  readonly headers: Readonly<Record<string, string>>;
  readonly lookup: LookupFunction;
  readonly rejectUnauthorized: true;
  readonly agent: false;
  readonly maxHeaderSize: number;
}
export interface ImageDownloadDependencies {
  /** Resolve ALL answers in one call. Every answer is validated before opening any socket. */
  readonly resolve: (hostname: string) => Promise<readonly ImageAddress[]>;
  /** Must not deliver a response before end(); must destroy the underlying socket on destroy(). */
  readonly request: (options: ImageRequestOptions, response: (value: ImageResponse) => void) => ImageRequest;
  readonly clock?: {
    now(): number;
    /** Must schedule (not invoke inline); cancellation is idempotent. */
    setTimeout(callback: () => void, delayMs: number): () => void;
  };
}
const systemClock: NonNullable<ImageDownloadDependencies['clock']> = {
  now: () => performance.now(),
  setTimeout(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};
const defaultDependencies: ImageDownloadDependencies = {
  resolve: async hostname => {
    const answers = await lookup(hostname, { all: true, verbatim: true });
    return answers.map(answer => {
      if (answer.family !== 4 && answer.family !== 6) fail('DNS_FAILED');
      return { address: answer.address, family: answer.family };
    });
  },
  request: (options, response) => request(options, response),
};

const blockedV4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];
function ipv4Number(address: string): number {
  return address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
}
const v4Ranges = blockedV4.map(([base, bits]) => ({
  base: ipv4Number(base), size: 2 ** (32 - bits),
}));
/**
 * Conservative public-unicast policy, not a string-prefix/private-address heuristic.
 * IPv6 is limited to global unicast 2000::/3, excluding protocol assignments, documentation
 * and 6to4. All mapped/compatible IPv4, NAT64, scoped, local, multicast and reserved IPv6
 * outside global unicast are rejected (even a mapped public IPv4 address is not accepted).
 */
export function isPublicImageAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    return !v4Ranges.some(range => value >= range.base && value < range.base + range.size);
  }
  if (family !== 6 || address.includes('%')) return false;
  // A dotted tail cannot occur within the accepted global-unicast ranges; reject it outright.
  if (address.includes('.')) return false;
  const [left = '', right] = address.toLowerCase().split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const words = (right === undefined ? head : [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail])
    .map(word => Number.parseInt(word, 16));
  const first = words[0]!; const second = words[1]!;
  if (first < 0x2000 || first > 0x3fff) return false;
  if (first === 0x2001 && second < 0x0200) return false; // IETF special-purpose 2001::/23
  if (first === 0x2001 && second === 0x0db8) return false; // documentation
  if (first === 0x2002) return false; // 6to4 embeds IPv4 and can tunnel to private endpoints
  if (first === 0x3ffe) return false; // decommissioned/reserved 6bone
  if (first === 0x3fff && second < 0x1000) return false; // documentation 3fff::/20
  return true;
}
function validHost(host: string): boolean {
  if (!host || host.length > 253 || host !== host.toLowerCase() || host.endsWith('.')) return false;
  if (host.startsWith('[') && host.endsWith(']')) return isIP(host.slice(1, -1)) === 6;
  return host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
function validateLimits(limits: DownloadLimits): { hosts: ReadonlySet<string>; bytes: number; timeout: number } {
  const numbers = [limits.maxImageBytes, limits.maxMessageBytes, limits.maxImages,
    limits.maxPixels, limits.timeoutMs, limits.maxDimension];
  if (numbers.some(value => !Number.isSafeInteger(value) || value < 1)
    || limits.timeoutMs > 2_147_483_647 || !Array.isArray(limits.allowedHosts)
    || limits.allowedHosts.some(host => typeof host !== 'string' || !validHost(host))) fail('INVALID_LIMITS');
  return { hosts: new Set(limits.allowedHosts), bytes: Math.min(limits.maxImageBytes, limits.maxMessageBytes), timeout: limits.timeoutMs };
}
function validateUrl(input: string, hosts: ReadonlySet<string>): URL {
  if (typeof input !== 'string' || input.length > 16_384 || !/^https:\/\//i.test(input)
    || /[\u0000-\u0020\u007f\\#]/.test(input)) fail('INVALID_URL');
  let url: URL;
  try { url = new URL(input); } catch { fail('INVALID_URL'); }
  // Checking the raw authority also rejects empty credentials (https://@host).
  const authority = input.slice(input.indexOf('//') + 2).split(/[/?#]/, 1)[0]!;
  if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443')
    || url.username || url.password || authority.includes('@') || url.hash || !validHost(url.hostname)) fail('INVALID_URL');
  if (!hosts.has(url.hostname)) fail('HOST_NOT_ALLOWED');
  return url;
}
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) { void pending.catch(() => {}); onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {});
  });
}
function mediaType(headers: ImageResponse['headers']): ImageMediaType {
  const raw = headers['content-type'];
  if (typeof raw !== 'string') fail('UNSUPPORTED_MEDIA_TYPE');
  const type = raw.split(';', 1)[0]!.trim().toLowerCase();
  if (type !== 'image/jpeg' && type !== 'image/png' && type !== 'image/webp' && type !== 'image/gif') fail('UNSUPPORTED_MEDIA_TYPE');
  const encoding = headers['content-encoding'];
  if (encoding !== undefined && (typeof encoding !== 'string' || encoding.trim().toLowerCase() !== 'identity')) fail('UNSUPPORTED_MEDIA_TYPE');
  return type;
}
const signatureBytes: Readonly<Record<ImageMediaType, number>> = {
  'image/jpeg': 3, 'image/png': 8, 'image/webp': 12, 'image/gif': 6,
};
function matchesMagic(data: Uint8Array, type: ImageMediaType): boolean {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  switch (type) {
    case 'image/jpeg': return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'));
    case 'image/webp': return bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP';
  }
}

/**
 * Test seam for trusted transport adapters; production callers should use downloadImage.
 * Returns ORIGINAL, UNDECODED bytes. MIME+magic is only an early nonimage filter, NOT raster
 * validation. The HOST must decode/normalize, enforce maxPixels/maxDimension (all frames),
 * and enforce cumulative maxImages/maxMessageBytes for the current authorized message.
 * This single-image operation enforces min(maxImageBytes, maxMessageBytes); it has no state,
 * cache, OneBot client/token, filesystem writes, logger, cookie jar or content persistence.
 */
export function createImageDownloader(dependencies: ImageDownloadDependencies): (
  url: string, limits: DownloadLimits, signal: AbortSignal, check: () => void,
) => Promise<DownloadedImage> {
  const clock = dependencies.clock ?? systemClock;
  return async (input, limits, signal, check) => {
    const policy = validateLimits(limits);
    const url = validateUrl(input, policy.hosts);
    const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
    const controller = new AbortController();
    const deadline = clock.now() + policy.timeout;
    let req: ImageRequest | undefined;
    let res: ImageResponse | undefined;
    let iterator: AsyncIterator<Uint8Array> | undefined;
    let finished = false;
    const destroy = () => {
      try { res?.destroy(); } catch { /* transport cleanup must not leak an error */ }
      try { req?.destroy(); } catch { /* transport cleanup must not leak an error */ }
    };
    const abort = (code: VisionDownloadErrorCode) => {
      if (!controller.signal.aborted) controller.abort(new VisionDownloadError(code));
      destroy();
    };
    const onAbort = () => abort('ABORTED');
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const cancelTimer = clock.setTimeout(() => abort('TIMEOUT'), policy.timeout);
    const checkpoint = () => {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (signal.aborted) fail('ABORTED');
      if (clock.now() >= deadline) fail('TIMEOUT');
      try { check(); } catch { fail('AUTHORIZATION_CHANGED'); }
      if (signal.aborted) fail('ABORTED');
      if (controller.signal.aborted) throw controller.signal.reason;
      if (clock.now() >= deadline) fail('TIMEOUT');
    };
    try {
      checkpoint();
      let answers: readonly ImageAddress[];
      try {
        // IP literals need no DNS, but follow exactly the same public-address validation below.
        answers = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) as 4 | 6 }]
          : await abortable(dependencies.resolve(hostname), controller.signal);
      } catch {
        checkpoint(); fail('DNS_FAILED');
      }
      checkpoint();
      if (!Array.isArray(answers) || answers.length === 0) fail('DNS_FAILED');
      if (answers.some(answer => (answer.family !== 4 && answer.family !== 6)
        || isIP(answer.address) !== answer.family || !isPublicImageAddress(answer.address))) fail('UNSAFE_ADDRESS');
      // Snapshot validated answers. Never call DNS again or expose the resolver to the socket.
      const fixed = answers.map(answer => ({ address: answer.address, family: answer.family }));
      const pinnedLookup: LookupFunction = (requestedHost, options, callback) => {
        try {
          checkpoint();
          if (requestedHost !== hostname) fail('DNS_FAILED');
          const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
          const candidates = fixed.filter(answer => !family || answer.family === family);
          if (!candidates.length) fail('DNS_FAILED');
          if (options.all) callback(null, candidates.map(answer => ({ ...answer })));
          else callback(null, candidates[0]!.address, candidates[0]!.family);
        } catch (error) {
          const code = error instanceof VisionDownloadError ? error.code : 'DNS_FAILED';
          abort(code); callback(new VisionDownloadError(code), []);
        }
      };
      let receive!: (value: ImageResponse) => void;
      const received = new Promise<ImageResponse>(resolve => { receive = resolve; });
      checkpoint();
      req = dependencies.request({
        protocol: 'https:', hostname, port: 443, path: url.pathname + url.search, method: 'GET',
        headers: Object.freeze({ Accept: 'image/jpeg, image/png, image/webp, image/gif', 'Accept-Encoding': 'identity' }),
        lookup: pinnedLookup, rejectUnauthorized: true, agent: false, maxHeaderSize: 16_384,
      }, incoming => {
        incoming.on('error', () => { if (!finished) abort('NETWORK'); });
        if (finished || controller.signal.aborted) { incoming.destroy(); return; }
        res = incoming;
        try { checkpoint(); receive(incoming); }
        catch (error) { abort(error instanceof VisionDownloadError ? error.code : 'NETWORK'); }
      });
      req.on('error', () => { if (!finished) abort('NETWORK'); });
      checkpoint(); req.end();
      const response = await abortable(received, controller.signal);
      checkpoint();
      const status = response.statusCode;
      if (status !== undefined && status >= 300 && status < 400) fail('REDIRECT');
      if (status !== 200) fail('HTTP_STATUS');
      const type = mediaType(response.headers);
      const lengthHeader = response.headers['content-length'];
      let length: number | undefined;
      if (lengthHeader !== undefined) {
        if (typeof lengthHeader !== 'string' || !/^\d+$/.test(lengthHeader)) fail('INVALID_RESPONSE');
        length = Number(lengthHeader);
        if (!Number.isSafeInteger(length) || length > policy.bytes) fail('TOO_LARGE');
      }
      // Geometric contiguous storage avoids unbounded per-chunk object overhead (e.g. 1-byte chunks).
      let data = Buffer.alloc(0);
      const prefix = Buffer.alloc(signatureBytes[type]);
      let prefixLength = 0;
      let total = 0;
      iterator = response[Symbol.asyncIterator]();
      for (;;) {
        checkpoint();
        const item = await abortable(iterator.next(), controller.signal);
        checkpoint();
        if (item.done) break;
        const chunk = item.value;
        if (!(chunk instanceof Uint8Array)) fail('INVALID_RESPONSE');
        if (chunk.byteLength > policy.bytes - total) fail('TOO_LARGE');
        total += chunk.byteLength;
        const part = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        prefixLength += part.copy(prefix, prefixLength, 0, prefix.length - prefixLength);
        if (prefixLength === prefix.length && !matchesMagic(prefix, type)) fail('INVALID_IMAGE');
        if (total > data.length) {
          const next = Buffer.alloc(Math.min(policy.bytes, Math.max(total, data.length * 2, 65_536)));
          data.copy(next, 0, 0, total - part.length); data = next;
        }
        part.copy(data, total - part.length);
      }
      if (prefixLength < prefix.length || !matchesMagic(prefix, type)) fail('INVALID_IMAGE');
      if (length !== undefined && length !== total) fail('INVALID_RESPONSE');
      checkpoint();
      return { data: data.subarray(0, total), mediaType: type };
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof VisionDownloadError) throw error;
      throw new VisionDownloadError('NETWORK');
    } finally {
      finished = true;
      cancelTimer(); signal.removeEventListener('abort', onAbort);
      destroy();
      controller.abort(new VisionDownloadError('ABORTED'));
      // A transport ignoring cancellation must not extend our absolute deadline.
      try { void Promise.resolve(iterator?.return?.()).catch(() => {}); } catch { /* best effort */ }
    }
  };
}

export const downloadImage = createImageDownloader(defaultDependencies);
