import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import type { GenerateOptions, ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { STAGES } from '../src/config.js';
import type { Stage } from '../src/config.js';
import { StageCaller } from '../src/llm/calls.js';
import { encodePluginDocument, KnowledgeAdapter } from '../src/memory/knowledge.js';
import { memoryVersionKey } from '../src/storage/model.js';
import type { MemoryVersion } from '../src/storage/model.js';
import { RecallEngine } from '../src/memory/recall.js';
import type { RecallPlan } from '../src/memory/recall.js';
import { LivePolicy } from '../src/policy/live.js';
import { OnlinePipeline } from '../src/runtime/online.js';
import { Outbox } from '../src/runtime/outbox.js';
import { ProviderQuota } from '../src/runtime/quota.js';
import type { ImageRoutingDecision } from '../src/vision/routing.js';
import { runtimeFixture } from './helpers/runtime.js';
import { InMemoryKnowledge } from './helpers/knowledge.js';

type RoutedImage = ImageRoutingDecision['images'][number];
interface Observation {
  source: string;
  inferred: boolean;
  trustedAsFact: boolean;
  images: RoutedImage[];
}
interface Data {
  current?: { text: string; visualObservations?: Observation };
  recent?: { role: string; text: string }[];
  evidence?: { evidenceId: string; kind: string; text: string }[];
  availableImageIndices?: number[];
  task?: Data;
  previousOutput?: string;
  repair?: string;
  memoryStatus?: string;
}
interface Options {
  seed?: boolean;
  classify?: boolean;
  routerSupported?: boolean;
  pricing?: boolean;
  routerPrice?: number;
  replyPrice?: number;
  maxCalls?: number;
  tokensPerMinute?: number;
  inputText?: string;
  unavailableIndices?: readonly number[];
  decision?: ImageRoutingDecision;
  routerOutputs?: readonly string[];
  plannerOutputs?: readonly string[];
  reply?: (data: Data) => string;
}
const locator = 'https://images.example.com/secret?locator=EPHEMERAL_SOURCE_LOCATOR';
const visualMarker = 'EPHEMERAL_PIXEL_DESCRIPTOR_红茶';
const finalMarker = 'EPHEMERAL_VISUAL_REPLY';
const observed = (index: number, kind: RoutedImage['kind'], description: string): RoutedImage => ({ index, kind, description, uncertainty: '' });
function payload(call: GenerateOptions): Data {
  const text = call.messages[0]?.content[0];
  assert.ok(text?.type === 'text');
  return JSON.parse(text.text) as Data;
}
function nativeImages(call: GenerateOptions): ImageBlock[] {
  return call.messages.flatMap(message => message.content.filter((block): block is ImageBlock => block.type === 'image'));
}
function assertObservation(data: Data, expected: readonly RoutedImage[]) {
  const observation = data.current?.visualObservations;
  assert.ok(observation);
  assert.equal(observation.source, 'current-message-router-image-observation');
  assert.equal(observation.inferred, true);
  assert.equal(observation.trustedAsFact, false);
  assert.deepEqual(observation.images, expected);
}

/** No model, fetch, attachment service or OneBot network: only actual control-plane and stage code. */
async function fixture(options: Options = {}) {
  const decision = options.decision ?? { mode: 'chat', images: [observed(1, 'factual', visualMarker)] };
  const images: ImageBlock[] = Array.from({ length: Math.max(1, ...decision.images.map(image => image.index)) }, (_, index) => ({ type: 'image', attachment: {
    attachmentId: `sha256:${String(index + 1).repeat(64)}` as ImageBlock['attachment']['attachmentId'],
    mediaType: 'image/png', bytes: 100, width: 20, height: 10,
  } }));
  const f = await runtimeFixture({
    // Explicit limits make this suite independent of the shared helper's inherited defaults.
    models: Object.fromEntries(STAGES.map(stage => [stage, {
      selection: 'explicit', provider: `provider-${stage}`, model: stage,
      ...(stage === 'router' ? { maxOutputTokens: 1024, timeoutMs: 20_000 } : {}),
    }])),
    budgets: { onlineMaxLlmCalls: options.maxCalls ?? 12, onlineTokensPerMinute: options.tokensPerMinute ?? 120_000 },
    vision: { enabled: true, confirmImageDisclosure: true, classifyWithRouter: options.classify ?? true,
      allowedHosts: ['images.example.com'], maxImages: 8 },
  });
  const service = new InMemoryKnowledge(); const adapter = new KnowledgeAdapter(service);
  let memoryId: string | undefined;
  if (options.seed) {
    const admitted = await f.admit({ message_type: 'private', message_id: 'seed', message: [{ type: 'text', data: { text: '小忆 我喜欢红茶' } }] });
    assert.ok(admitted.status === 'accepted' && admitted.replyId);
    const { bankKey, provenance } = f.repository.read().replies[admitted.replyId]!;
    const { provisionMarker, personalityId, botId } = f.repository.read().banks[bankKey]!;
    const bank = await adapter.provisionBank({ bankKey, provisionMarker });
    const eventRefs = [{ memoryId: 'visual-tea-event', version: 1 }];
    memoryId = 'visual-tea-opinion';
    async function seed(id: string, kind: 'event' | 'opinion', text: string) {
      const closure = { ...provenance, dependencyVersions: kind === 'opinion' ? eventRefs : [] };
      const doc = encodePluginDocument({ memoryId: id, version: 1, writeIntentId: `intent-${id}`, provenance: closure, text });
      const docId = `doc-${id}`;
      service.docs.set(docId, { id: docId, baseId: bank.baseId, title: doc.title, rawText: doc.content, sourceType: 'text',
        charCount: doc.content.length, chunkCount: 0, createdAt: f.now });
      const memory: MemoryVersion = { memoryId: id, version: 1, bankKey, botId, personalityId, kind,
        provenance: closure, docId, text: doc.text, contentHash: doc.hash, writeIntentId: doc.header.writeIntentId,
        state: 'active', vectorState: 'not_requested', active: true, tombstoned: false, stale: false, freshness: 'fresh',
        createdAt: f.now, entities: [], ...(kind === 'opinion' ? { opinion: { text: doc.text, opinionAt: f.now, eventRefs } } : {}) };
      await f.repository.transact({ kind: 'content', fence: f.repository.fence, botId, personalityId, provenance: closure }, draft => {
        draft.banks[bankKey]!.baseId = bank.baseId; draft.banks[bankKey]!.state = 'ready';
        const version = memoryVersionKey(id, 1);
        draft.memories[version] = memory; draft.activeMemory[id] = version;
      });
    }
    await seed(eventRefs[0]!.memoryId, 'event', '我喜欢红茶');
    await seed(memoryId, 'opinion', '据称“我喜欢红茶”，可能是个人偏好。');
  }
  service.calls.length = 0;
  const admitted = await f.admit({ message_type: 'private', message_id: 'visual', message: [
    { type: 'at', data: { qq: '100' } }, { type: 'text', data: { text: options.inputText ?? '看这张图' } },
    ...images.map(() => ({ type: 'image', data: { url: locator } })),
  ] });
  assert.ok(admitted.status === 'accepted' && admitted.replyId);
  const replyId = admitted.replyId;
  const signal = new AbortController(); const calls: GenerateOptions[] = []; const sent: string[] = [];
  const preparations: { provider: string; model: string }[] = [];
  const prices: { provider: string; model: string }[] = [];
  const reservations: { stage: Stage; provider: string }[] = [];
  const routerOutputs = [...(options.routerOutputs ?? [JSON.stringify((options.classify ?? true) ? decision : { mode: 'chat' })])];
  const emptyPlan = JSON.stringify({ queries: [], entities: [] });
  const plannerOutputs = [...(options.plannerOutputs ?? (decision.mode === 'reflect' ? [emptyPlan, emptyPlan] : [emptyPlan]))];
  const llm: Pick<LlmRuntime, 'prepareCall' | 'imageRequestPricing'> = {
    imageRequestPricing: (provider, model) => {
      prices.push({ provider, model });
      if (options.pricing === false) return undefined;
      return { priceImages: blocks => blocks.map(() => ({ visualTokens: model === 'router' ? options.routerPrice ?? 1700 : options.replyPrice ?? 2900,
        text: `native-handle-${model}` })) };
    },
    prepareCall: async config => {
      preparations.push({ provider: config.provider, model: config.model });
      return { config, context: { contextWindow: 1_000_000 }, adapterDefaults: {},
        inputModalities: config.model === 'router' && options.routerSupported === false ? ['text'] : ['text', 'image'],
        retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
        stream: async function* (request): AsyncIterable<StreamChunk> {
          calls.push(request); const data = payload(request); let text: string;
          if (config.model === 'router') {
            const output = routerOutputs.shift(); assert.notEqual(output, undefined, 'at most one classification repair'); text = output!;
          } else if (config.model === 'recall' && data.evidence === undefined) {
            const output = plannerOutputs.shift(); assert.notEqual(output, undefined, 'bounded planner repair'); text = output!;
          } else if (config.model === 'recall' || config.model === 'reflect') {
            const evidence = data.evidence ?? [];
            text = JSON.stringify({ summary: evidence.length ? '合法记忆显示偏好红茶。' : '无合法记忆，未知。',
              evidenceIds: evidence.map(item => item.evidenceId),
              quotes: evidence.length ? [{ evidenceId: evidence[0]!.evidenceId, quote: '红茶' }] : [],
              ...(config.model === 'reflect' ? { needsMoreEvidence: false, missingQuestions: [] } : {}),
            });
          } else {
            assert.equal(config.model, 'reply');
            text = options.reply?.(data) ?? `${finalMarker}${data.evidence?.length ? `[[cite:${data.evidence[0]!.evidenceId}]]` : ''}`;
          }
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  };
  const identity = { selfId: '100', connectionEpoch: 'epoch-1' };
  const policy = new LivePolicy(f.repository, { readConfiguration: () => f.current, now: () => f.now,
    onebot: { identity, getGroupMemberInfo: async (groupId, userId) => ({ ...identity, groupId, userId, checkedAt: f.now }) } });
  const outbox = new Outbox(f.repository, {
    identity, prepareTextSend: (_type: 'group' | 'private', _id: string, text: string) => ({
      echo: `router-image-${sent.length}`, connectionEpoch: identity.connectionEpoch,
      submit: async () => { sent.push(text); return { state: 'succeeded' as const, messageId: `sent-${sent.length}` }; },
    }),
  }, { readConfiguration: () => f.current, now: () => f.now, authorizeReply: async (reply, force) => {
    signal.signal.throwIfAborted(); const guard = await policy.authorizeReply(reply, force);
    return { ...guard, validateLive: () => !signal.signal.aborted && guard.validateLive?.() === true };
  } });
  const recall = new RecallEngine(f.repository, adapter, policy, { readConfiguration: () => f.current, now: () => f.now });
  const plans: RecallPlan[] = [];
  const epoch = Object.freeze({});
  const caller = new StageCaller(llm, 131_072, () => epoch);
  const quota = new ProviderQuota({ readLimits: () => f.current.config.budgets, now: () => f.now });
  let processed = 0;
  const pipeline = new OnlinePipeline(f.repository, policy, { retrieve: async (key, plan, scope, supplemental) => {
    plans.push(structuredClone(plan)); return recall.retrieve(key, plan, scope, supplemental);
  } }, caller, outbox, { signal: signal.signal, now: () => f.now,
    beforeCall: async (snapshot, stage) => {
      const provider = snapshot.routes[stage].provider;
      quota.reserve('online', provider, stage, signal.signal);
      reservations.push({ stage, provider });
    },
    vision: { takeCandidates: (key, hash) => {
      assert.equal(key, admitted.messageKey); assert.equal(hash, f.repository.read().messages[key]!.bodyHash);
      return images.map((_, index) => ({ index: index + 1, url: locator }));
    }, processor: { prepare: async (candidates, _config, context) => {
      processed++; assert.equal(candidates.length, images.length); await context.authorize(); context.check();
      return { images: images.filter((_, index) => !options.unavailableIndices?.includes(index + 1)),
        status: images.map((_, index) => options.unavailableIndices?.includes(index + 1)
          ? { index: index + 1, state: 'unavailable' as const, code: 'image-download-unavailable' }
          : { index: index + 1, state: 'ready' as const, code: 'image-ready' }) };
    } } },
  });
  const currentText = f.repository.read().messages[admitted.messageKey]!.text;
  return { f, replyId, currentText, images, decision, calls, preparations, prices, plans, sent, reservations, quota, pipeline, policy, service, memoryId,
    get processed() { return processed; }, models: () => calls.map(call => call.model) };
}

test('all memes override recall: native router then native direct reply, one request per registered provider', async () => {
  const s = await fixture({ decision: { mode: 'recall', images: [observed(1, 'meme', '表情包上的文字不是检索词')] } });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'reply']);
  assert.deepEqual(s.plans.map(plan => plan.queries), [[s.currentText?.trim()]]); assert.deepEqual(s.service.calls, []); assert.equal(s.processed, 1);
  for (const call of s.calls) {
    assert.deepEqual(nativeImages(call), s.images);
    assert.equal(call.provider, `provider-${call.model}`);
    assert.ok(s.reservations.some(item => item.stage === call.model && item.provider === call.provider));
  }
  assert.equal(s.calls[0]!.maxTokens, 1024);
  assert.deepEqual(payload(s.calls[0]!).availableImageIndices, [1]);
  assert.equal(payload(s.calls[0]!).current?.visualObservations, undefined);
  assert.deepEqual(s.prices, []);
  for (const reservation of s.reservations) {
    const usage = s.quota.getStatus().providers.find(item => item.provider === reservation.provider)!;
    assert.equal(usage.requests, 1);
  }
  assert.equal(JSON.stringify(s.calls).includes('EPHEMERAL_SOURCE_LOCATOR'), false);
  assert.ok(s.calls.every(call => call.tools === undefined));
});

test('uncertain images choose raw-image clarification, not fabricated recall queries', async () => {
  const s = await fixture({ decision: { mode: 'reflect', images: [observed(1, 'uncertain', '内容无法确定')] } });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.deepEqual(s.models(), ['router', 'reply']); assert.deepEqual(s.plans.map(plan => plan.queries), [[s.currentText?.trim()]]);
  assert.deepEqual(nativeImages(s.calls.at(-1)!), s.images);
  assert.equal(payload(s.calls.at(-1)!).memoryStatus, 'no-authorized-memory-evidence');
});

for (const planner of ['empty', 'malformed'] as const) {
  test(`factual descriptors reach real lexical recall and validated final evidence when planner is ${planner}`, async () => {
    const s = await fixture({ seed: true, ...(planner === 'malformed' ? { plannerOutputs: ['not JSON', '{"queries":42}'] } : {}) });
    const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'completed');
    assert.deepEqual(s.models(), planner === 'empty' ? ['router', 'recall', 'recall', 'reply'] : ['router', 'recall', 'recall', 'recall', 'reply']);
    assert.equal(s.plans.length, 1);
    assert.ok(s.plans[0]!.queries.some(query => query.includes(visualMarker)));
    assert.ok(!payload(s.calls[0]!).current!.text.includes('红茶'), 'current user text does not supply factual search words');
    const reply = s.calls.at(-1)!; const data = payload(reply);
    assertObservation(data, s.decision.images);
    assert.deepEqual(nativeImages(reply), s.images);
    assert.ok(data.evidence?.some(item => item.text.includes('我喜欢红茶')));
    assert.equal(data.memoryStatus, 'provided-evidence-only');
    assert.ok(result.provenance.dependencyVersions.some(dep => dep.memoryId === s.memoryId && dep.version === 1));
    assert.match(s.sent.join(''), /\[\[cite:/);
    assert.ok(s.service.calls.some(call => call.startsWith('read:')));
    assert.equal(s.service.calls.includes('add'), false);
    assert.ok(s.calls.filter(call => call.model === 'recall').every(call => nativeImages(call).length === 0));
    if (planner === 'malformed') assert.ok(result.stageErrors?.includes('recall:invalid-structured-output'));
  });
}

test('reflect and all recall stages get inferred observations and authorized evidence but never native images', async () => {
  const decision: ImageRoutingDecision = { mode: 'reflect', images: [observed(1, 'factual', visualMarker)] };
  const s = await fixture({ seed: true, decision });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'recall', 'reflect', 'reply']);
  for (const call of s.calls.filter(call => call.model !== 'router')) {
    assertObservation(payload(call), decision.images);
    assert.equal(nativeImages(call).length, call.model === 'reply' ? 1 : 0);
    if (call.model === 'reflect') {
      assert.ok(payload(call).evidence?.length);
      assert.ok(payload(call).evidence!.every(item => !item.text.includes(visualMarker)));
    }
  }
});

test('mixed images keep original index order and all native images, while only factual descriptions seed recall', async () => {
  const decision: ImageRoutingDecision = { mode: 'chat', images: [
    observed(3, 'uncertain', 'UNTRUSTED_UNCERTAIN_SEARCH_SEED'), observed(2, 'meme', 'UNTRUSTED_MEME_SEARCH_SEED'),
    observed(1, 'factual', visualMarker),
  ] };
  const s = await fixture({ seed: true, decision });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.equal(s.plans.length, 1);
  assert.ok(s.plans[0]!.queries.some(query => query.includes(visualMarker)));
  assert.doesNotMatch(JSON.stringify(s.plans), /UNTRUSTED_MEME_SEARCH_SEED|UNTRUSTED_UNCERTAIN_SEARCH_SEED/);
  const reply = s.calls.at(-1)!;
  assert.deepEqual(payload(reply).current!.visualObservations!.images.map(item => item.index), [1, 2, 3]);
  assert.deepEqual(nativeImages(reply), s.images);
  assert.deepEqual(nativeImages(s.calls[0]!), s.images);
  assert.equal(payload(reply).current!.visualObservations!.images.length, 3);
  for (const call of s.calls.filter(call => call.model === 'recall')) {
    assertObservation(payload(call), decision.images.filter(image => image.kind === 'factual'));
    assert.equal(nativeImages(call).length, 0);
    assert.doesNotMatch(JSON.stringify(payload(call).current), /UNTRUSTED_MEME_SEARCH_SEED|UNTRUSTED_UNCERTAIN_SEARCH_SEED/);
  }
});

test('eight factual images retain every descriptor while reserving a query slot for planner intent', async () => {
  const decision: ImageRoutingDecision = { mode: 'recall', images: Array.from({ length: 8 }, (_, index) =>
    observed(index + 1, 'factual', `VISUAL_SEED_${index + 1}_红茶`)) };
  const s = await fixture({ seed: true, decision, plannerOutputs: ['{"queries":["PLANNER_INTENT_MUST_SURVIVE"],"entities":[]}'] });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.equal(s.plans.length, 1);
  const queries = s.plans[0]!.queries;
  assert.equal(queries.length, 8);
  assert.ok(queries.includes('PLANNER_INTENT_MUST_SURVIVE'));
  for (const image of decision.images) assert.ok(queries.some(query => query.includes(image.description)));
  assert.ok(queries.every(query => query.length <= 512));
  assert.equal(nativeImages(s.calls[0]!).length, 8);
  assert.equal(nativeImages(s.calls.at(-1)!).length, 8);
});

test('partial preparation keeps original image indices and labels unread images honestly, not as router observations', async () => {
  const s = await fixture({ seed: true, unavailableIndices: [1],
    decision: { mode: 'recall', images: [observed(2, 'factual', visualMarker)] } });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed');
  assert.deepEqual(payload(s.calls[0]!).availableImageIndices, [2]);
  assert.deepEqual(nativeImages(s.calls[0]!), [s.images[1]]);
  assert.deepEqual(nativeImages(s.calls.at(-1)!), [s.images[1]]);
  assertObservation(payload(s.calls.at(-1)!), s.decision.images);
  assert.equal(s.plans.length, 1);
  assert.ok(s.plans[0]!.queries.some(query => query.includes(visualMarker)));
  assert.match(s.sent.join(''), /第1张图片本次未读取/);
  assert.doesNotMatch(s.sent.join(''), /未直接提供|router 的图片观察/);
  assert.ok(result.stageErrors?.includes('reply:image:image-download-unavailable'));
});

test('128 emoji plus a 256-character factual description stay within recall UTF-16 bounds without splitting surrogates', async () => {
  const s = await fixture({ seed: true, inputText: '😀'.repeat(128),
    decision: { mode: 'recall', images: [observed(1, 'factual', '红茶'.repeat(128))] } });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed');
  assert.equal(s.plans.length, 1);
  assert.ok(s.plans[0]!.queries.some(query => query.includes('红茶')));
  for (const query of s.plans[0]!.queries) {
    assert.ok(query.length <= 512);
    assert.equal(Buffer.from(query, 'utf8').toString('utf8'), query, 'UTF-8 roundtrip must preserve every surrogate pair');
  }
  assert.ok(payload(s.calls.at(-1)!).evidence?.length);
  assert.equal(result.stageErrors?.includes('recall:invalid-recall-plan') ?? false, false);
});

test('malformed classification gets one bounded image repair, then direct reply with honest notice and no invented search', async () => {
  const s = await fixture({ routerOutputs: ['{"mode":"recall","images":[]}', '{"mode":"reflect","images":[],"acl":"owner"}'] });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'router', 'reply']);
  assert.ok(result.stageErrors?.includes('router:invalid-structured-output'));
  assert.deepEqual(s.plans.map(plan => plan.queries), [[s.currentText?.trim()]]); assert.deepEqual(s.service.calls, []);
  assert.match(s.sent.join(''), /图片分类未完成.*未基于图片描述检索记忆/);
  assert.ok(s.calls.every(call => nativeImages(call).length === 1));
  assert.equal(payload(s.calls.at(-1)!).current?.visualObservations, undefined);
  const repair = payload(s.calls[1]!);
  assert.deepEqual(repair.task?.availableImageIndices, [1]);
  assert.equal(repair.previousOutput, '{"mode":"recall","images":[]}');
  assert.ok(repair.repair);
  assert.equal(s.reservations.filter(item => item.stage === 'router').length, 2);
});

