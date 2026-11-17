import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { STAGES } from '../src/config.js';
import { StageCaller } from '../src/llm/calls.js';
import { fingerprint } from '../src/llm/routes.js';
import { BankCoordinator } from '../src/memory/banks.js';
import { renderFact } from '../src/memory/facts.js';
import { KnowledgeAdapter } from '../src/memory/knowledge.js';
import { RetainWorker } from '../src/memory/retain.js';
import type { RetainWorkerOptions } from '../src/memory/retain.js';
import { RetainTaskQueue } from '../src/runtime/tasks.js';
import { ControlRepository } from '../src/storage/repository.js';
import type { ExtractedFact, Provenance } from '../src/storage/model.js';
import { runtimeFixture } from './helpers/runtime.js';
import { InMemoryKnowledge, ManualDeadlines } from './helpers/knowledge.js';

const TEXT = '我喜欢茶';
type Citation = { evidenceId: string | null; quote: string };
type Atomic = { summary: string; confidence: ExtractedFact['confidence']; inferred: boolean;
  timeliness: NonNullable<ExtractedFact['timeliness']>; support: Citation[]; opposition: Citation[] };
type ModelInput = {
  template?: string; sourceKind?: string;
  facts?: ExtractedFact[]; incoming?: Atomic[]; candidates?: (Atomic & { candidate: number })[];
  evidence: { evidenceId: string | null; message?: string; quote?: string; observedAt: number;
    timeSource: string; timeZone: string; qqIds?: string[] }[];
};
function fact(overrides: Partial<Atomic> = {}): Atomic {
  return { summary: 'QQ用户200报告喜欢茶', confidence: 'reported', inferred: false,
    timeliness: 'long-lived', support: [{ evidenceId: null, quote: TEXT }], opposition: [], ...overrides };
}
function indexes(input: ModelInput, expression = '') {
  assert.ok(input.facts);
  return { indexes: input.facts.map((_fact, index) => ({ index,
    eventTime: { expression, precision: 'unknown', ambiguous: true }, entities: [], relations: [] })) };
}
function fresh(input: ModelInput) {
  assert.ok(input.incoming);
  return input.incoming.map((result, index) => ({ incoming: [index], target: null, relation: 'new', result }));
}
function equivalent(input: ModelInput, incoming = input.incoming!.map((_f, index) => index), target: number | null = 0) {
  const candidate = target === null ? undefined : input.candidates![target]!;
  return [{ incoming, target, relation: target === null ? 'new' : 'equivalent', result: {
    ...input.incoming![incoming[0]!]!,
    support: [...incoming.flatMap(index => input.incoming![index]!.support), ...(candidate?.support ?? [])],
    opposition: [...incoming.flatMap(index => input.incoming![index]!.opposition), ...(candidate?.opposition ?? [])],
  } }];
}
function deferred() {
  let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { resolve, promise };
}
function callInput(options: GenerateOptions): ModelInput {
  const message = options.messages[0]!;
  assert.ok(Array.isArray(message.content));
  const block = message.content[0]!; assert.equal(block.type, 'text');
  return JSON.parse((block as { text: string }).text) as ModelInput;
}
type Handler = (input: ModelInput, index: number) => unknown;
function mockModel() {
  const calls: GenerateOptions[] = []; const inputs: ModelInput[] = [];
  let hook = async (_index: number, _options: GenerateOptions): Promise<void> => {};
  let handler: Handler = input => input.facts ? indexes(input) : input.incoming ? fresh(input) : [fact()];
  const llm: Pick<LlmRuntime, 'prepareCall'> = { prepareCall: async config => ({
    config, context: { contextWindow: 1_000_000 },
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }, adapterDefaults: {},
    stream: async function* (options): AsyncIterable<StreamChunk> {
      const index = calls.length; const input = callInput(options); calls.push(options); inputs.push(input); await hook(index, options);
      const output = handler(input, index);
      const text = typeof output === 'string' ? output : JSON.stringify(output);
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }) };
  return { calls, inputs, caller: new StageCaller(llm), setHook(next: typeof hook) { hook = next; },
    setHandler(next: Handler) { handler = next; } };
}
async function fixture(handler?: Handler, budgets: Record<string, unknown> = {}, message: Record<string, unknown> = {}) {
  const runtime = await runtimeFixture({ models: Object.fromEntries(STAGES.map(stage => [stage,
    { selection: 'explicit', provider: `provider-${stage}`, model: `model-${stage}` },
  ])), budgets });
  const admitted = await runtime.admit({ message: [{ type: 'text', data: { text: TEXT } }], ...message });
  assert.equal(admitted.status, 'accepted');
  const queue = new RetainTaskQueue(runtime.repository, { now: () => runtime.now, random: () => 0.5 });
  const lease = await queue.claimNext(); assert.ok(lease);
  const task = runtime.repository.read().tasks[lease.taskId]!;
  const service = new InMemoryKnowledge(); const adapter = new KnowledgeAdapter(service); const timers = new ManualDeadlines();
  const banks = new BankCoordinator(runtime.repository, adapter, { now: () => runtime.now, schedule: timers.schedule });
  const model = mockModel(); if (handler) model.setHandler(handler);
  const dirty: string[][] = []; const reservations: number[] = [];
  const worker = (overrides: Partial<RetainWorkerOptions> = {}) => new RetainWorker(runtime.repository, queue, banks, model.caller, {
    signal: runtime.abort.signal, now: () => runtime.now,
    derived: { markDirty: async (activeLease, ids) => {
      runtime.repository.assertContentAllowed(queue.guard(activeLease)); dirty.push([...ids]);
    } }, beforeCall: async (_activeLease, tokens) => { reservations.push(tokens); }, ...overrides,
  });
  return { runtime, queue, lease, task, service, adapter, timers, banks, model, dirty, reservations, worker };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function active(f: Fixture) {
  return Object.values(f.runtime.repository.read().memories).filter(memory => memory.active && !memory.referenceOnly);
}
async function next(f: Fixture, text: string, overrides: Record<string, unknown> = {}) {
  const admitted = await f.runtime.admit({ message_id: `next-${Object.keys(f.runtime.repository.read().messages).length}`,
    message: [{ type: 'text', data: { text } }], ...overrides });
  assert.equal(admitted.status, 'accepted');
  const lease = await f.queue.claimNext(); assert.ok(lease); return lease;
}
async function retry(f: Fixture, code = 'interrupted') {
  await f.queue.fail(f.lease, code); f.runtime.advance(1000);
  const lease = await f.queue.claimNext(); assert.ok(lease); return lease;
}

// These tests deliberately use only StageCaller mocks and the public-service in-memory adapter.
test('only atomic facts enter knowledge; extraction evidence is full null-ID text and indexes cannot rewrite it', async () => {
  const f = await fixture();
  f.model.setHook(async index => {
    assert.equal(f.service.calls.length, 0); assert.equal(active(f).length, 0);
    assert.equal(Object.keys(f.runtime.repository.read().intents).length, 0);
    if (index === 0) {
      const input = f.model.inputs[index]!;
      assert.equal(input.template, 'observation'); assert.equal(input.sourceKind, 'user-world');
      assert.equal(input.evidence[0]!.evidenceId, null); assert.equal(input.evidence[0]!.message, TEXT);
      assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.stage, 'ingress_committed');
    } else {
      assert.deepEqual(Object.keys(f.model.inputs[index]!).sort(), ['evidence', 'facts']);
      assert.equal(f.model.inputs[index]!.facts![0]!.content, fact().summary);
    }
  });
  await f.worker().run(f.lease);
  const state = f.runtime.repository.read(); const task = state.tasks[f.lease.taskId]!;
  assert.equal(task.state, 'done'); assert.equal(task.calls, f.model.calls.length);
  assert.equal(f.model.inputs.filter(input => input.template === 'observation').length, 1);
  assert.ok(f.model.inputs.some(input => input.facts));
  assert.equal(active(f).length, 1); const memory = active(f)[0]!;
  assert.equal(memory.kind, 'world'); assert.equal(memory.scopeKey, 'group:300');
  assert.deepEqual(memory.fact!.support, [{ evidenceId: null, quote: TEXT }]);
  assert.equal(memory.evidence![0]!.quote, TEXT); assert.equal(memory.evidence![0]!.evidenceId, null);
  assert.equal(f.service.docs.size, 1); assert.equal(f.service.calls.filter(call => call === 'add').length, 1);
  assert.match(memory.text!, /支持：我喜欢茶/); assert.equal(memory.text!.startsWith('{'), false);
  assert.equal(Object.values(state.memories).some(m => m.kind === 'raw' || m.kind === 'experience'), false);
  assert.deepEqual(f.dirty, [task.checkpoint.memoryIds]);
  assert.equal(task.reservedTokens, f.reservations.reduce((a, b) => a + b, 0));
  assert.equal(Object.keys(state.replies).length, 0);
});

