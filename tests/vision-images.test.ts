import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { ImageAttachmentRef, SaveImageAttachment } from '@deepseek-ai/dsh-attachment';
import { parseConfig } from '../src/config.js';
import { CurrentMessageImages, normalizeVisionImage, VisionImageError } from '../src/vision/images.js';
import type { VisionAttachments, VisionReadContext } from '../src/vision/images.js';
import { VisionDownloadError } from '../src/vision/download.js';
import type { downloadImage } from '../src/vision/download.js';

// Synthetic rasters and in-memory attachment references only. No HTTP, Host, profile or provider.
const policy = parseConfig({ vision: {
  enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.test'],
} }).vision;
const candidates = (count: number) => Array.from({ length: count }, (_, n) => ({
  index: n + 1, url: `https://images.example.test/${n + 1}.png`,
}));
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function context() {
  const controller = new AbortController();
  const denied = new Error('authorization-withdrawn');
  let revoked = false;
  let authorizations = 0;
  const check = () => { if (revoked) throw denied; };
  const ctx: VisionReadContext = {
    signal: controller.signal, deadlineAt: Date.now() + 60_000,
    authorize: async () => { authorizations++; check(); }, check,
  };
  return { ctx, controller, denied, revoke: () => { revoked = true; }, authorizations: () => authorizations };
}
async function png(width = 8, height = 4): Promise<SaveImageAttachment> {
  return { data: await sharp({ create: { width, height, channels: 3, background: '#c02070' } }).png().toBuffer(), mediaType: 'image/png' };
}
async function ref(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
  const meta = await sharp(input.data).metadata();
  return {
    attachmentId: createHash('sha256').update(input.data).digest('hex') as ImageAttachmentRef['attachmentId'],
    mediaType: input.mediaType, bytes: input.data.byteLength, width: meta.width, height: meta.height,
  };
}
function store() {
  const saves: SaveImageAttachment[] = [];
  const attachments: VisionAttachments = {
    imageLimits: {
      maxImageBytes: 20_971_520, maxImagesPerMessage: 8, maxMessageImageBytes: 41_943_040,
      maxImagePixels: 80_000_000, maxImageDimension: 8192,
      mediaTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    },
    saveImage: async input => { saves.push(structuredClone(input)); return ref(input); },
    readImageRequest: async () => { throw new Error('No provider request projection may be called in these tests.'); },
  };
  return { attachments, saves };
}
function imageError(code: string) {
  return (error: unknown) => error instanceof VisionImageError && error.code === code && error.message === code;
}

async function animatedGif(): Promise<SaveImageAttachment> {
  // Two 2x1 frames stacked vertically: red/green, then blue/white.
  const data = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  return { mediaType: 'image/gif', data: await sharp(data, {
    raw: { width: 2, height: 2, channels: 3, pageHeight: 1 },
  }).gif({ delay: [50, 50], loop: 0 }).toBuffer() };
}

test('normalization fully decodes PNG, JPEG and WebP into bounded metadata-free PNG without enlargement', async () => {
  for (const [format, mediaType] of [['png', 'image/png'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']] as const) {
    const data = await sharp({ create: { width: 8, height: 4, channels: 3, background: '#da4060' } })[format]().toBuffer();
    const result = await normalizeVisionImage({ data, mediaType, name: 'C:\\secret\\image.jpg' }, policy, new AbortController().signal);
    const metadata = await sharp(result.data).metadata();
    assert.equal(result.mediaType, 'image/png');
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 8); assert.equal(metadata.height, 4);
    assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined);
    assert.equal(Object.hasOwn(result, 'name'), false);
    assert.equal((await sharp(result.data).raw().toBuffer()).byteLength, 8 * 4 * 3);
  }
});

