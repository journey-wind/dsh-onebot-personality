import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { STAGES } from '../src/config.js';
import { fingerprint, inheritRoute } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { ConfigurationCoordinator } from '../src/runtime/configuration.js';
import { Ingress } from '../src/runtime/ingress.js';
import { OwnerLock } from '../src/storage/owner.js';
import { OwnedSqliteBackend } from '../src/storage/sqlite.js';
import type { FirstIdentityResult, ReadyIdentity, SendOutcome, TransportStatus } from '../src/onebot/client.js';
import { RuntimeSession } from '../src/runtime/session.js';
import { InMemoryKnowledge } from './helpers/knowledge.js';
import { LivePolicy } from '../src/policy/live.js';
import { Outbox } from '../src/runtime/outbox.js';
import { pendingQueueOccupancy, ROUND_LATE_RECEIPT_MS, roundSegments, roundTaskId } from '../src/runtime/round-seal.js';
import { ControlRepository } from '../src/storage/repository.js';
import type { ContentGuard } from '../src/storage/repository.js';
import type { ReplyRecord } from '../src/storage/model.js';
import { runtimeFixture } from './helpers/runtime.js';

async function fixture(maxPendingTasks = 10, vision = false) {
  const f = await runtimeFixture({ budgets: { sendCodePoints: 4, maxPendingTasks }, ...(vision ? { vision: { enabled: true, confirmImageDisclosure: true, allowedHosts: ['example.invalid'] } } : {}) });
  const admitted = await f.admit(vision ? { message: [{ type: 'text', data: { text: 'synthetic' } },
    { type: 'image', data: { url: 'https://example.invalid/synthetic.png' } }] } : {});
  assert.equal(admitted.status, 'accepted');
  function outbox(repository = f.repository, epoch = 'epoch-1') {
    const sent: string[] = [];
    const outcomes: SendOutcome[] = [];
    let echoes = 0;
    let authorizeRound = async (reply: ReplyRecord): Promise<ContentGuard> => guard(reply);
    function guard(reply: ReplyRecord): ContentGuard {
      const bank = repository.read().banks[reply.bankKey]!;
      return { kind: 'content', fence: repository.fence, botId: bank.botId, personalityId: bank.personalityId,
        provenance: reply.provenance, validateLive: () => true };
    }
    const transport = {
      identity: { selfId: '100', connectionEpoch: epoch } as ReadyIdentity | undefined,
      prepareTextSend(_type: 'group' | 'private', _target: string, text: string) {
        const echo = `${epoch}:${++echoes}`;
        return { echo, connectionEpoch: epoch, async submit(): Promise<SendOutcome> {
          const durable = Object.values(f.control.get().segments).find(segment => segment.echo === echo)!;
          assert.equal(durable.state, 'sending');
          if (durable.awaitingConfirmationUntil !== undefined) {
            assert.equal(durable.awaitingConfirmationUntil, f.now + f.current.config.onebot.actionTimeoutMs + ROUND_LATE_RECEIPT_MS);
          }
          sent.push(text);
          return outcomes.shift() ?? { state: 'succeeded', messageId: `receipt-${sent.length}` };
        } };
      },
    };
    return { transport, sent, outcomes, guard, setRoundAuthorization(fn: typeof authorizeRound) { authorizeRound = fn; },
      box: new Outbox(repository, transport, { readConfiguration: () => f.current, now: () => f.now,
        authorizeReply: async reply => guard(reply), authorizeRoundRetain: reply => authorizeRound(reply) }) };
  }
  return { f, id: admitted.replyId, messageKey: admitted.messageKey, outbox, ...outbox(),
    segments: () => roundSegments(f.repository.read(), admitted.replyId),
    reply: () => f.repository.read().replies[admitted.replyId]!,
    tasks: () => Object.values(f.repository.read().tasks) };
}

