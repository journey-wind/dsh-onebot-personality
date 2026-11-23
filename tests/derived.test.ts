import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { STAGES } from '../src/config.js';
import { DispatchDeferred, StageCaller } from '../src/llm/calls.js';
import { fingerprint } from '../src/llm/routes.js';
import { BankCoordinator, memoryIdFor } from '../src/memory/banks.js';
import { DERIVED_TEMPLATES, MENTAL_TEMPLATES, DerivedManager, derivedScopeKey, validateDerivedOutput } from '../src/memory/derived.js';
import type { DerivedManagerOptions } from '../src/memory/derived.js';
import { renderFact } from '../src/memory/facts.js';
import { KnowledgeAdapter } from '../src/memory/knowledge.js';
import { LivePolicy } from '../src/policy/live.js';
import { RetainTaskQueue } from '../src/runtime/tasks.js';
import type { TaskLease } from '../src/runtime/tasks.js';
import { memoryVersionKey } from '../src/storage/model.js';
import type { ExtractedFact, FactEvidenceRecord, Provenance } from '../src/storage/model.js';
import { ControlRepository } from '../src/storage/repository.js';
import { InMemoryKnowledge, ManualDeadlines } from './helpers/knowledge.js';
import { runtimeFixture } from './helpers/runtime.js';

type AtomicOutput = ReturnType<typeof output>;
type ModelInput = { template?: string; evidence?: FactEvidenceRecord[]; incoming?: AtomicOutput[];
  candidates?: AtomicOutput[]; facts?: ExtractedFact[] };
