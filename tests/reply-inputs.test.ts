import test from 'node:test';
import assert from 'node:assert/strict';
import { OnlinePipeline } from '../src/runtime/online.js';
import { LivePolicy } from '../src/policy/live.js';
import type { StageCaller, SchemaParser, CallContext } from '../src/llm/calls.js';
import type { Stage } from '../src/config.js';
import type { PendingTopicIndex } from '../src/runtime/topic-index.js';
import type { GenerateDshReply } from '../src/llm/dsh-reply.js';
import type { ImageBlock } from '@deepseek-ai/dsh-llm';
import type { ImageCandidate } from '../src/onebot/protocol.js';
import { runtimeFixture } from './helpers/runtime.js';

const text = (value: string) => [{ type: 'at', data: { qq: '100' } }, { type: 'text', data: { text: value } }];
async function fixture(dsh = false, vision = false) {
  const f = await runtimeFixture({
    ...(dsh ? { replyExecution: { backend: 'dsh-session', workspaceRoot: 'C:\\onebot-test' } } : {}),
    ...(vision ? { vision: { enabled: true, confirmImageDisclosure: true, classifyWithRouter: true,
      allowedHosts: ['images.example.com'] } } : {}),
  });
  const admit = async (id: string, value: string, image = false) => {
    const result = await f.admit({ message_id: id, message: [...text(value), ...(image ? [{ type: 'image', data: { url: 'https://images.example.com/a.png' } }] : [])] });
    assert.equal(result.status, 'accepted');
    if (result.status !== 'accepted' || !result.replyId) throw new Error('missing reply');
    return result;
  };
  const a = await admit('1', 'weather');
  const b = await admit('2', 'rain');
  const c = await admit('3', 'exchange');
  const policy = new LivePolicy(f.repository, { readConfiguration: () => f.current, now: () => f.now,
    onebot: { identity: { selfId: '100', connectionEpoch: 'epoch-1' }, getGroupMemberInfo: async (groupId, userId) => ({
      selfId: '100', connectionEpoch: 'epoch-1', groupId, userId, checkedAt: f.now,
    }) } });
  const routerInputs: unknown[] = [];
  const routerImages: (readonly ImageBlock[])[] = [];
  const replyImages: (readonly ImageBlock[])[] = [];
  const preparedKeys: string[] = [];
  const nativeByKey = new Map<string, ImageBlock>();
  const priceCalls: { stage: string; images: readonly ImageBlock[] }[] = [];
  const replyInputs: unknown[] = [];
  const sends: string[] = [];
  const cache = new Map<string, { messageKey: string; topic: string; mergeable: boolean; mode: 'chat' }>();
  const index: Pick<PendingTopicIndex, 'select' | 'readTopics' | 'cleanup'> = {
    readTopics: async input => { await input.authorize(input.messages.map(message => message.key)); return input.messages.flatMap(message => cache.get(message.key) ?? []); },
    select: async input => {
      await input.authorize(input.messages.map(message => message.key));
      for (const topic of input.topics) cache.set(topic.messageKey, { ...topic, mode: 'chat' });
      const seedTopic = input.topics[0]!.topic;
      return input.topics.filter(topic => topic.topic === seedTopic).map(topic => topic.messageKey);
    },
    cleanup: async () => {},
  };
  const caller: Pick<StageCaller, 'structured' | 'text' | 'supportsImages' | 'priceImages'> = {
    supportsImages: async (_stage, _snapshot, signal) => { signal.throwIfAborted(); return vision; },
    priceImages: (stage, _snapshot, images) => { priceCalls.push({ stage, images }); return images.length; },
    structured: async <T>(stage: Stage, _system: string, data: unknown, parse: SchemaParser<T>, context: CallContext) => {
      assert.equal(stage, 'router'); await context.authorize();
      routerInputs.push(data); routerImages.push([...(context.images ?? [])]);
      const value = data as { text: string; availableImageIndices?: number[] };
      const available = value.availableImageIndices ?? [];
      assert.deepEqual(Object.keys(value), available.length ? ['text', 'availableImageIndices'] : ['text'],
        'router must never receive another message or recent context');
      assert.equal(context.images?.length ?? 0, available.length);
      if (available.length) {
        assert.deepEqual(available, [1], 'image indices belong to this message, not the conversation');
        const own = Object.values(f.repository.read().messages).find(message => message.text === value.text)!;
        assert.ok(own, 'router text identifies exactly one source message');
        assert.deepEqual(context.images, [nativeByKey.get(own.key)], 'only this message native image reaches its router');
      }
      return parse({ topicText: value.text.includes('exchange') ? 'exchange' : 'weather', mergeable: true, mode: 'chat',
        ...(available.length ? { images: available.map(index => ({ index, kind: 'meme',
          description: `own image: ${value.text}`, uncertainty: '' })) } : {}) });
    },
    text: async (_stage, _system, data, context) => {
      await context.authorize(); replyInputs.push(data); replyImages.push([...(context.images ?? [])]);
      return 'one answer';
    },
  };
  let wait: (() => Promise<void>) | undefined;
  const generate: GenerateDshReply = async input => {
    await input.context.authorize(); replyInputs.push(input.payload); return 'one answer';
  };
  generate.waitForIdle = async (_conversation, context) => { await context.authorize(); await wait?.(); };
  const pipeline = new OnlinePipeline(f.repository, policy, { retrieve: async () => { throw new Error('chat must not recall'); } }, caller, {
    prepare: async (id, _output, provenance) => {
      const guard = await policy.authorizeReply({ ...f.repository.read().replies[id]!, provenance }, false);
      await f.repository.transact(guard, state => { state.replies[id]!.state = 'prepared'; });
      return f.repository.read().replies[id]!;
    },
    send: async id => {
      sends.push(id);
      await f.repository.transact({ kind: 'metadata', fence: f.repository.fence }, state => { state.replies[id]!.state = 'completed'; });
      return f.repository.read().replies[id]!;
    },
  }, { signal: f.abort.signal, now: () => f.now, topicIndex: index, ...(dsh ? { generateDshReply: generate } : {}),
    imageLimits: { maxImages: 1, maxImageBytes: 100, maxMessageBytes: 100 },
    ...(vision ? { vision: {
      takeCandidates: (key: string, hash: string): readonly ImageCandidate[] => {
        assert.equal(hash, f.repository.read().messages[key]!.bodyHash);
        preparedKeys.push(key);
        return [{ index: 1, url: `https://images.example.com/${encodeURIComponent(key)}.png` }];
      },
      processor: { prepare: async (candidates, _policy, context) => {
        await context.authorize(); context.check();
        assert.equal(candidates.length, 1);
        const key = decodeURIComponent(new URL(candidates[0]!.url!).pathname.slice(1, -4));
        const block: ImageBlock = { type: 'image', attachment: {
          attachmentId: `test-native-${f.repository.read().messages[key]!.messageId}` as ImageBlock['attachment']['attachmentId'],
          mediaType: 'image/png', bytes: 20, width: 2, height: 2,
        } };
        nativeByKey.set(key, block);
        return { images: [block], status: [{ index: 1, state: 'ready' as const, code: 'image-ready' }] };
      } },
    } } : {}),
  });
  return { f, a, b, c, admit, pipeline, routerInputs, replyInputs, sends, cache,
    routerImages, replyImages, preparedKeys, nativeByKey, priceCalls,
    setWait(fn: () => Promise<void>) { wait = fn; } };
}