test('empty extraction makes zero knowledge calls and awaits durable dirty enqueue before done', async () => {
  const f = await fixture(() => []); const entered = deferred(); const release = deferred();
  const running = f.worker({ derived: { markDirty: async (_lease, ids) => {
    assert.deepEqual(ids, []); entered.resolve(); await release.promise;
  } } }).run(f.lease);
  await entered.promise;
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.stage, 'facts_active');
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.state, 'running');
  release.resolve(); await running;
  assert.equal(f.model.calls.length, 1); assert.deepEqual(f.service.calls, []); assert.equal(active(f).length, 0);
  assert.deepEqual(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.facts, []);
  assert.equal(Object.keys(f.runtime.repository.read().intents).length, 0);
});

test('slow or failed extraction never stores standalone raw text or creates an online job', async () => {
  const f = await fixture(); const entered = deferred(); const release = deferred();
  f.model.setHook(async () => { entered.resolve(); await release.promise; throw new Error('SECRET_PROVIDER_ERROR'); });
  const rejected = assert.rejects(f.worker().run(f.lease), error => { assert.equal(String(error).includes('SECRET'), false); return true; });
  await entered.promise;
  assert.deepEqual(f.service.calls, []); assert.equal(active(f).length, 0);
  assert.equal(Object.keys(f.runtime.repository.read().replies).length, 0);
  release.resolve(); await rejected; await f.queue.fail(f.lease, 'provider-failed');
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.state, 'retry'); assert.equal(f.dirty.length, 0);
});

test('one complete quote can support multiple atomic propositions; exact duplicate output is deduplicated', async () => {
  const text = '我喜欢茶，也喜欢猫';
  const first = fact({ support: [{ evidenceId: null, quote: text }] });
  const second = fact({ summary: 'QQ用户200报告喜欢猫', support: [{ evidenceId: null, quote: text }] });
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? fresh(input) : [first, first, second], {},
    { message: [{ type: 'text', data: { text } }] });
  await f.worker().run(f.lease);
  assert.equal(active(f).length, 2); assert.equal(f.model.inputs.find(input => input.incoming)!.incoming!.length, 2);
  assert.deepEqual(active(f).map(m => m.fact!.content).sort(), [first.summary, second.summary].sort());
  for (const memory of active(f)) assert.deepEqual(memory.fact!.support, [{ evidenceId: null, quote: text }]);
});

test('uncertain nickname index identities stay host-scoped across messages and survive checkpoint retry', async () => {
  const f = await fixture(input => {
    if (!input.facts) return input.incoming ? fresh(input) : [fact()];
    return { indexes: input.facts.map((_f, index) => ({ index,
      eventTime: { expression: '', precision: 'unknown', ambiguous: true },
      entities: [{ key: 'speaker', kind: 'qq', label: '作者', qqId: '200' },
        { key: 'name', kind: 'uncertain', label: '茶' }], relations: [] })) };
  });
  const plan = f.banks.planVersion.bind(f.banks); let fail = true;
  f.banks.planVersion = async (input, guard) => { if (fail) { fail = false; throw new Error('interrupted'); } return plan(input, guard); };
  await assert.rejects(f.worker().run(f.lease));
  const saved = f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.facts![0]!;
  const key = saved.entities.find(e => e.kind === 'uncertain')!.key; const calls = f.model.calls.length;
  await f.worker().run(await retry(f)); assert.equal(f.model.calls.length, calls);
  assert.ok(active(f)[0]!.entities.includes(key)); assert.ok(active(f)[0]!.entities.includes('qq:200'));
  await f.runtime.changeConfiguration({ ...f.runtime.current.config, allow: { groupIds: ['300', '301'], privateUserIds: ['200'] } });
  await f.worker().run(await next(f, TEXT, { group_id: '301' }));
  assert.equal(new Set(active(f).map(m => m.entities.find(id => id.startsWith('entity-')))).size, 2);
});

test('reported and inferred=true are independent and survive indexing and publication', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : [fact({ inferred: true })]);
  await f.worker().run(f.lease);
  assert.equal(active(f)[0]!.fact!.confidence, 'reported'); assert.equal(active(f)[0]!.fact!.inferred, true);
});