function atomic(content: string, quote: string, evidenceId: string | null = null): ExtractedFact {
  return { content, quote, confidence: 'reported', inferred: false, timeliness: 'long-lived',
    support: [{ evidenceId, quote }], opposition: [],
    eventTime: { expression: '', precision: 'unknown', ambiguous: true }, entities: [], relations: [] };
}
function output(fact: ExtractedFact) {
  return { summary: fact.content, confidence: fact.confidence, inferred: fact.inferred,
    timeliness: fact.timeliness, support: fact.support, opposition: fact.opposition };
}
function modelDefault(input: ModelInput): unknown {
  if (input.template) {
    const first = input.evidence![0]!;
    return [output(atomic(first.quote, first.quote, first.evidenceId))];
  }
  if (input.incoming) return input.incoming.map((fact, index) => {
    const target = input.candidates?.findIndex(candidate => candidate.summary === fact.summary) ?? -1;
    const citations = [...(fact.support ?? []), ...(target >= 0 ? input.candidates![target]!.support ?? [] : [])];
    const support = [...new Map(citations.map(item => [JSON.stringify(item), item])).values()];
    return { incoming: [index], target: target < 0 ? null : target, relation: target < 0 ? 'new' : 'equivalent', result: { ...fact, support } };
  });
  if (input.facts) return { indexes: input.facts.map((_fact, index) => ({ index,
    eventTime: { expression: '', precision: 'unknown', ambiguous: true }, entities: [], relations: [] })) };
  throw new Error('unexpected fake model input');
}
function fakeModel() {
  const calls: { options: GenerateOptions; input: ModelInput }[] = [];
  let hook = async (_input: ModelInput): Promise<void> => {};
  let generate = modelDefault;
  const runtime: Pick<LlmRuntime, 'prepareCall'> = { prepareCall: async config => ({
    config, context: { contextWindow: 2_000_000 },
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }, adapterDefaults: {},
    stream: async function* (options): AsyncIterable<StreamChunk> {
      const messages = options.messages as unknown as { content: { text: string }[] }[];
      const payload = JSON.parse(messages[0]!.content[0]!.text) as ModelInput & { task?: ModelInput };
      const input = payload.task ?? payload; calls.push({ options, input }); await hook(input);
      const value = generate(input); const text = typeof value === 'string' ? value : JSON.stringify(value);
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }) };
  return { calls, caller: new StageCaller(runtime), setHook(next: typeof hook) { hook = next; },
    setOutput(next: typeof generate) { generate = next; } };
}
async function fixture(input: Record<string, unknown> = {}) {
  const runtime = await runtimeFixture({ allow: { groupIds: ['300', '301'], privateUserIds: ['200'] },
    models: Object.fromEntries(STAGES.map(stage => [stage, { selection: 'explicit', provider: `original-${stage}`, model: `model-${stage}` }])),
    budgets: { evidenceMaxTokens: 16384 }, ...input });
  const service = new InMemoryKnowledge(); const adapter = new KnowledgeAdapter(service); const timers = new ManualDeadlines();
  const queue = new RetainTaskQueue(runtime.repository, { now: () => runtime.now, random: () => 0.5 });
  const banks = new BankCoordinator(runtime.repository, adapter, { now: () => runtime.now, schedule: timers.schedule });
  const model = fakeModel();
  const manager = (overrides: Partial<DerivedManagerOptions> = {}) => new DerivedManager(runtime.repository, queue, banks, model.caller,
    { signal: runtime.abort.signal, now: () => runtime.now, ...overrides });
  let sequence = 0;
  const seed = async (text = '我喜欢茶', overrides: Record<string, unknown> = {}, count = 1, finish = true) => {
    const admission = await runtime.admit({ message_id: String(++sequence), message: [{ type: 'text', data: { text } }], ...overrides });
    assert.equal(admission.status, 'accepted');
    // This fixture exercises the pre-existing derived pipeline from a legacy in-flight retain.
    const reply = runtime.repository.read().replies[admission.replyId]!;
    const snapshot = runtime.repository.read().snapshots[reply.snapshotId]!;
    const taskId = `legacy-retain-${fingerprint(admission.messageKey)}`;
    await runtime.repository.transact({ kind: 'content', fence: runtime.repository.fence,
      botId: '100', personalityId: snapshot.personality.id, provenance: reply.provenance }, draft => {
      draft.tasks[taskId] = { taskId, kind: 'retain', bankKey: reply.bankKey, snapshotId: reply.snapshotId,
        provenance: reply.provenance, messageKey: admission.messageKey, routeFingerprint: fingerprint(snapshot.routes.retain),
        state: 'pending', stage: 'ingress_committed', retryCount: 0, nextRunAt: runtime.now,
        leaseToken: 0, attemptCount: 0, attemptCalls: 0, checkpoint: {}, calls: 0, reservedTokens: 0, failureCodes: [] };
    });
    const lease = await queue.claimNext(); assert.ok(lease);
    const task = runtime.repository.read().tasks[lease.taskId]!; assert.equal(task.kind, 'retain');
    const message = runtime.repository.read().messages[task.messageKey!]!;
    const scopeKey = derivedScopeKey(message.conversationType, message.conversationId);
    const evidence: FactEvidenceRecord = { recordId: `original-${message.key}`, evidenceId: null, quote: text,
      family: 'world', author: `qq:${message.author.kind === 'qq' ? message.author.qqId : '200'}`,
      observedAt: message.eventTimeMs, timeSource: 'message', timeZone: 'UTC', entityScope: `entity-${message.key}`,
      qqIds: [message.author.kind === 'qq' ? message.author.qqId : '200'], provenance: task.provenance };
    const facts = Array.from({ length: count }, (_, index) => atomic(`报告${sequence}-${index}：${text}`, text));
    const memoryIds: string[] = [];
    for (let index = 0; index < facts.length; index++) {
      const fact = facts[index]!; const memoryId = memoryIdFor(task.bankKey, 'world', `seed-${sequence}-${index}`);
      await banks.ensureBank(task.bankKey, queue.guard(lease));
      const plan = await banks.planVersion({ bankKey: task.bankKey, memoryId, kind: 'world', operationKey: `seed-${sequence}-${index}`,
        text: renderFact(fact), provenance: task.provenance, scopeKey, fact, evidence: [evidence], templateIds: [],
        lastObservedAt: evidence.observedAt }, queue.guard(lease));
      await banks.writeVersion(plan, queue.guard(lease)); await banks.activate(plan, queue.guard(lease)); memoryIds.push(memoryId);
    }
    await runtime.repository.transact(queue.guard(lease), draft => {
      draft.tasks[lease.taskId]!.stage = 'facts_active'; draft.tasks[lease.taskId]!.checkpoint = { facts, memoryIds };
    });
    if (finish) {
      await manager().markDirty(lease, memoryIds);
      await runtime.repository.transact(queue.guard(lease), draft => { draft.tasks[lease.taskId]!.stage = 'derived_jobs_enqueued'; });
      await queue.finish(lease);
    }
    return { task: runtime.repository.read().tasks[lease.taskId]!, lease, memoryIds, evidence, facts };
  };
  return { runtime, service, adapter, timers, queue, banks, model, manager, seed };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const templateCalls = (f: Fixture) => f.model.calls.filter(call => call.input.template);
const activeFacts = (f: Fixture) => Object.values(f.runtime.repository.read().memories).filter(memory => memory.active && memory.fact);
async function due(f: Fixture, template?: string): Promise<TaskLease> {
  f.runtime.advance(60_000);
  if (template) await f.runtime.repository.transact({ kind: 'metadata', fence: f.runtime.repository.fence }, draft => {
    for (const row of Object.values(draft.refresh)) row.nextRunAt = row.templateId === template ? f.runtime.now : f.runtime.now + 60_000;
  });
  assert.equal(await f.manager().enqueueDue(1), 1); const lease = await f.queue.claimNext(); assert.ok(lease); return lease;
}
function policyFor(f: Fixture): LivePolicy {
  return new LivePolicy(f.runtime.repository, { readConfiguration: () => f.runtime.current, now: () => f.runtime.now,
    onebot: { identity: { selfId: '100', connectionEpoch: 'epoch-1' },
      getGroupMemberInfo: async () => { throw new Error('same-group must not query membership'); } } });
}
function deferred() {
  let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { resolve, promise };
}

test('host scope is conversationType:conversationId, shared by all four fixed templates', () => {
  assert.equal(derivedScopeKey('group', '300'), 'group:300'); assert.equal(derivedScopeKey('private', '200'), 'private:200');
  assert.notEqual(derivedScopeKey('private', '300'), derivedScopeKey('group', '300'));
  assert.deepEqual(MENTAL_TEMPLATES, ['preferences', 'relationships', 'unfinished-tasks']);
  assert.deepEqual(DERIVED_TEMPLATES, ['observation', ...MENTAL_TEMPLATES]);
});

test('facts-active dirty checkpoint is atomic/idempotent and never expects a raw ID', async () => {
  const f = await fixture(); const seeded = await f.seed('喜欢茶', {}, 1, false);
  assert.equal(seeded.memoryIds.length, 1); assert.equal(Object.values(f.runtime.repository.read().memories).some(memory => memory.kind === 'raw'), false);
  await f.manager().markDirty(seeded.lease, seeded.memoryIds); await f.manager().markDirty(seeded.lease, seeded.memoryIds);
  const state = f.runtime.repository.read(); assert.equal(state.tasks[seeded.lease.taskId]!.checkpoint.dirtyRecorded, true);
  assert.equal(Object.values(state.refresh).length, 4);
  assert.equal(Object.values(state.refresh).every(row => row.scopeKey === 'group:300' && row.dirtyRevision === 1), true);
  assert.equal(Object.values(state.tasks).filter(task => task.templateId).length, 0);
});

test('empty extraction records dirtyRecorded but creates no refresh rows', async () => {
  const f = await fixture(); const { task } = await f.seed('无命题', {}, 0);
  assert.equal(task.checkpoint.dirtyRecorded, true); assert.deepEqual(task.checkpoint.memoryIds, []);
  assert.equal(Object.keys(f.runtime.repository.read().refresh).length, 0); assert.equal(await f.manager().enqueueDue(), 0);
});

test('ten atomic facts trigger immediately with complete input guard and per-bank template serialization', async () => {
  const f = await fixture(); const seeded = await f.seed('十条原子事实', {}, 10);
  assert.equal(Object.values(f.runtime.repository.read().refresh).every(row => row.dirtyRevision === 10 && row.nextRunAt === f.runtime.now), true);
  assert.equal(await f.manager().enqueueDue(), 4); assert.equal(await f.manager().enqueueDue(), 0);
  const lease = await f.queue.claimNext(); assert.ok(lease); assert.equal(await f.queue.claimNext(), undefined);
  assert.deepEqual(f.runtime.repository.read().tasks[lease.taskId]!.provenance.messageKeys, seeded.task.provenance.messageKeys);
});

test('four template array outputs share equivalent world facts without self-reference or old summary documents', async () => {
  const f = await fixture(); const seeded = await f.seed();
  for (const template of DERIVED_TEMPLATES) await f.manager().run(await due(f, template));
  assert.equal(templateCalls(f).length, 4); const facts = activeFacts(f);
  assert.equal(facts.length, 1); assert.equal(facts[0]!.memoryId, seeded.memoryIds[0]);
  assert.deepEqual([...facts[0]!.templateIds!].sort(), [...DERIVED_TEMPLATES].sort());
  assert.equal(facts[0]!.provenance.dependencyVersions.some(dep => dep.memoryId === facts[0]!.memoryId), false);
  assert.equal(Object.values(f.runtime.repository.read().memories).every(memory => memory.kind === 'world'), true);
  assert.equal(Object.values(f.runtime.repository.read().refresh).every(row => row.coveredRevision === 1), true);
  assert.equal(templateCalls(f).every(call => call.options.provider === 'original-retain' && call.options.model === 'model-retain' && call.options.tools === undefined), true);
});

test('model sees fixed fact content references only, not repeated raw quotes or checkpoint task selection', async () => {
  const f = await fixture(); const seeded = await f.seed('原始全文及多余上下文');
  const bank = f.runtime.repository.read().banks[seeded.task.bankKey]!;
  await f.runtime.repository.transact({ kind: 'content', fence: f.runtime.repository.fence,
    botId: bank.botId, personalityId: bank.personalityId, provenance: seeded.task.provenance }, draft => {
    delete draft.tasks[seeded.task.taskId]!.checkpoint.facts;
  });
  const lease = await due(f);
  f.model.setHook(async input => {
    if (!input.template) return; const evidence = input.evidence![0]!;
    assert.equal(evidence.evidenceId, seeded.memoryIds[0]); assert.equal(evidence.quote, seeded.facts[0]!.content);
    assert.equal(JSON.stringify(input).includes('"text"'), false); assert.equal(JSON.stringify(input).includes('"fact"'), false);
    assert.deepEqual(f.runtime.repository.read().tasks[lease.taskId]!.provenance.messageKeys, seeded.task.provenance.messageKeys);
  });
  await f.manager().run(lease); const checkpoint = f.runtime.repository.read().tasks[lease.taskId]!.checkpoint;
  assert.deepEqual(checkpoint.derivedEvidence![0]!.factRef, { memoryId: seeded.memoryIds[0], version: 1 });
  assert.ok(checkpoint.derivedEvidence![0]!.recordId); assert.equal(checkpoint.derived, undefined);
});

test('dirty updates affect only the conversation and keep existing shared facts readable', async () => {
  const f = await fixture(); const first = await f.seed(); await f.manager().run(await due(f, 'observation'));
  const memory = activeFacts(f).find(item => item.memoryId === first.memoryIds[0])!;
  await f.seed('其他群咖啡', { group_id: '301' });
  assert.equal(f.runtime.repository.read().memories[memoryVersionKey(memory.memoryId, memory.version)]!.freshness, 'fresh');
  const current = await f.seed('本群后续报告');
  const waiting = f.runtime.repository.read().memories[memoryVersionKey(memory.memoryId, memory.version)]!;
  assert.equal(waiting.freshness, 'pending_refresh'); assert.equal(waiting.stale, false); assert.equal(waiting.active, true);
  const policy = policyFor(f); const scope = await policy.captureScope(current.task.messageKey!);
  assert.equal(policy.candidates(scope).some(candidate => candidate.memoryId === memory.memoryId), true);
  assert.doesNotThrow(() => policy.authorizeDocuments(scope, [memory.docId!]));
  const rows = Object.values(f.runtime.repository.read().refresh);
  assert.equal(rows.filter(row => row.scopeKey === 'group:300').every(row => row.dirtyRevision === 2), true);
  assert.equal(rows.filter(row => row.scopeKey === 'group:301').every(row => row.dirtyRevision === 1), true);
});

test('empty template output removes only template membership and completes covered revision', async () => {
  const f = await fixture(); const original = await f.seed(); await f.manager().run(await due(f, 'preferences'));
  await f.seed('没有新的长期偏好'); f.model.setOutput(input => input.template ? [] : modelDefault(input));
  const lease = await due(f, 'preferences'); await f.manager().run(lease);
  const saved = f.runtime.repository.read().tasks[lease.taskId]!;
  assert.deepEqual(saved.checkpoint.derivedFacts, []); assert.equal(saved.state, 'done');
  assert.equal(Object.values(f.runtime.repository.read().refresh).find(item => item.templateId === 'preferences')!.coveredRevision, 2);
  const fact = activeFacts(f).find(item => item.memoryId === original.memoryIds[0])!;
  assert.ok(fact); assert.equal(fact.templateIds!.includes('preferences'), false); assert.equal(fact.tombstoned, false);
});

test('reported emotion can remain inferred true and citations require full fact content', () => {
  const provenance: Provenance = { complete: true, sourceRefs: [{ sourceId: 's', sourceEpoch: 1 }], messageKeys: ['m'], dependencyVersions: [] };
  const evidence: FactEvidenceRecord = { evidenceId: 'fact-id', recordId: 'ref-1', factRef: { memoryId: 'fact-id', version: 1 },
    quote: '用户今天对这件事表示不满', author: 'qq:200', family: 'world', observedAt: 1, timeSource: 'message',
    timeZone: 'UTC', entityScope: 'entity-m', qqIds: ['200'], provenance };
  const candidate = { ...output(atomic('用户今天可能感到不满', evidence.quote, evidence.evidenceId)), inferred: true };
  assert.equal(validateDerivedOutput([candidate], [evidence])[0]!.inferred, true);
  assert.throws(() => validateDerivedOutput(candidate, [evidence]));
  assert.throws(() => validateDerivedOutput([{ ...candidate, support: [{ evidenceId: 'fact-id', quote: '不满' }] }], [evidence]));
  assert.throws(() => validateDerivedOutput([{ ...candidate, support: [{ evidenceId: null, quote: evidence.quote }] }], [evidence]));
});

for (const variant of ['foreign-id', 'partial-quote', 'object-summary', 'fake-source'] as const) test(`invalid template ${variant} gets bounded same-route repair without publication`, async () => {
  const f = await fixture(); await f.seed(); const lease = await due(f); const docs = f.service.docs.size;
  f.model.setOutput(input => {
    if (!input.template) return modelDefault(input);
    const first = input.evidence![0]!; const value = output(atomic(first.quote, first.quote, first.evidenceId));
    if (variant === 'foreign-id') value.support = [{ evidenceId: 'foreign', quote: first.quote }];
    else if (variant === 'partial-quote') value.support = [{ evidenceId: first.evidenceId, quote: first.quote.slice(0, 1) }];
    else if (variant === 'object-summary') return value;
    else return [{ ...value, sourceId: 'model-selected-source' }];
    return [value];
  });
  await assert.rejects(f.manager().run(lease), /invalid-structured-output/);
  assert.equal(templateCalls(f).length, 2); assert.equal(f.service.docs.size, docs);
  assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.checkpoint.derivedFacts, undefined);
});

