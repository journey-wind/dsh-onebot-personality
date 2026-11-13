import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  captureDiagnostic, sanitizeDiagnostic, DIAGNOSTIC_PHASES, DIAGNOSTIC_STAGES, DSH_SETUP_STEPS,
  type DiagnosticContext, type ErrorDiagnostic, type DiagnosticCapture,
} from '../src/runtime/diagnostics.js';

const context: DiagnosticContext = { phase: 'stream', stage: 'reply', cancelled: false, deadlineExceeded: false };
const missingCapture: DiagnosticCapture = {
  version: 1, valueType: 'object', isError: false, messageType: 'undefined', stackType: 'undefined', stackEnabled: true, completed: true,
};

function noLeak(value: ErrorDiagnostic, secrets: readonly string[]): void {
  const { stack, ...nonStackFields } = value;
  const json = JSON.stringify(nonStackFields);
  for (const secret of secrets) assert.ok(!json.includes(secret), `must not contain ${secret}`);
}

test('capture preserves controlled context/type/network/status without copying exception objects', () => {
  const error = Object.assign(new TypeError('connection failed'), {
    code: 'ECONNRESET', status: 503, cause: { code: 'SECRET', status: 401 },
    body: 'PRIVATE', request: 'PRIVATE', config: 'PRIVATE', arbitrary: 'PRIVATE',
    constructor: { name: 'SECRET' },
  });
  const details = captureDiagnostic(error, { ...context, replyId: randomUUID(), internalType: 'StageError', internalCode: 'reply:provider-or-authorization-error' });
  assert.equal(details.errorType, 'TypeError');
  assert.equal(details.networkCode, 'ECONNRESET');
  assert.equal(details.httpStatus, 503);
  assert.equal(details.message, 'connection failed');
  assert.equal(details.internalType, 'StageError');
  assert.equal(details.internalCode, 'reply:provider-or-authorization-error');
  assert.equal(details.stack, error.stack);
  assert.equal(details.capture, undefined);
  noLeak(details, ['PRIVATE', 'SECRET', 'constructor']);
  for (const replyId of ['reply:fixture-1', 'r1', 'reader', '123e4567-e89b-12d3-a456-426614174000']) {
    assert.equal(captureDiagnostic(undefined, { ...context, replyId }).replyId, replyId);
  }
});

test('fixed stage/phase contract supports calls and online integration', () => {
  for (const phase of DIAGNOSTIC_PHASES) assert.equal(captureDiagnostic(null, { ...context, phase }).phase, phase);
  for (const stage of DIAGNOSTIC_STAGES) assert.equal(captureDiagnostic(null, { ...context, stage }).stage, stage);
  for (const setupStep of DSH_SETUP_STEPS) {
    const details = captureDiagnostic(null, { ...context, setupStep });
    assert.equal(details.setupStep, setupStep);
    assert.equal(sanitizeDiagnostic(details)!.setupStep, setupStep);
  }
  assert.equal(captureDiagnostic(null, { ...context, setupStep: 'PRIVATE\n' }).setupStep, undefined);
  const details = captureDiagnostic({ name: 'UntrustedConstructor', code: 'SECRET', status: '503' }, {
    ...context, stage: 'SECRET', phase: 'SECRET', replyId: 'reply:abc\n', internalType: 'SECRET', internalCode: 'code\n',
  });
  assert.deepEqual(details, { phase: 'unknown', cancelled: false, deadlineExceeded: false, errorType: 'Unknown', capture: missingCapture });
  for (const internalCode of ['code\r', 'code\u2028', 'https://secret', 'X'.repeat(193)]) {
    assert.equal(captureDiagnostic(null, { ...context, internalCode }).internalCode, undefined);
  }
  assert.equal(captureDiagnostic({ name: 'Error\n' }, context).errorType, 'Unknown');
});

