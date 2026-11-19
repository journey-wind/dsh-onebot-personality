import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as checkpoint } from 'node:timers/promises';
import type { ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { RuntimeSession } from '../src/runtime/session.js';
import type { RuntimeTransport } from '../src/runtime/session.js';
import type { OneBotClientOptions } from '../src/onebot/client.js';
import { CurrentMessageImages } from '../src/vision/images.js';
import type { VisionAttachments } from '../src/vision/images.js';
import { inheritRoute } from '../src/llm/routes.js';
import { STAGES } from '../src/config.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { runtimeFixture } from './helpers/runtime.js';
import { InMemoryKnowledge } from './helpers/knowledge.js';

function deferred() {
  let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve };
}
const image: ImageBlock = { type: 'image', attachment: { attachmentId: `sha256:${'b'.repeat(64)}` as ImageBlock['attachment']['attachmentId'],
  width: 2, height: 2, mediaType: 'image/png', bytes: 80 } };
const attachments: VisionAttachments = {
  imageLimits: { maxImageBytes: 5_242_880, maxImagesPerMessage: 4, maxMessageImageBytes: 12_582_912,
    maxImagePixels: 20_000_000, maxImageDimension: 8192, mediaTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] },
  saveImage: async () => { throw new Error('real Host save must not be called'); },
  readImageRequest: async () => { throw new Error('real Host projection must not be called'); },
};
async function fixture(t: TestContext, race = false) {
  const f = await runtimeFixture({ budgets: { newMessageWaitMs: 0 },
    vision: { enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.test'] } });
  const gate = deferred(); const firstDisk = deferred(); let disks = 0;
  let transportOptions!: OneBotClientOptions; let stopped = false; const timers = new Set<() => void>();
  const identity = { selfId: '100', connectionEpoch: 'epoch-1' }; let sequence = 0; const calls: string[] = []; const readImages: string[] = [];
  const sent: string[] = []; const epoch = Object.freeze({});
  t.mock.method(CurrentMessageImages.prototype, 'prepare', async (candidates: readonly { url?: string }[]) => {
    readImages.push(...candidates.map(item => item.url ?? 'missing'));
    return { images: [image], status: [{ index: 1, state: 'ready', code: 'image-ready' }] };
  });
  const llm: Pick<LlmRuntime, 'prepareCall' | 'imageRequestPricing'> = {
    imageRequestPricing: () => ({ priceImages: items => items.map(() => ({ visualTokens: 100, text: 'image' })) }),
    prepareCall: async config => ({ config, context: { contextWindow: 1_000_000 }, inputModalities: ['text', 'image'], adapterDefaults: {},
      retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      stream: async function* (): AsyncIterable<StreamChunk> {
        calls.push(config.model);
        const text = config.model === 'router' ? '{"items":[{"id":"m1","mode":"chat","topic":"image"}]}' : config.model === 'retain' ? '{"facts":[]}' : 'delivery-only-image-reply';
        yield { type: 'text-delta', index: 0, text }; yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  };
  const transport: RuntimeTransport = {
    start() {}, dispose() { stopped = true; }, get identity() { return stopped ? undefined : identity; },
    getStatus: () => ({ state: stopped ? 'stopped' : 'ready', reconnectAttempt: 0, pending: 0, lateOutcomes: 0, droppedFrames: 0 }),
    getGroupMemberInfo: async (groupId, userId) => ({ ...identity, groupId, userId, checkedAt: f.now }),
    prepareTextSend: (_kind, _id, text) => ({ echo: `vision-${++sequence}`, connectionEpoch: identity.connectionEpoch,
      submit: async () => { sent.push(text); return { state: 'succeeded', messageId: `sent-${sequence}` }; } }),
  };
  const session = new RuntimeSession(f.repository, llm, new InMemoryKnowledge(), { readConfiguration: () => f.current,
    attachmentLease: { attachments, assertLive: () => {} }, readImageEpoch: () => epoch, now: () => f.now,
    schedule: callback => { timers.add(callback); return () => { timers.delete(callback); }; },
    createTransport: options => { transportOptions = options; return transport; },
    resolveRoutes: async (config, persona) => Object.fromEntries(STAGES.map(stage => [stage,
      inheritRoute(persona.models[stage], config.models[stage], { provider: 'mock', model: stage }, stage)])) as FiveRoutes,
    availableDiskBytes: async () => { if (++disks === 1 && race) { firstDisk.resolve(); await gate.promise; } return 1_000_000_000_000; },
  });
  t.after(async () => { await session.stop(); await f.repository.close(); });
  await session.start();
  const event = async (id: string, text = '小忆 看图', group = '300') => {
    await transportOptions.onEvent?.({ post_type: 'message', self_id: '100', message_type: 'group', user_id: '200', group_id: group,
      message_id: id, time: Math.floor(f.now / 1000), message: [
        { type: 'text', data: { text } }, { type: 'image', data: { file: 'never-local.png', url: 'https://images.example.test/photo?locator=SECRET_LOCATOR' } },
      ] }, identity);
  };
  const tick = async () => { f.advance(250); const batch = [...timers]; timers.clear(); for (const callback of batch) callback(); await checkpoint(); };
  return { f, session, event, tick, calls, readImages, sent, gate, firstDisk, timers };
}

test('Session ignores disallowed groups and accepts ordinary image messages; stop clears transient candidates', async t => {
  const s = await fixture(t);
  await s.event('disallowed', '小忆 看图', '999');
  assert.equal(s.session.getStatus().vision.entries, 0); assert.equal(s.readImages.length, 0);
  await s.event('ordinary', '只是一个表情包'); assert.equal(s.session.getStatus().vision.entries, 1);
  assert.equal(JSON.stringify(s.f.repository.read()).includes('SECRET_LOCATOR'), false);
  await s.session.stop(); assert.equal(s.session.getStatus().vision.entries, 0); assert.equal(s.readImages.length, 0);
});

test('Session transfers candidates once, runs only approved reply images and creates no image experience', async t => {
  const s = await fixture(t); await s.event('normal'); await s.event('normal');
  assert.equal(s.session.getStatus().vision.entries, 1); await s.tick();
  assert.deepEqual(s.calls, ['router', 'reply']); assert.equal(s.sent.length, 1); assert.equal(s.readImages.length, 1);
  assert.equal(s.session.getStatus().vision.entries, 0);
  assert.equal(Object.values(s.f.repository.read().tasks).some(task => task.kind === 'experience'), false);
  assert.equal(JSON.stringify(s.f.repository.read()).includes('SECRET_LOCATOR'), false);
});

test('concurrent duplicate winner cannot lose the first invocation candidate reservation', async t => {
  const s = await fixture(t, true);
  const first = s.event('duplicate-race'); await s.firstDisk.promise;
  await s.event('duplicate-race');
  assert.equal(Object.values(s.f.repository.read().replies).length, 1);
  s.gate.resolve(); await first;
  assert.equal(s.session.getStatus().vision.entries, 1, 'losing invocation must transfer, not release, matching accepted candidates');
  await s.tick(); assert.equal(s.readImages.length, 1); assert.equal(s.sent.length, 1);
});

test('forgetting an admitted image prunes candidates before any preparation', async t => {
  const s = await fixture(t); await s.event('forget-image');
  assert.equal(s.session.getStatus().vision.entries, 1);
  const source = Object.values(s.f.repository.read().sources)[0]!;
  await s.session.forgetBySource(source.sourceId);
  assert.equal(s.session.getStatus().vision.entries, 0); await s.tick(); assert.equal(s.readImages.length, 0);
});
