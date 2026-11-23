import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeFixture } from './helpers/runtime.js';
import { fingerprint } from '../src/llm/routes.js';
import { Outbox } from '../src/runtime/outbox.js';
import { pendingQueueOccupancy } from '../src/runtime/round-seal.js';
import { RetainTaskQueue } from '../src/runtime/tasks.js';
import { memoryVersionKey } from '../src/storage/model.js';
import type { DependencyVersion, MemoryVersion, StoredEvent } from '../src/storage/model.js';
import { ControlRepository } from '../src/storage/repository.js';
import type { ContentGuard } from '../src/storage/repository.js';

async function fixture(input: Record<string, unknown> = {}) {
  const f = await runtimeFixture(input);
  await f.admitLegacy();
  const queue = new RetainTaskQueue(f.repository, { now: () => f.now, random: () => 0.5 });
  return { ...f, queue, clock: f };
}

test('claiming is durable, bounded and does not duplicate an active task', async () => {
  const f = await fixture();
  const lease = await f.queue.claimNext();
  assert.ok(lease);
  assert.equal(f.queue.isLive(lease), true);
  assert.equal(await f.queue.claimNext(), undefined);
  const task = f.repository.read().tasks[lease.taskId]!;
  assert.equal(task.state, 'running');
  assert.equal(task.attemptCount, 1);
  assert.equal(task.leaseToken, 1);
  assert.equal(task.fence, f.repository.fence);
});

test('expired same-owner lease gets a new token and rejects old body checkpoints', async () => {
  const f = await fixture();
  const old = await f.queue.claimNext(1000);
  assert.ok(old);
  await f.queue.checkpoint(old, 'raw_active', { memoryIds: ['raw-checkpoint'] });
  f.clock.advance(1001);
  assert.equal(f.queue.isLive(old), false);
  await assert.rejects(f.queue.renew(old), /task-lease-invalid/);
  const fresh = await f.queue.claimNext(1000);
  assert.ok(fresh);
  assert.ok(fresh.leaseToken > old.leaseToken);
  assert.deepEqual(f.repository.read().tasks[fresh.taskId]!.checkpoint, { memoryIds: ['raw-checkpoint'] });
  await assert.rejects(f.queue.checkpoint(old, 'extracted_validated', {}), /task-lease-invalid/);
  await f.queue.fail(old, 'late-failure');
  assert.equal(f.repository.read().tasks[fresh.taskId]!.state, 'running');
});

test('automatic retry count means initial plus configured retries, keeps route/checkpoint/cost history', async () => {
  const f = await fixture({ budgets: { retainMaxRetries: 1 } });
  const first = await f.queue.claimNext();
  assert.ok(first);
  const route = f.repository.read().tasks[first.taskId]!.routeFingerprint;
  await f.queue.reserveCall(first);
  await f.queue.checkpoint(first, 'raw_active', { memoryIds: ['raw-checkpoint'] });
  await f.queue.fail(first, 'provider-error');
  assert.equal(f.repository.read().tasks[first.taskId]!.state, 'retry');
  assert.equal(await f.queue.claimNext(), undefined);
  f.clock.advance(1000);
  const second = await f.queue.claimNext();
  assert.ok(second);
  assert.equal(f.repository.read().tasks[second.taskId]!.attemptCalls, 0);
  await f.queue.reserveCall(second);
  await f.queue.fail(second, 'provider-error');
  const task = f.repository.read().tasks[second.taskId]!;
  assert.equal(task.state, 'dead-letter');
  assert.equal(task.retryCount, 1);
  assert.equal(task.attemptCount, 2);
  assert.equal(task.calls, 2);
  assert.equal(task.reservedTokens, 0);
  assert.equal(task.routeFingerprint, route);
  assert.deepEqual(task.checkpoint, { memoryIds: ['raw-checkpoint'] });
});

