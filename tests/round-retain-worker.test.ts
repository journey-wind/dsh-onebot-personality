import assert from 'node:assert/strict';
import test from 'node:test';
import type { Stage } from '../src/config.js';
import type { CallContext, StageCaller } from '../src/llm/calls.js';
import { BankCoordinator } from '../src/memory/banks.js';
import { KnowledgeAdapter } from '../src/memory/knowledge.js';
import { RecallEngine } from '../src/memory/recall.js';
import { LivePolicy } from '../src/policy/live.js';
import { RoundRetainWorker } from '../src/memory/round-retain.js';
import { Outbox } from '../src/runtime/outbox.js';
import { roundTaskId } from '../src/runtime/round-seal.js';
import { RetainTaskQueue } from '../src/runtime/tasks.js';
import { memoryVersionKey } from '../src/storage/model.js';
import type { ReplyRecord, StoredEvent } from '../src/storage/model.js';
import type { ContentGuard } from '../src/storage/repository.js';
import { InMemoryKnowledge } from './helpers/knowledge.js';
import { runtimeFixture } from './helpers/runtime.js';

const event = (attribution: StoredEvent['attribution'], description: string): StoredEvent => ({
  topic: 'synthetic workshop', description, status: 'unknown', attribution,
  people: [], confidence: 'reported', inferred: attribution === 'visual-description', timeliness: 'short-lived',
});
const userEvent = event('user-report', 'User reports a test fixture needs validation.');
const hostEvent = event('host-expression', 'Host expresses confidence in the first draft.');
const updatedUserEvent: StoredEvent = { ...userEvent, status: 'occurred', description: 'User reports the test fixture failed validation.' };
const messageText = 'Synthetic fixture needs validation.';
const replyText = 'I think the first draft is ready.';
const baseEvents = [{ input: 1, event: userEvent }, { input: 2, event: hostEvent }];
const opinionText = 'The first draft looks ready under the initial test conditions.';
interface ExtractionInput { inputs: { number: number; role: string; text: string; author: string; at: number }[] }
interface MergeInput { incoming: { number: number; event: StoredEvent }; candidates: { number: number; event: StoredEvent }[] }
interface ReflectInput { trigger: string; feedbackQuote: string; originalJudgment: string; events: { number: number; feedback: boolean; event: StoredEvent }[] }
type Call = { stage: string; kind: 'extract' | 'merge' | 'reflect'; payload: unknown };

