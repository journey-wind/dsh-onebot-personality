import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as checkpoint } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { AttachmentError, AttachmentStore } from '@deepseek-ai/dsh-attachment';
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment';
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import sharp, { type Metadata, type Sharp } from 'sharp';
import { STAGES } from '../src/config.js';
import { inheritRoute } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import type { OneBotClientOptions } from '../src/onebot/client.js';
import { RuntimeSession } from '../src/runtime/session.js';
import type { RuntimeTransport } from '../src/runtime/session.js';
import { observeAttachmentLifetime } from '../src/vision/attachment-lifetime.js';
import { CurrentMessageImages } from '../src/vision/images.js';
import { runtimeFixture } from './helpers/runtime.js';
import { InMemoryKnowledge } from './helpers/knowledge.js';

// Real Cordis service lifetimes, real Session/CurrentMessageImages and real sharp decode.
// Only the downloader, Host in-RAM persistence, LLM stream and QQ transport are doubles.
const SECRET = 'PRIVATE_HOST_DETAIL';
const LOCATOR = 'PRIVATE_IMAGE_LOCATOR';
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function pause() { return { entered: deferred(), release: deferred() }; }
async function held(gate: ReturnType<typeof pause>) { gate.entered.resolve(); await gate.release.promise; }
async function until(check: () => boolean, label: string) {
  for (let n = 0; n < 1000; n++) { if (check()) return; await checkpoint(); }
  assert.fail(`did not settle: ${label}`);
}