test('format repair reservations obey the lifetime call cap after retries and deferrals', async () => {
  const f = await fixture({ budgets: { retainMaxLlmCalls: 1, maxRetainTaskTokens: 2048 } });
  const first = await f.queue.claimNext();
  assert.ok(first);
  await f.repository.transact(f.queue.guard(first), draft => { draft.tasks[first.taskId]!.reservedTokens = 1_000_000; });
  await f.queue.reserveCall(first);
  await assert.rejects(f.queue.reserveCall(first), /retain-task-call-budget/);
  await f.queue.fail(first, 'invalid-json');
  f.clock.advance(1000);
  const second = await f.queue.claimNext();
  assert.ok(second);
  await assert.rejects(f.queue.reserveCall(second), /retain-task-call-budget/);
  await f.queue.defer(second, f.clock.now + 1000);
  f.clock.advance(1000);
  const third = await f.queue.claimNext();
  assert.ok(third);
  await assert.rejects(f.queue.reserveCall(third), /retain-task-call-budget/);
  const task = f.repository.read().tasks[third.taskId]!;
  assert.equal(task.calls, 1);
  assert.equal(task.retryCount, 1);
  assert.equal(task.reservedTokens, 1_000_000);
});

test('explicit dead-letter retry keeps historical counters; cancelled forgotten work cannot revive', async () => {
  const f = await fixture({ budgets: { retainMaxRetries: 0 } });
  const first = await f.queue.claimNext();
  assert.ok(first);
  await f.queue.fail(first, 'Bearer SECRET_MUST_NOT_PERSIST');
  assert.deepEqual(f.repository.read().tasks[first.taskId]!.failureCodes, ['worker-failed']);
  await f.queue.retryDeadLetter(first.taskId);
  const second = await f.queue.claimNext();
  assert.ok(second);
  assert.equal(f.repository.read().tasks[second.taskId]!.attemptCount, 2);
  const key = f.repository.read().tasks[second.taskId]!.messageKey!;
  await f.repository.recordDeletion('forget-1', { kind: 'messages', messageKeys: [key] });
  await assert.rejects(f.queue.checkpoint(second, 'raw_active', {}), /task-lease-invalid/);
  await assert.rejects(f.queue.retryDeadLetter(second.taskId), /task-not-retryable/);
  assert.equal(f.repository.read().tasks[second.taskId]!.state, 'cancelled');
});

test('derived activation work serializes per bank while raw work can run beside it', async () => {
  const f = await fixture();
  const raw = Object.values(f.repository.read().tasks)[0]!;
  const bank = f.repository.read().banks[raw.bankKey]!;
  await f.repository.transact({ kind: 'content', fence: f.repository.fence, botId: bank.botId, personalityId: bank.personalityId,
    provenance: structuredClone(raw.provenance) }, draft => {
    draft.tasks['derived-a'] = { ...structuredClone(raw), taskId: 'derived-a', kind: 'mental-model', templateId: 'preferences' };
    draft.tasks['derived-b'] = { ...structuredClone(raw), taskId: 'derived-b', kind: 'observation' };
  });
  const one = await f.queue.claimNext();
  const two = await f.queue.claimNext();
  assert.ok(one && two);
  assert.equal(await f.queue.claimNext(), undefined);
  const running = Object.values(f.repository.read().tasks).filter(task => task.state === 'running');
  assert.equal(running.length, 2);
  assert.equal(running.filter(task => task.kind === 'mental-model' || task.kind === 'observation').length, 1);
});

test('online congestion pauses new retain claims without erasing pending work', async () => {
  const f = await runtimeFixture();
  await f.admitLegacy();
  let congested = true;
  const queue = new RetainTaskQueue(f.repository, { now: () => f.now, onlineCongested: () => congested });
  assert.equal(await queue.claimNext(), undefined);
  assert.equal(Object.values(f.repository.read().tasks)[0]!.state, 'pending');
  congested = false;
  assert.ok(await queue.claimNext());
});