test('one reply consumes only the matching topic, sends once, preserves unrelated and late messages, and reuses first topic', async () => {
  const s = await fixture();
  const result = await s.pipeline.run(s.a.replyId!);
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.inputMessageKeys, [s.a.messageKey, s.b.messageKey]);
  assert.equal(s.f.repository.read().replies[s.b.replyId!]!.mergedInto, s.a.replyId);
  assert.equal(s.f.repository.read().replies[s.c.replyId!]!.state, 'pending');
  assert.equal(s.routerInputs.length, 3); assert.equal(s.replyInputs.length, 1); assert.equal(s.sends.length, 1);
  await s.pipeline.run(s.b.replyId!);
  assert.equal(s.sends.length, 1, 'a merged follower can never be dispatched again');
  await s.admit('4', 'exchange again');
  await s.pipeline.run(s.c.replyId!);
  assert.equal(s.routerInputs.length, 4, 'the waiting message retains its first router topic');
  assert.equal(s.sends.length, 2);
});

test('DSH wait occurs before candidate cut; a message arriving inside router stays queued for next turn', async () => {
  const s = await fixture(true);
  let duringWait: Awaited<ReturnType<typeof s.admit>>;
  let afterCut: Awaited<ReturnType<typeof s.admit>>;
  s.setWait(async () => { duringWait = await s.admit('4', 'weather later'); });
  // Inject arrival at readTopics, which runs after the candidate list was frozen.
  const first = s.pipeline['options'].topicIndex!.readTopics;
  s.pipeline['options'].topicIndex!.readTopics = async input => {
    afterCut = await s.admit('5', 'weather after cut');
    return first(input);
  };
  const result = await s.pipeline.run(s.a.replyId!);
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.inputMessageKeys, [s.a.messageKey, s.b.messageKey, duringWait!.messageKey]);
  assert.equal(s.f.repository.read().replies[afterCut!.replyId!]!.state, 'pending');
  assert.equal(s.f.repository.read().replies[afterCut!.replyId!]!.mergedInto, undefined);
  assert.equal(s.replyInputs.length, 1);
});