test('normalization applies EXIF orientation, downsizes longest edge, and strips EXIF and ICC', async () => {
  const data = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#de2030' } })
    .withMetadata({ orientation: 6, exif: { IFD0: { ImageDescription: 'PRIVATE_CAMERA_DESCRIPTION' } } })
    .jpeg().toBuffer();
  const before = await sharp(data).metadata();
  assert.equal(before.orientation, 6); assert.ok(before.exif); assert.ok(before.icc);
  const result = await normalizeVisionImage({ data, mediaType: 'image/jpeg' }, { ...policy, maxDimension: 32 }, new AbortController().signal);
  const after = await sharp(result.data).metadata();
  assert.equal(after.width, 16); assert.equal(after.height, 32);
  assert.equal(after.orientation, undefined); assert.equal(after.exif, undefined); assert.equal(after.icc, undefined);
  assert.equal(Buffer.from(result.data).includes(Buffer.from('PRIVATE_CAMERA_DESCRIPTION')), false);
});

test('normalization rejects MIME mismatches, nonimages and truncated rasters even with readable metadata', async () => {
  const input = await png(64, 64);
  await assert.rejects(normalizeVisionImage({ ...input, mediaType: 'image/jpeg' }, policy, new AbortController().signal), imageError('invalid-image-or-pixels'));
  await assert.rejects(normalizeVisionImage({ data: Buffer.from('not an image'), mediaType: 'image/png' }, policy, new AbortController().signal), imageError('invalid-image-or-pixels'));
  const raw = Buffer.alloc(64 * 64 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 73 + (i >>> 3) * 29) & 255;
  const encoded = await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).png().toBuffer();
  const truncated = encoded.subarray(0, Math.floor(encoded.length * 0.6));
  assert.equal((await sharp(truncated).metadata()).width, 64);
  await assert.rejects(normalizeVisionImage({ data: truncated, mediaType: 'image/png' }, policy, new AbortController().signal), imageError('invalid-image-or-pixels'));
});

test('normalization checks original pixel count before resizing and checks final encoded bytes', async () => {
  const bomb = await png(1024, 1024);
  await assert.rejects(normalizeVisionImage(bomb, { ...policy, maxPixels: 1000, maxDimension: 4 }, new AbortController().signal), imageError('invalid-image-or-pixels'));
  const input = await png();
  await assert.rejects(normalizeVisionImage(input, { ...policy, maxImageBytes: 1 }, new AbortController().signal), imageError('normalized-image-too-large'));
});

test('normalization observes cancellation before touching invalid input', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled-before-decode'); controller.abort(reason);
  await assert.rejects(normalizeVisionImage({ data: Buffer.alloc(0), mediaType: 'image/png' }, policy, controller.signal), error => error === reason);
});

test('animated GIF normalization decodes only first frame and preparation advertises firstFrameOnly', async () => {
  const input = await animatedGif();
  const original = await sharp(input.data, { animated: true }).metadata();
  assert.equal(original.pages, 2); assert.equal(original.pageHeight, 1);
  const expected = await sharp(input.data, { page: 0, pages: 1 }).ensureAlpha().raw().toBuffer();
  const normalized = await normalizeVisionImage(input, policy, new AbortController().signal);
  const actual = await sharp(normalized.data).ensureAlpha().raw().toBuffer();
  assert.deepEqual(actual, expected);
  const metadata = await sharp(normalized.data).metadata();
  assert.equal(metadata.width, 2); assert.equal(metadata.height, 1); assert.equal(metadata.pages, undefined);
  const { attachments, saves } = store();
  const result = await new CurrentMessageImages(attachments, async () => input).prepare(candidates(1), policy, context().ctx);
  assert.equal(result.images.length, 1); assert.equal(saves.length, 1);
  assert.deepEqual(result.status, [{ index: 1, state: 'ready', code: 'image-ready', firstFrameOnly: true }]);
  assert.equal(saves[0]?.mediaType, 'image/png');
});