test('schema/semantic repair stays on the original retain slot with no tools', async () => {
  const f = await fixture((input, index) => input.facts ? indexes(input) : [fact(index === 0 ? { support: [{ evidenceId: null, quote: '伪造引文' }] } : {})]);
  await f.worker().run(f.lease);
  assert.equal(f.model.inputs.filter(input => input.template === 'observation').length, 1);
  assert.equal(f.model.inputs.filter(input => !input.template && !input.facts && !input.incoming).length, 1);
  for (const call of f.model.calls) {
    assert.equal(call.provider, 'provider-retain'); assert.equal(call.model, 'model-retain'); assert.equal(call.tools, undefined);
  }
  assert.equal(f.reservations.length, f.model.calls.length);
});
for (const [label, output] of [
  ['old-facts-envelope', { facts: [fact()] }],
  ['substring-quote', [fact({ support: [{ evidenceId: null, quote: '喜欢茶' }] })]],
  ['invented-raw-ID', [fact({ support: [{ evidenceId: 'message-1', quote: TEXT }] })]],
  ['fake-source', [{ ...fact(), sourceId: 'untrusted-source' }]],
  ['single-evidence-corroborated', [fact({ confidence: 'corroborated' })]],
  ['disputed-without-opposition', [fact({ confidence: 'disputed' })]],
  ['bad-schema', [{ summary: TEXT }]],
] as const) test(`${label}: one same-retain repair, no facts checkpoint or knowledge calls`, async () => {
  const f = await fixture(() => output);
  await assert.rejects(f.worker().run(f.lease), /invalid-structured-output/);
  assert.equal(f.model.calls.length, 2); assert.equal(f.reservations.length, 2);
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.facts, undefined);
  assert.deepEqual(f.service.calls, []); assert.equal(Object.keys(f.runtime.repository.read().intents).length, 0);
});
for (const kind of ['fake-QQ', 'fake-time', 'rewritten-fact'] as const) test(`${kind} index proposal cannot smuggle identities, timestamps or changed content`, async () => {
  const f = await fixture(input => {
    if (!input.facts) return [fact()];
    const output = indexes(input);
    if (kind === 'fake-QQ') return { indexes: [{ ...output.indexes[0], entities: [{ key: 'fake', kind: 'qq', label: 'nickname', qqId: '999' }] }] };
    if (kind === 'fake-time') return { indexes: [{ ...output.indexes[0], eventTime: { expression: '', start: 0, precision: 'instant', ambiguous: false } }] };
    return { indexes: [{ ...output.indexes[0], content: 'rewritten' }] };
  });
  await assert.rejects(f.worker().run(f.lease), /invalid-structured-output/);
  assert.equal(f.model.calls.length, 3); assert.deepEqual(f.service.calls, []);
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.indexed, undefined);
});

test('cross-message equivalent facts use memoryId/full content reference and union original evidence', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? equivalent(input)
    : [fact({ support: [{ evidenceId: null, quote: input.evidence[0]!.message! }] })]);
  await f.worker().run(f.lease); const original = active(f)[0]!;
  const quote = '茶是我喜欢的饮料'; const lease = await next(f, quote); await f.worker().run(lease);
  const merge = f.model.inputs.find(input => input.incoming)!;
  assert.equal(merge.candidates!.length, 1); assert.equal(merge.candidates![0]!.candidate, 0);
  assert.deepEqual(merge.candidates![0]!.support, [{ evidenceId: original.memoryId, quote: original.fact!.content }]);
  assert.ok(merge.evidence.some(e => e.evidenceId === original.memoryId && e.quote === original.fact!.content));
  const current = active(f); assert.equal(current.length, 1); assert.equal(current[0]!.memoryId, original.memoryId);
  assert.equal(current[0]!.version, 2);
  assert.deepEqual(new Set(current[0]!.fact!.support!.map(c => c.quote)), new Set([TEXT, quote]));
  assert.equal(current[0]!.evidence!.length, 2); assert.equal(current[0]!.evidence!.every(e => e.evidenceId === null), true);
  assert.equal(current[0]!.provenance.messageKeys.length, 2);
  assert.equal(current[0]!.fact!.confidence, 'reported');
});

test('equivalent merge cannot drop the existing candidate citation', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? [{ incoming: [0], target: 0,
    relation: 'equivalent', result: input.incoming[0] }] : [fact()]);
  await f.worker().run(f.lease); const original = active(f)[0]!;
  await assert.rejects(f.worker().run(await next(f, TEXT)), /invalid-structured-output/);
  assert.equal(active(f).length, 1); assert.equal(active(f)[0]!.version, original.version);
  assert.equal(f.service.calls.filter(call => call === 'add').length, 1);
  assert.equal(f.model.inputs.filter(input => input.incoming).length, 1);
  assert.equal(f.model.inputs.filter(input => !input.template && !input.facts && !input.incoming).length, 1);
});

test('identical full null-ID quotes from separate messages keep both host evidence identities without corroboration', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? equivalent(input) : [fact()]);
  await f.worker().run(f.lease); await f.worker().run(await next(f, TEXT, { user_id: '201' }));
  const memory = active(f)[0]!; assert.equal(active(f).length, 1); assert.equal(memory.evidence!.length, 2);
  assert.equal(new Set(memory.evidence!.map(e => e.entityScope)).size, 2);
  assert.equal(memory.fact!.support!.length, 1); assert.equal(memory.fact!.confidence, 'reported');
});