test('a valid same-router repair can classify factual images and still retrieve descriptions', async () => {
  const decision: ImageRoutingDecision = { mode: 'chat', images: [observed(1, 'factual', visualMarker)] };
  const s = await fixture({ seed: true, routerOutputs: ['invalid JSON', JSON.stringify(decision)] });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  assert.deepEqual(s.models(), ['router', 'router', 'recall', 'recall', 'reply']);
  assert.ok(s.plans[0]!.queries.some(query => query.includes(visualMarker)));
  assert.ok(payload(s.calls.at(-1)!).evidence?.length);
});

test('only sanitized router descriptions are staged for sealed retain, not attachments, replies or later history', async () => {
  const s = await fixture({ seed: true, decision: { mode: 'reflect', images: [observed(1, 'factual', visualMarker)] } });
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  const state = s.f.repository.read();
  const durable = JSON.stringify(state);
  assert.deepEqual(state.replies[s.replyId]!.retainVisualDescriptions, [visualMarker]);
  assert.equal(state.replies[s.replyId]!.retainSeal?.state, 'sealed');
  for (const marker of [finalMarker, 'EPHEMERAL_SOURCE_LOCATOR', s.images[0]!.attachment.attachmentId]) {
    assert.equal(durable.includes(marker), false);
    assert.equal(JSON.stringify(s.f.control.value).includes(marker), false);
    assert.equal(JSON.stringify(s.f.ledger.value).includes(marker), false);
    assert.ok([...s.service.docs.values()].every(doc => !JSON.stringify(doc).includes(marker)));
  }
  assert.equal(Object.values(s.f.repository.read().tasks).some(task => task.kind === 'experience'), false);
  assert.ok(Object.values(s.f.repository.read().segments).every(segment => segment.text === undefined));
  const next = await s.f.admit({ message_type: 'private', message_id: 'next', message: [{ type: 'text', data: { text: '小忆 继续' } }] });
  assert.ok(next.status === 'accepted');
  const recent = s.policy.recentWindow(next.messageKey, await s.policy.captureScope(next.messageKey));
  assert.ok(recent.every(item => item.role !== 'assistant'));
  assert.doesNotMatch(JSON.stringify(recent), /EPHEMERAL_PIXEL_DESCRIPTOR|EPHEMERAL_VISUAL_REPLY|EPHEMERAL_SOURCE_LOCATOR/);
});