test('preparation keeps order, counts missing images, and obeys tighter Host image count', async () => {
  const input = await png();
  const { attachments, saves } = store(); attachments.imageLimits.maxImagesPerMessage = 2;
  let downloads = 0;
  const download: typeof downloadImage = async () => { downloads++; return input; };
  const result = await new CurrentMessageImages(attachments, download).prepare([
    { index: 1 }, ...candidates(4).slice(1),
  ], { ...policy, maxImages: 3 }, context().ctx);
  assert.equal(downloads, 1); assert.equal(saves.length, 1); assert.equal(result.images.length, 1);
  assert.deepEqual(result.status, [
    { index: 1, state: 'unavailable', code: 'image-url-unavailable' },
    { index: 2, state: 'ready', code: 'image-ready' },
    { index: 3, state: 'unavailable', code: 'too-many-images' },
    { index: 4, state: 'unavailable', code: 'too-many-images' },
  ]);
  assert.match(result.images[0]!.attachment.attachmentId, /^[a-f0-9]{64}$/);
  assert.equal(result.images[0]!.attachment.attachmentId, createHash('sha256').update(saves[0]!.data).digest('hex'));
});

test('configuration image count and Host per-image bytes independently tighten preparation', async () => {
  const input = await png(); const { attachments, saves } = store();
  attachments.imageLimits.maxImageBytes = input.data.byteLength;
  const allowances: number[] = [];
  const download: typeof downloadImage = async (_url, limits) => { allowances.push(limits.maxImageBytes); return input; };
  const result = await new CurrentMessageImages(attachments, download).prepare(candidates(3), { ...policy, maxImages: 1 }, context().ctx);
  assert.deepEqual(allowances, [input.data.byteLength]); assert.equal(saves.length, 1);
  assert.deepEqual(result.status.map(status => status.code), ['image-ready', 'too-many-images', 'too-many-images']);
});

test('failed downloads retain worst-case reservations and cannot reopen aggregate byte allowance', async () => {
  const { attachments, saves } = store();
  const allowances: number[] = [];
  const download: typeof downloadImage = async (_url, limits) => { allowances.push(limits.maxImageBytes); throw new VisionDownloadError('NETWORK'); };
  const result = await new CurrentMessageImages(attachments, download).prepare(candidates(3), {
    ...policy, maxImageBytes: 100, maxMessageBytes: 150,
  }, context().ctx);
  assert.deepEqual(allowances, [100, 50]); assert.equal(saves.length, 0); assert.deepEqual(result.images, []);
  assert.deepEqual(result.status.map(status => status.code), ['NETWORK', 'NETWORK', 'message-images-too-large']);
});

test('successful short streams refund unused reservations while original bytes stay cumulatively counted', async () => {
  const input = await png(); const length = input.data.byteLength;
  const { attachments, saves } = store();
  const allowances: number[] = [];
  const download: typeof downloadImage = async (_url, limits) => { allowances.push(limits.maxImageBytes); return input; };
  const result = await new CurrentMessageImages(attachments, download).prepare(candidates(3), {
    ...policy, maxImageBytes: length * 2, maxMessageBytes: length * 2,
  }, context().ctx);
  assert.deepEqual(allowances, [length * 2, length]);
  assert.equal(saves.length, 2); assert.equal(result.images.length, 2);
  assert.equal(result.status[2]?.code, 'message-images-too-large');
});

test('normalized output has its own aggregate budget independent of smaller download inputs', async () => {
  const raw = Buffer.alloc(32 * 32 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 71 + (i >>> 4) * 19) & 255;
  const input: SaveImageAttachment = { data: await sharp(raw, { raw: { width: 32, height: 32, channels: 3 } }).jpeg({ quality: 15 }).toBuffer(), mediaType: 'image/jpeg' };
  const normalized = await normalizeVisionImage(input, policy, new AbortController().signal);
  assert.ok(normalized.data.byteLength > input.data.byteLength);
  const { attachments, saves } = store();
  attachments.imageLimits.maxMessageImageBytes = normalized.data.byteLength;
  const result = await new CurrentMessageImages(attachments, async () => input).prepare(candidates(2), policy, context().ctx);
  assert.equal(saves.length, 1); assert.equal(result.images.length, 1);
  assert.equal(result.status[1]?.code, 'message-images-too-large');
});