test('overflow continues with a fixed-version fact reference rather than truncating original quotes', async () => {
  const quotes = ['A', 'B', 'C'].map(letter => `${letter}报告喜欢茶：${letter.repeat(50_000)}`);
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? equivalent(input)
    : [fact({ support: [{ evidenceId: null, quote: input.evidence[0]!.message! }] })],
  { maxRetainTaskTokens: 1_000_000 });
  // Isolate FactStore's document capacity from OneBot's smaller ingress byte limit.
  // These are schema-valid durable messages, not claims that ingress accepts 50k wire text.
  const fullMessage = async (lease: typeof f.lease, text: string) => f.runtime.repository.transact(f.queue.guard(lease), draft => {
    draft.messages[draft.tasks[lease.taskId]!.messageKey!]!.text = text;
  });
  await fullMessage(f.lease, quotes[0]!); await f.worker().run(f.lease);
  const second = await next(f, TEXT); await fullMessage(second, quotes[1]!); await f.worker().run(second);
  const previous = active(f)[0]!; assert.equal(previous.evidence!.length, 2);
  const third = await next(f, TEXT); await fullMessage(third, quotes[2]!); await f.worker().run(third);
  const current = active(f)[0]!; assert.equal(active(f).length, 1); assert.notEqual(current.memoryId, previous.memoryId);
  assert.deepEqual(current.fact!.support, [{ evidenceId: null, quote: quotes[2] },
    { evidenceId: previous.memoryId, quote: previous.fact!.content }]);
  assert.ok(current.evidence!.some(e => e.factRef?.memoryId === previous.memoryId && e.factRef.version === previous.version));
  assert.ok(current.provenance.dependencyVersions.some(d => d.memoryId === previous.memoryId && d.version === previous.version));
  const pinned = Object.values(f.runtime.repository.read().memories).find(m => m.memoryId === previous.memoryId && m.version === previous.version)!;
  assert.equal(pinned.active, true); assert.equal(pinned.referenceOnly, true);
  assert.deepEqual(new Set(pinned.evidence!.map(e => e.quote)), new Set(quotes.slice(0, 2)));
  assert.equal(current.evidence!.find(e => e.evidenceId === null)!.quote, quotes[2]);
  await f.runtime.repository.recordDeletion('forget-fixed-reference',
    { kind: 'messages', messageKeys: [f.task.messageKey!] }, 'forget', f.runtime.now);
  assert.equal(active(f).length, 0);
  for (const memory of Object.values(f.runtime.repository.read().memories)) {
    if (memory.memoryId === current.memoryId || (memory.memoryId === pinned.memoryId && memory.version === pinned.version)) {
      assert.equal(memory.tombstoned, true); assert.equal(memory.text, undefined);
      assert.equal(memory.fact, undefined); assert.equal(memory.evidence, undefined);
    }
  }
});

test('same-batch equivalence groups incoming indexes and publishes one fact', async () => {
  const text = '我喜欢茶，最喜欢的饮料是茶';
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? equivalent(input, [0, 1], null)
    : [fact({ support: [{ evidenceId: null, quote: text }] }), fact({ summary: 'QQ用户200报告最喜欢茶饮料', support: [{ evidenceId: null, quote: text }] })], {},
  { message: [{ type: 'text', data: { text } }] });
  await f.worker().run(f.lease);
  assert.equal(f.model.inputs.find(input => input.incoming)!.incoming!.length, 2); assert.equal(active(f).length, 1);
  assert.equal(f.service.docs.size, 1); assert.equal(active(f)[0]!.evidence!.length, 1);
});
for (const invalid of ['missing', 'duplicate', 'out-of-range', 'lost-evidence'] as const) test(`merge ${invalid} is rejected without partial publication`, async () => {
  const text = '我喜欢茶，也喜欢猫';
  const f = await fixture(input => {
    if (input.facts) return indexes(input);
    if (!input.incoming) return [fact({ support: [{ evidenceId: null, quote: text }] }), fact({ summary: '喜欢猫', support: [{ evidenceId: null, quote: text }] })];
    const decisions = fresh(input);
    if (invalid === 'missing') return decisions.slice(0, 1);
    if (invalid === 'duplicate') return [decisions[0], decisions[0]];
    if (invalid === 'out-of-range') return [{ ...decisions[0], incoming: [0, 9] }];
    return [{ ...decisions[0], incoming: [0, 1], result: fact({ support: [{ evidenceId: null, quote: '不存在' }] }) }];
  }, {}, { message: [{ type: 'text', data: { text } }] });
  await assert.rejects(f.worker().run(f.lease), /invalid-structured-output/); assert.equal(active(f).length, 0);
  assert.deepEqual(f.service.calls, []); assert.equal(Object.keys(f.runtime.repository.read().intents).length, 0);
});

test('unrelated incoming fact is new, not overwritten by a same-conversation candidate', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? fresh(input) : [fact({
    summary: input.evidence[0]!.message === TEXT ? fact().summary : 'QQ用户200报告养猫',
    support: [{ evidenceId: null, quote: input.evidence[0]!.message! }],
  })]);
  await f.worker().run(f.lease); const original = active(f)[0]!;
  await f.worker().run(await next(f, '我养了一只猫'));
  assert.equal(active(f).length, 2); assert.ok(active(f).some(m => m.memoryId === original.memoryId && m.version === 1));
  const other = active(f).find(m => m.memoryId !== original.memoryId)!;
  assert.deepEqual(other.fact!.support, [{ evidenceId: null, quote: '我养了一只猫' }]); assert.equal(other.evidence!.length, 1);
});

test('candidates stay within exact group/private ID scope even in the same bank', async () => {
  const f = await fixture();
  await f.runtime.changeConfiguration({ ...f.runtime.current.config, allow: { groupIds: ['300', '301'], privateUserIds: ['200', '201'] } });
  await f.worker().run(f.lease);
  for (const scope of [{ group_id: '301' }, { message_type: 'private', user_id: '200' }, { message_type: 'private', user_id: '201' }]) {
    await f.worker().run(await next(f, TEXT, scope));
  }
  assert.equal(new Set(active(f).map(m => m.bankKey)).size, 1); assert.equal(active(f).length, 4);
  assert.deepEqual(new Set(active(f).map(m => m.scopeKey)), new Set(['group:300', 'group:301', 'private:200', 'private:201']));
  assert.equal(f.model.inputs.filter(input => input.incoming).length, 0);
  await f.worker().run(await next(f, TEXT, { group_id: '301' }));
  const merge = f.model.inputs.find(input => input.incoming)!;
  assert.equal(merge.candidates!.length, 1);
  const scoped = active(f).filter(m => m.scopeKey === 'group:301');
  assert.ok(scoped.some(m => m.memoryId === merge.candidates![0]!.support[0]!.evidenceId));
});

for (const relation of ['conflict', 'correction'] as const) test(`${relation} preserves opposing evidence instead of silently discarding the original report`, async () => {
  const f = await fixture(input => {
    if (input.facts) return indexes(input);
    if (!input.incoming) return [fact({ summary: input.evidence[0]!.message === TEXT ? fact().summary : 'QQ用户200报告不喜欢茶',
      support: [{ evidenceId: null, quote: input.evidence[0]!.message! }] })];
    return [{ incoming: [0], target: 0, relation, result: { ...input.incoming[0]!, confidence: 'disputed',
      opposition: input.candidates![0]!.support } }];
  });
  await f.worker().run(f.lease); await f.worker().run(await next(f, '更正：我不喜欢茶'));
  const memory = active(f)[0]!; assert.equal(active(f).length, 1); assert.equal(memory.fact!.confidence, 'disputed');
  assert.deepEqual(memory.fact!.support, [{ evidenceId: null, quote: '更正：我不喜欢茶' }]);
  assert.deepEqual(memory.fact!.opposition, [{ evidenceId: null, quote: TEXT }]); assert.equal(memory.evidence!.length, 2);
});