test('network and status are restricted; at most three cause links and cycles are read', () => {
  for (const status of [99, 600, Infinity, NaN, 200.1, '429']) assert.equal(captureDiagnostic({ status }, context).httpStatus, undefined);
  for (const status of [100, 429, 599]) assert.equal(captureDiagnostic({ status }, context).httpStatus, status);
  assert.equal(captureDiagnostic({ statusCode: 502 }, context).httpStatus, 502);
  assert.equal(captureDiagnostic({ code: 'ECONNRESET\n' }, context).networkCode, undefined);
  const last = { name: 'TimeoutError', code: 'ETIMEDOUT', status: 504, cause: { code: 'EPIPE', status: 200 } };
  assert.equal(captureDiagnostic({ cause: { cause: { cause: last } } }, context).networkCode, 'ETIMEDOUT');
  assert.equal(captureDiagnostic({ cause: { cause: { cause: { cause: last } } } }, context).networkCode, undefined);
  const cyclic: { cause?: unknown; code: string } = { code: 'ENOTFOUND' }; cyclic.cause = cyclic;
  assert.equal(captureDiagnostic(cyclic, context).networkCode, 'ENOTFOUND');
});

test('hostile proxies/getters/coercions, primitive errors, context and options never throw', () => {
  const hostile = new Proxy({}, { get() { throw new Error('PRIVATE'); }, ownKeys() { throw new Error('PRIVATE'); } });
  const revoked = Proxy.revocable({}, {}); revoked.revoke();
  for (const error of [hostile, revoked.proxy, null, undefined, 42, Symbol('PRIVATE'), { toString() { throw new Error('PRIVATE'); } }]) {
    let details: ErrorDiagnostic | undefined;
    assert.doesNotThrow(() => { details = captureDiagnostic(error, hostile as DiagnosticContext, hostile); });
    const failedRead = error === hostile || error === revoked.proxy;
    assert.deepEqual(details, { phase: 'unknown', cancelled: false, deadlineExceeded: false, errorType: 'Unknown', capture: {
      ...missingCapture, valueType: error === null ? null : typeof error,
      isError: error === revoked.proxy ? 'read-failed' : false,
      messageType: failedRead ? 'read-failed' : 'undefined', stackType: failedRead ? 'read-failed' : 'undefined',
      ...(failedRead ? { failureStep: 'error-fields' } : {}),
    } });
  }
  assert.equal(captureDiagnostic('plain failure', context).message, 'plain failure');
  const error = Object.create(null);
  for (const field of ['name', 'message', 'stack', 'cause', 'status', 'statusCode', 'code', 'constructor']) {
    Object.defineProperty(error, field, { get() { throw new Error('PRIVATE'); } });
  }
  assert.doesNotThrow(() => captureDiagnostic(error, context, { includeStack: true }));
  assert.deepEqual(captureDiagnostic(error, context).capture, {
    ...missingCapture, messageType: 'read-failed', stackType: 'read-failed', failureStep: 'error-fields',
  });
  assert.equal(sanitizeDiagnostic(hostile as ErrorDiagnostic), undefined);
  assert.equal(sanitizeDiagnostic(revoked.proxy as ErrorDiagnostic), undefined);
});

test('known secrets and sensitive texts redact literal and common encoded variants before truncation', () => {
  const secret = 's3cr3t/+ with spaces';
  const sensitive = 'private user prose';
  const variants = [secret, encodeURIComponent(secret), encodeURIComponent(secret).toLowerCase(), encodeURIComponent(encodeURIComponent(secret)),
    encodeURI(secret), new URLSearchParams({ v: secret }).toString().slice(2), Buffer.from(secret).toString('base64'), Buffer.from(secret).toString('base64url'), sensitive];
  const details = captureDiagnostic(new Error(variants.join(' | ')), context, { knownSecrets: [secret], sensitiveTexts: [sensitive] });
  noLeak(details, variants);
  const crossing = captureDiagnostic(new Error('x'.repeat(1018) + secret + 'tail'), context, { knownSecrets: [secret] });
  assert.ok(crossing.message!.length <= 1024);
  assert.ok(!crossing.message!.includes('s3cr3t'));
  const overlap = captureDiagnostic(new Error('shared-LONG-tail shared'), context, { knownSecrets: ['shared', 'shared-LONG-tail'] });
  noLeak(overlap, ['LONG-tail', 'shared']);
  const multiline = 'private\nsecond line';
  noLeak(captureDiagnostic(new Error(JSON.stringify(multiline)), context, { sensitiveTexts: [multiline] }), ['second line', 'private']);
});