test('knowledge storage failure preserves atomic output checkpoint; cold recovery never reruns template model', async () => {
  const f = await fixture(); await f.seed();
  f.model.setOutput(input => input.template
    ? [output(atomic('仅本次模板推导出的不同命题', input.evidence![0]!.quote, input.evidence![0]!.evidenceId))] : modelDefault(input));
  const lease = await due(f); const plan = f.banks.planVersion.bind(f.banks); let failed = false;
  f.banks.planVersion = async (input, guard) => {
    assert.ok(f.runtime.repository.read().tasks[lease.taskId]!.checkpoint.derivedFacts);
    if (!failed) { failed = true; throw new Error('storage interruption before intent'); }
    return plan(input, guard);
  };
  await assert.rejects(f.manager().run(lease)); assert.equal(templateCalls(f).length, 1);
  const checkpoint = f.runtime.repository.read().tasks[lease.taskId]!.checkpoint;
  assert.ok(checkpoint.derivedEvidence); assert.equal(checkpoint.derivedCoveredRevision, 1); assert.equal(checkpoint.derived, undefined);
  const repository = await ControlRepository.open(f.runtime.control, f.runtime.ledger,
    { ownerId: 'derived-cold-owner', isHeld: () => true }, { now: f.runtime.now });
  const queue = new RetainTaskQueue(repository, { now: () => f.runtime.now }); const retry = await queue.claimNext(); assert.ok(retry);
  const banks = new BankCoordinator(repository, f.adapter, { now: () => f.runtime.now, schedule: f.timers.schedule });
  await new DerivedManager(repository, queue, banks, f.model.caller, { signal: f.runtime.abort.signal, now: () => f.runtime.now }).run(retry);
  assert.equal(templateCalls(f).length, 1); assert.equal(repository.read().tasks[lease.taskId]!.state, 'done');
});