test('final Host attachment bytes, not only pre-Host PNG bytes, obey cumulative output limits', async () => {
  const input = await png(32, 32); const { attachments } = store();
  const normalized = await normalizeVisionImage(input, policy, new AbortController().signal);
  const hostData = await sharp(normalized.data).png({ compressionLevel: 0 }).toBuffer();
  assert.ok(hostData.byteLength > normalized.data.byteLength * 2);
  const budget = hostData.byteLength * 2 - 1;
  attachments.imageLimits.maxMessageImageBytes = budget;
  const published: ImageAttachmentRef[] = [];
  attachments.saveImage = async value => {
    const data = await sharp(value.data).png({ compressionLevel: 0 }).toBuffer();
    const attachment = await ref({ data, mediaType: 'image/png' }); published.push(attachment); return attachment;
  };
  const result = await new CurrentMessageImages(attachments, async () => input).prepare(candidates(2), policy, context().ctx);
  assert.equal(published.length, 2); // Host writes may persist, but over-budget refs must never be used.
  assert.equal(result.images.length, 1);
  assert.ok(result.images.reduce((total, image) => total + image.attachment.bytes, 0) <= budget);
  assert.equal(result.status[1]?.code, 'message-images-too-large');
});

test('unavailable codec, download and Host failures return only fixed status codes and no refs', async () => {
  const { attachments, saves } = store();
  const input = await png();
  attachments.saveImage = async () => { throw new Error('sensitive-host-path-and-provider-detail'); };
  const downloads: typeof downloadImage = async url => url.endsWith('/1.png')
    ? { data: Buffer.from('broken PNG'), mediaType: 'image/png' } : input;
  const result = await new CurrentMessageImages(attachments, downloads).prepare(candidates(2), policy, context().ctx);
  assert.deepEqual(result.images, []); assert.deepEqual(saves, []);
  assert.deepEqual(result.status.map(status => status.code), ['invalid-image-or-pixels', 'attachment-unavailable']);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|provider-detail|https:/);
});

test('attachment policy mismatch is unavailable rather than exposed as a usable image', async () => {
  const input = await png(); const { attachments } = store();
  attachments.saveImage = async normalized => ({ ...await ref(normalized), width: policy.maxDimension + 1 });
  const result = await new CurrentMessageImages(attachments, async () => input).prepare(candidates(1), policy, context().ctx);
  assert.deepEqual(result.images, []); assert.equal(result.status[0]?.code, 'attachment-policy-mismatch');
});

test('expired absolute deadline performs no download or Host save', async () => {
  const { attachments, saves } = store(); let downloads = 0;
  const service = new CurrentMessageImages(attachments, async () => { downloads++; return png(); });
  const ctx = context().ctx; ctx.deadlineAt = Date.now() - 1;
  const result = await service.prepare(candidates(2), policy, ctx);
  assert.equal(downloads, 0); assert.equal(saves.length, 0);
  assert.deepEqual(result.status.map(status => status.code), ['image-deadline', 'image-deadline']);
});

test('revocation or caller cancellation during download prevents late normalization and saves', async () => {
  for (const action of ['revoke', 'cancel'] as const) {
    const input = await png(); const { attachments, saves } = store(); const authority = context();
    const entered = deferred<void>(); const downloaded = deferred<SaveImageAttachment>();
    const service = new CurrentMessageImages(attachments, async () => { entered.resolve(); return downloaded.promise; });
    const pending = service.prepare(candidates(1), policy, authority.ctx);
    await entered.promise;
    if (action === 'revoke') authority.revoke(); else authority.controller.abort(new Error('caller-cancelled'));
    downloaded.resolve(input);
    await assert.rejects(pending, action === 'revoke' ? /authorization-withdrawn/ : /caller-cancelled/);
    assert.equal(saves.length, 0);
  }
});

test('revocation during the final pre-save authorization barrier prevents starting a Host save', async () => {
  const input = await png(); const { attachments, saves } = store(); const authority = context();
  const entered = deferred<void>(); const allowed = deferred<void>(); let authorizations = 0;
  authority.ctx.authorize = async () => {
    if (++authorizations === 3) { entered.resolve(); await allowed.promise; }
    authority.ctx.check();
  };
  const pending = new CurrentMessageImages(attachments, async () => input).prepare(candidates(1), policy, authority.ctx);
  await entered.promise; authority.revoke(); allowed.resolve();
  await assert.rejects(pending, error => error === authority.denied);
  assert.equal(saves.length, 0);
});