test('common credentials, complete URLs, structured payload tails and log controls are removed', () => {
  const messages = [
    'failed Bearer VERY_PRIVATE_AUTH', 'failed Basic VERY_PRIVATE_AUTH', 'api_key=VERY_PRIVATE_KEY',
    'password: "VERY_PRIVATE_PASSWORD"', 'sk-proj-abcdefghijklmnopqrst', 'eyJhbGciOiJIUzI1NiJ9.eyJwcml2YXRlIjoxfQ.signature',
    'fetch https://user:pass@example.invalid/private?token=PRIVATE_URL', 'fetch wss://example.invalid/PRIVATE_URL',
    'failed {"request":{"headers":{"x":"PRIVATE_BODY"}},"later":"PRIVATE_TAIL"}',
    'failed prompt = PRIVATE_PROMPT\nnext PRIVATE_TAIL', 'messages: [{"content":"PRIVATE_MESSAGES"}]',
    'payload: {"field":"PRIVATE_PAYLOAD"}', 'config: {"field":"PRIVATE_CONFIG"}',
  ];
  const forbidden = ['VERY_PRIVATE', 'abcdefghijklmnopqrst', 'eyJhbGci', 'PRIVATE_', 'user:pass', 'example.invalid'];
  for (const message of messages) noLeak(captureDiagnostic(new Error(message), context), forbidden);
  const details = captureDiagnostic(new Error('line\nforged\r\n\u001b[31m\u2028\u2029\u202eend\n'), context);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202e]/u.test(details.message!));
  assert.equal(details.message, details.message!.trim());
  assert.ok(captureDiagnostic(new Error('😀'.repeat(1024)), context).message!.length <= 1024);
});

test('stack defaults on and retains the complete original string unless explicitly disabled', () => {
  const error = { name: 'Error', message: 'safe failure', stack: [
    'Error: PRIVATE_MESSAGE', 'RAW_PRIVATE_CUSTOM',
    '    at privateFunction (/home/private-user/project/calls.ts:123:9)',
    '    at C:\\Users\\private-user\\project\\online.js:44:5',
    '    at fn (file:///home/private-user/a.mjs:1:2)',
    '    at fn (https://private.invalid/a.js?token=PRIVATE:1:2)',
    '    at functionWithParameters(PRIVATE) (/secret/b.js:3:4)',
    ...Array.from({ length: 8 }, (_, n) => `    at fn (/home/private-user/frame${n}.ts:1:2)`),
    'PRIVATE'.repeat(1024), '\u001b[31mCUSTOM_PRIVATE\u2028',
  ].join('\r\n') };
  assert.equal(captureDiagnostic(error, context).stack, error.stack);
  const details = captureDiagnostic(error, context, { includeStack: true, knownSecrets: ['PRIVATE'], sensitiveTexts: ['private-user'] });
  assert.equal(details.stack, error.stack);
  assert.equal(captureDiagnostic(error, context, { includeStack: false }).stack, undefined);
  noLeak(details, ['PRIVATE', 'private-user', '/home', 'C:', 'privateFunction', 'functionWithParameters', 'private.invalid']);
  const secretStack = 'Error: x\n    at fn (/path/secret.ts:1:2)';
  assert.equal(captureDiagnostic({ stack: secretStack }, context,
    { knownSecrets: ['secret.ts'] }).stack, secretStack);
  assert.equal(sanitizeDiagnostic(details)!.stack, error.stack);
  assert.equal(captureDiagnostic({ stack: '', cause: { stack: 'cause stack' } }, context).stack, '');
  assert.equal(sanitizeDiagnostic({ ...details, stack: '' })!.stack, '');
  assert.equal(captureDiagnostic({ stack: 42, cause: { stack: secretStack } }, context).stack, secretStack);
  assert.equal(captureDiagnostic({ cause: { stack: secretStack } }, context, { includeStack: false }).stack, undefined);
  assert.equal(sanitizeDiagnostic({ ...details, stack: 42 } as unknown as ErrorDiagnostic)!.stack, undefined);
});