async function fixture(withVision = false, maxCalls?: number) {
  const f = await runtimeFixture({
    ...(withVision ? { vision: { enabled: true, confirmImageDisclosure: true, allowedHosts: ['example.invalid'] } } : {}),
    ...(maxCalls === undefined ? {} : { budgets: { retainMaxLlmCalls: maxCalls } }),
  });
  const repository = f.repository;
  const knowledge = new InMemoryKnowledge();
  const adapter = new KnowledgeAdapter(knowledge);
  const coordinator = new BankCoordinator(repository, adapter, { now: () => f.now });
  const identity = { selfId: '100', connectionEpoch: 'round-worker-test' };
  const policy = new LivePolicy(repository, { now: () => f.now, readConfiguration: () => f.current,
    onebot: { identity, async getGroupMemberInfo(groupId, userId) { return { ...identity, groupId, userId, checkedAt: f.now }; } } });
  const recall = new RecallEngine(repository, adapter, policy, { now: () => f.now, readConfiguration: () => f.current });
  const refreshCaller: Pick<StageCaller, 'structured'> = {
    async structured<T>(stage: Stage, _system: string, payload: unknown, parse: (input: unknown) => T, ctx: CallContext) {
      assert.equal(stage, 'retain');
      await ctx.authorize(); assert.ok(ctx.validateLive?.()); await ctx.beforeDispatch?.(stage);
      const input = payload as { originalExpression: StoredEvent; events: { number: number; event: StoredEvent }[] };
      assert.equal(input.originalExpression.description, hostEvent.description);
      const changed = input.events.find(item => item.event.description === updatedUserEvent.description);
      const expression = input.events.find(item => item.event.attribution === 'host-expression');
      assert.ok(changed && expression);
      return parse({ text: 'Use the draft only after validation passes.', eventNumbers: [changed.number, expression.number] });
    },
  };
  const queue = new RetainTaskQueue(repository, { now: () => f.now });
  const guard = (reply: ReplyRecord): ContentGuard => {
    const bank = repository.read().banks[reply.bankKey]!;
    return { kind: 'content', fence: repository.fence, botId: bank.botId, personalityId: bank.personalityId,
      provenance: reply.provenance, validateLive: () => true };
  };
  let echoNumber = 0;
  const outbox = new Outbox(repository, { identity: { selfId: '100', connectionEpoch: 'round-worker-test' },
    prepareTextSend: () => {
      const echo = `fixture-${++echoNumber}`;
      return { echo, connectionEpoch: 'round-worker-test', submit: async () => ({ state: 'succeeded', messageId: echo }) };
    },
  }, { readConfiguration: () => f.current, authorizeReply: async reply => guard(reply), now: () => f.now });
  let sequence = 0;
  const addRound = async (text = messageText, output = replyText, options: {
    visual?: string; reflection?: Omit<NonNullable<ReplyRecord['reflectionCandidates']>, 'messageKey'>;
  } = {}) => {
    const message: unknown[] = [{ type: 'text', data: { text } }];
    if (options.visual) message.push({ type: 'image', data: { url: 'https://example.invalid/secret-image-path.png' } });
    const admission = await f.admit({ message_id: String(++sequence), message });
    assert.equal(admission.status, 'accepted');
    const { replyId, messageKey } = admission;
    const reply = repository.read().replies[replyId]!;
    // Stand in for Online's guarded input freeze and optional already-verified candidate metadata.
    await repository.transact(guard(reply), draft => {
      const current = draft.replies[replyId]!;
      current.inputMessageKeys = [messageKey];
      if (options.visual) current.retainVisualDescriptions = [options.visual];
      if (options.reflection) current.reflectionCandidates = { ...options.reflection, messageKey };
    });
    await outbox.prepare(replyId, output, reply.provenance);
    assert.equal((await outbox.send(replyId)).retainSeal?.state, 'sealed');
    const taskId = roundTaskId(replyId);
    const lease = await queue.claimNext();
    assert.ok(lease); assert.equal(lease.taskId, taskId);
    const calls: Call[] = [];
    let onExtract: (input: ExtractionInput) => unknown = () => ({ events: baseEvents, opinion: null });
    let onReflect: (input: ReflectInput) => unknown = () => { throw new Error('unexpected reflection'); };
    const caller: Pick<StageCaller, 'structured'> = {
      async structured<T>(stage: Stage, _system: string, payload: unknown, parse: (input: unknown) => T, ctx: CallContext): Promise<T> {
        await ctx.authorize(); assert.ok(ctx.validateLive?.());
        await ctx.beforeDispatch?.(stage);
        if (stage === 'reflect') {
          calls.push({ stage, kind: 'reflect', payload });
          return parse(onReflect(payload as ReflectInput));
        }
        assert.equal(stage, 'retain');
        if ((payload as Partial<ExtractionInput>).inputs) {
          calls.push({ stage, kind: 'extract', payload });
          return parse(onExtract(payload as ExtractionInput));
        }
        calls.push({ stage, kind: 'merge', payload });
        const merge = payload as MergeInput;
        const matching = merge.candidates.find(item => item.event.description === userEvent.description);
        if (merge.incoming.event.description === updatedUserEvent.description && matching) {
          return parse({ target: matching.number, relation: 'update', event: merge.incoming.event });
        }
        return parse({ target: null, relation: 'new', event: merge.incoming.event });
      },
    };
    const worker = new RoundRetainWorker(repository, queue, coordinator, caller, { signal: f.abort.signal, now: () => f.now });
    return { ...admission, calls, lease, task: () => repository.read().tasks[taskId]!,
      setExtraction(fn: typeof onExtract) { onExtract = fn; }, setReflection(fn: typeof onReflect) { onReflect = fn; },
      run: () => worker.run(lease) };
  };
  const active = (kind: 'event' | 'opinion') => Object.values(repository.read().memories).filter(memory => memory.kind === kind && memory.active);
  const refresh = async () => {
    await queue.enqueueOpinionRefresh(f.current.config.budgets.maxPendingTasks, f.current.config.memory.cleanupBatch);
    const lease = await queue.claimNext(); assert.ok(lease);
    assert.equal(repository.read().tasks[lease.taskId]!.kind, 'opinion-refresh');
    await new RoundRetainWorker(repository, queue, coordinator, refreshCaller, { signal: f.abort.signal, now: () => f.now }).run(lease);
  };
  return { f, repository, knowledge, addRound, active, coordinator, refresh, recall };
}