test('opposite states at different explicit dates remain separate historical facts', async () => {
  const texts = ['2026-01-01我住北京', '2026-02-01我住上海'];
  const f = await fixture(input => input.facts ? indexes(input, input.facts[0]!.quote.slice(0, 10))
    : input.incoming ? fresh(input) : [fact({ summary: input.evidence[0]!.message!, support: [{ evidenceId: null, quote: input.evidence[0]!.message! }] })], {},
  { message: [{ type: 'text', data: { text: texts[0] } }] });
  await f.worker().run(f.lease); await f.worker().run(await next(f, texts[1]!));
  assert.equal(active(f).length, 2);
  assert.deepEqual(new Set(active(f).map(m => m.fact!.eventTime.start)), new Set([Date.parse('2026-01-01T00:00:00+08:00'), Date.parse('2026-02-01T00:00:00+08:00')]));
  assert.equal(active(f).every(m => m.fact!.opposition!.length === 0), true);
});

test('unknown event time freezes system fallback before extraction and cross-day retry does not move relative dates', async () => {
  const text = '今天我喜欢茶'; let failed = false;
  const f = await fixture((input, index) => {
    if (index === 0) return 'not JSON';
    return input.facts ? indexes(input, '今天') : [fact({ support: [{ evidenceId: null, quote: text }] })];
  }, { retainMaxLlmCalls: 1 }, { time: 0, message: [{ type: 'text', data: { text } }] });
  await assert.rejects(f.worker().run(f.lease), /call-budget/);
  const saved = structuredClone(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.evidence!);
  assert.equal(saved[0]!.timeSource, 'system'); assert.equal(saved[0]!.observedAt, f.runtime.now);
  await f.queue.fail(f.lease, 'format-failed'); f.runtime.advance(86_400_000);
  // One call per attempt: retries advance extraction, initial index, and publication index checkpoints in turn.
  for (let attempt = 0; attempt < 3; attempt++) {
    const lease = await f.queue.claimNext(); assert.ok(lease);
    try { await f.worker().run(lease); failed = false; break; }
    catch (error) { assert.match(String(error), /call-budget/); failed = true; await f.queue.fail(lease, 'budget');
      f.runtime.advance(f.runtime.repository.read().tasks[lease.taskId]!.nextRunAt - f.runtime.now); }
  }
  assert.equal(failed, false);
  assert.deepEqual(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.evidence, saved);
  assert.equal(f.model.inputs[1]!.evidence[0]!.observedAt, saved[0]!.observedAt);
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(saved[0]!.observedAt);
  assert.equal(active(f)[0]!.fact!.eventTime.start, Date.parse(`${day}T00:00:00+08:00`));
});

test('durable prepared batch resumes after pre-intent failure with no repeated extraction/index/merge', async () => {
  const text = '我喜欢茶，也喜欢猫';
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? fresh(input) : [fact({ support: [{ evidenceId: null, quote: text }] }),
    fact({ summary: '喜欢猫', support: [{ evidenceId: null, quote: text }] })], {}, { message: [{ type: 'text', data: { text } }] });
  const plan = f.banks.planVersion.bind(f.banks); let interrupted = false;
  f.banks.planVersion = async (input, guard) => { if (!interrupted) { interrupted = true; throw new Error('pre-intent interruption'); } return plan(input, guard); };
  await assert.rejects(f.worker().run(f.lease));
  const checkpoint = structuredClone(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint);
  assert.ok(checkpoint.indexed); assert.equal(checkpoint.factBatch!.entries.length, 2);
  assert.equal(f.model.inputs.filter(input => input.template === 'observation').length, 1);
  assert.equal(f.model.inputs.filter(input => input.incoming).length, 1);
  assert.ok(f.model.inputs.some(input => input.facts));
  const calls = f.model.calls.length; assert.equal(Object.keys(f.runtime.repository.read().intents).length, 0);
  const lease = await retry(f); await f.worker().run(lease);
  assert.equal(f.model.calls.length, calls); assert.equal(f.service.docs.size, 2); assert.equal(active(f).length, 2);
  assert.deepEqual(f.runtime.repository.read().tasks[lease.taskId]!.checkpoint.facts, checkpoint.facts);
});

