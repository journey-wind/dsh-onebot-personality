import test from 'node:test';
import assert from 'node:assert/strict';
import type { Stage } from '../src/config.js';
import { StageError } from '../src/llm/calls.js';
import type { CallContext, SchemaParser } from '../src/llm/calls.js';
import { LivePolicy } from '../src/policy/live.js';
import { freezeGroupBatch } from '../src/runtime/group-reply-inputs.js';
import type { GroupRouterRequest } from '../src/runtime/message-router.js';
import { OnlinePipeline } from '../src/runtime/online.js';
import type { GenerateDshReply } from '../src/llm/dsh-reply.js';
import { Outbox } from '../src/runtime/outbox.js';
import type { PendingTopicIndex } from '../src/runtime/topic-index.js';
import { runtimeFixture } from './helpers/runtime.js';

async function fixture(opts: { index?: boolean; dsh?: boolean; fits?: (request: GroupRouterRequest) => boolean } = {}) {
  const f = await runtimeFixture({ ...(opts.dsh ? { replyExecution: { backend: 'dsh-session', workspaceRoot: 'C:\\onebot-test' } } : {}) });
  const admit = async (id: string, text: string, prefix: unknown[] = []) => {
    const admitted = await f.admit({ message_id: id, user_id: '200', message: [...prefix, { type: 'text', data: { text } }] });
    assert.equal(admitted.status, 'accepted');
    if (admitted.status !== 'accepted') throw new Error('fixture admission failed');
    return admitted;
  };
  const identity = { selfId: '100', connectionEpoch: 'epoch-1' };
  const policy = new LivePolicy(f.repository, { readConfiguration: () => f.current, now: () => f.now,
    onebot: { identity, getGroupMemberInfo: async (groupId, userId) => ({ ...identity, groupId, userId, checkedAt: f.now }) } });
  const requests: GroupRouterRequest[] = [];
  const sent: string[] = [];
  const replies: { value: unknown; calls: number }[] = [];
  const topics: string[][] = [];
  let onRouter: (() => Promise<void>) | undefined;
  let onWait: (() => Promise<void>) | undefined;
  let sequence = 0;
  const outbox = new Outbox(f.repository, {
    identity,
    prepareTextSend: (_type, _id, text) => {
      const n = ++sequence;
      return { echo: `e${n}`, connectionEpoch: identity.connectionEpoch,
        submit: async () => { sent.push(text); return { state: 'succeeded', messageId: `out${n}` }; } };
    },
  }, { readConfiguration: () => f.current, authorizeReply: (reply, force) => policy.authorizeReply(reply, force), now: () => f.now });
  const generate: GenerateDshReply = async input => {
    await input.context.authorize(); replies.push({ value: input.payload, calls: input.context.budget.calls }); return 'group answer';
  };
  generate.waitForIdle = async (_conversation, context) => { await context.authorize(); await onWait?.(); };
  const topicIndex: Pick<PendingTopicIndex, 'readTopics' | 'select' | 'cleanup'> = {
    readTopics: async () => { throw new Error('group must never consume old topics'); },
    select: async input => {
      await input.authorize(input.messages.map(message => message.key));
      assert.equal(input.validateLive(), true);
      topics.push(input.topics.map(item => item.topic));
      assert.ok(input.topics.every(item => item.provenance?.complete));
      return input.topics.filter(item => item.topic === input.topics[0]!.topic).map(item => item.messageKey);
    },
    cleanup: async () => {},
  };
  const pipeline = new OnlinePipeline(f.repository, policy, { retrieve: async key => ({ evidence: [],
    scope: await policy.captureScope(key), mode: 'local-lexical', estimatedTokens: 15, tokenBudget: 4096, candidateCount: 0 }) }, {
    text: async (stage, _system, value, context) => {
      assert.equal(stage, 'reply'); await context.authorize();
      replies.push({ value, calls: context.budget.calls }); return 'group answer';
    },
    assertStructuredInputCapacity: async (_stage, _system, data) => {
      if (opts.fits && !opts.fits(data as GroupRouterRequest)) throw new StageError('router', 'input-budget-or-context-unobservable');
    },
    structured: async <T>(stage: Stage, _system: string, data: unknown, parse: SchemaParser<T>, context: CallContext) => {
      assert.equal(stage, 'router'); await context.authorize(); assert.ok(context.validateLive?.());
      context.budget.claim(stage);
      const request = data as GroupRouterRequest; requests.push(request);
      await onRouter?.();
      return parse({ items: request.items.filter(item => !item.contextOnly).reverse().map(item => item.text.includes('bystander')
        ? { id: item.id, mode: 'unrelated' } : { id: item.id, mode: 'chat', topic: item.text.includes('weather') ? 'weather' : 'other' }) });
    },
  }, outbox, { signal: f.abort.signal, now: () => f.now, ...(opts.index ? { topicIndex } : {}),
    ...(opts.dsh ? { generateDshReply: generate } : {}) });
  const freeze = (id: string) => freezeGroupBatch(f.repository, f.repository.read().replies[id]!, f.now);
  return { f, admit, pipeline, outbox, freeze, sent, replies, requests, topics, onRouter: (fn: typeof onRouter) => { onRouter = fn; },
    onWait: (fn: typeof onWait) => { onWait = fn; } };
}

