import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions, ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { parseConfig, selectPersonality, STAGES } from '../src/config.js';
import { createSnapshot } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { CallBudget, StageCaller, StageError, FALLBACK_IMAGE_TOKENS_PER_IMAGE, estimateNativeImageTokens, estimateTextTokens } from '../src/llm/calls.js';
import type { CallContext, ImageStage } from '../src/llm/calls.js';

// Offline SDK-shaped doubles only: no attachment reads, network, providers or profile changes.
const image: ImageBlock = { type: 'image', attachment: {
  attachmentId: 'a'.repeat(64) as ImageBlock['attachment']['attachmentId'],
  mediaType: 'image/png', width: 32, height: 16, bytes: 100,
} };
const stages = ['router', 'reply'] as const;
type Prepared = Awaited<ReturnType<LlmRuntime['prepareCall']>>;
type Projection = LlmRuntime['imageRequestTarget'];
function context(overrides: Partial<CallContext> = {}, routerConsent = true): CallContext {
  const config = parseConfig({ vision: { enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.test'] } });
  // Calls are scoped to the immutable consent snapshot; config-schema coverage belongs to the parent suite.
  config.vision.classifyWithRouter = routerConsent;
  const personality = selectPersonality(config, 'private', '123');
  const routes = Object.fromEntries(STAGES.map(stage => [stage, {
    provider: `p-${stage}`, model: `m-${stage}`, maxOutputTokens: 100, timeoutMs: 10_000, reasoningEffort: 'low',
  }])) as FiveRoutes;
  return { snapshot: createSnapshot(config, personality, routes, 'vision-v2'),
    budget: new CallBudget(Date.now() + 60_000, 12, 1_000_000), signal: new AbortController().signal,
    authorize: async () => {}, images: [image], ...overrides };
}
function fixture(project?: Projection, pricing?: LlmRuntime['imageRequestPricing']) {
  const calls: GenerateOptions[] = [];
  const preparations: string[] = [];
  let epoch: object | undefined = {};
  let contextWindow = 1_000_000;
  let outputs = ['{"ok":true}'];
  let onPrepare: ((prepared: Prepared, count: number) => Prepared | void | Promise<Prepared | void>) | undefined;
  let onStream: ((count: number) => void) | undefined;
  const llm: Pick<LlmRuntime, 'prepareCall'> & Partial<Pick<LlmRuntime, 'imageRequestTarget' | 'imageRequestPricing'>> = {
    ...(project ? { imageRequestTarget: project } : {}),
    ...(pricing ? { imageRequestPricing: pricing } : {}),
    prepareCall: async config => {
      preparations.push(config.model);
      const prepared: Prepared = { config, context: { contextWindow }, inputModalities: ['text', 'image'], adapterDefaults: {},
        retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
        stream: async function* (request): AsyncIterable<StreamChunk> {
          calls.push(request); onStream?.(calls.length);
          const text = outputs[Math.min(calls.length - 1, outputs.length - 1)]!;
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
      return await onPrepare?.(prepared, preparations.length) ?? prepared;
    },
  };
  const caller = new StageCaller(llm, 131_072, () => epoch);
  return { caller, calls, preparations,
    bumpEpoch() { epoch = {}; }, clearEpoch() { epoch = undefined; },
    setContext(value: number) { contextWindow = value; }, setOutputs(value: string[]) { outputs = value; },
    setPrepareHook(value: typeof onPrepare) { onPrepare = value; }, setStreamHook(value: typeof onStream) { onStream = value; },
  };
}
const fixed = (stage: string, code: string) => (error: unknown) => error instanceof StageError
  && error.stage === stage && error.code === code && error.message === `${stage}:${code}`;

for (const stage of stages) for (const pricing of ['missing', 'throws'] as const) {
  test(`${stage}: ${pricing} billing API does not gate native image requests`, async () => {
    let lookups = 0;
    const f = fixture(undefined, pricing === 'throws' ? () => { lookups++; throw new Error('billing disabled'); } : undefined);
    // The old allowance would have rejected the input before dispatch.
    const ctx = context({ budget: new CallBudget(Date.now() + 60_000, 12, 1) });
    assert.equal(await f.caller.supportsImages(stage, ctx.snapshot, ctx.signal), true);
    if (stage === 'reply') assert.equal(await f.caller.supportsReplyImages(ctx.snapshot, ctx.signal), true);
    const admitted: ImageStage[] = [];
    ctx.beforeDispatch = async actualStage => { assert.equal(actualStage, stage); admitted.push(stage); };
    await f.caller.text(stage, 'trusted', { text: 'describe' }, ctx);
    assert.equal(f.calls.length, 1);
    const call = f.calls[0]!;
    assert.equal(call.provider, `p-${stage}`); assert.equal(call.model, `m-${stage}`);
    assert.strictEqual(call.messages[0]!.content[1], image);
    assert.deepEqual(call.messages[0]!.content[0], { type: 'text', text: '{"text":"describe"}' });
    assert.equal(call.tools, undefined); assert.equal(call.purpose, undefined);
    assert.deepEqual(admitted, [stage]); assert.equal(ctx.budget.calls, 1); assert.equal(lookups, 0);
  });
}

test('fallback estimates a visual floor, dimensions/tile work, and structural reference text for each occurrence', () => {
  assert.equal(FALLBACK_IMAGE_TOKENS_PER_IMAGE, 8192);
  assert.equal(estimateNativeImageTokens([image]), 8192 + estimateTextTokens(JSON.stringify(image)));
  const large = { ...image, attachment: { ...image.attachment, width: 8192, height: 8192, bytes: 20 * 1024 * 1024 } };
  assert.equal(estimateNativeImageTokens([large]), 128 + 256 * 16 * 16 + estimateTextTokens(JSON.stringify(large)));
  assert.equal(estimateNativeImageTokens([image, large]), estimateNativeImageTokens([image]) + estimateNativeImageTokens([large]));
  assert.equal(estimateNativeImageTokens([]), 0);
});

test('model-bound projected dimensions inform actual input capacity, with original dimensions as fallback', async () => {
  const projected: string[] = [];
  const large = { ...image, attachment: { ...image.attachment, width: 8192, height: 8192 } };
  const ctx = context({ images: [large] });
  const f = fixture((provider, model) => {
    projected.push(`${provider}/${model}`);
    if (model === 'm-reply') throw new Error('projection metadata unavailable');
    return { width: 512, height: 512, maxBytes: 1_000_000 };
  });
  f.setContext(10_000);
  await f.caller.text('router', 'trusted', {}, ctx);
  await assert.rejects(f.caller.text('reply', 'trusted', {}, ctx), fixed('reply', 'input-budget-or-context-unobservable'));
  assert.deepEqual(projected, ['p-router/m-router', 'p-reply/m-reply']);
  assert.deepEqual(f.calls.map(call => call.model), ['m-router']);
  assert.equal(ctx.budget.calls, 1);
});

for (const [field, values] of [
  ['width', [0, -1, 1.5, NaN, Infinity, 8193, Number.MAX_SAFE_INTEGER + 1]],
  ['height', [0, -1, 1.5, NaN, Infinity, 8193]],
  ['bytes', [0, -1, 1.5, NaN, Infinity, 20 * 1024 * 1024 + 1]],
] as const) {
  test(`invalid ${field} references are rejected with or without adapter projection`, async () => {
    for (const value of values) for (const projection of [undefined, () => ({ width: 1, height: 1, maxBytes: 100 })]) {
      const f = fixture(projection); const bad = { ...image, attachment: { ...image.attachment, [field]: value } };
      const ctx = context({ images: [bad] });
      await assert.rejects(f.caller.text('reply', 'trusted', {}, ctx), fixed('reply', 'image-input-invalid'));
      assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
    }
  });
}
test('offloaded refs cannot silently become native file-path prompts', async () => {
  const f = fixture(); const bad: ImageBlock = { ...image, offloaded: true }; const ctx = context({ images: [bad] });
  assert.throws(() => estimateNativeImageTokens([bad]));
  await assert.rejects(f.caller.text('router', 'trusted', {}, ctx), fixed('router', 'image-input-invalid'));
  assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
});

for (const stage of stages) {
  for (const field of ['provider', 'model', 'maxTokens', 'reasoningEffort', 'modality'] as const) {
    test(`${stage}: preflight and final dispatch reject changed prepared ${field}`, async () => {
      const f = fixture(); const ctx = context();
      f.setPrepareHook(prepared => {
        if (field === 'provider' || field === 'model') prepared.config[field] = 'different';
        else if (field === 'maxTokens') prepared.config.maxTokens = 101;
        else if (field === 'reasoningEffort') prepared.config.reasoningEffort = 'high' as NonNullable<Prepared['config']['reasoningEffort']>;
        else return { ...prepared, inputModalities: ['text'] };
      });
      assert.equal(await f.caller.supportsImages(stage, ctx.snapshot, ctx.signal), false);
      await assert.rejects(f.caller.text(stage, 'trusted', {}, ctx), fixed(stage,
        field === 'modality' ? 'image-capability-unavailable' : 'snapshot-route-mismatch'));
      assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
    });
  }
  test(`${stage}: missing observation epoch and epoch drift during capability preparation are unavailable`, async () => {
    const f = fixture(); const ctx = context();
    f.clearEpoch(); assert.equal(await f.caller.supportsImages(stage, ctx.snapshot, ctx.signal), false);
    assert.equal(f.preparations.length, 0);
    f.bumpEpoch(); f.setPrepareHook(() => f.bumpEpoch());
    assert.equal(await f.caller.supportsImages(stage, ctx.snapshot, ctx.signal), false);
    await assert.rejects(f.caller.text(stage, 'trusted', {}, ctx), fixed(stage, 'image-capability-changed'));
    assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
  });
  test(`${stage}: preflight observes cancellation during preparation`, async () => {
    const f = fixture(); const cancel = new AbortController(); const reason = new Error('cancelled'); const ctx = context({ signal: cancel.signal });
    f.setPrepareHook(() => cancel.abort(reason));
    await assert.rejects(f.caller.supportsImages(stage, ctx.snapshot, cancel.signal), error => error === reason);
    assert.equal(f.calls.length, 0);
  });
}

test('router native images require the separate explicit router disclosure opt-in, reply remains supported', async () => {
  const f = fixture(); const ctx = context({}, false);
  assert.equal(await f.caller.supportsImages('router', ctx.snapshot, ctx.signal), false);
  assert.equal(f.preparations.length, 0);
  assert.equal(await f.caller.supportsReplyImages(ctx.snapshot, ctx.signal), true);
  await assert.rejects(f.caller.text('router', 'trusted', {}, ctx), fixed('router', 'image-capability-unavailable'));
  assert.equal(ctx.budget.calls, 0);
  await f.caller.text('reply', 'trusted', {}, ctx);
  assert.equal(f.calls.length, 1);
});
for (const stage of ['recall', 'reflect', 'retain'] as const) {
  test(`${stage} refuses native images before SDK preparation or budget claim`, async () => {
    const f = fixture(); const ctx = context();
    await assert.rejects(f.caller.text(stage, 'trusted', {}, ctx), fixed(stage, 'images-require-router-or-reply'));
    assert.equal(f.preparations.length, 0); assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
  });
}

for (const stage of stages) for (const at of ['prepare', 'projection', 'admission', 'authorization', 'last-live'] as const) {
  test(`${stage}: epoch changes during ${at} preserve the fallback call slot`, async () => {
    const f = fixture(at === 'projection' ? () => { f.bumpEpoch(); return { width: 32, height: 16, maxBytes: 100 }; } : undefined);
    const ctx = context({ budget: new CallBudget(Date.now() + 60_000, stage === 'reply' ? 1 : 2, 1_000_000) });
    let checks = 0; let authorizations = 0;
    if (at === 'prepare') f.setPrepareHook(() => f.bumpEpoch());
    if (at === 'admission') ctx.beforeDispatch = async () => { f.bumpEpoch(); };
    if (at === 'authorization') ctx.authorize = async () => { if (++authorizations === 2) f.bumpEpoch(); };
    if (at === 'last-live') ctx.validateLive = () => { if (++checks === 2) f.bumpEpoch(); return true; };
    await assert.rejects(f.caller.text(stage, 'trusted', {}, ctx), fixed(stage, 'image-capability-changed'));
    assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
    f.setPrepareHook(undefined);
    await f.caller.text(stage, 'trusted', {}, { ...ctx, images: [], authorize: async () => {}, validateLive: () => true, beforeDispatch: async () => {} });
    assert.equal(f.calls.length, 1); assert.equal(ctx.budget.calls, 1);
  });
}

for (const stage of stages) for (const refusal of ['context', 'calls', 'admission', 'authorization', 'last-live'] as const) {
  test(`${stage}: ${refusal} refusal never consumes a native dispatch reservation`, async () => {
    const f = fixture(); const ctx = context(); let authorizations = 0; let live = 0;
    if (refusal === 'context') f.setContext(8192);
    if (refusal === 'calls') ctx.budget = new CallBudget(Date.now() + 60_000, stage === 'reply' ? 0 : 1, 1_000_000);
    if (refusal === 'admission') ctx.beforeDispatch = async () => { throw new StageError(stage, 'quota-denied'); };
    if (refusal === 'authorization') ctx.authorize = async () => { if (++authorizations === 2) throw new Error('secret authorization'); };
    if (refusal === 'last-live') ctx.validateLive = () => ++live !== 2;
    const codes = { context: 'input-budget-or-context-unobservable', calls: 'call-budget',
      admission: 'quota-denied', authorization: 'authorization-invalid', 'last-live': 'authorization-invalid' };
    await assert.rejects(f.caller.text(stage, 'trusted', {}, ctx), fixed(stage, codes[refusal]));
    assert.equal(f.calls.length, 0); assert.equal(ctx.budget.calls, 0);
  });
}

for (const stage of stages) {
  test(`${stage}: JSON repair uses identical native refs and the same cumulative budget`, async () => {
    const f = fixture(); const ctx = context(); f.setOutputs(['not-json', '{"ok":true}']); const admitted: string[] = [];
    ctx.beforeDispatch = async actual => { assert.equal(actual, stage); admitted.push(actual); };
    const result = await f.caller.structured(stage, 'trusted', { task: 'look' }, value => value, ctx);
    assert.deepEqual(result, { ok: true }); assert.equal(f.calls.length, 2); assert.equal(ctx.budget.calls, 2);
    assert.deepEqual(admitted, [stage, stage]);
    for (const call of f.calls) { assert.strictEqual(call.messages[0]!.content[1], image); assert.equal(call.model, `m-${stage}`); }
    const repair = f.calls[1]!.messages[0]!.content[0]; assert.ok(repair?.type === 'text');
    assert.equal(JSON.parse(repair.text).previousOutput, 'not-json');
    assert.equal(repair.text.includes(image.attachment.attachmentId), false);
  });
  for (const limit of ['calls', 'context'] as const) {
    test(`${stage}: repair cannot reset ${limit} limits or lose an unclaimed slot`, async () => {
      const f = fixture(); f.setOutputs(['not-json', '{"ok":true}']); const ctx = context();
      if (limit === 'calls') ctx.budget = new CallBudget(Date.now() + 60_000, stage === 'router' ? 2 : 1, 1_000_000);
      if (limit === 'context') f.setPrepareHook((prepared, count) => count === 2 ? { ...prepared, context: { contextWindow: 1 } } : prepared);
      await assert.rejects(f.caller.structured(stage, 'trusted', {}, value => value, ctx), fixed(stage,
        limit === 'calls' ? 'call-budget' : 'input-budget-or-context-unobservable'));
      assert.equal(f.calls.length, 1); assert.equal(ctx.budget.calls, 1);
    });
  }
  test(`${stage}: repair shares the original absolute parent deadline`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = fixture(); f.setOutputs(['not-json', '{"ok":true}']);
    const ctx = context({ budget: new CallBudget(Date.now() + 100, 12, 1_000_000) });
    f.setStreamHook(() => t.mock.timers.tick(60));
    f.setPrepareHook((_prepared, count) => { if (count === 2) t.mock.timers.tick(41); });
    await assert.rejects(f.caller.structured(stage, 'trusted', {}, value => value, ctx), fixed(stage, 'deadline'));
    assert.equal(f.calls.length, 1); assert.equal(ctx.budget.calls, 1);
  });
  test(`${stage}: repair does not renew the tighter stage deadline`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = fixture(); f.setOutputs(['not-json', '{"ok":true}']);
    const base = context(); const snapshot = structuredClone(base.snapshot); snapshot.routes[stage].timeoutMs = 50;
    const ctx = { ...base, snapshot };
    f.setStreamHook(() => t.mock.timers.tick(40));
    f.setPrepareHook((_prepared, count) => { if (count === 2) t.mock.timers.tick(11); });
    await assert.rejects(f.caller.structured(stage, 'trusted', {}, value => value, ctx), fixed(stage, 'deadline'));
    assert.equal(f.calls.length, 1); assert.equal(ctx.budget.calls, 1);
  });
}

test('router image repair leaves the reserved reply call intact', async () => {
  const f = fixture(); f.setOutputs(['not-json', 'reply']);
  const ctx = context({ budget: new CallBudget(Date.now() + 60_000, 2, 100_000, true, 10_000) });
  await assert.rejects(f.caller.structured('router', 'trusted', {}, value => value, ctx), fixed('router', 'call-budget'));
  await f.caller.text('reply', 'trusted', {}, ctx);
  assert.deepEqual(f.calls.map(call => call.model), ['m-router', 'm-reply']); assert.equal(ctx.budget.calls, 2);
});