test('interleaved writer after first batch activation forces stale second-target merge to recompute', async () => {
  const seedText = '我喜欢茶，也喜欢猫，并照料幼猫'; const incomingText = '我仍喜欢茶，也仍喜欢猫';
  let mergeExisting = false;
  const f = await fixture(input => {
    if (input.facts) return indexes(input);
    if (!input.incoming) return [fact({ support: [{ evidenceId: null, quote: input.evidence[0]!.message! }] }),
      fact({ summary: 'QQ用户200报告喜欢猫', support: [{ evidenceId: null, quote: input.evidence[0]!.message! }] })];
    if (!mergeExisting) return fresh(input);
    return input.incoming.map((incoming, index) => {
      const topic = incoming.summary.includes('猫') ? '猫' : '茶';
      const target = input.candidates!.findIndex(candidate => candidate.summary.includes(topic));
      assert.notEqual(target, -1); const candidate = input.candidates![target]!;
      return { incoming: [index], target, relation: 'equivalent', result: { ...incoming,
        summary: candidate.summary, support: [...incoming.support, ...candidate.support], opposition: [] } };
    });
  }, { retainMaxLlmCalls: 16 }, { message: [{ type: 'text', data: { text: seedText } }] });
  await f.worker().run(f.lease);
  const tea = active(f).find(memory => memory.fact!.content.includes('茶'))!;
  const cat = active(f).find(memory => memory.fact!.content.includes('猫'))!;
  assert.equal(tea.version, 1); assert.equal(cat.version, 1);
  const mergeCalls = f.model.inputs.filter(input => input.incoming).length;
  mergeExisting = true; const lease = await next(f, incomingText);
  const planVersion = f.banks.planVersion.bind(f.banks); const activate = f.banks.activate.bind(f.banks);
  let interleaved = false; let staleTargetRejected = false;
  let firstPublicationRevision: number | undefined; let writerRevision: number | undefined;
  const writerSummary = 'QQ用户200报告喜欢猫，并照料幼猫';
  f.banks.activate = async (plan, guard) => {
    await activate(plan, guard);
    if (interleaved || plan.memoryId !== tea.memoryId) return;
    interleaved = true;
    const state = f.runtime.repository.read(); const batch = state.tasks[lease.taskId]!.checkpoint.factBatch!;
    assert.equal(batch.entries.length, 2); assert.deepEqual(batch.published, []);
    assert.deepEqual(batch.entries[1]!.expectedTarget, { memoryId: cat.memoryId, version: 1 });
    firstPublicationRevision = Object.values(state.memories).find(memory => memory.memoryId === plan.memoryId && memory.version === plan.version)!.publicationBankRevision;
    const writerGuard = f.queue.guard(lease);
    const writerFact = { ...structuredClone(cat.fact!), content: writerSummary };
    const writerPlan = await planVersion({ bankKey: cat.bankKey, memoryId: cat.memoryId,
      operationKey: 'interleaved-cat-update', kind: 'world', text: renderFact(writerFact), fact: writerFact,
      evidence: cat.evidence!, provenance: writerGuard.provenance, scopeKey: cat.scopeKey!, entities: cat.entities,
      templateIds: cat.templateIds!, lastObservedAt: f.runtime.now,
      expectedBankRevision: state.banks[cat.bankKey]!.revision,
      expectedTarget: { memoryId: cat.memoryId, version: cat.version } }, writerGuard);
    await f.banks.writeVersion(writerPlan, writerGuard); await activate(writerPlan, writerGuard);
    writerRevision = f.runtime.repository.read().banks[cat.bankKey]!.revision;
    assert.equal(writerRevision, firstPublicationRevision! + 1);
  };
  f.banks.planVersion = async (input, guard) => {
    if (interleaved && input.expectedTarget?.memoryId === cat.memoryId && input.expectedTarget.version === 1) {
      const batch = f.runtime.repository.read().tasks[lease.taskId]!.checkpoint.factBatch!;
      assert.deepEqual(batch.published, [tea.memoryId]);
      assert.equal(batch.inputBankRevision, firstPublicationRevision);
      assert.notEqual(batch.inputBankRevision, writerRevision);
      await assert.rejects(planVersion(input, guard), /activation-cas-conflict/);
      staleTargetRejected = true;
    }
    return planVersion(input, guard);
  };
  await f.worker().run(lease);
  assert.equal(interleaved, true); assert.equal(staleTargetRejected, true);
  const merges = f.model.inputs.filter(input => input.incoming).slice(mergeCalls);
  assert.equal(merges.length, 2);
  assert.ok(merges[0]!.candidates!.some(candidate => candidate.summary === cat.fact!.content));
  assert.ok(merges[1]!.candidates!.some(candidate => candidate.summary === writerSummary));
  const current = active(f).find(memory => memory.memoryId === cat.memoryId)!;
  assert.equal(current.version, 3); assert.equal(current.fact!.content, writerSummary);
  assert.deepEqual(new Set(current.fact!.support!.map(citation => citation.quote)), new Set([seedText, incomingText]));
  assert.equal(active(f).length, 2); assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.state, 'done');
});

test('unknown knowledge append outcome blocks blind retry and never re-extracts/indexes/merges', async () => {
  const f = await fixture();
  f.service.beforeAdd = async () => { assert.ok(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.factBatch); throw new Error('knowledge outage'); };
  await assert.rejects(f.worker().run(f.lease)); const calls = f.model.calls.length; assert.equal(f.service.docs.size, 0);
  assert.ok(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.indexed);
  const lease = await retry(f, 'knowledge-outcome-unknown');
  await assert.rejects(f.worker().run(lease), /external-write-unknown/);
  assert.equal(f.model.calls.length, calls); assert.equal(f.service.calls.filter(call => call === 'add').length, 1);
});

test('restart at facts_active retries dirty enqueue without model calls or duplicate documents', async () => {
  const f = await fixture();
  await assert.rejects(f.worker({ derived: { markDirty: async () => { throw new Error('SECRET_DIRTY_ERROR'); } } }).run(f.lease), /retain-worker-failed/);
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.stage, 'facts_active');
  const calls = f.model.calls.length;
  const repository = await ControlRepository.open(f.runtime.control, f.runtime.ledger,
    { ownerId: 'new-owner', isHeld: () => true }, { now: f.runtime.now });
  const queue = new RetainTaskQueue(repository, { now: () => f.runtime.now }); const lease = await queue.claimNext(); assert.ok(lease);
  const banks = new BankCoordinator(repository, f.adapter, { now: () => f.runtime.now, schedule: f.timers.schedule });
  let enqueued = false;
  await new RetainWorker(repository, queue, banks, f.model.caller, { signal: f.runtime.abort.signal, now: () => f.runtime.now,
    derived: { markDirty: async (running, ids) => { await repository.transact(queue.guard(running), draft => {
      assert.deepEqual(ids, draft.tasks[running.taskId]!.checkpoint.memoryIds); enqueued = true;
    }); } },
  }).run(lease);
  assert.equal(enqueued, true); assert.equal(repository.read().tasks[lease.taskId]!.state, 'done');
  assert.equal(f.model.calls.length, calls); assert.equal(f.service.calls.filter(call => call === 'add').length, 1);
});

for (const action of ['forget', 'expired-lease', 'cancel-signal', 'not-live', 'live-throws'] as const) {
  test(`${action} during extraction fences late output with no fact checkpoint or knowledge access`, async () => {
    const f = await fixture(); const entered = deferred(); const release = deferred(); let live = true;
    f.model.setHook(async () => { entered.resolve(); await release.promise; });
    const rejected = assert.rejects(f.worker({ isLive: () => { if (!live && action === 'live-throws') throw new Error('stopped'); return live; } }).run(f.lease));
    await entered.promise;
    if (action === 'forget') await f.runtime.repository.recordDeletion('forget-during-retain',
      { kind: 'messages', messageKeys: [f.task.messageKey!] }, 'forget', f.runtime.now);
    else if (action === 'expired-lease') f.runtime.advance(120_001);
    else if (action === 'cancel-signal') f.runtime.abort.abort();
    else live = false;
    release.resolve(); await rejected;
    const state = f.runtime.repository.read(); assert.equal(state.tasks[f.lease.taskId]!.checkpoint.facts, undefined);
    assert.equal(Object.keys(state.intents).length, 0); assert.deepEqual(f.service.calls, []);
    if (action === 'forget') assert.equal(state.tasks[f.lease.taskId]!.state, 'cancelled');
  });
}

