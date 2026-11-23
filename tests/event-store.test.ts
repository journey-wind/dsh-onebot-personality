import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprint } from '../src/llm/routes.js';
import { BankCoordinator } from '../src/memory/banks.js';
import { EventStore } from '../src/memory/event-store.js';
import { KnowledgeAdapter } from '../src/memory/knowledge.js';
import { Outbox } from '../src/runtime/outbox.js';
import { RetainTaskQueue } from '../src/runtime/tasks.js';
import { memoryVersionKey } from '../src/storage/model.js';
import type { StoredEvent } from '../src/storage/model.js';
import { InMemoryKnowledge } from './helpers/knowledge.js';
import { runtimeFixture } from './helpers/runtime.js';

const event = (description = 'synthetic event', attribution: StoredEvent['attribution'] = 'user-report'): StoredEvent =>
  ({ topic: 'meeting', description, status: 'planned', attribution, people: [], confidence: 'reported', inferred: false, timeliness: 'short-lived' });
interface Decision { target: number | null; relation: 'new' | 'equivalent' | 'update'; event: StoredEvent }
interface ModelInput { incoming: { number: number; event: StoredEvent }; candidates: { number: number; event: StoredEvent }[] }
async function fixture() {
  const f = await runtimeFixture({ allow: { groupIds: ['300', '301'] } });
  const knowledge = new InMemoryKnowledge();
  const banks = new BankCoordinator(f.repository, new KnowledgeAdapter(knowledge), { now: () => f.now });
  const queue = new RetainTaskQueue(f.repository, { now: () => f.now });
  let counter = 0;
  const outbox = new Outbox(f.repository, { identity: { selfId: '100', connectionEpoch: 'event-tests' }, prepareTextSend: () => {
    const echo = `event-tests:${++counter}`;
    return { echo, connectionEpoch: 'event-tests', submit: async () => ({ state: 'succeeded', messageId: echo }) };
  } }, { readConfiguration: () => f.current, now: () => f.now, authorizeReply: async reply => {
    const bank = f.repository.read().banks[reply.bankKey]!;
    return { kind: 'content', fence: f.repository.fence, botId: bank.botId, personalityId: bank.personalityId, provenance: reply.provenance };
  } });
  const open = async (events: StoredEvent[], group = '300') => {
    const admission = await f.admit({ message_id: String(++counter), group_id: group });
    assert.equal(admission.status, 'accepted');
    await outbox.prepare(admission.replyId, 'synthetic reply', f.repository.read().replies[admission.replyId]!.provenance);
    assert.equal((await outbox.send(admission.replyId)).retainSeal?.state, 'sealed');
    const lease = await queue.claimNext();
    assert.ok(lease);
    await queue.checkpoint(lease, 'extracted_validated', { round: { at: f.now, inputIdentity: fingerprint([admission.replyId]),
      events: events.map(item => ({ event: item, input: 1 })) } });
    const calls: ModelInput[] = [];
    let model = (input: ModelInput): unknown => ({ target: null, relation: 'new', event: input.incoming.event } satisfies Decision);
    const store = new EventStore(f.repository, banks, { guard: () => queue.guard(lease),
      async call<T>(_system: string, payload: unknown, parse: (value: unknown) => T): Promise<T> {
        const input = payload as ModelInput; calls.push(input); return parse(model(input));
      } });
    return { lease, admission, calls, store, setModel(next: typeof model) { model = next; },
      publish: () => store.publish(lease, `group:${group}`), task: () => f.repository.read().tasks[lease.taskId]!,
      map: () => f.repository.read().tasks[lease.taskId]!.checkpoint.round!.eventMap!,
      async finish() {
        await f.repository.transact(queue.guard(lease), draft => { draft.tasks[lease.taskId]!.stage = 'derived_jobs_enqueued'; });
        await queue.finish(lease);
      } };
  };
  return { f, banks, queue, knowledge, open, memory: (ref: { memoryId: string; version: number }) => f.repository.read().memories[memoryVersionKey(ref.memoryId, ref.version)]! };
}

test('one new event publishes without selector; its original round and mapping numbers persist', async () => {
  const f = await fixture(); const round = await f.open([event()]);
  await round.publish(); await round.publish();
  const ref = round.map()['1']!;
  assert.equal(round.calls.length, 0);
  assert.equal(f.knowledge.calls.filter(call => call === 'add').length, 1);
  assert.equal(f.memory(ref).originReplyId, round.admission.replyId);
  assert.equal(f.memory(ref).text, JSON.stringify(event()));
});