for (const action of ['forget', 'revoke', 'lease', 'abort'] as const) test(`${action} during template model fences checkpoint and world publication`, async () => {
  const f = await fixture(); const original = await f.seed(); const lease = await due(f);
  const entered = deferred(); const release = deferred();
  f.model.setHook(async input => { if (input.template) { entered.resolve(); await release.promise; } });
  const pending = f.manager().run(lease); const rejected = assert.rejects(pending); await entered.promise;
  if (action === 'forget') await f.runtime.repository.recordDeletion('forget-in-flight', { kind: 'messages', messageKeys: original.task.provenance.messageKeys }, 'forget', f.runtime.now);
  else if (action === 'revoke') await f.runtime.repository.recordDeletion('revoke-in-flight', { kind: 'source',
    sourceId: original.task.provenance.sourceRefs[0]!.sourceId, throughEpoch: original.task.provenance.sourceRefs[0]!.sourceEpoch }, 'revoke', f.runtime.now);
  else if (action === 'lease') f.runtime.advance(120_001);
  else f.runtime.abort.abort();
  release.resolve(); await rejected;
  assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.checkpoint.derivedFacts, undefined);
  assert.equal(activeFacts(f).some(memory => memory.templateIds?.length), false);
});

test('new fact during generation invalidates checkpoint and recomputes at most two generations with cumulative sources', async () => {
  const f = await fixture(); const first = await f.seed('最初报告'); const lease = await due(f); let arrived = false;
  f.model.setHook(async input => { if (input.template && !arrived) { arrived = true; await f.seed('新增报告', { user_id: '201' }); } });
  await f.manager().run(lease); assert.equal(templateCalls(f).length, 2);
  const task = f.runtime.repository.read().tasks[lease.taskId]!;
  assert.equal(task.checkpoint.derivedCoveredRevision, 2); assert.equal(task.provenance.messageKeys.length, 2);
  assert.equal(task.provenance.messageKeys.includes(first.task.messageKey!), true); assert.ok(task.calls >= 2);
});

