import test from 'node:test';
import assert from 'node:assert/strict';
import type { ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { parseConfig, selectPersonality, STAGES } from '../src/config.js';
import { createSnapshot } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { CallBudget, DispatchDeferred, StageCaller, StageError } from '../src/llm/calls.js';
import type { CallContext } from '../src/llm/calls.js';
import type { ErrorDiagnostic } from '../src/runtime/diagnostics.js';

// Offline SDK doubles: no provider, network, profile, or attachment effects.
function context(overrides: Partial<CallContext> = {}) {
  const config = parseConfig({ vision: { enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.test'] } });
  const personality = selectPersonality(config, 'private', '123');
  const routes = Object.fromEntries(STAGES.map(stage => [stage, {
    provider: `p-${stage}`, model: `m-${stage}`, maxOutputTokens: 100, timeoutMs: 10_000,
  }])) as FiveRoutes;
  const records: Array<{ component: string; code: string; details?: ErrorDiagnostic }> = [];
  const ctx: CallContext = {
    snapshot: createSnapshot(config, personality, routes, 'diagnostics'),
    budget: new CallBudget(Date.now() + 10_000, 12, 1_000_000), signal: new AbortController().signal,
    authorize: async () => {}, replyId: 'reply:diagnostics',
    reportError: (component, code, details) => { records.push({ component, code, ...(details === undefined ? {} : { details }) }); },
    ...overrides,
  };
  return { ctx, records };
}

function fixture(outputs = ['{"ok":true}'], streamFailure?: unknown) {
  let calls = 0;
  const llm: Pick<LlmRuntime, 'prepareCall'> = {
    prepareCall: async config => ({
      config, context: { contextWindow: 1_000_000 }, inputModalities: ['text', 'image'], adapterDefaults: {},
      retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      stream: async function* (): AsyncIterable<StreamChunk> {
        const text = outputs[Math.min(calls++, outputs.length - 1)]!;
        if (streamFailure !== undefined) throw streamFailure;
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  };
  return { llm, caller: new StageCaller(llm), calls: () => calls };
}

function fixed(code: string) {
  return (error: unknown) => {
    assert.ok(error instanceof StageError);
    assert.equal(error.code, code);
    assert.equal(error.message, `reply:${code}`);
    assert.equal(error.cause, undefined);
    assert.equal(String(error).includes('PRIVATE'), false);
    return true;
  };
}

function nonStackFields(details: ErrorDiagnostic | undefined) {
  if (!details) return details;
  const { stack, ...fields } = details;
  return fields;
}

function diagnostic(records: ReturnType<typeof context>['records'], phase: string, code: string) {
  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(record.component, 'llm');
  assert.equal(record.code, `reply:${code}`);
  assert.ok(record.details);
  assert.equal(record.details.stage, 'reply');
  assert.equal(record.details.phase, phase);
  assert.equal(record.details.replyId, 'reply:diagnostics');
  assert.equal(record.details.internalCode, code);
  assert.equal(record.details.internalType, 'StageError');
  return record.details;
}

for (const phase of ['authorize', 'validate'] as const) {
  test(`${phase} first catch preserves original diagnostics once, not its StageError wrapper`, async () => {
    const original = Object.assign(new TypeError('PRIVATE_KEY PRIVATE_SYSTEM {"text":"PRIVATE_PAYLOAD"}'), {
      cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET', status: 503 }),
    });
    original.stack = `TypeError: PRIVATE_KEY\n    at first (C:\\private\\calls.ts:12:3)`;
    const { ctx, records } = context({
      // Before authorization, payload serialization is forbidden; callers provide already-known sensitive text.
      diagnosticOptions: { knownSecrets: ['PRIVATE_KEY'], sensitiveTexts: ['PRIVATE_PAYLOAD'], includeStack: true },
      ...(phase === 'authorize' ? { authorize: async () => { throw original; } }
        : { validateLive: () => { throw original; } }),
    });
    await assert.rejects(fixture().caller.text('reply', 'PRIVATE_SYSTEM', { text: 'PRIVATE_PAYLOAD' }, ctx), fixed('authorization-invalid'));
    const details = diagnostic(records, phase, 'authorization-invalid');
    assert.equal(details.errorType, 'TypeError');
    assert.equal(details.internalType, 'StageError');
    assert.equal(details.networkCode, 'ECONNRESET');
    assert.equal(details.httpStatus, 503);
    assert.equal(details.stack, original.stack);
    assert.equal(details.cancelled, false);
    assert.equal(details.deadlineExceeded, false);
    assert.equal(JSON.stringify(nonStackFields(details)).includes('PRIVATE'), false);
  });
}

for (const phase of ['prepare', 'stream'] as const) {
  test(`${phase} catches original provider failures while only generic business code escapes`, async () => {
    const original = Object.assign(new Error('PRIVATE_CREDENTIAL connection failed'), { code: 'ETIMEDOUT', statusCode: 504 });
    const f = fixture(undefined, phase === 'stream' ? original : undefined);
    const caller = phase === 'prepare' ? new StageCaller({ prepareCall: async () => { throw original; } }) : f.caller;
    const { ctx, records } = context({ diagnosticOptions: { knownSecrets: ['PRIVATE_CREDENTIAL'] } });
    await assert.rejects(caller.text('reply', 'system', {}, ctx), fixed('provider-or-authorization-error'));
    const details = diagnostic(records, phase, 'provider-or-authorization-error');
    assert.equal(details.networkCode, 'ETIMEDOUT');
    assert.equal(details.httpStatus, 504);
    assert.equal(details.deadlineExceeded, false); // A network timeout is not our deadline.
    assert.equal(details.stack, original.stack);
    assert.equal(JSON.stringify(nonStackFields(details)).includes('PRIVATE'), false);
  });
}

test('budget and quota phases preserve stable refusal codes', async () => {
  const exhausted = context({ budget: new CallBudget(Date.now() + 10_000, 0, 1_000_000) });
  await assert.rejects(fixture().caller.text('reply', 'system', {}, exhausted.ctx), fixed('call-budget'));
  const budget = diagnostic(exhausted.records, 'budget', 'call-budget');
  assert.equal(budget.internalType, 'StageError');
  const quota = context({ beforeDispatch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } });
  await assert.rejects(fixture().caller.text('reply', 'system', {}, quota.ctx), fixed('provider-or-authorization-error'));
  assert.equal(diagnostic(quota.records, 'quota', 'provider-or-authorization-error').networkCode, 'ECONNREFUSED');
});

test('normal DispatchDeferred admission does not produce a diagnostic', async () => {
  const deferred = new DispatchDeferred('reply', Date.now() + 100);
  const { ctx, records } = context({ beforeDispatch: async () => { throw deferred; } });
  await assert.rejects(fixture().caller.text('reply', 'system', {}, ctx), error => error === deferred);
  assert.equal(records.length, 0);
});

test('early deadline is recorded even without controller setup', async () => {
  const { ctx, records } = context({ deadlineAt: Date.now() - 1 });
  const f = fixture();
  await assert.rejects(f.caller.text('reply', 'system', {}, ctx), fixed('deadline'));
  const details = diagnostic(records, 'budget', 'deadline');
  assert.equal(details.cancelled, false);
  assert.equal(details.deadlineExceeded, true);
  assert.equal(f.calls(), 0);
});

test('upstream cancellation is not mislabeled as deadline expiration', async () => {
  const controller = new AbortController();
  const original = Object.assign(new Error('PRIVATE_CANCEL'), { code: 'ECONNRESET' });
  controller.abort(original);
  const { ctx, records } = context({ signal: controller.signal, diagnosticOptions: { knownSecrets: ['PRIVATE_CANCEL'] } });
  await assert.rejects(fixture().caller.text('reply', 'system', {}, ctx), fixed('cancelled'));
  const details = diagnostic(records, 'authorize', 'cancelled');
  assert.equal(details.cancelled, true);
  assert.equal(details.deadlineExceeded, false);
  assert.equal(details.networkCode, 'ECONNRESET');
});

test('internal deadline abort records deadline rather than user cancellation', async () => {
  const { ctx, records } = context({ authorize: () => new Promise<void>(() => {}) });
  ctx.deadlineAt = Date.now() + 30;
  await assert.rejects(fixture().caller.text('reply', 'system', {}, ctx), fixed('deadline'));
  const details = diagnostic(records, 'authorize', 'deadline');
  assert.equal(details.cancelled, false);
  assert.equal(details.deadlineExceeded, true);
});

test('image pricing captures the adapter error before its fixed wrapper', async () => {
  const image: ImageBlock = { type: 'image', attachment: {
    attachmentId: 'a'.repeat(64) as ImageBlock['attachment']['attachmentId'], mediaType: 'image/png', width: 16, height: 16, bytes: 100,
  } };
  const f = fixture();
  const caller = new StageCaller({ ...f.llm, imageRequestPricing: () => {
    throw Object.assign(new TypeError('PRIVATE_PRICING'), { code: 'EPIPE' });
  } }, 131_072, () => epoch);
  const epoch = {};
  const { ctx, records } = context({ images: [image], imageTokenReserve: 10_000,
    diagnosticOptions: { knownSecrets: ['PRIVATE_PRICING'] } });
  await assert.rejects(caller.text('reply', 'system', {}, ctx), fixed('image-pricing-invalid'));
  const details = diagnostic(records, 'image-pricing', 'image-pricing-invalid');
  assert.equal(details.errorType, 'TypeError');
  assert.equal(details.networkCode, 'EPIPE');
  assert.equal(details.internalType, 'StageError');
  assert.equal(f.calls(), 0);
});

test('JSON parse and schema catches record each attempt without extra retry or raw output outside stacks', async () => {
  const outputs = ['PRIVATE_NOT_JSON', '{"answer":"PRIVATE_ANSWER"}'];
  const f = fixture(outputs);
  const { ctx, records } = context({ diagnosticOptions: { includeStack: true } });
  await assert.rejects(f.caller.structured('reply', 'PRIVATE_SYSTEM', { text: 'PRIVATE_TASK' }, value => {
    throw Object.assign(new RangeError(`invalid schema ${JSON.stringify(value)}`), { cause: { code: 'EPIPE' } });
  }, ctx), fixed('invalid-structured-output'));
  assert.equal(f.calls(), 2);
  assert.equal(ctx.budget.calls, 2);
  assert.equal(records.length, 2);
  assert.deepEqual(records.map(record => record.code), ['reply:invalid-structured-output', 'reply:invalid-structured-output']);
  assert.deepEqual(records.map(record => record.details?.phase), ['structured-parse', 'validate']);
  assert.equal(records[0]!.details?.errorType, 'SyntaxError');
  assert.equal(records[1]!.details?.errorType, 'RangeError');
  assert.equal(records[1]!.details?.networkCode, 'EPIPE');
  assert.equal(JSON.stringify(records.map(record => ({ ...record, details: nonStackFields(record.details) }))).includes('PRIVATE'), false);
});

test('provider echoes of nested string leaves are redacted without revisiting payload getters', async () => {
  const secret = 'PRIVATE_NESTED_LEAF';
  let reads = 0;
  const data = { get nested() { reads++; return [{ detail: secret }]; } };
  const original = new Error(`connection failed near ${secret}`);
  const f = fixture(undefined, original);
  const { ctx, records } = context();
  await assert.rejects(f.caller.text('reply', 'system', data, ctx), fixed('provider-or-authorization-error'));
  const details = diagnostic(records, 'stream', 'provider-or-authorization-error');
  assert.equal(reads, 1);
  assert.equal(details.stack, original.stack);
  assert.equal(JSON.stringify(nonStackFields(details)).includes(secret), false);
  assert.match(details.message!, /REDACTED/u);
});

test('schema diagnostics redact output string leaves even when parser error omits JSON framing', async () => {
  const secret = 'PRIVATE_SCHEMA_LEAF';
  const f = fixture([JSON.stringify({ nested: [{ secret }] })]);
  const { ctx, records } = context();
  await assert.rejects(f.caller.structured('reply', 'system', {}, () => {
    throw new RangeError(`schema rejected ${secret}`);
  }, ctx), fixed('invalid-structured-output'));
  assert.equal(f.calls(), 2);
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.details?.internalType, 'StageError');
    assert.equal(JSON.stringify(nonStackFields(record.details)).includes(secret), false);
    assert.match(record.details!.message!, /REDACTED/u);
  }
});

test('successful repair keeps a diagnostic only for the first invalid attempt', async () => {
  const f = fixture(['not JSON', '{"ok":true}']);
  const { ctx, records } = context();
  assert.deepEqual(await f.caller.structured('reply', 'system', {}, value => value, ctx), { ok: true });
  assert.equal(records.length, 1);
  assert.equal(records[0]!.details?.phase, 'structured-parse');
  assert.equal(f.calls(), 2);
});

test('throwing diagnostic reporters never replace fixed errors or interrupt repair', async () => {
  const { ctx } = context({ reportError: () => { throw new Error('PRIVATE_REPORTER'); } });
  const provider = new StageCaller({ prepareCall: async () => { throw new Error('PRIVATE_PROVIDER'); } });
  await assert.rejects(provider.text('reply', 'system', {}, ctx), fixed('provider-or-authorization-error'));
  const f = fixture(['not JSON', '{}']);
  assert.deepEqual(await f.caller.structured('reply', 'system', {}, value => value, ctx), {});
  assert.equal(f.calls(), 2);
});