test('each event publishes independently and an equivalent version retains both source closures', async () => {
  const f = await fixture(); const prior = await f.open([event()]);
  await prior.publish(); await prior.finish();
  const old = prior.map()['1']!;
  const next = await f.open([event(), event('second extraction'), event('unrelated host speech', 'host-expression')]);
  next.setModel(input => {
    assert.deepEqual(input.incoming, { number: 1, event: event() });
    assert.deepEqual(input.candidates, [{ number: 1, event: event() }]);
    return { target: 1, relation: 'equivalent', event: event() };
  });
  await next.publish();
  assert.equal(next.calls.length, 1, 'same-round publications cannot act as independent candidates');
  assert.equal(new Set(Object.values(next.map()).map(ref => ref?.memoryId)).size, 3);
  assert.equal(f.knowledge.calls.filter(call => call === 'add').length, 4);
  assert.equal(f.memory(old).referenceOnly, true);
  assert.equal(f.memory(old).active, true);
  const latest = f.memory(next.map()['1']!);
  assert.deepEqual(latest.event, event());
  assert.deepEqual(latest.replaces, old);
  assert.equal(latest.templateIds, undefined);
  assert.ok(latest.provenance.messageKeys.includes(prior.admission.messageKey));
  assert.ok(latest.provenance.messageKeys.includes(next.admission.messageKey));
  assert.ok(latest.provenance.dependencyVersions.some(ref => ref.memoryId === old.memoryId && ref.version === old.version));
});

test('candidate roster stays in the exact conversation and attribution; model cannot claim a foreign candidate', async () => {
  const f = await fixture(); const host = await f.open([event('bot statement', 'host-expression')]);
  await host.publish(); await host.finish();
  const other = await f.open([event('outside chat')], '301'); await other.publish(); await other.finish();
  const local = await f.open([event('legal local report')]); await local.publish(); await local.finish();
  const incoming = await f.open([event()]);
  incoming.setModel(input => {
    assert.deepEqual(input.candidates, [{ number: 1, event: event('legal local report') }]);
    return { target: 2, relation: 'update', event: event() };
  });
  await assert.rejects(incoming.publish(), /event-merge-target-invalid/);
  assert.equal(incoming.map(), undefined);
  assert.equal(f.knowledge.calls.filter(call => call === 'add').length, 3);
});

test('stale planned bank revision recomputes with current candidates before appending', async () => {
  const f = await fixture(); const prior = await f.open([event()]);
  await prior.publish(); await prior.finish();
  const next = await f.open([event()]);
  let revised = false;
  // Simulate a concurrent authorized metadata commit after the selector was dispatched.
  const original = f.f.repository.transact.bind(f.f.repository);
  next.setModel(() => ({ target: 1, relation: 'equivalent', event: event() }));
  const ensure = f.banks.ensureBank.bind(f.banks);
  f.banks.ensureBank = async (bankKey, guard) => {
    if (!revised) {
      revised = true;
      await original({ kind: 'metadata', fence: f.f.repository.fence }, draft => { draft.banks[bankKey]!.revision++; });
    }
    return ensure(bankKey, guard);
  };
  await next.publish();
  assert.ok(revised);
  assert.equal(next.calls.length, 2);
  assert.ok(next.map()['1']);
});

test('late acknowledgement resumes only the interrupted event without another selector call or append', async () => {
  const f = await fixture(); const prior = await f.open([event('previous unrelated report')]);
  await prior.publish(); await prior.finish();
  const round = await f.open([event(), event('second')]);
  const activate = f.banks.activate.bind(f.banks);
  let active = 0;
  f.banks.activate = async (plan, guard) => {
    await activate(plan, guard);
    if (++active === 2) throw new Error('synthetic acknowledgement loss');
  };
  await assert.rejects(round.publish(), /synthetic acknowledgement loss/);
  const first = round.map()['1'];
  assert.ok(first);
  assert.equal(round.map()['2'], undefined);
  assert.equal(round.task().checkpoint.round?.eventPlan?.number, 2);
  assert.deepEqual(round.calls.map(call => call.incoming.number), [1, 2]);
  await round.publish(); await round.publish();
  assert.equal(round.calls.length, 2);
  assert.equal(f.knowledge.calls.filter(call => call === 'add').length, 3);
  assert.deepEqual(round.map()['1'], first);
  assert.deepEqual(Object.keys(round.map()), ['1', '2']);
  assert.equal(round.task().checkpoint.round?.eventPlan, undefined);
});

test('an invalidated pinned candidate cannot become a new unrelated event on retry', async () => {
  const f = await fixture(); const prior = await f.open([event()]);
  await prior.publish(); await prior.finish();
  const next = await f.open([event()]);
  next.setModel(() => ({ target: 1, relation: 'equivalent', event: event() }));
  const write = f.banks.writeVersion.bind(f.banks);
  let interrupted = false;
  f.banks.writeVersion = async (plan, guard) => {
    if (!interrupted) { interrupted = true; throw new Error('synthetic interrupted append'); }
    return write(plan, guard);
  };
  await assert.rejects(next.publish(), /synthetic interrupted append/);
  assert.deepEqual(next.task().checkpoint.round?.eventPlan?.target, prior.map()['1']);
  const old = prior.map()['1']!;
  await f.f.repository.transact({ kind: 'metadata', fence: f.f.repository.fence }, draft => {
    draft.memories[memoryVersionKey(old.memoryId, old.version)]!.stale = true;
  });
  await assert.rejects(next.publish(), /dependency-version-invalid/);
  assert.equal(next.calls.length, 1, 'the saved target cannot be replaced by a fresh decision');
  assert.equal(next.map(), undefined);
  assert.equal(f.knowledge.calls.filter(call => call === 'add').length, 1);
});