test('CAS conflicts discard stale output instead of recycling it forever', async () => {
  const f = await fixture(); await f.seed(); const lease = await due(f);
  f.model.setHook(async input => {
    if (!input.template) return;
    await f.runtime.repository.transact({ kind: 'metadata', fence: f.runtime.repository.fence }, draft => {
      const task = draft.tasks[lease.taskId]!;
      Object.values(draft.refresh).find(item => item.templateId === task.templateId && item.scopeKey === task.scopeKey)!.dirtyRevision++;
    });
  });
  await assert.rejects(f.manager().run(lease), /derived-cas-recompute-limit/); assert.equal(templateCalls(f).length, 2);
  const task = f.runtime.repository.read().tasks[lease.taskId]!;
  assert.equal(task.checkpoint.derivedFacts, undefined); assert.equal(task.checkpoint.factBatch, undefined); assert.ok(task.calls > 0);
});

test('equivalent template metadata does not replace a version held by an online reader', async () => {
  const f = await fixture(); const original = await f.seed();
  const admission = await f.runtime.admit({ message_id: 'reader', message: [
    { type: 'at', data: { qq: '100' } }, { type: 'text', data: { text: '请回答' } },
  ] });
  assert.ok(admission.status === 'accepted' && admission.replyId);
  const before = activeFacts(f)[0]!; await f.manager().run(await due(f, 'observation'));
  const after = activeFacts(f).find(memory => memory.memoryId === original.memoryIds[0])!;
  assert.equal(after.version, before.version); assert.equal(after.docId, before.docId); assert.equal(after.text, before.text);
  assert.equal(f.runtime.repository.read().replies[admission.replyId]!.state, 'pending'); assert.equal(after.templateIds!.includes('observation'), true);
});