test('per-message native image routing is isolated and overflow reuses cached analysis next turn', async () => {
  const s = await fixture(false, true);
  const firstImage = await s.admit('4', 'weather image one', true);
  const secondImage = await s.admit('5', 'weather image two', true);
  const result = await s.pipeline.run(s.a.replyId!);
  assert.equal(result.state, 'completed');
  assert.ok(result.inputMessageKeys?.includes(firstImage.messageKey));
  assert.ok(!result.inputMessageKeys?.includes(secondImage.messageKey));
  assert.equal(s.f.repository.read().replies[secondImage.replyId!]!.mergedInto, undefined);
  assert.equal(s.f.repository.read().replies[secondImage.replyId!]!.state, 'pending');
  assert.equal(s.routerInputs.length, 5, 'one unified router call for each candidate, including the overflow message');
  assert.deepEqual(s.preparedKeys, [firstImage.messageKey, secondImage.messageKey]);
  assert.deepEqual(s.routerImages.filter(images => images.length), [
    [s.nativeByKey.get(firstImage.messageKey)], [s.nativeByKey.get(secondImage.messageKey)],
  ]);
  assert.deepEqual(s.replyImages, [[s.nativeByKey.get(firstImage.messageKey)]], 'overflow image is not attached to this reply');
  assert.equal(s.priceCalls.filter(call => call.stage === 'router').length, 2);
  assert.equal(s.sends.length, 1);

  // The older unrelated topic retains its normal turn before the overflow message.
  assert.equal((await s.pipeline.run(s.c.replyId!)).state, 'completed');
  assert.deepEqual(s.replyImages[1], []);
  const next = await s.pipeline.run(secondImage.replyId!);
  assert.equal(next.state, 'completed');
  assert.deepEqual(next.inputMessageKeys, [secondImage.messageKey]);
  assert.equal(s.routerInputs.length, 5, 'waiting text and image decisions are cached, never routed twice');
  assert.deepEqual(s.preparedKeys, [firstImage.messageKey, secondImage.messageKey], 'waiting native images are not downloaded/prepared twice');
  assert.deepEqual(s.replyImages[2], [s.nativeByKey.get(secondImage.messageKey)]);
  assert.equal(s.sends.length, 3, 'each actual turn sends one reply');
});
