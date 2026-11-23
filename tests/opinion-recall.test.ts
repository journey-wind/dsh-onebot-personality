import assert from 'node:assert/strict';
import test from 'node:test';
import { encodePluginDocument, KnowledgeAdapter } from '../src/memory/knowledge.js';
import { RecallEngine } from '../src/memory/recall.js';
import { LivePolicy } from '../src/policy/live.js';
import { OnlinePipeline } from '../src/runtime/online.js';
import { Outbox } from '../src/runtime/outbox.js';
import { memoryVersionKey } from '../src/storage/model.js';
import type { MemoryVersion } from '../src/storage/model.js';
import type { Stage } from '../src/config.js';
import type { ImageBlock } from '@deepseek-ai/dsh-llm';
import { InMemoryKnowledge } from './helpers/knowledge.js';
import { runtimeFixture } from './helpers/runtime.js';

const currentText = '🚀 Correction: Atlas does not ship';
async function fixture(withImage = false) {
  const env = await runtimeFixture({ budgets: { recentMessages: 0 }, ...(withImage ? {
    vision: { enabled: true, classifyWithRouter: true, confirmImageDisclosure: true, allowedHosts: ['images.example.com'] },
  } : {}) });
  const source = await env.admit({ message_id: 'earlier' });
  const current = await env.admit({ message_id: 'current', message: [
    { type: 'text', data: { text: currentText } },
    ...(withImage ? [{ type: 'image', data: { url: 'https://images.example.com/input.png' } }] : []),
  ] });
  assert.ok(source.status === 'accepted' && source.replyId && current.status === 'accepted' && current.replyId);
  const replyId = current.replyId;
  const { bankKey, provenance } = env.repository.read().replies[source.replyId]!;
  const record = env.repository.read().banks[bankKey]!;
  const service = new InMemoryKnowledge();
  const knowledge = new KnowledgeAdapter(service);
  const bank = await knowledge.provisionBank({ bankKey, provisionMarker: record.provisionMarker });
  const identity = { selfId: '100', connectionEpoch: 'epoch-1' };
  const policy = new LivePolicy(env.repository, { now: () => env.now, readConfiguration: () => env.current,
    onebot: { identity, async getGroupMemberInfo(groupId, userId) { return { ...identity, groupId, userId, checkedAt: env.now }; } } });
  const recall = new RecallEngine(env.repository, knowledge, policy, { now: () => env.now, readConfiguration: () => env.current });
  let sent = 0;
  const outbox = new Outbox(env.repository, {
    identity, prepareTextSend: () => ({ echo: `echo-${sent + 1}`, connectionEpoch: identity.connectionEpoch,
      submit: async () => ({ state: 'succeeded' as const, messageId: `sent-${++sent}` }) }),
  }, { now: () => env.now, readConfiguration: () => env.current,
    authorizeReply: (reply, force) => policy.authorizeReply(reply, force), authorizeRoundRetain: reply => policy.authorizeRoundRetain(reply) });
  async function add(id: string, text: string, options: { kind?: MemoryVersion['kind']; time?: number;
    freshness?: MemoryVersion['freshness']; referenceOnly?: boolean; entities?: string[] } = {}) {
    const kind = options.kind ?? 'opinion';
    const eventRefs = kind === 'opinion' ? [{ memoryId: 'underlying', version: 1 }] : [];
    const closure = { ...provenance, dependencyVersions: eventRefs };
    const doc = encodePluginDocument({ memoryId: id, version: 1, writeIntentId: `intent-${id}`, text, provenance: closure });
    const docId = `doc-${id}`;
    service.docs.set(docId, { id: docId, baseId: bank.baseId, title: doc.title, rawText: doc.content,
      sourceType: 'text', charCount: doc.content.length, chunkCount: 0, createdAt: env.now });
    const memory: MemoryVersion = { memoryId: id, version: 1, botId: '100', personalityId: record.personalityId, bankKey, kind,
      provenance: closure, contentHash: doc.hash, writeIntentId: doc.header.writeIntentId, state: 'active', vectorState: 'not_requested',
      docId, text: doc.text, active: true, tombstoned: false, stale: false, freshness: options.freshness ?? 'fresh',
      createdAt: env.now, entities: options.entities ?? [], ...(options.referenceOnly ? { referenceOnly: true } : {}),
      ...(kind === 'opinion' ? { opinion: { text: doc.text, opinionAt: options.time ?? env.now, eventRefs } } : {}),
    };
    await env.repository.transact({ kind: 'content', fence: env.repository.fence, botId: '100', personalityId: record.personalityId,
      provenance: closure }, draft => {
      draft.banks[bankKey]!.baseId = bank.baseId; draft.banks[bankKey]!.state = 'ready';
      const key = memoryVersionKey(id, 1);
      draft.memories[key] = memory; draft.activeMemory[id] = key;
    });
  }
  await add('underlying', 'Atlas raw event: do not give this body to any online mode', { kind: 'event', entities: ['atlas'] });
  service.calls.length = 0;
  return { env, service, recall, policy, outbox, add, replyId, messageKey: current.messageKey };
}