test('task route/snapshot and accumulated costs cannot be silently reset by metadata updates', async () => {
  const f = await fixture();
  const lease = await f.queue.claimNext();
  assert.ok(lease);
  await f.queue.reserveCall(lease);
  await assert.rejects(f.repository.transact({ kind: 'metadata', fence: f.repository.fence }, draft => {
    draft.tasks[lease.taskId]!.routeFingerprint = '0'.repeat(64);
  }), /task-identity-and-route-are-immutable/);
  await assert.rejects(f.repository.transact({ kind: 'metadata', fence: f.repository.fence }, draft => {
    draft.tasks[lease.taskId]!.calls = 0;
  }), /task-counters-cannot-roll-back/);
  assert.equal(f.repository.read().tasks[lease.taskId]!.calls, 1);
});

async function refreshFixture() {
  const f = await runtimeFixture();
  const admission = await f.admit();
  assert.equal(admission.status, 'accepted');
  const reply = f.repository.read().replies[admission.replyId]!;
  const bank = f.repository.read().banks[reply.bankKey]!;
  const guard: ContentGuard = { kind: 'content', fence: f.repository.fence, botId: bank.botId, personalityId: bank.personalityId,
    provenance: reply.provenance };
  const outbox = new Outbox(f.repository, { identity: { selfId: '100', connectionEpoch: 'test' },
    prepareTextSend: () => ({ echo: 'test-echo', connectionEpoch: 'test', submit: async () => ({ state: 'succeeded', messageId: 'test-confirmed' }) }),
  }, { authorizeReply: async () => guard, now: () => f.now, readConfiguration: () => f.current });
  await outbox.prepare(reply.replyId, 'Synthetic fixture response.', reply.provenance);
  assert.equal((await outbox.send(reply.replyId)).retainSeal?.state, 'sealed');
  const queue = new RetainTaskQueue(f.repository, { now: () => f.now });
  const lease = await queue.claimNext();
  assert.ok(lease);
  await queue.checkpoint(lease, 'derived_jobs_enqueued', {});
  await queue.finish(lease);
  const target: DependencyVersion = { memoryId: 'refresh-event', version: 1 };
  const opinion: DependencyVersion = { memoryId: 'refresh-opinion', version: 1 };
  const second: DependencyVersion = { memoryId: 'refresh-opinion-second', version: 1 };
  const event: StoredEvent = { topic: 'fixture', description: 'synthetic event', status: 'planned', attribution: 'host-expression',
    people: [], confidence: 'reported', inferred: false, timeliness: 'short-lived' };
  await f.repository.transact(guard, draft => {
    const ready = draft.banks[bank.bankKey]!;
    ready.state = 'ready'; ready.baseId = 'synthetic-bank';
    const common = { bankKey: bank.bankKey, botId: bank.botId, personalityId: bank.personalityId, provenance: reply.provenance,
      contentHash: fingerprint('synthetic'), writeIntentId: 'fixture-only-intent', state: 'active', vectorState: 'ready',
      active: true, tombstoned: false, stale: false, createdAt: f.now, entities: [], scopeKey: 'group:300', originReplyId: reply.replyId } as const;
    const row: MemoryVersion = { ...common, entities: [], ...target, kind: 'event', event, freshness: 'fresh' };
    for (const entry of [row, ...[opinion, second].map((ref, i): MemoryVersion => ({ ...common, ...ref, entities: [], kind: 'opinion',
      opinion: { text: 'synthetic opinion', eventRefs: [target], opinionAt: f.now }, freshness: 'pending_refresh',
      refreshRequested: { target, at: f.now + i } }))]) {
      const key = memoryVersionKey(entry.memoryId, entry.version);
      draft.memories[key] = entry; draft.activeMemory[entry.memoryId] = key;
    }
  });
  const marker = (ref: DependencyVersion) => f.repository.read().memories[memoryVersionKey(ref.memoryId, ref.version)]?.refreshRequested;
  return { f, queue, admission, guard, reply, target, opinion, second, marker };
}

