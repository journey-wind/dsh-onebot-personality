import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, STAGES, VISION_CACHE_MAX_CANDIDATE_BYTES, VISION_CACHE_MAX_ENTRIES } from '../src/config.js';
import { createSnapshot, fingerprint, inheritRoute, resolveFiveRoutes } from '../src/llm/routes.js';
import { materializeSnapshot } from '../src/runtime/snapshots.js';
import { messageSchema, replySchema, snapshotSchema } from '../src/storage/model.js';
import { errorText, fieldLabel, sectionHints } from '../src/client/copy.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm';

function snapshot(input: unknown = {}) {
  const config = parseConfig(input);
  const personality = config.personalities[0]!;
  const routes = Object.fromEntries(STAGES.map(stage => [stage, inheritRoute(
    personality.models[stage], config.models[stage], { provider: 'provider', model: 'model' }, stage,
  )])) as FiveRoutes;
  return createSnapshot(config, personality, routes, 'revision');
}

const enabledVision = { enabled: true, confirmImageDisclosure: true, allowedHosts: ['images.example.com'] };

test('vision defaults are disabled, bounded, detached, and keep exactly five model slots', () => {
  const config = parseConfig();
  assert.deepEqual(config.vision, {
    enabled: false, confirmImageDisclosure: false, classifyWithRouter: false, allowedHosts: [], maxImages: 4,
    maxImageBytes: 5_242_880, maxMessageBytes: 12_582_912,
    maxPixels: 20_000_000, maxDimension: 2048, timeoutMs: 10_000,
  });
  assert.deepEqual(Object.keys(config.models), [...STAGES]);
  assert.equal(VISION_CACHE_MAX_ENTRIES, 64);
  assert.equal(VISION_CACHE_MAX_CANDIDATE_BYTES, 1_048_576);
  const mutable = parseConfig();
  mutable.vision.allowedHosts.push('images.example.com');
  assert.deepEqual(parseConfig().vision.allowedHosts, []);
  assert.throws(() => parseConfig({ models: { vision: {} } }));
  assert.throws(() => parseConfig({ vision: { cache: { maxEntries: 64 } } }));
});

test('vision enablement requires separate disclosure confirmation and nonempty hosts', () => {
  assert.throws(() => parseConfig({ vision: { enabled: true, allowedHosts: ['images.example.com'] } }),
    /vision-image-disclosure-confirmation-required/);
  assert.throws(() => parseConfig({ vision: { enabled: true, confirmImageDisclosure: true } }), /vision-hosts-required/);
  assert.throws(() => parseConfig({ vision: { ...enabledVision, confirmImageDisclosure: false } }));
  assert.equal(parseConfig({ vision: enabledVision }).vision.enabled, true);
  assert.equal(parseConfig({ vision: { confirmImageDisclosure: true } }).vision.enabled, false);
});

test('router image classification is a separate opt-in and old enabled snapshots keep it disabled', () => {
  assert.equal(parseConfig({ vision: enabledVision }).vision.classifyWithRouter, false);
  assert.equal(parseConfig({ vision: { ...enabledVision, classifyWithRouter: true } }).vision.classifyWithRouter, true);
  assert.throws(() => parseConfig({ vision: { ...enabledVision, classifyWithRouter: 'true' } }));
  const saved = snapshot({ vision: enabledVision });
  const { classifyWithRouter: _flag, ...legacyVision } = saved.vision;
  const old = { ...saved, vision: legacyVision };
  assert.equal(materializeSnapshot(old).vision.enabled, true);
  assert.equal(materializeSnapshot(old).vision.classifyWithRouter, false);
});