test('sanitize copies verified fields, re-cleans messages, preserves raw stacks and rejects malformed required fields', () => {
  const injected = {
    ...context, errorType: 'TypeError', replyId: 'reply:fixture', internalType: 'StageError', internalCode: 'reply:deadline',
    networkCode: 'SECRET_NETWORK', httpStatus: 600, message: 'Bearer PRIVATE_AUTH\nforged',
    stack: 'Error: PRIVATE\n    at fn (/home/private-user/calls.ts:1:2)\nCUSTOM_PRIVATE',
    request: { secret: 'PRIVATE' }, toJSON() { throw new Error('must not serialize'); },
  };
  const clean = sanitizeDiagnostic(injected)!;
  assert.deepEqual(clean, {
    ...context, errorType: 'TypeError', replyId: 'reply:fixture', internalType: 'StageError', internalCode: 'reply:deadline',
    message: '[REDACTED_AUTH] forged', stack: injected.stack,
  });
  assert.notEqual(clean, injected);
  noLeak(clean, ['PRIVATE', 'SECRET_NETWORK', 'private-user', 'request', 'toJSON']);
  for (const changed of [{ phase: 'stream\n' }, { errorType: 'ArbitraryClass' }, { cancelled: 'yes' }, { deadlineExceeded: undefined }]) {
    assert.equal(sanitizeDiagnostic({ ...injected, ...changed } as ErrorDiagnostic), undefined);
  }
  const withInvalidOptional = sanitizeDiagnostic({ ...injected, replyId: 'url://secret', stage: 'stream\n', internalType: 'Untrusted', internalCode: 'SECRET\n' })!;
  assert.equal(withInvalidOptional.replyId, undefined);
  assert.equal(withInvalidOptional.stage, undefined);
  assert.equal(withInvalidOptional.internalType, undefined);
  assert.equal(withInvalidOptional.internalCode, undefined);
});

test('arbitrary unlabelled prose is not claimed to be a detectable secret', () => {
  const prose = 'arbitrary unlabelled private prose';
  assert.equal(captureDiagnostic(new Error(prose), context).message, prose);
  assert.equal(captureDiagnostic(new Error(prose), context, { sensitiveTexts: [prose] }).message, '[REDACTED]');
});

test('missing stack metadata distinguishes root types, absent values and explicit disable without reading twice', () => {
  assert.deepEqual(captureDiagnostic({ name: 'Error' }, context).capture, missingCapture);
  assert.deepEqual(captureDiagnostic(null, context).capture, { ...missingCapture, valueType: null });
  assert.deepEqual(captureDiagnostic('thrown string', context).capture, { ...missingCapture, valueType: 'string', messageType: 'string' });
  for (const [stack, stackType] of [[42, 'number'], [null, null], [{ private: 'PRIVATE' }, 'object']] as const) {
    assert.deepEqual(captureDiagnostic({ message: null, stack }, context).capture, { ...missingCapture, messageType: null, stackType });
  }
  let messageReads = 0; let stackReads = 0;
  const error = { get message() { messageReads++; return 'safe'; }, get stack() { stackReads++; throw new Error('PRIVATE_GETTER'); } };
  const details = captureDiagnostic(error, context);
  assert.deepEqual(details.capture, { ...missingCapture, messageType: 'string', stackType: 'read-failed', failureStep: 'stack-read' });
  assert.equal(details.message, 'safe');
  assert.equal(messageReads, 1); assert.equal(stackReads, 1);
  const disabled = captureDiagnostic(error, context, { includeStack: false });
  assert.deepEqual(disabled.capture, { ...missingCapture, messageType: 'string', stackType: 'not-read', stackEnabled: false });
  assert.equal(messageReads, 2); assert.equal(stackReads, 1);
  noLeak(details, ['PRIVATE_GETTER']);
});

test('read-failed message/cause and revoked instanceof remain best effort and expose no thrown contents', () => {
  let messageReads = 0; let stackReads = 0;
  const error = {
    get message() { messageReads++; throw new Error('PRIVATE_MESSAGE_GETTER'); },
    get stack() { stackReads++; return 42; },
    get cause() { throw new Error('PRIVATE_CAUSE_GETTER'); },
  };
  const details = captureDiagnostic(error, context);
  assert.deepEqual(details.capture, { ...missingCapture, messageType: 'read-failed', stackType: 'number', failureStep: 'error-fields' });
  assert.equal(messageReads, 1); assert.equal(stackReads, 1);
  const cause = captureDiagnostic({ get cause() { throw new Error('PRIVATE_CAUSE'); } }, context);
  assert.deepEqual(cause.capture, { ...missingCapture, failureStep: 'cause-read' });
  noLeak(details, ['PRIVATE']); noLeak(cause, ['PRIVATE']);
});