test('only confirmed round creates one task and atomically converts its queue slot', async () => {
  const s = await fixture(1);
  assert.equal(s.reply().retainMode, 'round');
  assert.deepEqual(s.tasks(), []);
  assert.equal(pendingQueueOccupancy(s.f.repository.read()), 1);
  await assert.rejects(s.f.admit({ message_id: '2' }), /retain-queue-full/);
  await s.box.prepare(s.id, 'AAAABBBB', s.reply().provenance);
  const result = await s.box.send(s.id);
  assert.equal(result.retainSeal?.state, 'sealed');
  assert.deepEqual(result.retainSeal?.segmentIds, s.segments().map(segment => segment.segmentId));
  assert.deepEqual(s.sent, ['AAAA', 'BBBB']);
  assert.equal(pendingQueueOccupancy(s.f.repository.read()), 1);
  assert.equal(s.tasks().length, 1);
  assert.equal(s.tasks()[0]?.kind, 'round-retain');
  assert.equal(s.tasks()[0]?.replyId, s.id);
  assert.equal(s.tasks()[0]?.snapshotId, result.snapshotId);
  assert.deepEqual(s.tasks()[0]?.provenance, result.provenance);
  await s.box.sealDue(10);
  await s.box.send(s.id);
  assert.equal(s.tasks().length, 1);
  assert.equal(s.sent.length, 2);
});

test('an in-window late success freezes only attempted segments without resuming send', async () => {
  const s = await fixture();
  s.outcomes.push({ state: 'succeeded', messageId: 'first' }, { state: 'unknown' });
  await s.box.prepare(s.id, 'AAAABBBBCCCC', s.reply().provenance);
  assert.equal((await s.box.send(s.id)).retainSeal, undefined);
  const [first, second, third] = s.segments();
  assert.equal(second?.state, 'unknown'); assert.equal(third?.state, 'cancelled');
  assert.deepEqual(s.tasks(), []);
  await s.box.handleLateOutcome({ echo: second!.echo!, connectionEpoch: second!.connectionEpoch!,
    outcome: { state: 'succeeded', messageId: 'second' } });
  assert.deepEqual(s.reply().retainSeal?.segmentIds, [first!.segmentId, second!.segmentId]);
  assert.equal(s.tasks().length, 1);
  assert.deepEqual(s.sent, ['AAAA', 'BBBB']);
});

test('first unknown may shorten, but no callback extends the original receipt window', async () => {
  const s = await fixture();
  s.outcomes.push({ state: 'succeeded', messageId: 'first' }, { state: 'unknown' });
  await s.box.prepare(s.id, 'AAAABBBB', s.reply().provenance);
  await s.box.send(s.id);
  const [first, uncertain] = s.segments();
  const deadline = uncertain!.awaitingConfirmationUntil!;
  assert.equal(deadline, s.f.now + ROUND_LATE_RECEIPT_MS);
  s.f.advance(ROUND_LATE_RECEIPT_MS - 1);
  const receipt = { echo: uncertain!.echo!, connectionEpoch: uncertain!.connectionEpoch! };
  await s.box.handleLateOutcome({ ...receipt, outcome: { state: 'unknown' } });
  assert.equal(s.segments()[1]?.awaitingConfirmationUntil, deadline);
  s.f.advance(1);
  await s.box.handleLateOutcome({ ...receipt, outcome: { state: 'succeeded', messageId: 'past-window' } });
  assert.equal(s.segments()[1]?.roundConfirmed, undefined);
  assert.deepEqual(s.reply().retainSeal?.segmentIds, [first!.segmentId]);
  assert.equal(s.tasks().length, 1);
});