test('authorization changes while Host save is pending never publish late attachment results', async () => {
  const input = await png(); const { attachments } = store(); const authority = context();
  const entered = deferred<SaveImageAttachment>(); const saved = deferred<ImageAttachmentRef>();
  attachments.saveImage = async value => { entered.resolve(value); return saved.promise; };
  const pending = new CurrentMessageImages(attachments, async () => input).prepare(candidates(1), policy, authority.ctx);
  const saving = await entered.promise;
  authority.revoke(); saved.resolve(await ref(saving));
  await assert.rejects(pending, error => error === authority.denied);
});

test('caller cancellation stops waiting for uncancellable Host save and ignores its late settlement', async () => {
  const input = await png(); const { attachments } = store(); const authority = context();
  const entered = deferred<SaveImageAttachment>(); const saved = deferred<ImageAttachmentRef>(); let saves = 0;
  attachments.saveImage = async value => { saves++; entered.resolve(value); return saved.promise; };
  const pending = new CurrentMessageImages(attachments, async () => input).prepare(candidates(2), policy, authority.ctx);
  const saving = await entered.promise;
  authority.controller.abort(new Error('caller-cancelled'));
  await assert.rejects(pending, /caller-cancelled/);
  const checks = authority.authorizations();
  saved.resolve(await ref(saving)); await saved.promise; await Promise.resolve();
  assert.equal(saves, 1); assert.equal(authority.authorizations(), checks);
});

test('image timeout does not expose late Host refs or free pending Host slots before settlement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = await png(); const { attachments } = store();
  const pendingSaves: Array<{ input: SaveImageAttachment; result: ReturnType<typeof deferred<ImageAttachmentRef>> }> = [];
  let started = deferred<void>();
  attachments.saveImage = async value => {
    const result = deferred<ImageAttachmentRef>(); pendingSaves.push({ input: value, result }); started.resolve(); return result.promise;
  };
  const service = new CurrentMessageImages(attachments, async () => input);
  for (let i = 0; i < 2; i++) {
    started = deferred<void>();
    const preparing = service.prepare(candidates(1), { ...policy, timeoutMs: 10 }, context().ctx);
    await started.promise; t.mock.timers.tick(10);
    const result = await preparing;
    assert.deepEqual(result.images, []); assert.equal(result.status[0]?.code, 'image-deadline');
  }
  const busy = await service.prepare(candidates(1), policy, context().ctx);
  assert.deepEqual(busy.images, []); assert.equal(busy.status[0]?.code, 'image-storage-busy');
  assert.equal(pendingSaves.length, 2);
  for (const saving of pendingSaves) saving.result.resolve(await ref(saving.input));
  await Promise.all(pendingSaves.map(saving => saving.result.promise)); await Promise.resolve();
});

test('Host stricter original pixel and side limits cannot be bypassed by plugin resizing', async () => {
  const input = await png(128, 128);
  for (const constraint of ['maxImagePixels', 'maxImageDimension'] as const) {
    const { attachments, saves } = store(); attachments.imageLimits[constraint] = 64;
    const result = await new CurrentMessageImages(attachments, async () => input).prepare(candidates(1), { ...policy, maxDimension: 4 }, context().ctx);
    assert.equal(result.images.length, 0); assert.equal(saves.length, 0);
    assert.equal(result.status[0]!.code, 'invalid-image-or-pixels');
  }
});

test('animated WebP carries the same first-frame notice as animated GIF', async () => {
  const source = await animatedGif();
  const data = await sharp(source.data, { animated: true }).webp({ lossless: true }).toBuffer();
  assert.equal((await sharp(data, { animated: true }).metadata()).pages, 2);
  const { attachments } = store();
  const result = await new CurrentMessageImages(attachments, async () => ({ data, mediaType: 'image/webp' })).prepare(candidates(1), policy, context().ctx);
  assert.equal(result.images.length, 1); assert.equal(result.status[0]!.firstFrameOnly, true);
});