test('confirmed text round extracts ordered speaker inputs, publishes events and fixes opinion refs', async () => {
  const f = await fixture(); const round = await f.addRound();
  round.setExtraction(({ inputs }) => {
    assert.deepEqual(inputs.map(({ number, role, text, author }) => ({ number, role, text, author })), [
      { number: 1, role: 'user-report', text: messageText, author: 'qq:200' },
      { number: 2, role: 'host-expression', text: replyText, author: 'qq:100' },
    ]);
    return { events: baseEvents, opinion: { text: opinionText, eventNumbers: [1, 2, 2] } };
  });
  await round.run();
  assert.deepEqual(round.calls.map(call => call.kind), ['extract']);
  assert.equal(round.task().state, 'done');
  assert.equal(round.task().calls, 1);
  const checkpoint = round.task().checkpoint.round!;
  const [opinion] = f.active('opinion');
  assert.equal(f.active('event').length, 2);
  assert.ok(opinion?.opinion);
  assert.equal(opinion.originReplyId, round.replyId);
  assert.equal(opinion.text, opinionText);
  assert.deepEqual(opinion.opinion.eventRefs, [checkpoint.eventMap!['1'], checkpoint.eventMap!['2']]);
  assert.deepEqual(opinion.opinion.expressionRef, checkpoint.eventMap!['2']);
  assert.equal(opinion.opinion.emotion, undefined);
  assert.ok(opinion.provenance.messageKeys.includes(round.messageKey));
  assert.equal(f.knowledge.calls.filter(call => call === 'add').length, 3);
});

test('substantive event replacement hides directly dependent opinions and refreshes with the original expression time', async () => {
  const f = await fixture(); const first = await f.addRound();
  first.setExtraction(() => ({ events: baseEvents, opinion: { text: opinionText, eventNumbers: [1, 2] } }));
  await first.run();
  const old = f.active('opinion')[0]!;
  f.f.advance(5000);
  const correction = await f.addRound('The fixture failed validation.');
  correction.setExtraction(() => ({ events: [{ input: 1, event: updatedUserEvent }], opinion: null }));
  await correction.run();
  assert.equal(f.repository.read().memories[memoryVersionKey(old.memoryId, old.version)]!.freshness, 'pending_refresh');
  await f.refresh();
  const result = f.active('opinion').find(item => !item.referenceOnly)!;
  assert.equal(result.freshness, 'fresh');
  assert.equal(result.opinion?.opinionAt, old.opinion?.opinionAt);
  assert.ok(result.updatedAt! > old.updatedAt!);
  assert.ok(result.opinion?.eventRefs.some(item => f.repository.read().memories[memoryVersionKey(item.memoryId, item.version)]?.event?.description === updatedUserEvent.description));
  assert.equal(f.repository.read().memories[memoryVersionKey(old.memoryId, old.version)]!.referenceOnly, true);
});

test('exhausted original call budget retains already settled events and skips unmerged candidates', async () => {
  const f = await fixture(false, 1); const first = await f.addRound();
  first.setExtraction(() => ({ events: [{ input: 1, event: userEvent }], opinion: null }));
  await first.run();
  const next = await f.addRound('The fixture failed validation.');
  next.setExtraction(() => ({ events: [{ input: 1, event: updatedUserEvent }, { input: 2, event: hostEvent }],
    opinion: { text: opinionText, eventNumbers: [1, 2] } }));
  await next.run();
  assert.deepEqual(next.calls.map(call => call.kind), ['extract']);
  assert.equal(next.task().state, 'done');
  assert.equal(next.task().checkpoint.round?.eventMap?.['1'], null);
  assert.ok(next.task().checkpoint.round?.eventMap?.['2']);
  assert.equal(f.active('event').length, 2);
  assert.equal(f.active('opinion').length, 0);
});