const digest = { summary: 'Only supported opinions', evidenceIds: [], quotes: [] };

test('a confirmed image reply retains only a sanitized router description, not reflection metadata or image output', async () => {
  const f = await fixture(true);
  await f.add('live', 'Atlas ships');
  const image: ImageBlock = { type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}` as ImageBlock['attachment']['attachmentId'],
    mediaType: 'image/png', bytes: 100, width: 20, height: 10 } };
  const run = new OnlinePipeline(f.env.repository, f.policy, f.recall, {
    async supportsImages() { return true; },
    async structured(stage, _system, payload, parse) {
      if (stage === 'router') return parse({ mode: 'reflect', images: [{ index: 1, kind: 'factual',
        description: 'Atlas diagram https://images.example.com/private.png', uncertainty: '' }] });
      if (stage === 'recall') return parse((payload as { evidence?: unknown }).evidence ? digest : { queries: ['Atlas'] });
      return parse({ ...digest, feedback: { trigger: 'explicit_correction', messageIndex: 1,
        quote: 'Atlas does not ship', opinions: [{ opinionIndex: 1, quote: 'Atlas ships' }] } });
    },
    async text() { return 'SENSITIVE_OUTPUT_MUST_NOT_BE_RETAINED'; },
  }, f.outbox, { signal: f.env.abort.signal, now: () => f.env.now, vision: {
    takeCandidates: () => [{ index: 1, url: 'https://images.example.com/input.png' }],
    processor: { async prepare() { return { images: [image], status: [{ index: 1, state: 'ready', code: 'image-ready' }] }; } },
  } });
  const reply = await run.run(f.replyId);
  assert.equal(reply.state, 'completed');
  assert.deepEqual(reply.retainVisualDescriptions, ['Atlas diagram [REDACTED_URL]']);
  assert.equal(reply.reflectionCandidates, undefined);
  assert.equal(reply.retainSeal?.state, 'sealed');
  assert.equal(JSON.stringify(f.env.repository.read()).includes('SENSITIVE_OUTPUT_MUST_NOT_BE_RETAINED'), false);
});

test('chat queries only current text without a recall model call; dependency events and excluded opinions never open', async () => {
  const f = await fixture();
  await f.add('live', 'Atlas ships');
  await f.add('pending', 'Atlas Atlas Atlas', { freshness: 'pending_refresh' });
  await f.add('old', 'Atlas Atlas Atlas', { referenceOnly: true });
  await f.add('legacy', 'Atlas Atlas Atlas', { kind: 'world' });
  const stages: Stage[] = [];
  const run = new OnlinePipeline(f.env.repository, f.policy, f.recall, {
    async structured(stage, _system, _payload, parse) { stages.push(stage); assert.equal(stage, 'router'); return parse({ mode: 'chat' }); },
    async text(stage, _system, payload) {
      stages.push(stage);
      const { evidence } = payload as { evidence: { text: string }[] };
      assert.deepEqual(evidence.map(item => item.text), ['Atlas ships']);
      return 'ok';
    },
  }, f.outbox, { signal: f.env.abort.signal, now: () => f.env.now });
  const reply = await run.run(f.replyId);
  assert.equal(reply.state, 'completed');
  assert.deepEqual(stages, ['router', 'reply']);
  assert.deepEqual(f.service.calls.filter(call => call.startsWith('read:')), ['read:doc-live']);
  assert.deepEqual(reply.provenance.dependencyVersions.map(dep => dep.memoryId), ['live', 'underlying']);
});

test('reflect preplans two searches, shares five unique ranked opinions, and maps exact quotations to host-owned references', async () => {
  const f = await fixture();
  for (let i = 1; i <= 6; i++) await f.add(`base-${i}`, `Atlas general view ${i}`, { time: 20 + i });
  await f.add('outside', 'Atlas Atlas release reliability Atlas', { time: 27, entities: ['release'] });
  await f.add('extra', 'Atlas release reliability: Atlas ships', { time: 20, entities: ['release'] });
  const stages: Stage[] = [];
  let seen: unknown;
  let planned = 0;
  const run = new OnlinePipeline(f.env.repository, f.policy, f.recall, {
    async structured(stage, _system, payload, parse) {
      stages.push(stage);
      const data = payload as { evidence?: { text: string; opinionIndex: number }[]; initialPlan?: unknown };
      if (stage === 'router') return parse({ mode: 'reflect' });
      if (stage === 'recall' && !data.evidence) {
        planned++;
        assert.equal(f.service.calls.length, 0);
        if (!data.initialPlan) return parse({ queries: ['Atlas', 'Atlas'] });
        return parse({ queries: ['Atlas', 'reliability'], entities: ['release'], timeRange: { start: 20, end: 26 } });
      }
      if (stage === 'recall') {
        assert.equal(data.evidence!.length, 5);
        assert.equal(new Set(data.evidence!.map(item => item.text)).size, 5);
        assert.equal(data.evidence![0]!.text, 'Atlas release reliability: Atlas ships');
        seen = data.evidence; return parse(digest);
      }
      assert.equal(stage, 'reflect');
      assert.deepEqual(data.evidence, seen);
      return parse({ ...digest, feedback: { trigger: 'explicit_correction', messageIndex: 1,
        quote: 'Atlas does not ship', opinions: [{ opinionIndex: 1, quote: 'Atlas ships' }] } });
    },
    async text(stage, _system, payload) {
      stages.push(stage);
      assert.deepEqual((payload as { evidence: unknown }).evidence, seen);
      assert.equal(f.env.repository.read().replies[f.replyId]!.reflectionCandidates, undefined);
      return 'Thanks for the correction.';
    },
  }, f.outbox, { signal: f.env.abort.signal, now: () => f.env.now });
  const reply = await run.run(f.replyId);
  assert.equal(reply.state, 'completed');
  assert.equal(planned, 2);
  assert.deepEqual(stages, ['router', 'recall', 'recall', 'recall', 'reflect', 'reply']);
  assert.deepEqual(reply.reflectionCandidates, { trigger: 'explicit_correction', messageKey: f.messageKey,
    quoteStart: currentText.indexOf('Atlas'), quoteEnd: currentText.length, opinions: [{ memoryId: 'extra', version: 1 }] });
  assert.equal(f.service.calls.filter(call => call.startsWith('read:')).length, 5);
  assert.ok(!f.service.calls.includes('read:doc-outside'), 'even the strongest lexical match is excluded outside the filter');
  assert.equal(f.service.calls.includes('add'), false);
  assert.equal(reply.provenance.dependencyVersions.length, 6, 'all five actual input opinions plus the fixed event');
});

test('reflect rejects fake quotations, indices, and attempts to supply model-chosen storage IDs', async () => {
  for (const change of [
    { quote: 'not in this round' }, { messageIndex: 2 }, { memoryId: 'live' },
    { opinions: [{ opinionIndex: 2, quote: 'Atlas' }] }, { opinions: [{ opinionIndex: 1, quote: 'invented' }] },
    { trigger: 'guess' },
  ]) {
    const f = await fixture();
    await f.add('live', 'Atlas ships');
    const run = new OnlinePipeline(f.env.repository, f.policy, f.recall, {
      async structured(stage, _system, payload, parse) {
        if (stage === 'router') return parse({ mode: 'reflect' });
        if (stage === 'recall') return parse((payload as { evidence?: unknown }).evidence ? digest : { queries: ['Atlas'] });
        try {
          return parse({ ...digest, feedback: { trigger: 'explicit_correction', messageIndex: 1,
            quote: 'Atlas does not ship', opinions: [{ opinionIndex: 1, quote: 'Atlas' }], ...change } });
        } catch (error) {
          assert.ok(error instanceof Error);
          return parse({ ...digest, feedback: null });
        }
      },
      async text() { return 'ok'; },
    }, f.outbox, { signal: f.env.abort.signal, now: () => f.env.now });
    const reply = await run.run(f.replyId);
    assert.equal(reply.state, 'completed');
    assert.equal(reply.reflectionCandidates, undefined, JSON.stringify(change));
  }
});