class MemoryAttachments extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 5_242_880, maxImagesPerMessage: 4, maxMessageImageBytes: 12_582_912,
    maxImagePixels: 20_000_000, maxImageDimension: 8192, mediaTypes: ['image/png'],
  };
  readonly saved: SaveImageAttachment[] = [];
  saveHook: (() => Promise<void>) | undefined;
  saveError: unknown;
  writes = 0;
  closes = 0;
  constructor(ctx: Context) { super(ctx); }
  async validateImage(_input: SaveImageAttachment): Promise<void> { throw new Error('unexpected Host validation'); }
  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.writes++;
    await this.saveHook?.();
    if (this.saveError !== undefined) throw this.saveError;
    // Host persistence remains in RAM. Bytes really came through plugin normalization.
    const metadata = await sharp(input.data).metadata();
    this.saved.push({ data: Uint8Array.from(input.data), mediaType: input.mediaType });
    return {
      attachmentId: createHash('sha256').update(input.data).digest('hex') as ImageAttachmentRef['attachmentId'],
      width: metadata.width, height: metadata.height, mediaType: input.mediaType, bytes: input.data.byteLength,
    };
  }
  async readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> { throw new Error('unexpected Host read'); }
  close() { this.closes++; }
}
function provide(ctx: Context) {
  let store!: MemoryAttachments;
  const fiber = ctx.plugin((child: Context) => { store = new MemoryAttachments(child); });
  return { fiber, get store() { return store; } };
}
async function settleCordis(ctx: Context) {
  await Promise.all([...ctx.registry.values()].flatMap(runtime => [...runtime.fibers].map(fiber => fiber.await())));
}
interface Hooks {
  download?: () => Promise<void>;
  prepareCall?: (model: string) => void | Promise<void>;
}
async function fixture(t: TestContext, hooks: Hooks = {}) {
  const ctx = new Context();
  const providers = [provide(ctx)]; await providers[0]!.fiber.await();
  const observer = observeAttachmentLifetime(ctx); await observer.ready();
  const lease = observer.capture(); assert.ok(lease);
  const f = await runtimeFixture({ budgets: { newMessageWaitMs: 0 },
    vision: { enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.test'] } });
  const raster = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#a03070' } }).png().toBuffer();
  const calls: GenerateOptions[] = []; const sent: string[] = []; const downloads: string[] = [];
  const timers = new Set<() => void>(); const epoch = Object.freeze({});
  let options!: OneBotClientOptions; let stopped = false; let sequence = 0; let processors = 0;
  const identity = { selfId: '100', connectionEpoch: 'lifetime-session-1' };
  const llm: Pick<LlmRuntime, 'prepareCall' | 'imageRequestPricing'> = {
    imageRequestPricing: () => ({ priceImages: items => items.map(() => ({ visualTokens: 100, text: 'image' })) }),
    prepareCall: async config => {
      await hooks.prepareCall?.(config.model);
      return { config, context: { contextWindow: 1_000_000 }, inputModalities: ['text', 'image'], adapterDefaults: {},
        retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
        stream: async function* (request): AsyncIterable<StreamChunk> {
          calls.push(request);
          const text = config.model === 'router' ? '{"items":[{"id":"m1","mode":"chat","topic":"image"}]}' : config.model === 'retain' ? '{"facts":[]}' : 'safe-image-answer';
          yield { type: 'text-delta', index: 0, text }; yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  const transport: RuntimeTransport = {
    start() {}, dispose() { stopped = true; }, get identity() { return stopped ? undefined : identity; },
    getStatus: () => ({ state: stopped ? 'stopped' : 'ready', reconnectAttempt: 0, pending: 0, lateOutcomes: 0, droppedFrames: 0 }),
    getGroupMemberInfo: async (groupId, userId) => ({ ...identity, groupId, userId, checkedAt: f.now }),
    prepareTextSend: (_kind, _id, text) => ({ echo: `lifetime-${++sequence}`, connectionEpoch: identity.connectionEpoch,
      submit: async () => { sent.push(text); return { state: 'succeeded', messageId: `sent-${sequence}` }; } }),
  };
  const session = new RuntimeSession(f.repository, llm, new InMemoryKnowledge(), {
    readConfiguration: () => f.current, attachmentLease: lease, readImageEpoch: () => epoch, now: () => f.now,
    createImageProcessor: attachments => {
      processors++;
      return new CurrentMessageImages(attachments, async (url, _limits, signal, check) => {
        downloads.push(url); check(); await hooks.download?.(); signal.throwIfAborted(); check();
        return { data: raster, mediaType: 'image/png' };
      });
    },
    schedule: callback => { timers.add(callback); return () => { timers.delete(callback); }; },
    createTransport: value => { options = value; return transport; },
    resolveRoutes: async (config, persona) => Object.fromEntries(STAGES.map(stage => [stage,
      inheritRoute(persona.models[stage], config.models[stage], { provider: 'mock', model: stage }, stage)])) as FiveRoutes,
    availableDiskBytes: async () => 1_000_000_000_000,
  });
  t.after(async () => {
    await session.stop(); await observer.dispose();
    for (const provider of providers) { await provider.fiber.dispose(); assert.equal(provider.store.closes, 0, 'borrower never closes Host capability'); }
    await f.repository.close();
  });
  await session.start();
  const event = async (id: string) => options.onEvent?.({
    post_type: 'message', self_id: '100', message_type: 'group', user_id: '200', group_id: '300', message_id: id,
    time: Math.floor(f.now / 1000), message: [
      { type: 'text', data: { text: '小忆 看图' } },
      { type: 'image', data: { file: 'never-read-local.png', url: `https://images.example.test/image?locator=${LOCATOR}` } },
    ],
  }, identity);
  const tick = async () => {
    f.advance(250); const batch = [...timers]; timers.clear(); for (const callback of batch) callback(); await checkpoint();
  };
  const done = async () => until(() => Object.values(f.repository.read().replies).length > 0
    && Object.values(f.repository.read().replies).every(reply => !['pending', 'generating', 'prepared', 'sending'].includes(reply.state))
    && session.getStatus().workers.onlineActive === 0, 'reply completion');
  const nativeCalls = () => calls.filter(call => call.messages.some(message => Array.isArray(message.content)
    && message.content.some(block => block.type === 'image')));
  const assertClean = () => {
    const durable = JSON.stringify(f.repository.read());
    assert.equal(durable.includes(SECRET), false); assert.equal(durable.includes(LOCATOR), false);
    assert.equal(durable.includes('https://images.example.test'), false);
  };
  const errors = () => Object.values(f.repository.read().replies).flatMap(reply => reply.stageErrors ?? []);
  const replace = async () => {
    await providers[0]!.fiber.dispose(); const next = provide(ctx); providers.push(next);
    await next.fiber.await(); await settleCordis(ctx); return next;
  };
  return { ctx, observer, lease, f, session, providers, event, tick, done, nativeCalls, calls, sent, downloads, errors, assertClean, replace,
    get processors() { return processors; }, get host() { return providers[0]!.store; } };
}

test('actual Session sends native images across unequal real Cordis get proxies', { timeout: 10_000 }, async t => {
  const s = await fixture(t);
  assert.notEqual(s.ctx.get('attachments'), s.ctx.get('attachments'));
  for (let n = 0; n < 4; n++) { void s.ctx.get('attachments'); s.lease.assertLive(); }
  await s.event('native-success'); await s.tick(); await s.done();
  assert.equal(s.processors, 1); assert.equal(s.downloads.length, 1, JSON.stringify({ errors: s.errors(), calls: s.calls.map(call => call.model), replies: Object.values(s.f.repository.read().replies) })); assert.equal(s.host.writes, 1); assert.equal(s.host.saved.length, 1);
  assert.equal(s.nativeCalls().length, 1); assert.equal(s.nativeCalls()[0]!.model, 'reply'); assert.equal(s.sent.length, 1);
  assert.equal(s.errors().some(code => code.startsWith('reply:image:')), false); s.assertClean();
});

for (const phase of ['download', 'metadata', 'Host-save'] as const) {
  test(`provider unload during actual ${phase} blocks native dispatch and preserves revoked diagnostic`, { timeout: 10_000 }, async t => {
    const gate = pause(); t.after(() => gate.release.resolve());
    const s = await fixture(t, phase === 'download' ? { download: () => held(gate) } : {});
    if (phase === 'Host-save') s.host.saveHook = () => held(gate);
    if (phase === 'metadata') {
      const prototype = Object.getPrototypeOf(sharp()) as { metadata: () => Promise<Metadata> };
      const original = prototype.metadata;
      t.mock.method(prototype, 'metadata', async function (this: Sharp) {
        const result = await original.call(this); await held(gate); return result;
      });
    }
    await s.event(`unload-${phase}`); await s.tick(); await gate.entered.promise;
    const unloading = s.providers[0]!.fiber.dispose();
    assert.throws(() => s.lease.assertLive(), { code: 'vision-attachments-revoked' });
    gate.release.resolve(); await unloading; await s.done();
    assert.equal(s.nativeCalls().length, 0); assert.ok(s.errors().includes('reply:image:vision-attachments-revoked'));
    assert.equal(s.host.writes, phase === 'Host-save' ? 1 : 0);
    assert.equal(s.sent.length, 1, 'safe text-only fallback remains permitted'); s.assertClean();
  });
}

test('late old Session work cannot acquire a replacement AttachmentStore activation', { timeout: 10_000 }, async t => {
  const gate = pause(); t.after(() => gate.release.resolve());
  const s = await fixture(t, { download: () => held(gate) });
  await s.event('replacement-race'); await s.tick(); await gate.entered.promise;
  const next = await s.replace(); const fresh = s.observer.capture(); assert.ok(fresh); assert.notEqual(fresh, s.lease); fresh.assertLive();
  gate.release.resolve(); await s.done();
  assert.equal(s.nativeCalls().length, 0); assert.equal(s.host.writes, 0); assert.equal(next.store.writes, 0);
  assert.ok(s.errors().includes('reply:image:vision-attachments-revoked'));
  assert.throws(() => s.lease.assertLive(), { code: 'vision-attachments-revoked' }); s.assertClean();
});

for (const action of ['source-forget', 'Session-stop'] as const) {
  test(`${action} while downloading still prevents Host save, native dispatch and QQ send`, { timeout: 10_000 }, async t => {
    const gate = pause(); t.after(() => gate.release.resolve());
    const s = await fixture(t, { download: () => held(gate) });
    await s.event(action); await s.tick(); await gate.entered.promise;
    if (action === 'source-forget') {
      const source = Object.values(s.f.repository.read().sources)[0]!;
      await s.session.forgetBySource(source.sourceId);
    } else await s.session.stop();
    gate.release.resolve();
    await until(() => s.session.getStatus().workers.onlineActive === 0, 'cancelled online work');
    s.lease.assertLive(); assert.equal(s.host.writes, 0); assert.equal(s.nativeCalls().length, 0); assert.equal(s.sent.length, 0); s.assertClean();
  });
}

for (const kind of ['fixed', 'unknown'] as const) {
  test(`Host save ${kind} error persists only its safe fixed diagnostic`, { timeout: 10_000 }, async t => {
    const s = await fixture(t);
    s.host.saveError = kind === 'fixed'
      ? new AttachmentError(`${SECRET} https://private.test/?token=${SECRET}`, 'ATTACHMENT_WRITE_FAILED', { cause: new Error(SECRET) })
      : Object.assign(new Error(`${SECRET} https://private.test/?token=${SECRET}`, { cause: new Error(SECRET) }), { code: `ATTACHMENT_${SECRET}` });
    await s.event(`host-error-${kind}`); await s.tick(); await s.done();
    assert.equal(s.host.writes, 1); assert.equal(s.nativeCalls().length, 0); assert.equal(s.sent.length, 1);
    assert.ok(s.errors().includes(`reply:image:${kind === 'fixed' ? 'ATTACHMENT_WRITE_FAILED' : 'attachment-unavailable'}`));
    assert.equal(s.errors().some(code => code.includes('image-processing-failed')), false); s.assertClean();
  });
}

test('unknown image preflight failure gets its phase code without leaking provider body or URL', { timeout: 10_000 }, async t => {
  let first = true;
  const s = await fixture(t, { prepareCall: model => {
    if (!first || model !== 'reply') return; first = false;
    throw Object.assign(new Error(`${SECRET} https://private.test/?token=${SECRET}`, { cause: new Error(SECRET) }), { code: `image-${SECRET}` });
  } });
  await s.event('unknown-preflight'); await s.tick(); await s.done();
  assert.equal(s.downloads.length, 0); assert.equal(s.host.writes, 0); assert.equal(s.nativeCalls().length, 0);
  assert.ok(s.errors().includes('reply:image:image-preflight-failed')); assert.equal(s.sent.length, 1); s.assertClean();
});