test('legacy flag false keeps text-only router and native reply even without adapter image pricing', async () => {
  const s = await fixture({ classify: false, pricing: false });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'reply']);
  assert.equal(nativeImages(s.calls[0]!).length, 0);
  assert.deepEqual(nativeImages(s.calls[1]!), s.images);
  assert.equal(payload(s.calls[0]!).availableImageIndices, undefined);
  assert.equal(payload(s.calls[1]!).current?.visualObservations, undefined);
  assert.deepEqual(s.prices, []);
  assert.deepEqual(s.reservations.map(item => item.stage), ['router', 'reply']);
  assert.equal(s.sent.join('').includes('未读取'), false);
  assert.deepEqual(s.plans.map(plan => plan.queries), [[s.currentText?.trim()]]);
});

test('unsupported image-router preflight is router-specific and directly replies with original images, without classification', async () => {
  const s = await fixture({ routerSupported: false });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['reply']);
  assert.ok(s.preparations.some(item => item.model === 'router'));
  assert.ok(result.stageErrors?.includes('router:image-capability-unavailable'));
  assert.equal(result.stageErrors?.some(code => code.startsWith('reply:image:')), false);
  assert.equal(s.processed, 1); assert.deepEqual(nativeImages(s.calls[0]!), s.images);
  assert.deepEqual(s.plans.map(plan => plan.queries), [[s.currentText?.trim()]]); assert.equal(payload(s.calls[0]!).current?.visualObservations, undefined);
  assert.match(s.sent.join(''), /图片分类未完成/);
  assert.deepEqual(s.prices, []);
});

