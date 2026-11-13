import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { AttachmentStore } from '@deepseek-ai/dsh-attachment';
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@deepseek-ai/dsh-attachment';
import { AttachmentLeaseError, observeAttachmentLifetime } from '../src/vision/attachment-lifetime.js';
import type { AttachmentLease } from '../src/vision/attachment-lifetime.js';

/** A real Cordis service, but deliberately incapable of image/filesystem writes. */
class TestAttachments extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits;
  writes = 0;
  closes = 0;
  constructor(ctx: Context, limit = 1024) {
    super(ctx);
    this.imageLimits = { maxImageBytes: limit, maxImagesPerMessage: 2, maxMessageImageBytes: 2048,
      maxImagePixels: 4096, maxImageDimension: 64, mediaTypes: ['image/png'] };
  }
  async validateImage(_input: SaveImageAttachment): Promise<void> { throw new Error('unexpected image validation'); }
  async saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.writes++;
    throw new Error('test service must not write');
  }
  async readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> { throw new Error('unexpected image read'); }
  close() { this.closes++; }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function provide(ctx: Context, limit = 1024) {
  let store!: TestAttachments;
  let cleaned = false;
  const fiber = ctx.plugin((child: Context) => {
    store = new TestAttachments(child, limit);
    child.effect(() => () => { cleaned = true; });
  });
  return { fiber, get store() { return store; }, get cleaned() { return cleaned; } };
}
async function settle(ctx: Context) {
  await Promise.all([...ctx.registry.values()].flatMap(runtime => [...runtime.fibers].map(fiber => fiber.await())));
}
function captured(observer: ReturnType<typeof observeAttachmentLifetime>): AttachmentLease {
  const lease = observer.capture(); assert.ok(lease); return lease;
}
function revoked(lease: AttachmentLease) {
  assert.throws(() => lease.assertLive(), error => {
    assert.ok(error instanceof AttachmentLeaseError);
    assert.equal(error.code, 'vision-attachments-revoked');
    assert.equal(error.message, error.code);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    return true;
  });
}

// Public-method instrumentation only: the real Cordis injection callback stays
// pending after this observer's synchronous setup, with no fake Context/fiber.
function pendingInjection(ctx: Context) {
  const entered = deferred(); const gate = deferred();
  let activation = 0; let childContext: Context | undefined;
  const scoped = ctx.extend({
    inject(deps: Parameters<Context['inject']>[0], callback: Parameters<Context['inject']>[1]) {
      return ctx.inject(deps, async child => {
        childContext = child;
        callback(child, undefined);
        if (++activation === 1) { entered.resolve(); await gate.promise; }
      });
    },
  });
  return { ctx: scoped, entered, gate, get child() { return childContext; } };
}

test('real AttachmentStore returns unequal get proxies without invalidating the immutable activation lease', async t => {
  const ctx = new Context(); const provider = provide(ctx); await provider.fiber.await();
  const observer = observeAttachmentLifetime(ctx);
  t.after(async () => { await observer.dispose(); await provider.fiber.dispose(); });
  await observer.ready();
  assert.notEqual(ctx.get('attachments'), ctx.get('attachments'), 'actual Cordis service reads create fresh proxies');
  const lease = captured(observer);
  assert.equal(Object.isFrozen(lease), true);
  assert.equal(lease.attachments.imageLimits.maxImageBytes, 1024);
  for (let i = 0; i < 5; i++) {
    void ctx.get('attachments'); lease.assertLive(); assert.equal(observer.capture(), lease);
  }
  assert.equal(provider.store.writes, 0);
});