test('quota deferral happens before durable reservation and preserves retry lifetime budget', async () => {
  const f = await fixture(); await f.seed(); const lease = await due(f); const retryAt = f.runtime.now + 60_000;
  await assert.rejects(f.manager({ admitCall: async () => { throw new DispatchDeferred('retain', retryAt); } }).run(lease), DispatchDeferred);
  await f.queue.defer(lease, retryAt); const task = f.runtime.repository.read().tasks[lease.taskId]!;
  assert.equal(task.calls, 0); assert.equal(task.reservedTokens, 0); assert.equal(task.retryCount, 0); assert.equal(templateCalls(f).length, 0);
});

test('afterDeletion refreshes only independent active facts without reconstruction tasks and remains idempotent', async () => {
  const f = await fixture(); const forgotten = await f.seed('待遗忘'); const remaining = await f.seed('应保留');
  await f.manager().run(await due(f, 'observation'));
  const target = { kind: 'messages' as const, messageKeys: forgotten.task.provenance.messageKeys };
  await f.runtime.repository.recordDeletion('delete-one', target, 'forget', f.runtime.now);
  const originalTasks = Object.values(f.runtime.repository.read().tasks).filter(task => task.kind === 'retain' || task.kind === 'experience');
  const calls = f.model.calls.length; const manager = f.manager();
  await manager.afterDeletion(target); const revisions = Object.values(f.runtime.repository.read().refresh).map(row => row.dirtyRevision);
  await manager.afterDeletion(target);
  assert.equal(f.model.calls.length, calls);
  assert.deepEqual(Object.values(f.runtime.repository.read().tasks).filter(task => task.kind === 'retain' || task.kind === 'experience'), originalTasks);
  assert.equal(activeFacts(f).some(memory => memory.memoryId === forgotten.memoryIds[0]), false);
  assert.deepEqual(Object.values(f.runtime.repository.read().refresh).map(row => row.dirtyRevision), revisions);
  const lease = await f.queue.claimNext(); assert.ok(lease); await manager.run(lease);
  assert.equal(templateCalls(f).at(-1)!.input.evidence!.every(item => item.quote === remaining.facts[0]!.content), true);
});