test('interrupted message or secrets capture still retains the original stack and failure step', () => {
  let messageReads = 0; let stackReads = 0;
  const error = new Error('safe');
  Object.defineProperties(error, {
    message: { get() { messageReads++; return 'safe'; } },
    stack: { get() { stackReads++; return 'ORIGINAL_STACK'; } },
  });
  const secrets = captureDiagnostic(error, context, { knownSecrets: ['\ud800'] });
  assert.deepEqual(secrets.capture, { ...missingCapture, isError: true, messageType: 'not-read', stackType: 'string', completed: false, failureStep: 'secrets' });
  assert.equal(secrets.stack, 'ORIGINAL_STACK');
  assert.equal(messageReads, 0); assert.equal(stackReads, 1);
  const text = 'safe';
  const original = String.prototype.split;
  String.prototype.split = function (this: string, ...args: Parameters<typeof original>) {
    if (String(this) === text) throw new Error('PRIVATE_MESSAGE_CLEAN');
    return original.apply(this, args);
  } as typeof original;
  let details: ErrorDiagnostic;
  try { details = captureDiagnostic(error, context, { knownSecrets: ['known'] }); }
  finally { String.prototype.split = original; }
  assert.deepEqual(details!.capture, { ...missingCapture, isError: true, messageType: 'string', stackType: 'string', completed: false, failureStep: 'message-clean' });
  assert.equal(details!.stack, 'ORIGINAL_STACK');
  assert.equal(sanitizeDiagnostic(details!)!.stack, 'ORIGINAL_STACK');
  assert.equal(messageReads, 1); assert.equal(stackReads, 2);
  noLeak(secrets, ['PRIVATE']); noLeak(details!, ['PRIVATE']);
});

test('long encoded Chinese text is redacted without building oversized regular expressions', () => {
  const sensitive = '测试。'.repeat(1000);
  const encoded = encodeURIComponent(sensitive);
  const twice = encodeURIComponent(encoded);
  const error = new Error(`failed ${sensitive} ${encoded.toLowerCase()} ${twice.toLowerCase()} tail`);
  const details = captureDiagnostic(error, context, { sensitiveTexts: [sensitive] });
  assert.equal(details.message, 'failed [REDACTED] [REDACTED] [REDACTED] tail');
  assert.equal(details.stack, error.stack);
  assert.equal(details.capture, undefined);
  noLeak(details, [sensitive, encoded, twice]);
});

test('sanitize whitelists capture fields, drops malformed metadata and retains only controlled setup steps', () => {
  const source = { ...context, errorType: 'Error', setupStep: 'agent-create', capture: {
    ...missingCapture, failureStep: 'stack-read', private: 'PRIVATE', toJSON() { throw new Error('PRIVATE'); },
  } };
  const clean = sanitizeDiagnostic(source as ErrorDiagnostic)!;
  assert.deepEqual(clean, { ...context, setupStep: 'agent-create', errorType: 'Error', capture: { ...missingCapture, failureStep: 'stack-read' } });
  assert.notEqual(clean.capture, source.capture);
  noLeak(clean, ['PRIVATE', 'private', 'toJSON']);
  for (const changed of [{ version: 2 }, { valueType: 'PRIVATE' }, { isError: 'PRIVATE' }, { messageType: 'PRIVATE' },
    { stackType: 'PRIVATE' }, { completed: 'yes' }, { stackEnabled: undefined }]) {
    const details = sanitizeDiagnostic({ ...source, capture: { ...source.capture, ...changed } } as unknown as ErrorDiagnostic)!;
    assert.equal(details.capture, undefined);
  }
  assert.deepEqual(sanitizeDiagnostic({ ...source, capture: { ...source.capture, failureStep: 'PRIVATE' } } as unknown as ErrorDiagnostic)!.capture, missingCapture);
  assert.equal(sanitizeDiagnostic({ ...source, setupStep: 'PRIVATE' } as ErrorDiagnostic)!.setupStep, undefined);
  assert.equal(sanitizeDiagnostic({ ...source, capture: new Proxy({}, { get() { throw new Error('PRIVATE'); } }) } as ErrorDiagnostic)!.capture, undefined);
  assert.equal(sanitizeDiagnostic({ ...source, stack: 'raw stack' } as ErrorDiagnostic)!.capture, undefined);
  assert.deepEqual(sanitizeDiagnostic({ ...source, stack: 'raw stack', capture: { ...source.capture, completed: false } } as ErrorDiagnostic)!.capture,
    { ...missingCapture, completed: false, failureStep: 'stack-read' });
});