test('unrelated service activation/removal does not invalidate an attachments lease', async t => {
  const ctx = new Context(); const provider = provide(ctx); await provider.fiber.await();
  const observer = observeAttachmentLifetime(ctx); await observer.ready();
  t.after(async () => { await observer.dispose(); await provider.fiber.dispose(); });
  const lease = captured(observer);
  const unrelated = ctx.plugin((child: Context) => { child.provide('unrelated-vision-test', { active: true }); });
  await unrelated.await(); lease.assertLive(); assert.equal(observer.capture(), lease);
  await unrelated.dispose(); lease.assertLive(); assert.equal(observer.capture(), lease);
});

test('provider unload refuses the lease synchronously, before asynchronous service/effect disposal', async t => {
  const ctx = new Context(); const provider = provide(ctx); await provider.fiber.await();
  const observer = observeAttachmentLifetime(ctx); await observer.ready();
  t.after(async () => { await observer.dispose(); await provider.fiber.dispose(); });
  const lease = captured(observer);
  const unloading = provider.fiber.dispose();
  assert.equal(provider.cleaned, false, 'no async disposer has run yet');
  assert.equal(ctx.get('attachments'), undefined, 'strict public get rejects the UNLOADING provider');
  revoked(lease); assert.equal(observer.capture(), undefined);
  await unloading;
  assert.equal(provider.cleaned, true); assert.equal(provider.store.closes, 0);
  assert.equal(provider.store.writes, 0);
});

test('replacement gets a new lease and old late work can never revive or write', async t => {
  const ctx = new Context(); const first = provide(ctx); await first.fiber.await();
  const observer = observeAttachmentLifetime(ctx); await observer.ready();
  const old = captured(observer); const gate = deferred(); let lateCalls = 0;
  const late = (async () => { await gate.promise; old.assertLive(); lateCalls++; })();
  const refused = assert.rejects(late, { code: 'vision-attachments-revoked' });
  await first.fiber.dispose();
  const replacement = provide(ctx, 512); await replacement.fiber.await(); await settle(ctx);
  t.after(async () => { gate.resolve(); await observer.dispose(); await replacement.fiber.dispose(); });
  const fresh = captured(observer); assert.notEqual(fresh, old);
  assert.equal(fresh.attachments.imageLimits.maxImageBytes, 512); fresh.assertLive();
  revoked(old); gate.resolve(); await refused; revoked(old);
  assert.equal(lateCalls, 0); assert.equal(first.store.writes + replacement.store.writes, 0);
  assert.equal(first.store.closes + replacement.store.closes, 0);
});

test('same-name services in isolated Cordis scopes do not cross-invalidate', async t => {
  const root = new Context(); const a = root.isolate('attachments'); const b = root.isolate('attachments');
  const first = provide(a, 111); const second = provide(b, 222);
  await first.fiber.await(); await second.fiber.await();
  const one = observeAttachmentLifetime(a); const two = observeAttachmentLifetime(b);
  await one.ready(); await two.ready();
  const leaseA = captured(one); const leaseB = captured(two);
  await first.fiber.dispose(); revoked(leaseA); leaseB.assertLive(); assert.equal(two.capture(), leaseB);
  const replacement = provide(a, 333); await replacement.fiber.await(); await settle(root);
  t.after(async () => { await one.dispose(); await two.dispose(); await replacement.fiber.dispose(); await second.fiber.dispose(); });
  assert.equal(captured(one).attachments.imageLimits.maxImageBytes, 333);
  assert.equal(two.capture(), leaseB); leaseB.assertLive(); revoked(leaseA);
});

test('ready settles with no service; capture remains absent and later activation is observed', { timeout: 1000 }, async t => {
  const ctx = new Context(); const observer = observeAttachmentLifetime(ctx);
  t.after(() => observer.dispose());
  assert.equal(observer.capture(), undefined); await observer.ready(); assert.equal(observer.capture(), undefined);
  const provider = provide(ctx); await provider.fiber.await(); await settle(ctx);
  t.after(() => provider.fiber.dispose());
  captured(observer).assertLive();
});