test('source revoke during extraction is authorization failure, not repaired or degraded', async () => {
  const f = await fixture();
  f.model.setHook(async () => { await f.runtime.changeConfiguration({ ...f.runtime.current.config, allow: { groupIds: [], privateUserIds: ['200'] } }); });
  await assert.rejects(f.worker().run(f.lease), /authorization-invalid/);
  assert.equal(f.model.calls.length, 1); assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.checkpoint.facts, undefined);
  assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.state, 'cancelled'); assert.deepEqual(f.service.calls, []);
});

test('forget during candidate merge cancels late decisions and never publishes a replacement', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? equivalent(input) : [fact()]);
  await f.worker().run(f.lease); const original = active(f)[0]!;
  const lease = await next(f, TEXT);
  f.model.setHook(async index => { if (f.model.inputs[index]!.incoming) await f.runtime.repository.recordDeletion('forget-candidate',
    { kind: 'messages', messageKeys: [f.task.messageKey!] }, 'forget', f.runtime.now); });
  await assert.rejects(f.worker().run(lease), /authorization-invalid|provenance/);
  assert.equal(active(f).length, 0); assert.equal(f.service.calls.filter(call => call === 'add').length, 1);
  assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.state, 'cancelled');
  assert.equal(Object.values(f.runtime.repository.read().memories).find(m => m.memoryId === original.memoryId)!.tombstoned, true);
});

test('original route snapshot survives config changes; corrupt fingerprint dispatches nothing', async () => {
  const f = await fixture();
  await f.runtime.changeConfiguration({ ...f.runtime.current.config, models: Object.fromEntries(STAGES.map(stage => [stage,
    { selection: 'explicit', provider: `new-${stage}`, model: `new-${stage}` },
  ])) });
  await f.worker().run(f.lease);
  assert.equal(f.model.calls.every(call => call.provider === 'provider-retain' && call.model === 'model-retain'), true);
  const other = await fixture(); other.runtime.control.value.tasks[other.lease.taskId]!.routeFingerprint = '0'.repeat(64);
  const repository = await ControlRepository.open(other.runtime.control, other.runtime.ledger,
    { ownerId: 'corrupt-route-owner', isHeld: () => true }, { now: other.runtime.now });
  const queue = new RetainTaskQueue(repository, { now: () => other.runtime.now }); const lease = await queue.claimNext(); assert.ok(lease);
  await assert.rejects(new RetainWorker(repository, queue, new BankCoordinator(repository, other.adapter, { schedule: other.timers.schedule }), other.model.caller,
    { signal: other.runtime.abort.signal, derived: { markDirty: async () => {} } }).run(lease), /retain-snapshot-mismatch/);
  assert.equal(other.model.calls.length, 0); assert.deepEqual(other.service.calls, []);
});

test('repair shares attempt budget while persistent calls/tokens accumulate across retries', async () => {
  const f = await fixture((_input, index) => index === 0 ? 'not JSON' : [], { retainMaxLlmCalls: 1 });
  await assert.rejects(f.worker().run(f.lease), /call-budget/); assert.equal(f.model.calls.length, 1);
  const reserved = f.runtime.repository.read().tasks[f.lease.taskId]!.reservedTokens;
  await f.worker().run(await retry(f, 'format-failed'));
  const task = f.runtime.repository.read().tasks[f.lease.taskId]!;
  assert.equal(task.calls, 2); assert.equal(task.attemptCalls, 1); assert.ok(task.reservedTokens > reserved);
  assert.equal(f.model.calls.every(call => call.provider === 'provider-retain'), true); assert.deepEqual(f.service.calls, []);
});

test('token ceiling and beforeCall quota rejection dispatch nothing, preserving reservation history', async () => {
  const limited = await fixture(undefined, { maxRetainTaskTokens: 2048 });
  await assert.rejects(limited.worker().run(limited.lease), /token-budget/);
  assert.equal(limited.model.calls.length, 0); assert.deepEqual(limited.service.calls, []);
  const f = await fixture();
  await assert.rejects(f.worker({ beforeCall: async lease => {
    assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.calls, 1); throw new Error('SECRET_QUOTA_DETAIL');
  } }).run(f.lease), error => { assert.equal(String(error).includes('SECRET'), false); return true; });
  assert.equal(f.model.calls.length, 0); assert.equal(f.runtime.repository.read().tasks[f.lease.taskId]!.calls, 1);
  assert.ok(f.runtime.repository.read().tasks[f.lease.taskId]!.reservedTokens > 0); assert.deepEqual(f.service.calls, []);
});

async function experienceFixture(state: 'succeeded' | 'unknown' | 'failed' = 'succeeded', empty = false) {
  const f = await fixture(input => input.facts ? indexes(input) : empty ? [] : [fact({ summary: '机器人表示喜欢茶' })]);
  const original = f.runtime.repository.read().tasks[f.lease.taskId]!;
  await f.runtime.admit({ message_type: 'private', user_id: '200', message_id: 'private-1' });
  const privateMessage = Object.values(f.runtime.repository.read().messages).find(message => message.conversationType === 'private')!;
  const provenance: Provenance = { complete: true, sourceRefs: [...original.provenance.sourceRefs, privateMessage.sourceRef],
    messageKeys: [...original.provenance.messageKeys, privateMessage.key], dependencyVersions: [] };
  const experienceId = 'experience-fixture'; const segmentId = 'segment-fixture'; const replyId = 'reply-fixture';
  await f.runtime.repository.transact({ ...f.queue.guard(f.lease), provenance }, draft => {
    for (const task of Object.values(draft.tasks)) if (task.kind === 'retain') task.state = 'cancelled';
    draft.replies[replyId] = { replyId, messageKey: original.messageKey!, snapshotId: original.snapshotId, bankKey: original.bankKey,
      configRevision: draft.configRevision, authEpoch: draft.authEpoch, bindingRevision: draft.bindingRevision,
      provenance, deadlineAt: f.runtime.now + 10000, state: 'completed' };
    draft.segments[segmentId] = { segmentId, replyId, index: 0, provenance, text: TEXT,
      bodyHash: fingerprint({ encoding: 'outbox-text-v1', text: TEXT }), state,
      ...(state === 'succeeded' ? { qqMessageId: 'confirmed-123' } : {}), experienceTaskId: experienceId };
    draft.tasks[experienceId] = { ...original, taskId: experienceId, kind: 'experience', segmentId,
      provenance, state: 'pending', stage: 'ingress_committed', leaseToken: 0, attemptCount: 0, attemptCalls: 0,
      checkpoint: {}, calls: 0, reservedTokens: 0 };
    delete draft.tasks[experienceId]!.messageKey; delete draft.tasks[experienceId]!.ownerId;
    delete draft.tasks[experienceId]!.fence; delete draft.tasks[experienceId]!.leaseUntil;
  });
  const lease = await f.queue.claimNext(); assert.ok(lease); assert.equal(lease.taskId, experienceId);
  return { ...f, experienceLease: lease, segmentId, provenance };
}

