import test from 'node:test';
import assert from 'node:assert/strict';
import type { AttachmentErrorCode } from '@deepseek-ai/dsh-attachment';
import { imageFailureCode } from '../src/vision/failures.js';
import type { ImageFailurePhase } from '../src/vision/failures.js';

// Offline diagnostic values only: no model, network, attachment reads or profile changes.
const fallbacks = {
  preflight: 'image-preflight-failed',
  preparation: 'image-preparation-failed',
  pricing: 'image-pricing-failed',
  download: 'image-download-failed',
  decode: 'image-decode-failed',
  'attachment-save': 'attachment-unavailable',
} satisfies Record<ImageFailurePhase, string>;
const phases = Object.keys(fallbacks) as ImageFailurePhase[];
const stageCodes = [
  'image-capability-unavailable', 'image-pricing-invalid', 'image-pricing-changed',
  'snapshot-route-mismatch', 'input-budget-or-context-unobservable', 'authorization-invalid',
  'cancelled', 'deadline', 'call-budget', 'token-budget', 'dispatch-deferred',
  'quota-request-exceeds-window', 'image-token-budget', 'non-json-input',
  'images-require-router-or-reply', 'provider-or-authorization-error', 'data-after-finish',
  'unexpected-tool-call', 'inconsistent-text-block', 'output-byte-budget', 'incomplete-output',
  'missing-finish-or-empty-output', 'invalid-structured-output',
] as const;
const downloadCodes = [
  'INVALID_LIMITS', 'INVALID_URL', 'HOST_NOT_ALLOWED', 'UNSAFE_ADDRESS', 'DNS_FAILED',
  'NETWORK', 'HTTP_STATUS', 'REDIRECT', 'TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE',
  'INVALID_IMAGE', 'INVALID_RESPONSE', 'TIMEOUT', 'ABORTED', 'AUTHORIZATION_CHANGED',
] as const;
const imageCodes = [
  'invalid-image-or-pixels', 'normalized-image-too-large', 'host-media-type-unavailable',
  'image-processing-busy', 'image-storage-busy', 'attachment-policy-mismatch',
  'message-images-too-large', 'image-deadline', 'too-many-images', 'image-url-unavailable',
] as const;
// Known Host codes, checked against the installed public declaration (not a prefix rule).
const hostCodes = [
  'TOO_MANY_IMAGES', 'IMAGES_TOO_LARGE', 'UNSUPPORTED_IMAGE_TYPE', 'INVALID_IMAGE_BASE64',
  'INVALID_IMAGE', 'IMAGE_TYPE_MISMATCH', 'IMAGE_TOO_LARGE', 'IMAGE_TOO_MANY_PIXELS',
  'IMAGE_DIMENSION_TOO_LARGE', 'INVALID_FILE_BASE64', 'INVALID_ATTACHMENT_REF',
  'ATTACHMENT_CORRUPT', 'ATTACHMENT_WRITE_FAILED', 'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_READ_FAILED', 'ATTACHMENT_PROJECTION_UNSUPPORTED', 'ATTACHMENT_FILES_UNSUPPORTED',
] as const satisfies readonly AttachmentErrorCode[];
const lifecycleCodes = ['vision-attachments-unavailable', 'vision-attachments-revoked'] as const;

for (const [group, codes] of [
  ['StageError', stageCodes], ['VisionDownloadError', downloadCodes],
  ['VisionImageError/status', imageCodes], ['Host AttachmentError', hostCodes],
  ['attachment lifecycle', lifecycleCodes], ['fixed fallback', Object.values(fallbacks)],
] as const) {
  test(`preserves every known ${group} code exactly in every phase`, () => {
    for (const code of codes) for (const phase of phases) {
      const error = Object.assign(new Error('PRIVATE_MESSAGE https://private.test/?token=PRIVATE_TOKEN', {
        cause: new Error('PRIVATE_CAUSE'),
      }), { code });
      assert.equal(imageFailureCode(error, phase), code);
    }
  });
}

test('unknown values and malformed codes use the exact phase-specific fallback', () => {
  const malformedCodes: unknown[] = [
    undefined, null, true, false, 0, 42, 1n, Symbol('PRIVATE_TOKEN'),
    [], ['NETWORK'], {}, new String('NETWORK'), { toString: () => 'NETWORK' },
    () => 'NETWORK',
  ];
  const values: unknown[] = [
    undefined, null, true, 42, 1n, Symbol('PRIVATE_TOKEN'), '', 'NETWORK',
    'PRIVATE_TOKEN', 'https://private.test/image?token=PRIVATE_TOKEN',
    new Error('NETWORK'), new Error('PRIVATE_TOKEN'), {}, [],
    ...malformedCodes.map(code => ({ code })),
  ];
  for (const phase of phases) for (const value of values) {
    assert.equal(imageFailureCode(value, phase), fallbacks[phase]);
  }
});