test('blank extraction completes without creating a bank or dispatching a merge or opinion', async () => {
  const f = await fixture(); const round = await f.addRound();
  round.setExtraction(() => ({ events: [], opinion: null }));
  await round.run();
  assert.equal(round.task().state, 'done');
  assert.equal(round.task().checkpoint.round?.opinionDone, true);
  assert.deepEqual(round.calls.map(call => call.kind), ['extract']);
  assert.equal(f.active('event').length, 0);
  assert.equal(f.active('opinion').length, 0);
  assert.deepEqual(f.knowledge.calls, []);
});

for (const eventNumbers of [[1, 99], [1]]) {
  test(`invalid or unsupported opinion refs ${eventNumbers.join(',')} do not block valid events`, async () => {
    const f = await fixture(); const round = await f.addRound();
    round.setExtraction(() => ({ events: baseEvents, opinion: { text: opinionText, eventNumbers } }));
    await round.run();
    assert.equal(round.task().state, 'done');
    assert.equal(round.task().checkpoint.round?.opinionDone, true);
    assert.equal(f.active('event').length, 2);
    assert.equal(f.active('opinion').length, 0);
  });
}

test('image-assisted round exposes only inbound projection and textual visual description to retention', async () => {
  const f = await fixture(true);
  const visual = 'The image appears to show a draft checklist.';
  const imageReply = 'fixture-output-do-not-retain';
  const round = await f.addRound(messageText, imageReply, { visual });
  round.setExtraction(({ inputs }) => {
    assert.deepEqual(inputs.map(input => input.role), ['user-report', 'visual-description']);
    assert.ok(inputs[0]?.text.includes(messageText));
    assert.equal(inputs[1]?.text, visual);
    const sent = JSON.stringify(inputs);
    assert.doesNotMatch(sent, /example\.invalid|secret-image-path|fixture-output-do-not-retain/);
    return { events: [{ input: 1, event: userEvent }, { input: 2, event: event('visual-description', visual) }],
      opinion: { text: 'should never be stored as host opinion', eventNumbers: [1, 2] } };
  });
  await round.run();
  assert.deepEqual(f.active('event').map(memory => memory.event?.attribution), ['user-report', 'visual-description']);
  assert.equal(f.active('opinion').length, 0);
});

const neutralQuote = 'I feel calm about the test run.';
const joyQuote = 'I am delighted that the test run succeeded.';
const neutral = { kind: '中性' };
const profile = { kind: '画像', intensity: '强', scores: { 快乐: 100 } };
const partialProfile = { ...profile, scores: { 快乐: 70 } };
for (const [label, expression, emotion, emotionEvent, emotionQuote, expected] of [
  ['explicit neutral', neutralQuote, neutral, 2, neutralQuote, neutral],
  ['profile totaling 100', joyQuote, profile, 2, joyQuote, profile],
  ['profile totaling less than 100', joyQuote, partialProfile, 2, joyQuote, partialProfile],
  ['absent', replyText, undefined, undefined, undefined, undefined],
  ['inferred neutral without quote', replyText, neutral, 2, undefined, undefined],
  ['user-only neutral', neutralQuote, neutral, 1, neutralQuote, undefined],
  ['fabricated neutral quote', replyText, neutral, 2, neutralQuote, undefined],
  ['fabricated profile quote', replyText, profile, 2, joyQuote, undefined],
  ['score total above 100', joyQuote, { ...profile, scores: { 快乐: 100, 惊讶: 1 } }, 2, joyQuote, undefined],
  ['empty profile', joyQuote, { ...profile, scores: {} }, 2, joyQuote, undefined],
] as const) {
  test(`opinion emotion: ${label}`, async () => {
    const f = await fixture(); const round = await f.addRound(messageText, expression);
    const expressionEvent = event('host-expression', 'Host expresses a current assessment about the test run.');
    round.setExtraction(() => ({ events: [baseEvents[0], { input: 2, event: expressionEvent }],
      opinion: { text: opinionText, eventNumbers: [1, 2], emotion, emotionEvent, emotionQuote } }));
    await round.run();
    assert.equal(f.active('opinion').length, 1);
    assert.deepEqual(f.active('opinion')[0]?.opinion?.emotion, expected);
    assert.equal(Object.hasOwn(round.task().checkpoint.round?.opinion ?? {}, 'emotionQuote'), false);
  });
}