test('image router defaults allow bounded descriptors but never raise explicit route limits', async () => {
  const config = parseConfig({ vision: { ...enabledVision, classifyWithRouter: true } });
  const persona = config.personalities[0]!;
  const llm = { resolveCallConfig: async (route: LlmCallConfig) => route };
  const selection = { provider: 'p', model: 'm' };
  const actual = await resolveFiveRoutes(llm, config, persona, selection);
  assert.equal(actual.router.maxOutputTokens, 1024); assert.equal(actual.router.timeoutMs, 20_000);
  assert.equal(actual.reply.maxOutputTokens, 1536);
  const explicit = parseConfig({ vision: { ...enabledVision, classifyWithRouter: true },
    models: { router: { maxOutputTokens: 128, timeoutMs: 1000 } } });
  const preserved = await resolveFiveRoutes(llm, explicit, explicit.personalities[0]!, selection);
  assert.equal(preserved.router.maxOutputTokens, 128); assert.equal(preserved.router.timeoutMs, 1000);
  const legacy = parseConfig({ vision: enabledVision });
  assert.equal((await resolveFiveRoutes(llm, legacy, legacy.personalities[0]!, selection)).router.maxOutputTokens, 256);
});

test('vision allows only exact canonical lowercase DNS hostnames without duplicates', () => {
  for (const host of [
    '', 'Images.example.com', 'images.example.com.', ' images.example.com', 'images.example.com ',
    '*.example.com', '.example.com', 'a..example.com', '-image.example.com', 'image-.example.com',
    'https://images.example.com', 'images.example.com/path', 'user@images.example.com',
    'user:password@images.example.com', 'images.example.com:443', 'images.example.com?token=secret',
    'images.example.com#fragment', '127.0.0.1', '127.1', '2130706433', '0x7f000001', '0177.0.0.1',
    '::1', '[::1]', '192.168.1.1', 'images_example.com', '图像.example.com',
    `${'a'.repeat(64)}.example.com`, `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}`,
  ]) {
    assert.throws(() => parseConfig({ vision: { allowedHosts: [host] } }), `must reject ${host}`);
  }
  assert.throws(() => parseConfig({ vision: { allowedHosts: ['images.example.com', 'images.example.com'] } }),
    /duplicate-vision-host/);
  assert.throws(() => parseConfig({ vision: { allowedHosts: Array.from({ length: 129 }, (_, i) => `i${i}.example.com`) } }));
  assert.deepEqual(parseConfig({ vision: { allowedHosts: ['images.example.com', 'xn--bcher-kva.example', 'a-b.example'] } })
    .vision.allowedHosts, ['images.example.com', 'xn--bcher-kva.example', 'a-b.example']);
});

test('vision numeric ranges and aggregate byte limits reject unsafe or inconsistent values', () => {
  const invalid: Record<string, unknown[]> = {
    maxImages: [0, 9, 1.5, Infinity, NaN, '4'],
    maxImageBytes: [0, -1, 20_971_521, 1.5],
    maxMessageBytes: [0, -1, 41_943_041, 1.5],
    maxPixels: [0, 80_000_001, 1.5],
    maxDimension: [0, 8193, 1.5],
    timeoutMs: [0, 120_001, 1.5],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) assert.throws(() => parseConfig({ vision: { [field]: value } }), `${field}=${String(value)}`);
  }
  assert.throws(() => parseConfig({ vision: { maxImageBytes: 1025, maxMessageBytes: 1024 } }), /invalid-vision-byte-range/);
  assert.doesNotThrow(() => parseConfig({ vision: {
    ...enabledVision, maxImages: 8, maxImageBytes: 20_971_520, maxMessageBytes: 41_943_040,
    maxPixels: 80_000_000, maxDimension: 8192, timeoutMs: 120_000,
  } }));
  assert.doesNotThrow(() => parseConfig({ vision: {
    maxImages: 1, maxImageBytes: 1, maxMessageBytes: 1, maxPixels: 1, maxDimension: 1, timeoutMs: 1,
  } }));
});