test('already-published template checkpoint resumes completion without generating or appending again', async () => {
  const f = await fixture(); await f.seed(); const lease = await due(f, 'observation');
  const finish = f.queue.finish.bind(f.queue); let interrupted = false;
  f.queue.finish = async running => {
    if (!interrupted) { interrupted = true; throw new Error('crash after publish and covered revision'); }
    return finish(running);
  };
  await assert.rejects(f.manager().run(lease));
  const calls = f.model.calls.length; const appends = f.service.calls.filter(call => call === 'add').length;
  const task = f.runtime.repository.read().tasks[lease.taskId]!;
  assert.equal(task.stage, 'derived_jobs_enqueued'); assert.ok(task.checkpoint.factBatch?.published.length);
  await f.manager().run(lease);
  assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.state, 'done');
  assert.equal(f.model.calls.length, calls); assert.equal(f.service.calls.filter(call => call === 'add').length, appends);
});

test('activation acknowledged late resumes the active fact batch without regenerating output', async () => {
  const f = await fixture(); await f.seed();
  f.model.setOutput(input => input.template
    ? [output(atomic('发布后崩溃的独有模板事实', input.evidence![0]!.quote, input.evidence![0]!.evidenceId))] : modelDefault(input));
  const lease = await due(f, 'observation'); const activate = f.banks.activate.bind(f.banks); let interrupted = false;
  f.banks.activate = async (plan, guard) => {
    await activate(plan, guard);
    if (!interrupted) { interrupted = true; throw new Error('activation committed before acknowledgement'); }
  };
  await assert.rejects(f.manager().run(lease));
  const saved = f.runtime.repository.read().tasks[lease.taskId]!.checkpoint;
  assert.ok(saved.factBatch); assert.equal(saved.factBatch.published.length, 0);
  const calls = f.model.calls.length; const appends = f.service.calls.filter(call => call === 'add').length;
  await f.manager().run(lease);
  assert.equal(f.runtime.repository.read().tasks[lease.taskId]!.state, 'done'); assert.equal(f.model.calls.length, calls);
  assert.equal(f.service.calls.filter(call => call === 'add').length, appends);
});