test('refresh fan-out resumes after cold open and uses only available shared capacity', async () => {
  const s = await refreshFixture();
  const admission = await s.f.admit({ message_id: '2' });
  assert.equal(admission.status, 'accepted');
  assert.equal(pendingQueueOccupancy(s.f.repository.read()), 1, 'open online round holds the only slot');
  assert.equal(await s.queue.enqueueOpinionRefresh(1, 2), 0);
  assert.ok(s.marker(s.opinion)); assert.ok(s.marker(s.second));
  await s.f.repository.close();
  const repository = await ControlRepository.open(s.f.control, s.f.ledger, { ownerId: 'refresh-cold', isHeld: () => true }, { now: s.f.now });
  const queue = new RetainTaskQueue(repository, { now: () => s.f.now });
  assert.deepEqual(await Promise.all([queue.enqueueOpinionRefresh(1, 2), queue.enqueueOpinionRefresh(1, 2)]), [1, 0]);
  assert.equal(pendingQueueOccupancy(repository.read()), 1);
  const tasks = () => Object.values(repository.read().tasks).filter(task => task.kind === 'opinion-refresh');
  const [first] = tasks();
  assert.ok(first);
  assert.deepEqual(first.refreshTarget, s.opinion);
  assert.equal(first.replyId, s.reply.replyId);
  assert.equal(first.snapshotId, s.reply.snapshotId);
  assert.equal(first.routeFingerprint, fingerprint(repository.read().snapshots[s.reply.snapshotId]!.routes.retain));
  assert.deepEqual(first.provenance.dependencyVersions.map(ref => ref.memoryId), [s.target.memoryId, s.opinion.memoryId]);
  assert.equal(repository.read().memories[memoryVersionKey(s.opinion.memoryId, s.opinion.version)]?.refreshRequested, undefined);
  assert.ok(repository.read().memories[memoryVersionKey(s.second.memoryId, s.second.version)]?.refreshRequested);
  const lease = await queue.claimNext();
  assert.ok(lease); assert.equal(lease.taskId, first.taskId);
  await queue.checkpoint(lease, 'derived_jobs_enqueued', {}); await queue.finish(lease);
  s.f.advance(1);
  assert.equal(await queue.enqueueOpinionRefresh(1, 2), 1);
  assert.equal(await queue.enqueueOpinionRefresh(1, 2), 0);
  assert.deepEqual(tasks().map(task => task.refreshTarget), [s.opinion, s.second]);
});

test('forget and shutdown do not turn durable refresh requests into new work', async () => {
  const s = await refreshFixture();
  s.queue.stop();
  assert.equal(await s.queue.enqueueOpinionRefresh(2, 2), 0);
  assert.ok(s.marker(s.opinion));
  await s.f.repository.recordDeletion('forget-refresh-origin', { kind: 'messages', messageKeys: [s.admission.messageKey] });
  const queue = new RetainTaskQueue(s.f.repository, { now: () => s.f.now });
  assert.equal(await queue.enqueueOpinionRefresh(2, 2), 0);
  assert.equal(Object.values(s.f.repository.read().tasks).some(task => task.kind === 'opinion-refresh'), false);
});

test('completion requires derived enqueue checkpoint, stages cannot regress and stop fences late work', async () => {
  const f = await fixture();
  const lease = await f.queue.claimNext();
  assert.ok(lease);
  await assert.rejects(f.queue.finish(lease), /derived-enqueue-not-confirmed/);
  await f.queue.checkpoint(lease, 'facts_active', {});
  await assert.rejects(f.queue.checkpoint(lease, 'raw_active', {}), /invalid-checkpoint-transition/);
  await f.queue.checkpoint(lease, 'derived_jobs_enqueued', {});
  await f.queue.finish(lease);
  assert.equal(f.repository.read().tasks[lease.taskId]!.state, 'done');
  assert.equal(f.queue.isLive(lease), false);
  f.queue.stop();
  assert.equal(await f.queue.claimNext(), undefined);
});