test('new snapshots detach and freeze vision settings without copying image inputs', () => {
  const input = { vision: { ...enabledVision, allowedHosts: ['images.example.com'] } };
  const saved = snapshot(input);
  input.vision.allowedHosts.push('other.example.com');
  assert.deepEqual(saved.vision.allowedHosts, ['images.example.com']);
  assert.equal(Object.isFrozen(saved.vision), true);
  assert.equal(Object.isFrozen(saved.vision.allowedHosts), true);
  assert.deepEqual(materializeSnapshot(saved).vision, saved.vision);
  assert.deepEqual(Object.keys(saved.routes), [...STAGES]);
});

test('old snapshots get disabled current defaults through both schema and materialization', () => {
  const { vision: _vision, ...old } = snapshot({ vision: enabledVision });
  const parsed = snapshotSchema.parse(old);
  assert.deepEqual(parsed.vision, parseConfig().vision);
  const materialized = materializeSnapshot(old);
  assert.deepEqual(materialized.vision, parseConfig().vision);
  assert.equal(Object.isFrozen(materialized.vision.allowedHosts), true);
  parsed.vision.allowedHosts.push('mutated.example.com');
  assert.deepEqual(materializeSnapshot(old).vision.allowedHosts, []);
  assert.throws(() => materializeSnapshot({ ...old, vision: { enabled: true } }), /invalid-persisted-snapshot/);
  assert.throws(() => snapshotSchema.parse({ ...old, vision: { allowedHosts: ['*.example.com'] } }));
  assert.throws(() => snapshotSchema.parse({ ...old, vision: { attachments: [] } }));
});

test('reply imageInput is optional without default or old-record fingerprint changes', () => {
  const old = {
    replyId: 'reply', messageKey: 'message', snapshotId: 'snapshot', bankKey: 'bank',
    configRevision: 'revision', authEpoch: 0, bindingRevision: 0, deadlineAt: 1000,
    provenance: { complete: true, sourceRefs: [{ sourceId: 'source', sourceEpoch: 1 }],
      messageKeys: ['message'], dependencyVersions: [] }, state: 'pending',
  };
  const parsed = replySchema.parse(old);
  assert.equal(Object.hasOwn(parsed, 'imageInput'), false);
  assert.equal(fingerprint(parsed), fingerprint(old));
  assert.equal(replySchema.parse({ ...old, imageInput: true }).imageInput, true);
  assert.equal(replySchema.parse({ ...old, imageInput: false }).imageInput, false);
  assert.throws(() => replySchema.parse({ ...old, imageInput: 'true' }));
  assert.throws(() => replySchema.parse({ ...old, attachments: [] }));
});

test('durable message schema does not gain image URL or attachment fields', () => {
  const message = {
    key: 'message', botId: '123', personalityId: 'assistant-main', conversationType: 'private', conversationId: '456',
    messageId: '789', sourceRef: { sourceId: 'source', sourceEpoch: 1 }, author: { kind: 'qq', qqId: '456' },
    eventTimeMs: 1, receivedAt: 1, sequence: 1, snapshotId: 'snapshot', bodyHash: 'a'.repeat(64), state: 'active',
  };
  assert.doesNotThrow(() => messageSchema.parse(message));
  for (const extra of [{ imageUrl: 'https://images.example.com/image' }, { attachments: [] }, { imageInput: true }]) {
    assert.throws(() => messageSchema.parse({ ...message, ...extra }));
  }
});

test('vision UI copy includes bilingual privacy and host-policy guidance', () => {
  assert.equal(fieldLabel('vision', true), '当前消息图片理解');
  assert.match(sectionHints.vision![0], /供应商.*持久保存.*不保证物理删除/);
  assert.match(sectionHints.vision![1], /reply-model vendor.*persist.*physical deletion is not guaranteed/);
  assert.match(sectionHints.vision![1], /exact lowercase DNS hosts/);
  assert.match(errorText('vision-image-disclosure-confirmation-required', true), /持久保存/);
});