test('unknown secret, URL, token and error-like code strings never survive', () => {
  const untrustedCodes = [
    'PRIVATE_TOKEN', 'sk-secret-api-token', 'Bearer private-credential',
    'https://private.test/image?token=PRIVATE_TOKEN', 'C:\\private\\image.png',
    'provider: PRIVATE_MESSAGE', '{"cause":"PRIVATE_CAUSE"}',
    'image-processing-failed', 'processing-failed', 'image-ready',
    'ATTACHMENT_NEW_UNKNOWN_CODE', 'IMAGE_NEW_UNKNOWN_CODE',
  ];
  for (const phase of phases) for (const code of untrustedCodes) {
    assert.equal(imageFailureCode({ code }, phase), fallbacks[phase]);
  }
});

test('known prefixes, suffixes, case changes, whitespace and embedded control characters are not trusted', () => {
  const knownCodes = [...stageCodes, ...downloadCodes, ...imageCodes, ...hostCodes, ...lifecycleCodes];
  for (const code of knownCodes) {
    const lookalikes = [
      `${code}:PRIVATE_TOKEN`, `${code}-PRIVATE_TOKEN`, `PRIVATE_TOKEN:${code}`,
      `${code} https://private.test/?token=PRIVATE_TOKEN`, ` ${code}`, `${code} `,
      `${code}\n`, `${code}\u0000PRIVATE_TOKEN`,
      code === code.toLowerCase() ? code.toUpperCase() : code.toLowerCase(),
    ];
    for (const lookalike of lookalikes) for (const phase of phases) {
      assert.equal(imageFailureCode({ code: lookalike }, phase), fallbacks[phase]);
    }
  }
});

test('throwing code accessors and proxies fall back without leaking their thrown value', () => {
  let getterReads = 0;
  const accessor = Object.defineProperty({}, 'code', { get() {
    getterReads++;
    throw new Error('https://private.test/?token=PRIVATE_TOKEN', { cause: 'PRIVATE_CAUSE' });
  } });
  const proxy = new Proxy({}, { get() { throw 'PRIVATE_TOKEN'; } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  for (const phase of phases) for (const value of [accessor, proxy, revoked.proxy]) {
    assert.equal(imageFailureCode(value, phase), fallbacks[phase]);
  }
  assert.equal(getterReads, phases.length);
});

test('only code is read, once; no message, cause, constructor or string coercion is consulted', () => {
  for (const code of ['NETWORK', 'PRIVATE_TOKEN']) {
    const reads: PropertyKey[] = [];
    const value = new Proxy({}, { get(_target, property) {
      reads.push(property);
      if (property === 'code') return code;
      throw new Error('PRIVATE_PROPERTY_ACCESS');
    } });
    assert.equal(imageFailureCode(value, 'download'), code === 'NETWORK' ? code : fallbacks.download);
    assert.deepEqual(reads, ['code']);
  }
  let coercions = 0;
  const hostileCode = {
    [Symbol.toPrimitive]() { coercions++; throw new Error('PRIVATE_COERCION'); },
    toString() { coercions++; throw new Error('PRIVATE_COERCION'); },
  };
  assert.equal(imageFailureCode({ code: hostileCode }, 'pricing'), fallbacks.pricing);
  assert.equal(coercions, 0);
});

test('does not extract a recognized code from message, cause, name or constructor', () => {
  for (const phase of phases) {
    const value = { message: 'NETWORK', cause: { code: 'NETWORK' }, name: 'NETWORK', constructor: { code: 'NETWORK' } };
    assert.equal(imageFailureCode(value, phase), fallbacks[phase]);
  }
});

test('code preservation is structural diagnostics, not a class or authorization check', () => {
  const inherited = Object.create({ code: 'authorization-invalid' }) as unknown;
  assert.equal(imageFailureCode(inherited, 'preflight'), 'authorization-invalid');
  assert.equal(imageFailureCode(Object.assign(() => {}, { code: 'vision-attachments-revoked' }), 'preflight'), 'vision-attachments-revoked');
  assert.equal(imageFailureCode({ code: 'authorization-valid' }, 'preflight'), fallbacks.preflight);
});
