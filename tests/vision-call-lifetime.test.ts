import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions, ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { parseConfig, STAGES } from '../src/config.js';
import { CallBudget, StageCaller, StageError } from '../src/llm/calls.js';
import type { CallContext } from '../src/llm/calls.js';
import { createSnapshot, inheritRoute } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { AttachmentLeaseError } from '../src/vision/attachment-lifetime.js';

function fixture() {
  const config = parseConfig({ vision: { enabled: true, confirmImageDisclosure: true, classifyWithRouter: true, allowedHosts: ['images.example.test'] } });
  const persona = config.personalities[0]!;
  const routes = Object.fromEntries(STAGES.map(stage => [stage, inheritRoute(persona.models[stage], config.models[stage],
    { provider: 'offline', model: stage }, stage, { classifyImages: true })])) as FiveRoutes;
  const snapshot = createSnapshot(config, persona, routes, 'offline');
  const image: ImageBlock = { type: 'image', attachment: { attachmentId: `sha256:${'d'.repeat(64)}` as ImageBlock['attachment']['attachmentId'],
    mediaType: 'image/png', width: 8, height: 4, bytes: 100 } };
  let live = true; let sourceLive = true; let quotaCalls = 0; let leaseReads = 0;
  let onPrepare = () => {}; let onQuota = () => {}; let onStream = () => {};
  let onAuthorize = () => {};
  const requests: GenerateOptions[] = []; const epoch = Object.freeze({});
  const llm: Pick<LlmRuntime, 'prepareCall'> = { prepareCall: async call => {
    onPrepare();
    return { config: call, context: { contextWindow: 1_000_000 }, inputModalities: ['text', 'image'], adapterDefaults: {},
      retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      stream: async function* (options): AsyncIterable<StreamChunk> {
        requests.push(options); onStream();
        yield { type: 'text-delta', index: 0, text: 'offline-output' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'offline-output' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
  } };
  const caller = new StageCaller(llm, 131_072, () => epoch);
  const budget = new CallBudget(Date.now() + 30_000, 4, 1_000_000, false);
  const context: CallContext = { snapshot, budget, signal: new AbortController().signal,
    images: [image], imageTokenReserve: caller.priceImages('reply', snapshot, [image]),
    authorize: async () => { onAuthorize(); }, validateLive: () => sourceLive,
    beforeDispatch: async () => { quotaCalls++; onQuota(); },
    assertImagesLive: () => { leaseReads++; if (!live) throw new AttachmentLeaseError('vision-attachments-revoked'); } };
  return { caller, context, requests, budget, revoke: () => { live = false; }, revokeSource: () => { sourceLive = false; },
    get quotaCalls() { return quotaCalls; }, get leaseReads() { return leaseReads; },
    prepare: (fn: () => void) => { onPrepare = fn; }, quota: (fn: () => void) => { onQuota = fn; },
    stream: (fn: () => void) => { onStream = fn; }, authorize: (fn: () => void) => { onAuthorize = fn; } };
}
const revoked = (error: unknown) => error instanceof StageError && error.code === 'vision-attachments-revoked';

for (const stage of ['router', 'reply'] as const) {
  test(`${stage}: live attachment lease reaches native dispatch`, async () => {
    const f = fixture(); assert.equal(await f.caller.text(stage, 'trusted', {}, f.context), 'offline-output');
    assert.equal(f.requests.length, 1); assert.ok(f.leaseReads >= 4);
    assert.ok(f.requests[0]!.messages[0]!.content.some(block => block.type === 'image'));
  });
  for (const barrier of ['before-call', 'prepare', 'quota', 'final-authorization'] as const) {
    test(`${stage}: revoked attachment lease at ${barrier} stops dispatch without claiming a call`, async () => {
      const f = fixture();
      if (barrier === 'before-call') f.revoke();
      if (barrier === 'prepare') f.prepare(f.revoke);
      if (barrier === 'quota') f.quota(f.revoke);
      if (barrier === 'final-authorization') { let n = 0; f.authorize(() => { if (++n === 2) f.revoke(); }); }
      await assert.rejects(f.caller.text(stage, 'trusted', {}, f.context), revoked);
      assert.equal(f.requests.length, 0); assert.equal(f.budget.calls, 0);
      if (barrier === 'before-call' || barrier === 'prepare') assert.equal(f.quotaCalls, 0);
    });
  }
  test(`${stage}: revocation during actual stream rejects late output without retry or rollback`, async () => {
    const f = fixture(); f.stream(f.revoke);
    await assert.rejects(f.caller.text(stage, 'trusted', {}, f.context), revoked);
    assert.equal(f.requests.length, 1); assert.equal(f.budget.calls, 1);
  });
}

test('source authorization is checked before image lifetime and cannot be downgraded into a service error', async () => {
  const f = fixture(); f.revokeSource(); f.revoke();
  await assert.rejects(f.caller.text('reply', 'trusted', {}, f.context), error => error instanceof StageError && error.code === 'authorization-invalid');
  assert.equal(f.leaseReads, 0); assert.equal(f.requests.length, 0);
});

test('text-only fallback never borrows a revoked image lease', async () => {
  const f = fixture(); f.revoke(); const { images: _images, imageTokenReserve: _reserve, ...text } = f.context;
  assert.equal(await f.caller.text('reply', 'trusted', {}, text), 'offline-output');
  assert.equal(f.leaseReads, 0); assert.equal(f.requests[0]!.messages[0]!.content.some(block => block.type === 'image'), false);
});

test('unknown image guard errors never propagate their message, cause, or arbitrary code', async () => {
  const f = fixture(); f.context.assertImagesLive = () => { throw { code: 'SECRET_TOKEN_123', message: 'https://private.example/token', cause: 'secret' }; };
  await assert.rejects(f.caller.text('reply', 'trusted', {}, f.context), error => error instanceof StageError
    && error.code === 'image-preparation-failed' && error.message === 'reply:image-preparation-failed' && !('cause' in error));
  assert.equal(f.requests.length, 0); assert.equal(f.budget.calls, 0);
});