test('template-only derived fact never feeds a subsequent template refresh', async () => {
  const f = await fixture(); const original = await f.seed();
  f.model.setOutput(input => input.template
    ? [output(atomic('本次独有推导命题', input.evidence![0]!.quote, input.evidence![0]!.evidenceId))] : modelDefault(input));
  await f.manager().run(await due(f, 'observation'));
  const derived = activeFacts(f).find(memory => memory.fact!.content === '本次独有推导命题')!;
  assert.ok(derived); assert.equal(derived.evidence!.every(item => !!item.factRef), true);
  await f.seed('后续新增事实'); await f.manager().run(await due(f, 'observation'));
  const input = templateCalls(f).at(-1)!.input.evidence!;
  assert.equal(input.some(item => item.evidenceId === derived.memoryId), false);
  assert.equal(input.some(item => item.evidenceId === original.memoryIds[0]), true);
});

test('source deletion never reopens a forgotten epoch or calls the model', async () => {
  const f = await fixture(); const original = await f.seed(); const source = original.task.provenance.sourceRefs[0]!;
  const target = { kind: 'source' as const, sourceId: source.sourceId, throughEpoch: source.sourceEpoch };
  await f.runtime.repository.recordDeletion('delete-source', target, 'forget', f.runtime.now);
  await f.manager().afterDeletion(target); assert.equal(await f.manager().enqueueDue(), 0);
  assert.equal(Object.keys(f.runtime.repository.read().refresh).length, 0); assert.equal(templateCalls(f).length, 0);
});