test('an explicit correction reflects a fixed prior opinion after seal; forgetting feedback removes the reflection', async () => {
  const f = await fixture(); const original = await f.addRound();
  original.setExtraction(() => ({ events: baseEvents, opinion: { text: opinionText, eventNumbers: [1, 2] } }));
  await original.run();
  const prior = f.active('opinion')[0]!;
  const priorRef = { memoryId: prior.memoryId, version: prior.version };
  const correction = 'Correction: the second draft fails fixture validation.';
  const feedback = event('user-report', 'User reports the second draft failed fixture validation.');
  f.f.advance(1_000);
  const next = await f.addRound(correction, 'Thanks for the concrete result.', { reflection: {
    trigger: 'explicit_correction', quoteStart: 0, quoteEnd: correction.length, opinions: [priorRef],
  } });
  next.setExtraction(() => ({ events: [{ input: 1, event: feedback, feedbackQuote: correction }], opinion: null }));
  next.setReflection(input => {
    assert.equal(input.trigger, 'explicit_correction');
    assert.equal(input.feedbackQuote, correction);
    assert.equal(input.originalJudgment, opinionText);
    assert.equal(f.repository.read().replies[next.replyId]?.retainSeal?.state, 'sealed');
    const current = input.events.find(item => item.feedback)!;
    const priorExpression = input.events.find(item => !item.feedback && item.event.attribution === 'host-expression')!;
    assert.deepEqual(current.event, feedback);
    assert.deepEqual(priorExpression.event, hostEvent);
    return { priorJudgment: opinionText, judgment: 'Validate again before treating the second draft as ready.',
      conditions: 'Only for this fixture and the second draft.', eventNumbers: [current.number, priorExpression.number], feedbackNumber: current.number };
  });
  await next.run();
  assert.equal(next.calls.filter(call => call.stage === 'reflect').length, 1);
  assert.deepEqual(next.task().checkpoint.round?.feedbackEvents, [1]);
  assert.equal(Object.hasOwn(next.task().checkpoint.round?.events?.[0] ?? {}, 'feedbackQuote'), false);
  const reflection = f.active('opinion').find(memory => memory.opinion?.reflection)!;
  assert.ok(reflection?.opinion?.reflection);
  assert.deepEqual(reflection.opinion.reflection.original, priorRef);
  assert.deepEqual(reflection.opinion.reflection.feedback, next.task().checkpoint.round?.eventMap?.['1']);
  assert.ok(reflection.provenance.messageKeys.includes(original.messageKey));
  assert.ok(reflection.provenance.messageKeys.includes(next.messageKey));
  assert.equal(reflection.opinion.emotion, undefined);
  const later = await f.f.admit({ message_id: 'related', message: [{ type: 'text', data: { text: 'second draft' } }] });
  const other = await f.f.admit({ message_id: 'unrelated', message: [{ type: 'text', data: { text: 'teacup algebra' } }] });
  assert.ok(later.status === 'accepted' && other.status === 'accepted');
  const query = () => f.recall.retrieve(later.messageKey, { queries: ['second draft', 'fixture'] });
  assert.ok((await query()).evidence.some(item => item.memoryId === reflection.memoryId && item.text.includes('Validate again')));
  assert.deepEqual((await f.recall.retrieve(other.messageKey, { queries: ['teacup algebra'] })).evidence, []);
  const target = { kind: 'messages' as const, messageKeys: [next.messageKey] };
  await f.repository.recordDeletion('forget-correction', target, 'forget', f.f.now);
  const saved = f.repository.read().memories[memoryVersionKey(reflection.memoryId, reflection.version)]!;
  assert.equal(saved.active, false);
  assert.equal(saved.tombstoned, true);
  assert.equal(saved.text, undefined);
  assert.equal(saved.opinion, undefined);
  assert.deepEqual(next.task().checkpoint, {});
  assert.equal(f.repository.read().replies[next.replyId]?.reflectionCandidates, undefined);
  assert.deepEqual(f.active('opinion').map(memory => memory.memoryId), [prior.memoryId]);
  const afterForget = await f.f.admit({ message_id: 'after-forget', message: [{ type: 'text', data: { text: 'second draft fixture' } }] });
  assert.ok(afterForget.status === 'accepted');
  assert.ok((await f.recall.retrieve(afterForget.messageKey, { queries: ['second draft', 'fixture'] })).evidence
    .every(item => item.memoryId !== reflection.memoryId));
  assert.equal(await f.coordinator.purgeForget('forget-correction'), 'purged');
});