test('cold owner preserves confirmed prefix and queue slot, but never replays the uncertain segment', async () => {
  const s = await fixture();
  s.outcomes.push({ state: 'succeeded', messageId: 'first' }, { state: 'unknown' });
  await s.box.prepare(s.id, 'AAAABBBBCCCC', s.reply().provenance);
  await s.box.send(s.id);
  const [first, uncertain] = s.segments();
  const deadline = uncertain!.awaitingConfirmationUntil!;
  const reopened = await ControlRepository.open(s.f.control, s.f.ledger, { ownerId: 'new-owner', isHeld: () => true }, { now: s.f.now });
  assert.equal(reopened.read().messages[s.messageKey]?.text, 'ordinary message');
  assert.equal(reopened.read().segments[first!.segmentId]?.text, 'AAAA');
  assert.equal(reopened.read().segments[uncertain!.segmentId]?.text, undefined);
  assert.equal(reopened.read().segments[uncertain!.segmentId]?.awaitingConfirmationUntil, deadline);
  const next = s.outbox(reopened, 'epoch-2');
  const current = { config: s.f.current.config, revision: 'reopened-config' };
  await new ConfigurationCoordinator(reopened, () => current).apply(current, true);
  const policy = new LivePolicy(reopened, { readConfiguration: () => current, now: () => s.f.now,
    onebot: { identity: next.transport.identity!, getGroupMemberInfo: async () => { throw new Error('same-group proof needs no query'); } } });
  next.setRoundAuthorization(reply => policy.authorizeRoundRetain(reply));
  assert.notEqual(reopened.read().replies[s.id]?.configRevision, reopened.read().configRevision);
  await next.box.sealDue(10);
  assert.equal(reopened.read().tasks[roundTaskId(s.id)], undefined);
  s.f.advance(deadline - s.f.now);
  await next.box.sealDue(10);
  assert.equal(reopened.read().tasks[roundTaskId(s.id)]?.state, 'pending');
  assert.deepEqual(reopened.read().replies[s.id]?.retainSeal?.segmentIds, [first!.segmentId]);
  assert.deepEqual(next.sent, []);
});