test('mixed timeline includes actual bot replies; one batch skips unrelated and merges only matching topics', async () => {
  const s = await fixture({ index: true });
  const origin = await s.admit('origin', 'earlier question');
  const a = await s.admit('a', 'weather today', [{ type: 'at', data: { qq: '100' } }]);
  const previous = s.f.repository.read().replies[origin.replyId]!;
  await s.outbox.prepare(previous.replyId, 'earlier answer', previous.provenance);
  assert.equal((await s.outbox.send(previous.replyId)).state, 'completed');
  const confirmed = Object.values(s.f.repository.read().segments).find(segment => segment.replyId === previous.replyId);
  assert.ok(confirmed?.qqMessageId);
  const b = await s.admit('b', 'bystander discussion');
  const c = await s.admit('c', 'weather tomorrow', [{ type: 'reply', data: { id: confirmed.qqMessageId } }]);
  const d = await s.admit('d', 'thank you');
  const result = await s.pipeline.run(a.replyId, s.freeze(a.replyId));
  assert.equal(result.state, 'completed');
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0]!.history.map(item => item.text), ['earlier question']);
  assert.deepEqual(s.requests[0]!.items.map(item => [item.id, item.author, item.contextOnly]), [
    ['m1', 'u1', undefined], ['c1', 'bot', true], ['m2', 'u1', undefined], ['m3', 'u1', undefined], ['m4', 'u1', undefined],
  ]);
  assert.deepEqual(s.requests[0]!.items[0]!.mentions, ['bot']);
  assert.deepEqual(s.requests[0]!.items[3]!.replyTo, { id: 'c1', author: 'bot' });
  assert.deepEqual(s.topics, [['weather', 'weather', 'other']]);
  assert.deepEqual(result.inputMessageKeys, [a.messageKey, c.messageKey]);
  assert.ok(result.provenance.messageKeys.includes(b.messageKey));
  assert.ok(result.provenance.messageKeys.includes(origin.messageKey));
  const state = s.f.repository.read();
  assert.equal(state.replies[c.replyId]!.mergedInto, a.replyId);
  assert.equal(state.replies[b.replyId]!.cancellationCode, 'router:unrelated');
  assert.ok(!Object.values(state.segments).some(segment => segment.replyId === b.replyId));
  assert.deepEqual(state.replies[d.replyId]!.inputMessageKeys, [d.messageKey]);
  assert.deepEqual(s.sent, ['earlier answer', 'group answer', 'group answer']);
  assert.deepEqual(s.replies.map(reply => reply.calls), [1, 1]);
});

test('group cut precedes DSH idle wait and works without a topic index', async () => {
  const s = await fixture({ dsh: true });
  const a = await s.admit('a', 'weather today');
  const b = await s.admit('b', 'bystander discussion');
  let late: Awaited<ReturnType<typeof s.admit>> | undefined;
  s.onWait(async () => { late = await s.admit('later', 'weather tomorrow'); });
  await s.pipeline.run(a.replyId, s.freeze(a.replyId));
  assert.ok(late);
  assert.deepEqual(s.requests[0]!.items.map(item => item.text), ['weather today', 'bystander discussion']);
  assert.equal(s.f.repository.read().replies[b.replyId]!.cancellationCode, 'router:unrelated');
  assert.equal(s.f.repository.read().replies[late.replyId]!.state, 'pending');
  assert.deepEqual(s.sent, ['group answer']);
});

test('forgetting a later member during routing stops the earlier reply and any topic writes', async () => {
  const s = await fixture({ index: true });
  const a = await s.admit('a', 'weather today');
  const b = await s.admit('b', 'weather tomorrow');
  s.onRouter(async () => {
    await s.f.repository.recordDeletion('forget-batch-later', { kind: 'messages', messageKeys: [b.messageKey] }, 'forget', s.f.now);
  });
  assert.equal((await s.pipeline.run(a.replyId, s.freeze(a.replyId))).state, 'cancelled');
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.topics, []);
  assert.deepEqual(s.sent, []);
});

test('capacity splits at target boundaries and drops only the oldest history if a single item still does not fit', async () => {
  const s = await fixture({ fits: request => request.items.length === 1 && request.history.length <= 1 });
  const previous = await s.admit('old', 'previous message');
  await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
    draft.replies[previous.replyId]!.state = 'completed';
  });
  const a = await s.admit('a', 'weather today');
  await s.admit('b', 'different topic');
  await s.pipeline.run(a.replyId, s.freeze(a.replyId));
  assert.deepEqual(s.requests.map(request => [request.history.map(item => item.text), request.items.map(item => item.text)]), [
    [['previous message'], ['weather today']], [['weather today'], ['different topic']],
  ]);
  assert.deepEqual(s.replies.map(reply => reply.calls), [1, 1]);
});

test('router failure does not fall back to recall, sending, or a fake unrelated verdict', async () => {
  const s = await fixture({ index: true });
  const a = await s.admit('a', 'weather today');
  s.onRouter(async () => { throw new StageError('router', 'invalid-structured-output'); });
  const result = await s.pipeline.run(a.replyId, s.freeze(a.replyId));
  assert.equal(result.state, 'failed');
  assert.equal(result.cancellationCode, 'router:invalid-structured-output');
  assert.deepEqual(s.topics, []);
  assert.deepEqual(s.sent, []);
});