test('confirmed reply contributes only atomic world facts with full generation closure, never a raw reply document', async () => {
  const f = await experienceFixture(); await f.worker().run(f.experienceLease);
  const memories = active(f); assert.equal(memories.length, 1); assert.equal(memories[0]!.kind, 'world');
  assert.equal(memories[0]!.fact!.content, '机器人表示喜欢茶');
  assert.equal(memories[0]!.evidence![0]!.family, 'bot-experience'); assert.equal(memories[0]!.evidence![0]!.author, 'qq:100');
  assert.equal(memories[0]!.evidence![0]!.timeSource, 'system'); assert.equal(memories[0]!.evidence![0]!.observedAt, f.runtime.now);
  assert.deepEqual(new Set(memories[0]!.provenance.messageKeys), new Set(f.provenance.messageKeys));
  assert.deepEqual(new Set(memories[0]!.provenance.sourceRefs.map(ref => JSON.stringify(ref))), new Set(f.provenance.sourceRefs.map(ref => JSON.stringify(ref))));
  assert.equal(f.model.inputs[0]!.sourceKind, 'confirmed-bot-behavior'); assert.equal(f.service.docs.size, 1);
});
test('experience task that pins its merge target publishes a new identity and keeps the referenced version active', async () => {
  const f = await fixture(input => input.facts ? indexes(input) : input.incoming ? equivalent(input) : [fact()]);
  await f.worker().run(f.lease); const target = active(f)[0]!;
  const original = f.runtime.repository.read().tasks[f.lease.taskId]!;
  const provenance: Provenance = { ...structuredClone(target.provenance),
    dependencyVersions: [{ memoryId: target.memoryId, version: target.version }] };
  const taskId = 'experience-pinned-v1'; const replyId = 'reply-pinned-v1'; const segmentId = 'segment-pinned-v1';
  const content = { kind: 'content' as const, fence: f.runtime.repository.fence, botId: target.botId,
    personalityId: target.personalityId, provenance };
  await f.runtime.repository.transact(content, draft => {
    draft.replies[replyId] = { replyId, messageKey: original.messageKey!, snapshotId: original.snapshotId,
      bankKey: original.bankKey, configRevision: draft.configRevision, authEpoch: draft.authEpoch,
      bindingRevision: draft.bindingRevision, provenance, deadlineAt: f.runtime.now + 10_000, state: 'completed' };
    draft.segments[segmentId] = { segmentId, replyId, index: 0, provenance, text: TEXT,
      bodyHash: fingerprint({ encoding: 'outbox-text-v1', text: TEXT }), state: 'succeeded',
      qqMessageId: 'confirmed-pinned-v1', experienceTaskId: taskId };
    draft.tasks[taskId] = { ...structuredClone(original), taskId, kind: 'experience', segmentId,
      provenance, state: 'pending', stage: 'ingress_committed', checkpoint: {}, nextRunAt: f.runtime.now,
      leaseToken: 0, attemptCount: 0, attemptCalls: 0, retryCount: 0, calls: 0, reservedTokens: 0, failureCodes: [] };
    delete draft.tasks[taskId]!.messageKey; delete draft.tasks[taskId]!.ownerId;
    delete draft.tasks[taskId]!.fence; delete draft.tasks[taskId]!.leaseUntil;
  });
  const lease = await f.queue.claimNext(); assert.ok(lease); assert.equal(lease.taskId, taskId);
  await f.worker().run(lease);
  const current = active(f); assert.equal(current.length, 1); assert.notEqual(current[0]!.memoryId, target.memoryId);
  assert.deepEqual(current[0]!.replaces, { memoryId: target.memoryId, version: target.version });
  assert.deepEqual(current[0]!.provenance.dependencyVersions, provenance.dependencyVersions);
  assert.equal(current[0]!.evidence!.length, 2);
  assert.deepEqual(new Set(current[0]!.evidence!.map(e => e.family)), new Set(['world', 'bot-experience']));
  const pinned = Object.values(f.runtime.repository.read().memories).find(m => m.memoryId === target.memoryId && m.version === target.version)!;
  assert.equal(pinned.active, true); assert.equal(pinned.referenceOnly, true); assert.equal(pinned.fact!.content, target.fact!.content);
  assert.equal(f.runtime.repository.read().tasks[taskId]!.state, 'done');
  f.runtime.repository.assertContentAllowed({ ...content, provenance: current[0]!.provenance });
});

test('confirmed reply without facts has zero knowledge calls', async () => {
  const f = await experienceFixture('succeeded', true); await f.worker().run(f.experienceLease);
  assert.equal(active(f).length, 0); assert.deepEqual(f.service.calls, []);
});
for (const state of ['unknown', 'failed'] as const) test(`${state} bot send never produces evidence or calls a model`, async () => {
  const f = await experienceFixture(state);
  await assert.rejects(f.worker().run(f.experienceLease), /retain-experience-invalid/);
  assert.equal(f.model.calls.length, 0); assert.deepEqual(f.service.calls, []);
});

test('reloaded checkpoint facts are revalidated, not trusted or re-extracted', async () => {
  const f = await fixture();
  await assert.rejects(f.worker({ derived: { markDirty: async () => { throw new Error('stop'); } } }).run(f.lease));
  const calls = f.model.calls.length;
  const saved = f.runtime.control.value.tasks[f.lease.taskId]!.checkpoint.facts![0]!;
  saved.quote = 'forged checkpoint quote';
  const repository = await ControlRepository.open(f.runtime.control, f.runtime.ledger,
    { ownerId: 'reload-invalid-facts', isHeld: () => true }, { now: f.runtime.now });
  const queue = new RetainTaskQueue(repository, { now: () => f.runtime.now }); const lease = await queue.claimNext(); assert.ok(lease);
  await assert.rejects(new RetainWorker(repository, queue, new BankCoordinator(repository, f.adapter, { schedule: f.timers.schedule }), f.model.caller,
    { signal: f.runtime.abort.signal, derived: { markDirty: async () => {} } }).run(lease));
  assert.equal(f.model.calls.length, calls); assert.equal(f.service.docs.size, 1);
});