for (const firstAttempt of ['verified', 'failed'] as const) {
  test(`runtime learns the first ${firstAttempt} identity result before sealing a cold round`, async () => {
    const s = await fixture();
    s.outcomes.push({ state: 'succeeded', messageId: 'first' }, { state: 'unknown' });
    await s.box.prepare(s.id, 'AAAABBBB', s.reply().provenance);
    await s.box.send(s.id);
    const [first, uncertain] = s.segments();
    const originalDeadline = uncertain!.awaitingConfirmationUntil!;
    const repository = await ControlRepository.open(s.f.control, s.f.ledger, { ownerId: 'cold-session', isHeld: () => true }, { now: s.f.now });
    const current = { config: s.f.current.config, revision: 'cold-session-config' };
    const timer = new Set<() => void>();
    let attempted: FirstIdentityResult = { state: 'pending' };
    let transportState: TransportStatus['state'] = 'disabled';
    let resumedSends = 0;
    const transport = {
      identity: undefined as ReadyIdentity | undefined,
      start() { transportState = 'connecting'; },
      dispose() { transportState = 'stopped'; this.identity = undefined; },
      getStatus: (): TransportStatus => ({ state: transportState, firstIdentity: attempted, reconnectAttempt: 0, pending: 0, lateOutcomes: 0, droppedFrames: 0 }),
      async getGroupMemberInfo() { throw new Error('unexpected group member query'); },
      prepareTextSend() { resumedSends++; throw new Error('cold reply must never be replayed'); },
    };
    const session = new RuntimeSession(repository, { async prepareCall() { throw new Error('not testing model calls'); } }, new InMemoryKnowledge(), {
      readConfiguration: () => current, availableDiskBytes: async () => 1_000_000_000_000, now: () => s.f.now,
      async resolveRoutes() { throw new Error('not testing new admission'); }, createTransport: () => transport,
      schedule(callback) { timer.add(callback); return () => { timer.delete(callback); }; },
    });
    async function tick() {
      const callback = timer.values().next().value!;
      assert.ok(callback); timer.delete(callback); callback();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    try {
      await session.start();
      await tick();
      transportState = 'authenticating';
      s.f.advance(firstAttempt === 'verified' ? originalDeadline - s.f.now : 250);
      await tick();
      assert.equal(repository.read().replies[s.id]?.retainSeal, undefined, 'a pending first identity attempt cannot seal');
      // Simulate a later ready connection before a tick can observe the first failure.
      transport.identity = { selfId: '100', connectionEpoch: 'new-epoch' };
      transportState = 'ready';
      attempted = firstAttempt === 'verified' ? { state: 'verified', connectionEpoch: 'new-epoch' } : { state: 'failed' };
      s.f.advance(250);
      await tick();
      const seal = repository.read().replies[s.id]?.retainSeal;
      assert.equal(seal?.state, firstAttempt === 'verified' ? 'sealed' : 'skipped');
      assert.deepEqual(seal?.segmentIds, firstAttempt === 'verified' ? [first!.segmentId] : []);
      assert.equal(repository.read().segments[uncertain!.segmentId]?.awaitingConfirmationUntil, originalDeadline);
      assert.equal(resumedSends, 0);
    } finally { await session.stop(); await repository.close(); }
  });
}

test('owned chat staging survives history trimming and restarts only confirmed round input', async t => {
  const path = realpathSync.native(tmpdir());
  const root = realpathSync.native(mkdtempSync(join(path, 'onebot-round-')));
  const stat = lstatSync(root, { bigint: true });
  const owner = await OwnerLock.acquire(join(root, 'owner.sqlite'));
  const backend = new OwnedSqliteBackend(root, owner);
  t.after(async () => {
    await backend.close(); await owner.close();
    assert.equal(resolve(root), root); assert.equal(dirname(root), path); assert.match(basename(root), /^onebot-round-/);
    const check = lstatSync(root, { bigint: true });
    assert.equal(realpathSync.native(root), root); assert.equal(check.ino, stat.ino); assert.equal(check.dev, stat.dev);
    rmSync(root, { recursive: true });
  });
  const f = await runtimeFixture({ budgets: { sendCodePoints: 4 } });
  let chat = backend.openChatControl(1);
  let repository = await ControlRepository.open(undefined, f.ledger, owner, { chat, now: f.now });
  await new ConfigurationCoordinator(repository, () => f.current).apply(f.current);
  const transport = {
    identity: { selfId: '100', connectionEpoch: 'sqlite-epoch' },
    prepareTextSend() {
      const echo = `sqlite-echo-${++echoes}`;
      return { echo, connectionEpoch: 'sqlite-epoch', async submit(): Promise<SendOutcome> {
        return ++sent === 1 ? { state: 'succeeded', messageId: 'sqlite-receipt' } : { state: 'unknown' };
      } };
    },
  };
  let echoes = 0; let sent = 0;
  const ingress = new Ingress(repository, { readConfiguration: () => f.current, readIdentity: () => transport.identity,
    availableDiskBytes: async () => 1_000_000_000_000, signal: f.abort.signal,
    resolveRoutes: async (config, persona) => Object.fromEntries(STAGES.map(stage => [stage,
      inheritRoute(persona.models[stage], config.models[stage], { provider: 'test', model: stage }, stage)])) as FiveRoutes });
  const accept = (id: string) => {
    const message = f.message({ message_id: id });
    return ingress.accept(message.normalized, message.hash, f.now);
  };
  const authorize = async (reply: ReplyRecord): Promise<ContentGuard> => {
    const bank = repository.read().banks[reply.bankKey]!;
    return { kind: 'content', fence: repository.fence, botId: bank.botId, personalityId: bank.personalityId,
      provenance: reply.provenance, validateLive: () => true };
  };
  const create = () => new Outbox(repository, transport, { readConfiguration: () => f.current, now: () => f.now,
    authorizeReply: authorize, authorizeRoundRetain: authorize });
  const first = await accept('1'); assert.equal(first.status, 'accepted');
  const box = create();
  await box.prepare(first.replyId, 'AAAABBBB', repository.read().replies[first.replyId]!.provenance);
  await box.send(first.replyId);
  const [good, uncertain] = roundSegments(repository.read(), first.replyId);
  assert.equal((await accept('2')).status, 'accepted');
  assert.equal(chat.body(`inbound:${first.messageKey}`), undefined, 'ordinary history already trimmed that body');
  assert.equal(chat.body(`outbound:${good!.segmentId}`), undefined, 'ordinary history already trimmed the confirmed body');
  await repository.close(); await chat.close();
  chat = backend.openChatControl(1);
  repository = await ControlRepository.open(undefined, f.ledger, owner, { chat, now: f.now });
  assert.equal(repository.read().messages[first.messageKey]?.text, 'ordinary message');
  assert.equal(repository.read().segments[good!.segmentId]?.text, 'AAAA');
  assert.equal(repository.read().segments[uncertain!.segmentId]?.text, undefined);
  f.advance(uncertain!.awaitingConfirmationUntil! - f.now);
  await create().sealDue(10);
  assert.equal(repository.read().tasks[roundTaskId(first.replyId)]?.state, 'pending');
  assert.deepEqual(repository.read().replies[first.replyId]?.retainSeal?.segmentIds, [good!.segmentId]);
  assert.equal(sent, 2);
  await repository.close(); await chat.close();
});

test('current configuration withdrawal rejects an unsealed confirmed round', async () => {
  const s = await fixture();
  s.outcomes.push({ state: 'succeeded', messageId: 'first' }, { state: 'unknown' });
  await s.box.prepare(s.id, 'AAAABBBB', s.reply().provenance);
  await s.box.send(s.id);
  const deadline = s.segments()[1]!.awaitingConfirmationUntil!;
  await s.f.changeConfiguration({ onebot: { enabled: true, expectedSelfId: '100' }, allow: { groupIds: [] } });
  const policy = new LivePolicy(s.f.repository, { readConfiguration: () => s.f.current, now: () => s.f.now,
    onebot: { identity: s.transport.identity!, getGroupMemberInfo: async () => { throw new Error('must not query revoked group'); } } });
  await assert.rejects(policy.authorizeRoundRetain(s.reply()));
  s.setRoundAuthorization(reply => policy.authorizeRoundRetain(reply));
  s.f.advance(deadline - s.f.now);
  await s.box.sealDue(10);
  assert.equal(s.reply().retainSeal?.state, 'skipped');
  assert.deepEqual(s.tasks(), []);
});

test('failed confirmation and forgotten authority produce no task', async () => {
  const failed = await fixture();
  failed.outcomes.push({ state: 'failed' });
  await failed.box.prepare(failed.id, 'AAAA', failed.reply().provenance);
  assert.equal((await failed.box.send(failed.id)).retainSeal?.state, 'skipped');
  assert.deepEqual(failed.tasks(), []);
  const forgotten = await fixture();
  forgotten.setRoundAuthorization(async reply => {
    await forgotten.f.repository.recordDeletion('forget-at-seal', { kind: 'messages', messageKeys: [forgotten.messageKey] });
    return forgotten.guard(reply);
  });
  await forgotten.box.prepare(forgotten.id, 'AAAA', forgotten.reply().provenance);
  assert.equal((await forgotten.box.send(forgotten.id)).retainSeal?.state, 'skipped');
  assert.deepEqual(forgotten.tasks(), []);
});

test('legacy in-flight replies still enqueue individual experience tasks', async () => {
  const s = await fixture();
  // Reconstruct old owner state rather than mutating the new admission marker in a transaction.
  const old = s.f.control.value.replies[s.id]!;
  delete old.retainMode;
  const repository = await ControlRepository.open(s.f.control, s.f.ledger, { ownerId: 'legacy-owner', isHeld: () => true }, { now: s.f.now });
  const legacyId = 'legacy-reply';
  await repository.transact({ ...s.outbox(repository).guard(old) }, draft => {
    draft.replies[legacyId] = { ...old, replyId: legacyId, state: 'pending' };
  });
  const { box } = s.outbox(repository);
  await box.prepare(legacyId, 'AAAABBBB', old.provenance);
  const delivered = await box.send(legacyId);
  assert.equal(delivered.retainSeal, undefined);
  assert.deepEqual(Object.values(repository.read().tasks).map(task => task.kind), ['experience', 'experience']);
  assert.equal(Object.values(repository.read().tasks).every(task => task.routeFingerprint === fingerprint(repository.read().snapshots[old.snapshotId]!.routes.retain)), true);
});

test('a successful image-derived reply seals by receipt identity only, excluding its output from history', async () => {
  const image = await fixture(10, true);
  assert.equal(image.reply().imageInput, true);
  await image.box.prepare(image.id, 'AAAA', image.reply().provenance);
  const seal = (await image.box.send(image.id)).retainSeal;
  assert.equal(seal?.state, 'sealed');
  const segment = image.segments()[0]!;
  assert.deepEqual(seal?.segmentIds, [segment.segmentId]);
  assert.equal(segment.roundConfirmed, true);
  assert.equal(segment.text, undefined);
  assert.equal(image.f.repository.read().chatTimeline?.segments[segment.segmentId], undefined);
  assert.equal(image.tasks()[0]?.kind, 'round-retain');
});
