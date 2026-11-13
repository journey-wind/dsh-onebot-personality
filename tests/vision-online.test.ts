import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions, ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { StageCaller, StageError, estimateTextTokens, estimateNativeImageTokens } from '../src/llm/calls.js';
import { OnlinePipeline } from '../src/runtime/online.js';
import type { GenerateDshReply } from '../src/llm/dsh-reply.js';
import { Outbox } from '../src/runtime/outbox.js';
import { LivePolicy } from '../src/policy/live.js';
import type { PreparedVision } from '../src/vision/images.js';
import { runtimeFixture } from './helpers/runtime.js';

const block: ImageBlock = { type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as ImageBlock['attachment']['attachmentId'],
  mediaType: 'image/png', bytes: 100, width: 20, height: 10 } };
const sourceUrl = 'https://images.example.com/picture?private-locator=DO_NOT_PERSIST';
async function fixture(options: { enabled?: boolean; supported?: boolean; missing?: boolean; pricing?: boolean; generateDshReply?: GenerateDshReply } = {}) {
  const enabled = options.enabled ?? true;
  const f = await runtimeFixture({
    ...(options.generateDshReply ? { replyExecution: { backend: 'dsh-session', workspaceRoot: 'C:/offline-test' } } : {}),
    budgets: { onlineMaxLlmCalls: 2 }, vision: enabled ? { enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.com'] } : {} });
  const admitted = await f.admit({ message: [{ type: 'at', data: { qq: '100' } }, { type: 'text', data: { text: '看这张图' } },
    { type: 'image', data: { url: sourceUrl, file: 'not-a-local-path' } }] });
  assert.ok(admitted.status === 'accepted' && admitted.replyId);
  const replyId = admitted.replyId;
  const signal = new AbortController();
  const calls: GenerateOptions[] = []; const sent: string[] = []; const reservations: { model: string; tokens: number }[] = [];
  let price = 2000; let supported = options.supported ?? true; let contextWindow = 1_000_000; let processed = 0; let preparedReply = 0;
  let onPrepare: ((model: string, replyCount: number) => void) | undefined;
  let onStream: ((model: string) => void | Promise<void>) | undefined;
  let onImage: (() => void | Promise<void>) | undefined;
  let result: PreparedVision = { images: [block], status: [{ index: 1, state: 'ready', code: 'image-ready' }] };
  const llm: Pick<LlmRuntime, 'prepareCall' | 'imageRequestPricing'> = {
    imageRequestPricing: () => options.pricing === false ? undefined : ({ priceImages: images => images.map(() => ({ visualTokens: price, text: 'bounded image handle' })) }),
    prepareCall: async config => {
      if (config.model === 'reply') preparedReply++;
      onPrepare?.(config.model, preparedReply);
      return { config, context: { contextWindow }, inputModalities: supported ? ['text', 'image'] : ['text'], adapterDefaults: {},
        retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
        stream: async function* (request): AsyncIterable<StreamChunk> {
          calls.push(request); await onStream?.(config.model);
          const text = config.model === 'router' ? '{"mode":"chat"}' : '识图结果：PRIVATE_VISUAL_RESULT';
          yield { type: 'text-delta', index: 0, text }; yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  const identity = { selfId: '100', connectionEpoch: 'epoch-1' };
  const transport = { identity, prepareTextSend: (_type: 'group' | 'private', _id: string, text: string) => ({
    echo: `image-echo-${sent.length}`, connectionEpoch: identity.connectionEpoch,
    submit: async () => { sent.push(text); return { state: 'succeeded' as const, messageId: `sent-${sent.length}` }; },
  }) };
  const policy = new LivePolicy(f.repository, { readConfiguration: () => f.current, now: () => f.now,
    onebot: { identity, getGroupMemberInfo: async (groupId, userId) => ({ ...identity, groupId, userId, checkedAt: f.now }) } });
  const outbox = new Outbox(f.repository, transport, { readConfiguration: () => f.current, now: () => f.now,
    authorizeReply: async (reply, force) => {
      signal.signal.throwIfAborted(); const guard = await policy.authorizeReply(reply, force);
      return { ...guard, validateLive: () => !signal.signal.aborted && guard.validateLive?.() === true };
    } });
  let imageEpoch: object = Object.freeze({});
  const caller = new StageCaller(llm, 131_072, () => imageEpoch);
  const pipeline = new OnlinePipeline(f.repository, policy, { retrieve: async () => { throw new Error('unexpected recall'); } }, caller, outbox, {
    signal: signal.signal, now: () => f.now,
    ...(options.generateDshReply ? { generateDshReply: options.generateDshReply } : {}),
    beforeCall: async (_snapshot, stage, tokens) => { reservations.push({ model: stage, tokens }); },
    vision: { takeCandidates: (_key, hash) => {
      assert.equal(hash, f.repository.read().messages[admitted.messageKey]!.bodyHash);
      return options.missing ? undefined : [{ index: 1, url: sourceUrl }];
    }, processor: { prepare: async (candidates, _config, ctx) => {
      processed++; assert.equal(candidates[0]!.url, sourceUrl); await ctx.authorize(); ctx.check(); await onImage?.(); ctx.check(); return result;
    } } },
  });
  return { f, replyId, pipeline, caller, calls, sent, reservations, outbox, policy, signal,
    bumpImageEpoch() { imageEpoch = Object.freeze({}); },
    get processed() { return processed; }, setSupported(value: boolean) { supported = value; }, setPrice(value: number) { price = value; },
    setContext(value: number) { contextWindow = value; }, setResult(value: PreparedVision) { result = value; },
    setPrepareHook(hook: typeof onPrepare) { onPrepare = hook; }, setStreamHook(hook: typeof onStream) { onStream = hook; }, setImageHook(hook: typeof onImage) { onImage = hook; },
  };
}

test('DSH later-step budget failure never replays tool side effects as an image fallback', async () => {
  let turns = 0;
  const s = await fixture({ generateDshReply: async input => {
    turns++;
    assert.ok(input.context.images?.length);
    assert.match(input.system, /可以按宿主权限使用工具/);
    assert.doesNotMatch(input.system, /不调用工具/);
    throw new StageError('reply', 'token-budget');
  } });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'failed');
  assert.equal(turns, 1);
  assert.equal(s.sent.length, 0);
  assert.ok(result.stageErrors?.includes('reply:token-budget'));
});

test('vision routes only current images to reply, prices them, and retains no visual reply experience or URL', async () => {
  const s = await fixture();
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.equal(result.imageInput, true);
  assert.deepEqual(s.calls.map(call => call.model), ['router', 'reply']);
  assert.equal(s.calls[0]!.messages[0]!.content.some(item => item.type === 'image'), false);
  assert.equal(s.calls[1]!.messages[0]!.content.filter(item => item.type === 'image').length, 1);
  assert.equal(JSON.stringify(s.calls).includes('DO_NOT_PERSIST'), false);
  const reply = s.calls[1]!; const text = reply.messages[0]!.content[0]; assert.ok(text?.type === 'text');
  const expected = estimateTextTokens(reply.system!) + estimateTextTokens(text.text) + 2000 + estimateTextTokens('bounded image handle') + reply.maxTokens!;
  assert.equal(s.reservations.find(item => item.model === 'reply')!.tokens, expected);
  const state = s.f.repository.read();
  assert.equal(Object.values(state.tasks).filter(task => task.kind === 'experience').length, 0);
  assert.ok(Object.values(state.segments).every(segment => segment.text === undefined));
  assert.equal(JSON.stringify(state).includes('DO_NOT_PERSIST'), false);
  assert.equal(JSON.stringify(state).includes('PRIVATE_VISUAL_RESULT'), false);
  await s.f.admit({ message_id: 'next', message: [{ type: 'text', data: { text: '小忆 继续' } }] });
  const next = Object.values(s.f.repository.read().messages).find(message => message.messageId === 'next')!;
  const recent = s.policy.recentWindow(next.key, await s.policy.captureScope(next.key));
  assert.ok(recent.every(entry => entry.role !== 'assistant'));
});

test('disabled vision leaves original text path and experience unchanged', async () => {
  const s = await fixture({ enabled: false });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.equal(result.imageInput, undefined); assert.equal(s.processed, 0);
  assert.ok(s.calls.every(call => call.messages.every(message => message.content.every(item => item.type !== 'image'))));
  assert.equal(Object.values(s.f.repository.read().tasks).filter(task => task.kind === 'experience').length, 1);
});

for (const options of [{ supported: false }, { missing: true }]) {
  test(`unavailable image support/cache/pricing degrades honestly without image dispatch: ${JSON.stringify(options)}`, async () => {
    const s = await fixture(options); const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'completed'); assert.match(s.sent[0]!, /第1张图片本次未读取/);
    assert.ok(result.stageErrors?.some(code => code.startsWith('reply:image:')));
    assert.equal(JSON.stringify(result.stageErrors).includes('DO_NOT_PERSIST'), false);
    assert.equal(s.calls.at(-1)!.messages[0]!.content.some(item => item.type === 'image'), false);
    assert.equal(Object.values(s.f.repository.read().tasks).filter(task => task.kind === 'experience').length, 0);
    if (options.supported === false || options.missing) assert.equal(s.processed, 0);
  });
}

test('missing route image pricing uses explicit heuristic while dispatching native reply images', async () => {
  const s = await fixture({ pricing: false });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.equal(s.processed, 1);
  const reply = s.calls.at(-1)!;
  assert.equal(reply.messages[0]!.content.some(item => item.type === 'image'), true);
  const text = reply.messages[0]!.content[0]; assert.ok(text?.type === 'text');
  const expected = estimateTextTokens(reply.system!) + estimateTextTokens(text.text) + estimateNativeImageTokens([block]) + reply.maxTokens!;
  assert.equal(s.reservations.find(item => item.model === 'reply')!.tokens, expected);
  assert.equal(result.stageErrors?.some(item => item.includes('image-capability-unavailable')) ?? false, false);
});

test('capability changes after preflight remove images before the only final model dispatch', async () => {
  const s = await fixture();
  s.setPrepareHook((model, count) => { if (model === 'reply' && count === 2) s.setSupported(false); });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.match(s.sent[0]!, /图片本次未读取/);
  assert.equal(s.calls.filter(call => call.model === 'reply').length, 1);
  assert.equal(s.calls.at(-1)!.messages[0]!.content.some(item => item.type === 'image'), false);
});

test('provider epoch changes during final preparation downgrade before dispatch without consuming its call slot', async () => {
  const s = await fixture();
  s.setPrepareHook((model, count) => { if (model === 'reply' && count === 2) s.bumpImageEpoch(); });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.equal(s.calls.filter(call => call.model === 'reply').length, 1);
  assert.equal(s.calls.at(-1)!.messages[0]!.content.some(item => item.type === 'image'), false);
});

test('pricing increases after router cannot silently consume the reserved image budget', async () => {
  const s = await fixture(); s.setStreamHook(model => { if (model === 'router') s.setPrice(50_000); });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.match(s.sent[0]!, /图片本次未读取/); assert.equal(s.calls.filter(call => call.model === 'reply').length, 1);
});

test('context overflow caused by images falls back to bounded text before dispatch', async () => {
  const s = await fixture(); s.setPrice(100_000); s.setContext(10_000);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.match(s.sent[0]!, /图片本次未读取/);
  assert.equal(s.calls.filter(call => call.model === 'reply').length, 1);
});

test('partial image failure and GIF first-frame status are explicit in final text', async () => {
  const s = await fixture(); s.setResult({ images: [block], status: [
    { index: 1, state: 'ready', code: 'image-ready', firstFrameOnly: true }, { index: 2, state: 'unavailable', code: 'NETWORK' },
  ] });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.match(s.sent[0]!, /第2张图片本次未读取/); assert.match(s.sent[0]!, /第1张动图仅读取首帧/);
});

test('revocation during image preparation cancels instead of downgrading past the source barrier', async () => {
  const s = await fixture();
  s.setImageHook(async () => {
    await s.f.repository.recordDeletion('image-revoke', { kind: 'messages', messageKeys: [s.f.repository.read().replies[s.replyId]!.messageKey] }, 'forget', s.f.now);
  });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'cancelled'); assert.equal(s.calls.length, 0); assert.equal(s.sent.length, 0);
});

test('imageInput is immutable and late confirmations never queue experience or recover visual body', async () => {
  const s = await fixture();
  await assert.rejects(s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
    delete draft.replies[s.replyId]!.imageInput;
  }), /reply-image-input-is-immutable/);
  await s.pipeline.run(s.replyId);
  const segment = Object.values(s.f.repository.read().segments)[0]!;
  await s.outbox.handleLateOutcome({ echo: segment.echo!, connectionEpoch: segment.connectionEpoch!, outcome: { state: 'succeeded', messageId: segment.qqMessageId! } });
  assert.equal(Object.values(s.f.repository.read().tasks).some(task => task.kind === 'experience'), false);
  assert.equal(s.f.repository.read().segments[segment.segmentId]!.text, undefined);
});

for (const state of ['prepared', 'sending'] as const) {
  test(`restart scrubs image-derived ${state} outbox text and never creates experience`, async () => {
    const s = await fixture();
    const original = s.f.repository.read().replies[s.replyId]!;
    const guard = await s.policy.authorizeReply(original);
    await s.f.repository.transact(guard, draft => { draft.replies[s.replyId]!.state = 'generating'; });
    await s.outbox.prepare(s.replyId, 'PRIVATE_VISUAL_CRASH_OUTPUT', original.provenance);
    if (state === 'sending') {
      await s.f.repository.transact(await s.policy.authorizeReply(s.f.repository.read().replies[s.replyId]!), draft => {
        const segment = Object.values(draft.segments)[0]!;
        segment.state = 'sending'; segment.echo = 'interrupted-send'; segment.connectionEpoch = 'epoch-1';
        draft.replies[s.replyId]!.state = 'sending';
      });
    }
    assert.ok(JSON.stringify(s.f.repository.read()).includes('PRIVATE_VISUAL_CRASH_OUTPUT'));
    await s.f.repository.close();
    const { ControlRepository } = await import('../src/storage/repository.js');
    const cold = await ControlRepository.open(s.f.control, s.f.ledger, { ownerId: 'next-owner', isHeld: () => true });
    assert.equal(JSON.stringify(cold.read()).includes('PRIVATE_VISUAL_CRASH_OUTPUT'), false);
    assert.equal(Object.values(cold.read().segments)[0]!.state, state === 'sending' ? 'unknown' : 'cancelled');
    assert.equal(Object.values(cold.read().tasks).some(task => task.kind === 'experience'), false);
    await cold.close();
  });
}

for (const [errorCode, expected] of [['ATTACHMENT_READ_FAILED', 'ATTACHMENT_READ_FAILED'], ['error-secret-code', 'image-preflight-failed']] as const) {
  test(`preflight diagnostics preserve only a fixed code: ${expected}`, async () => {
    const s = await fixture();
    s.setPrepareHook((model, count) => { if (model === 'reply' && count === 1) throw Object.assign(new Error('error-secret-url?token=SECRET'), { code: errorCode }); });
    const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'completed'); assert.equal(s.processed, 0);
    assert.ok(result.stageErrors?.includes(`reply:image:${expected}`));
    assert.equal(JSON.stringify(s.f.repository.read()).includes('error-secret'), false);
    assert.equal(s.calls.at(-1)!.messages[0]!.content.some(item => item.type === 'image'), false);
  });
}

for (const [errorCode, expected] of [['vision-attachments-revoked', 'vision-attachments-revoked'], ['vision-attachments-unavailable', 'vision-attachments-unavailable'],
  ['error-secret-code', 'image-preparation-failed']] as const) {
  test(`preparation diagnostics preserve only a fixed code: ${expected}`, async () => {
    const s = await fixture();
    s.setImageHook(() => { throw Object.assign(new Error('error-secret-url?token=SECRET'), { code: errorCode }); });
    const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'completed'); assert.equal(s.processed, 1);
    assert.ok(result.stageErrors?.includes(`reply:image:${expected}`));
    assert.equal(JSON.stringify(s.f.repository.read()).includes('error-secret'), false);
    assert.equal(s.calls.at(-1)!.messages[0]!.content.some(item => item.type === 'image'), false);
  });
}

test('unknown StageError codes in image preparation are sanitized before either error record', async () => {
  const s = await fixture(); s.setImageHook(() => { throw new StageError('reply', 'error-secret-code'); });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.ok(result.stageErrors?.includes('reply:image:image-preparation-failed'));
  assert.equal(JSON.stringify(s.f.repository.read()).includes('error-secret-code'), false);
});

test('StageCaller refuses image blocks in recall/reflect/retain stages before any stream', async () => {
  const s = await fixture();
  const { materializeSnapshot } = await import('../src/runtime/snapshots.js');
  const { CallBudget } = await import('../src/llm/calls.js');
  const snapshot = materializeSnapshot(s.f.repository.read().snapshots[s.f.repository.read().replies[s.replyId]!.snapshotId]);
  await assert.rejects(s.caller.text('recall', 'trusted', {}, { snapshot, budget: new CallBudget(Date.now() + 5000, 12, 1_000_000),
    images: [block], imageTokenReserve: 10_000, signal: s.signal.signal, authorize: async () => {} }), (error: unknown) => error instanceof StageError && error.code === 'images-require-router-or-reply');
  assert.equal(s.calls.length, 0);
});
