import test from 'node:test';
import assert from 'node:assert/strict';
import { Context, Logger } from '@deepseek-ai/cordis';
import type { Message } from '@deepseek-ai/cordis';
import { createErrorReporter, reportError } from '../src/runtime/error-log.js';
import { captureDiagnostic, type ErrorDiagnostic } from '../src/runtime/diagnostics.js';

function fixture() {
  const records: unknown[][] = [];
  const report = createErrorReporter({ error: (...args: unknown[]) => { records.push(args); } });
  return { report, records };
}

test('error reporter delivers ordered structured errors through the named Cordis logger', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const messages: Message[] = [];
  ctx.logger.exporter({ export: message => { messages.push(message); } });
  const report = createErrorReporter(ctx.logger('onebot-personality'));
  assert.equal(messages.length, 0);
  const codes = ['SOCKET_ERROR', 'AUTH_FAILED', 'reply:deadline', ...Array.from({ length: 30 }, (_, n) => `failure-${n}`)];
  const startedAt = Date.now();
  for (const code of codes) assert.equal(report('onebot-client', code), undefined);
  assert.deepEqual(messages.map(message => message.args), codes.map(code => [{ component: 'onebot-client', code }]));
  for (const message of messages) {
    assert.equal(message.name, 'onebot-personality');
    assert.equal(message.type, 'error');
    assert.ok(message.ts >= startedAt && message.ts <= Date.now());
    assert.deepEqual(JSON.parse(Logger.format({ export() {} }, message)), message.args[0]);
  }
});

test('invalid identifiers and payload-shaped values are dropped without leaking or coercion', () => {
  const { report, records } = fixture();
  const untrusted = [
    '', 'https://example.invalid/private?token=SECRET', 'Bearer SECRET', 'chat message: private text',
    '错误聊天正文', 'code\nforged-entry', 'code\n', 'code\r', 'code\u2028',
    'Error: private failure\n    at private/path', '{"token":"SECRET"}', 'token=SECRET',
    'a'.repeat(193), null, undefined, 42,
    { message: 'SECRET', stack: 'SECRET', toString() { throw new Error('must-not-coerce'); } },
  ];
  for (const value of untrusted) {
    assert.doesNotThrow(() => report('runtime', value as string));
    assert.doesNotThrow(() => report(value as string, 'runtime-failed'));
  }
  for (const component of ['Uppercase', 'has_underscore', 'has:colon', 'bad--separator', 'a'.repeat(49)]) {
    report(component, 'runtime-failed');
  }
  assert.deepEqual(records, []);
  report('runtime', 'safe-code');
  assert.deepEqual(records, [[{ component: 'runtime', code: 'safe-code' }]]);
});

test('identifier length limits are inclusive', () => {
  const { report, records } = fixture();
  report('a'.repeat(48), 'A'.repeat(192));
  report('a'.repeat(49), 'rejected-component');
  report('runtime', 'A'.repeat(193));
  assert.deepEqual(records, [[{ component: 'a'.repeat(48), code: 'A'.repeat(192) }]]);
});

test('throwing logger/exporter is contained and subsequent reports still work without console fallback', t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const records: unknown[] = [];
  const stopFailing = ctx.logger.exporter({ export: () => { throw new Error('PRIVATE_EXPORTER'); } });
  ctx.logger.exporter({ export: message => { records.push(message.args[0]); } });
  t.mock.method(console, 'error', () => { assert.fail('must not fall back to console'); });
  const report = createErrorReporter(ctx.logger('onebot-personality'));
  assert.doesNotThrow(() => report('runtime', 'startup-failed'));
  stopFailing();
  report('runtime', 'next-failed');
  assert.deepEqual(records, [{ component: 'runtime', code: 'next-failed' }]);
});

test('reportError safely invokes optional diagnostics without changing caller control flow', () => {
  assert.doesNotThrow(() => reportError(undefined, 'runtime', 'startup-failed'));
  assert.doesNotThrow(() => reportError(() => { throw new Error('SECRET'); }, 'runtime', 'startup-failed'));
  const calls: string[][] = [];
  reportError((component, code) => { calls.push([component, code]); }, 'runtime', 'startup-failed');
  assert.deepEqual(calls, [['runtime', 'startup-failed']]);
});

test('diagnostics sanitize other fields but preserve full stack through both reporting boundaries', () => {
  const { report, records } = fixture();
  const error = Object.assign(new Error('failed Bearer PRIVATE_AUTH'), { code: 'ECONNRESET', status: 503 });
  error.stack = 'Error: failed Bearer PRIVATE_AUTH\n    at first (C:\\private\\calls.ts:12:3)\nCUSTOM_FRAME';
  const details = captureDiagnostic(error, {
    phase: 'stream', stage: 'reply', replyId: 'reply:fixture', cancelled: true, deadlineExceeded: false,
    internalType: 'StageError', internalCode: 'reply:provider-or-authorization-error',
  });
  const hostile = new Proxy({}, { get() { throw new Error('PRIVATE'); }, ownKeys() { throw new Error('PRIVATE'); } });
  reportError(report, 'online', 'reply:provider-or-authorization-error', details);
  report('online', 'reply:deadline', hostile as ErrorDiagnostic);
  report('runtime', 'startup-failed');
  details.message = 'PRIVATE_MUTATION';
  details.stack = 'MUTATED_STACK';
  assert.deepEqual(records, [
    [{ component: 'online', code: 'reply:provider-or-authorization-error', diagnostic: {
      phase: 'stream', cancelled: true, deadlineExceeded: false, replyId: 'reply:fixture', stage: 'reply',
      internalType: 'StageError', internalCode: 'reply:provider-or-authorization-error', errorType: 'Error',
      networkCode: 'ECONNRESET', httpStatus: 503, message: 'failed [REDACTED_AUTH]', stack: error.stack,
    } }],
    [{ component: 'online', code: 'reply:deadline' }],
    [{ component: 'runtime', code: 'startup-failed' }],
  ]);
});

test('reportError forwards a sanitized third argument only for valid details', () => {
  const calls: unknown[][] = [];
  const reporter = (...args: unknown[]) => { calls.push(args); };
  const details = captureDiagnostic(new Error('password=PRIVATE'), { phase: 'authorize', cancelled: false, deadlineExceeded: false });
  reportError(reporter, 'online', 'stable-code', details);
  assert.equal(calls[0]!.length, 3);
  assert.notEqual(calls[0]![2], details);
  assert.equal((calls[0]![2] as ErrorDiagnostic).message, '[REDACTED_CREDENTIAL]');
  assert.equal((calls[0]![2] as ErrorDiagnostic).stack, details.stack);
  reportError(reporter, 'online', 'stable-code', { ...details, phase: 'PRIVATE' });
  reportError(reporter, 'online', 'stable-code');
  assert.deepEqual(calls.slice(1), [['online', 'stable-code'], ['online', 'stable-code']]);
  assert.doesNotThrow(() => reportError(() => { throw new Error('PRIVATE'); }, 'online', 'stable-code', details));
});