test('dispose before the queued activation callback cannot publish a lease later', async t => {
  const ctx = new Context(); const provider = provide(ctx); await provider.fiber.await();
  t.after(() => provider.fiber.dispose());
  const observer = observeAttachmentLifetime(ctx); const disposing = observer.dispose();
  assert.equal(observer.capture(), undefined);
  await disposing; await observer.ready(); assert.equal(observer.capture(), undefined);
  assert.equal(observer.dispose(), disposing, 'disposal is idempotent');
  assert.equal(provider.store.closes, 0);
});

test('dispose synchronously revokes during a pending actual inject callback and waits for its cleanup', async t => {
  const ctx = new Context(); const provider = provide(ctx); await provider.fiber.await();
  const pending = pendingInjection(ctx); const observer = observeAttachmentLifetime(pending.ctx);
  t.after(async () => { pending.gate.resolve(); await observer.dispose(); await provider.fiber.dispose(); });
  await pending.entered.promise;
  assert.equal(pending.child!.fiber.state, 1, 'pinned Cordis LOADING state');
  const lease = captured(observer); lease.assertLive();
  let completed = false;
  const disposing = observer.dispose(); void disposing.then(() => { completed = true; });
  revoked(lease); assert.equal(observer.capture(), undefined);
  await Promise.resolve(); assert.equal(completed, false, 'Cordis disposal joins the in-flight callback');
  pending.gate.resolve(); await disposing; await observer.ready();
  revoked(lease); assert.equal(observer.capture(), undefined);
  assert.equal(provider.store.closes, 0); assert.equal(provider.store.writes, 0);
});

test('scoped service notifications fence replacement while the old inject activation is still LOADING', async t => {
  const ctx = new Context(); const first = provide(ctx); await first.fiber.await();
  const pending = pendingInjection(ctx); const observer = observeAttachmentLifetime(pending.ctx);
  await pending.entered.promise; const old = captured(observer);
  const unloading = first.fiber.dispose();
  // Run Cordis's public effect cleanup checkpoint, but leave its injected
  // callback unresolved. Do not assert the old lease while presence is absent:
  // the test must prove notification revocation, not just a sticky failed check.
  await Promise.resolve();
  const replacement = provide(ctx, 512); await replacement.fiber.await();
  t.after(async () => { pending.gate.resolve(); await unloading; await observer.dispose(); await replacement.fiber.dispose(); });
  assert.ok(ctx.get('attachments'));
  assert.equal(pending.child!.fiber.state, 1, 'old callback remains LOADING despite dependency replacement');
  revoked(old);
  pending.gate.resolve(); await unloading; await settle(ctx);
  const fresh = captured(observer); assert.notEqual(fresh, old); fresh.assertLive(); revoked(old);
});

test('owner fiber disposal immediately fences its borrowed lease, without closing the provider', async t => {
  const root = new Context(); const provider = provide(root); await provider.fiber.await();
  let observer!: ReturnType<typeof observeAttachmentLifetime>;
  const owner = root.plugin((ctx: Context) => { observer = observeAttachmentLifetime(ctx); });
  await owner.await(); await observer.ready(); const lease = captured(observer);
  t.after(async () => { await owner.dispose(); await provider.fiber.dispose(); });
  const unloading = owner.dispose(); revoked(lease); assert.equal(observer.capture(), undefined);
  await unloading; revoked(lease); assert.equal(provider.store.closes, 0);
});

test('lease errors expose only fixed safe codes and no raw cause/message', () => {
  for (const code of ['vision-attachments-unavailable', 'vision-attachments-revoked'] as const) {
    const error = new AttachmentLeaseError(code);
    assert.equal(error.code, code); assert.equal(error.message, code); assert.equal(Object.hasOwn(error, 'cause'), false);
  }
  const error = new AttachmentLeaseError('PRIVATE_PROVIDER_MESSAGE' as 'vision-attachments-revoked');
  assert.equal(error.code, 'vision-attachments-revoked'); assert.equal(error.message, error.code);
});