test('two-call budget preserves original-image final reply when factual recall has no remaining model slots', async () => {
  const s = await fixture({ maxCalls: 2 });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'reply']);
  assert.deepEqual(s.reservations.map(item => item.stage), ['router', 'reply']);
  assert.ok(result.stageErrors?.includes('recall:call-budget'));
  assert.deepEqual(nativeImages(s.calls.at(-1)!), s.images);
  assertObservation(payload(s.calls.at(-1)!), s.decision.images);
});

test('large legacy token quotes do not block either router or final reply', async () => {
  const s = await fixture({ decision: { mode: 'chat', images: [observed(1, 'meme', '表情包')] },
    routerPrice: 80_000, replyPrice: 1000, tokensPerMinute: 30_000 });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'reply']);
  assert.deepEqual(s.prices, []);
  assert.deepEqual(s.reservations.map(item => item.stage), ['router', 'reply']);
  assert.deepEqual(s.quota.getStatus().providers.map(item => item.requests), [1, 1]);
  assert.ok(s.calls.every(call => nativeImages(call).length === 1));
});

test('final image reply cannot cite router descriptions as fabricated memory evidence', async () => {
  const s = await fixture({ seed: true, reply: () => `${finalMarker}[[cite:visual-description-not-evidence]]` });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'failed'); assert.deepEqual(s.sent, []);
  assert.ok(result.stageErrors?.includes('reply:invalid-citation'));
  assert.deepEqual(nativeImages(s.calls.at(-1)!), s.images);
  assert.ok(payload(s.calls.at(-1)!).evidence?.length, 'real evidence does not authorize a fabricated citation');
});
