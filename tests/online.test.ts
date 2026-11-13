import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { StageCaller, estimateTextTokens } from '../src/llm/calls.js';
import type { CallBudget, CallContext, SchemaParser } from '../src/llm/calls.js';
import type { Stage } from '../src/config.js';
import { BankCoordinator, memoryIdFor } from '../src/memory/banks.js';
import { KnowledgeAdapter } from '../src/memory/knowledge.js';
import { RecallEngine, RecallError } from '../src/memory/recall.js';
import { LivePolicy } from '../src/policy/live.js';
import { Outbox } from '../src/runtime/outbox.js';
import { OnlinePipeline } from '../src/runtime/online.js';
import { Context } from '@deepseek-ai/cordis';
import { createErrorReporter } from '../src/runtime/error-log.js';
import type { ErrorReporter } from '../src/runtime/error-log.js';
import type { ErrorDiagnostic } from '../src/runtime/diagnostics.js';
import { RuntimeError } from '../src/runtime/configuration.js';
import { RetainTaskQueue } from '../src/runtime/tasks.js';
import type { OneBotClient, PreparedSend, ReadyIdentity } from '../src/onebot/client.js';
import { runtimeFixture } from './helpers/runtime.js';
import { InMemoryKnowledge, ManualDeadlines } from './helpers/knowledge.js';

interface Output { text: string; finish?: 'stop' | 'max-tokens' }
type Script = Output | ((data: Record<string, unknown>) => Output | Promise<Output>);
class ScriptedLlm implements Pick<LlmRuntime, 'prepareCall'> {
  readonly calls: GenerateOptions[] = [];
  readonly scripts = new Map<string, Script[]>();
  onCall: (model: string) => Promise<void> = async () => {};
  put(model: string, ...outputs: Script[]) { this.scripts.set(model, outputs); }
  prepareCall: LlmRuntime['prepareCall'] = async config => ({
    config, context: { contextWindow: 1_000_000 },
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }, adapterDefaults: {},
    stream: async function* (this: ScriptedLlm, options: GenerateOptions): AsyncIterable<StreamChunk> {
      this.calls.push(options);
      const model = String(options.model); await this.onCall(model);
      const content = options.messages[0]?.content;
      assert.ok(Array.isArray(content));
      const block = content[0]; assert.ok(block && block.type === 'text');
      const script = this.scripts.get(model)?.shift();
      if (!script) throw new Error('unexpected script model/call');
      const out = typeof script === 'function' ? await script(JSON.parse(block.text) as Record<string, unknown>) : script;
      yield { type: 'text-delta', index: 0, text: out.text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: out.text } };
      yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } };
    }.bind(this),
  });
}
class Transport implements Pick<OneBotClient, 'identity' | 'prepareTextSend'> {
  identity: ReadyIdentity | undefined = { selfId: '100', connectionEpoch: 'epoch-1' };
  readonly sent: string[] = [];
  private sequence = 0;
  prepareTextSend(_type: 'private' | 'group', _id: string, text: string): PreparedSend {
    const echo = `echo-${++this.sequence}`;
    return { echo, connectionEpoch: 'epoch-1', submit: () => {
      this.sent.push(text); return Promise.resolve({ state: 'succeeded', messageId: `sent-${this.sent.length}` });
    } };
  }
}
const plan = { text: JSON.stringify({ queries: ['红茶'], entities: [] }) };
const noEvidenceDigest = { text: JSON.stringify({ summary: '只保留合法原始证据。', evidenceIds: [], quotes: [] }) };
function digest(data: Record<string, unknown>): Output {
  const evidence = data.evidence as { evidenceId: string; text: string }[];
  return { text: JSON.stringify({ summary: evidence.length ? '原话显示偏好红茶。' : '没有证据，未知。',
    evidenceIds: evidence.map(item => item.evidenceId), quotes: evidence.length ? [{ evidenceId: evidence[0]!.evidenceId, quote: '红茶' }] : [] }) };
}
function reply(data: Record<string, unknown>): Output {
  const evidence = data.evidence as { evidenceId: string; text: string }[];
  return { text: evidence.length ? `你说过喜欢红茶。[[cite:${evidence[0]!.evidenceId}]]` : '没有已授权记忆证据，我不知道。' };
}
async function fixture(seed = false, input: Record<string, unknown> = {}, reportError?: ErrorReporter) {
  const f = await runtimeFixture(input);
  const first = await f.admit({ message_id: '1', message: [{ type: 'text', data: { text: seed ? '小忆 我喜欢红茶' : '小忆 你好' } }] });
  assert.equal(first.status, 'accepted');
  if (first.status !== 'accepted' || !first.replyId) throw new Error('fixture missing reply');
  let replyId = first.replyId;
  const service = new InMemoryKnowledge(); const adapter = new KnowledgeAdapter(service);
  let memoryId: string | undefined;
  if (seed) {
    const queue = new RetainTaskQueue(f.repository, { now: () => f.now }); const lease = await queue.claimNext(); assert.ok(lease);
    const guard = queue.guard(lease); const task = f.repository.read().tasks[lease.taskId]!;
    const coordinator = new BankCoordinator(f.repository, adapter, { now: () => f.now, schedule: new ManualDeadlines().schedule });
    await coordinator.ensureBank(task.bankKey, guard);
    memoryId = memoryIdFor(task.bankKey, 'world', 'tea');
    const prepared = await coordinator.planVersion({ bankKey: task.bankKey, memoryId, operationKey: 'tea', kind: 'world',
      text: '用户报告偏好。原话：我喜欢红茶', provenance: guard.provenance, entities: ['qq:200'] }, guard);
    await coordinator.writeVersion(prepared, guard); await coordinator.activate(prepared, guard);
    const second = await f.admit({ message_id: '2', message: [{ type: 'text', data: { text: '小忆 我喜欢什么茶' } }] });
    if (second.status !== 'accepted' || !second.replyId) throw new Error('fixture missing second reply');
    replyId = second.replyId;
  }
  service.calls.length = 0;
  const transport = new Transport(); const abort = new AbortController();
  const policy = new LivePolicy(f.repository, { readConfiguration: () => f.current, now: () => f.now,
    onebot: { get identity() { return transport.identity; }, getGroupMemberInfo: async (groupId, userId) => ({
      selfId: '100', connectionEpoch: 'epoch-1', groupId, userId, checkedAt: f.now,
    }) } });
  const outbox = new Outbox(f.repository, transport, { readConfiguration: () => f.current, now: () => f.now,
    authorizeReply: async (r, force) => {
      abort.signal.throwIfAborted(); const guard = await policy.authorizeReply(r, force);
      return { ...guard, validateLive: () => !abort.signal.aborted && guard.validateLive?.() === true };
    } });
  const llm = new ScriptedLlm();
  const recall = new RecallEngine(f.repository, adapter, policy, { readConfiguration: () => f.current, now: () => f.now });
  const pipeline = new OnlinePipeline(f.repository, policy, recall, new StageCaller(llm), outbox, { signal: abort.signal, now: () => f.now,
    ...(reportError ? { reportError } : {}) });
  return { f, service, adapter, memoryId, replyId, transport, abort, policy, outbox, llm, recall, pipeline,
    models: () => llm.calls.map(call => call.model) };
}

test('raw provider diagnostics reach the host logger with reply context but never enter durable business errors', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const rows: Array<{ component: string; code: string; diagnostic?: ErrorDiagnostic }> = [];
  ctx.logger.exporter({ export: message => {
    assert.equal(message.name, 'onebot-personality');
    assert.equal(message.type, 'error');
    rows.push(message.args[0]);
  } });
  const s = await fixture(false, {}, createErrorReporter(ctx.logger('onebot-personality')));
  s.llm.put('router', { text: '{"mode":"chat"}' });
  s.llm.put('reply', () => { throw Object.assign(new Error('Request failed 429 Bearer PRIVATE_KEY body={"prompt":"private text"}'), {
    status: 429, cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }),
  }); });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.stageErrors, ['reply:provider-or-authorization-error']);
  const original = rows.find(row => row.component === 'llm');
  assert.ok(original?.diagnostic);
  assert.equal(original.code, 'reply:provider-or-authorization-error');
  assert.equal(original.diagnostic.replyId, s.replyId);
  assert.equal(original.diagnostic.stage, 'reply');
  assert.equal(original.diagnostic.phase, 'stream');
  assert.equal(original.diagnostic.httpStatus, 429);
  assert.equal(original.diagnostic.networkCode, 'ECONNRESET');
  assert.equal(original.diagnostic.cancelled, false);
  assert.equal(original.diagnostic.deadlineExceeded, false);
  assert.equal(original.diagnostic.internalCode, 'provider-or-authorization-error');
  assert.ok(original.diagnostic.stack?.includes('PRIVATE_KEY'));
  assert.ok(original.diagnostic.stack?.includes('private text'));
  const raw = JSON.stringify(rows, (key, value: unknown) => key === 'stack' ? undefined : value);
  assert.ok(!raw.includes('PRIVATE_KEY')); assert.ok(!raw.includes('private text'));
  const business = JSON.stringify(s.f.repository.read());
  assert.ok(!business.includes('Request failed 429')); assert.ok(!business.includes('httpStatus'));
});

test('online outbox failures identify the internal exception and exact phase without changing durable codes', async () => {
  const rows: ErrorDiagnostic[] = [];
  const s = await fixture(false, {}, (_component, _code, details) => { if (details) rows.push(details); });
  s.llm.put('router', { text: '{"mode":"chat"}' }); s.llm.put('reply', { text: 'answer' });
  s.outbox.prepare = async () => { throw new RuntimeError('reply-guard-mismatch'); };
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.cancellationCode, 'online:authorization-or-runtime-error');
  const detail = rows.find(row => row.phase === 'outbox-prepare'); assert.ok(detail);
  assert.equal(detail.replyId, s.replyId); assert.equal(detail.stage, 'reply');
  assert.equal(detail.internalType, 'RuntimeError'); assert.equal(detail.internalCode, 'reply-guard-mismatch');
  assert.equal(detail.cancelled, false); assert.equal(detail.deadlineExceeded, false);
});

test('online cancellation and elapsed deadline are explicit independent context flags', async () => {
  for (const expired of [false, true]) {
    const rows: ErrorDiagnostic[] = [];
    const s = await fixture(false, {}, (_component, _code, details) => { if (details) rows.push(details); });
    if (expired) s.f.advance(120_000);
    else s.abort.abort(new Error('private abort reason'));
    const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'cancelled');
    assert.equal(rows[0]?.replyId, s.replyId); assert.equal(rows[0]?.phase, 'admission');
    assert.equal(rows[0]?.cancelled, !expired); assert.equal(rows[0]?.deadlineExceeded, expired);
  }
});

test('chat uses router then reply only, never waits retain or touches knowledge, and queues confirmed experience', async () => {
  const s = await fixture();
  s.llm.put('router', { text: '{"mode":"chat"}' }); s.llm.put('reply', { text: '你好！[CQ:at,qq=all] 只是文字。' });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'reply']);
  assert.deepEqual(s.service.calls, []);
  assert.equal(s.transport.sent.join(''), '你好！[CQ:at,qq=all] 只是文字。');
  const tasks = Object.values(s.f.repository.read().tasks);
  assert.equal(tasks.find(task => task.kind === 'retain')!.state, 'pending');
  assert.equal(tasks.filter(task => task.kind === 'experience').length, 1);
  assert.ok(s.llm.calls.every(call => call.tools === undefined && call.purpose === undefined));
});

for (const previousCount of [undefined, 0, 1_000_000]) {
  test(`DSH online reply continues past an old failed intent with diagnostic count ${previousCount}`, async () => {
    const s = await fixture(false, {
      replyExecution: { backend: 'dsh-session', workspaceRoot: 'C:\\test-dsh-reply' },
      budgets: { recentMessages: 0 },
    });
    const sessionId = 'onebot-personality-existing';
    const old = s.f.repository.read().replies[s.replyId]!;
    await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
      const reply = draft.replies[s.replyId]!;
      reply.state = 'failed'; reply.cancellationCode = 'reply:dsh-checkpoint-unavailable';
      reply.dshTurn = { sessionId, ...(previousCount === undefined ? {} : { completedEventCount: previousCount }) };
    });
    const next = await s.f.admit({ message_id: 'new-dsh-input', message: [{ type: 'text', data: { text: '小忆 新消息' } }] });
    assert.ok(next.status === 'accepted' && next.replyId);
    let calls = 0;
    const pipeline = new OnlinePipeline(s.f.repository, s.policy, s.recall, new StageCaller(s.llm), s.outbox, {
      signal: s.abort.signal, now: () => s.f.now,
      generateDshReply: async input => {
        calls++;
        const checkpoint = await input.prepareSession(sessionId, input.context.signal);
        assert.equal(checkpoint.previousEventCount, previousCount);
        await checkpoint.recordIntent();
        const record = s.f.repository.read().replies[next.replyId!]!;
        assert.ok(record.provenance.messageKeys.includes(old.messageKey), 'old session input provenance must still be tracked');
        await checkpoint.recordCompletion(42);
        return '新消息的回复';
      },
    });
    s.llm.put('router', { text: '{"mode":"chat"}' });
    const result = await pipeline.run(next.replyId);
    assert.equal(result.state, 'completed');
    assert.equal(result.dshTurn?.completedEventCount, 42);
    assert.equal(s.f.repository.read().replies[s.replyId]!.state, 'failed', 'old failed reply is not replayed or rewritten');
    assert.deepEqual(s.transport.sent, ['新消息的回复']);
    await pipeline.run(next.replyId);
    assert.equal(calls, 1, 'a completed new reply is not replayed');
  });
}

test('recall plans, reads authorized evidence, validates digest and replies on four distinct stage calls', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, digest); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'reply']);
  assert.ok(result.provenance.dependencyVersions.some(dep => dep.memoryId === s.memoryId && dep.version === 1));
  assert.equal(result.provenance.messageKeys.length, 2);
  assert.match(s.transport.sent.join(''), /红茶/);
  assert.equal(s.service.calls.includes('add'), false, 'online retrieval creates no new memory body');
});

test('pending-refresh summaries remain recallable and expose advisory freshness to the final reply', async () => {
  const s = await fixture(true);
  await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
    const memory = draft.memories[draft.activeMemory[s.memoryId!]!]!;
    memory.kind = 'mental-model'; memory.freshness = 'pending_refresh';
  });
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, digest);
  s.llm.put('reply', data => {
    const evidence = data.evidence as { freshness: string }[];
    assert.ok(evidence.length); assert.equal(evidence.every(item => item.freshness === 'pending_refresh'), true);
    return reply(data);
  });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.equal(s.transport.sent.length, 1);
  assert.match(String(s.llm.calls.at(-1)!.system), /pending_refresh/);
});

test('a refresh becoming dirty during digest does not cancel reply and refreshes stage metadata', async () => {
  const s = await fixture(true); let recalls = 0;
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, digest);
  s.llm.onCall = async model => {
    if (model === 'recall' && ++recalls === 2) await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
      draft.memories[draft.activeMemory[s.memoryId!]!]!.freshness = 'pending_refresh';
    });
  };
  s.llm.put('reply', data => {
    assert.equal((data.evidence as { freshness: string }[])[0]!.freshness, 'pending_refresh');
    return reply(data);
  });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.equal(result.cancellationCode, undefined);
  assert.ok(result.provenance.dependencyVersions.some(dep => dep.memoryId === s.memoryId));
  assert.equal(s.transport.sent.length, 1);
});

for (const invalidation of ['hard-stale', 'forget', 'revoke'] as const) {
  test(`pending freshness never bypasses ${invalidation} while reply is in flight`, async () => {
    const s = await fixture(true);
    await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
      draft.memories[draft.activeMemory[s.memoryId!]!]!.freshness = 'pending_refresh';
    });
    s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, digest); s.llm.put('reply', reply);
    s.llm.onCall = async model => {
      if (model !== 'reply') return;
      const memory = s.f.repository.read().memories[s.f.repository.read().activeMemory[s.memoryId!]!]!;
      if (invalidation === 'hard-stale') await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
        draft.memories[draft.activeMemory[s.memoryId!]!]!.stale = true;
      });
      else await s.f.repository.recordDeletion(`pending-${invalidation}`, invalidation === 'forget'
        ? { kind: 'messages', messageKeys: memory.provenance.messageKeys }
        : { kind: 'source', sourceId: memory.provenance.sourceRefs[0]!.sourceId, throughEpoch: memory.provenance.sourceRefs[0]!.sourceEpoch },
      invalidation === 'revoke' ? 'revoke' : 'forget');
    };
    const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'cancelled'); assert.equal(s.transport.sent.length, 0);
    assert.equal(Object.values(s.f.repository.read().tasks).filter(task => task.kind === 'experience').length, 0);
  });
}

test('recent assistant history with pending-refresh dependencies still reaches a chat reply', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, digest); s.llm.put('reply', reply);
  assert.equal((await s.pipeline.run(s.replyId)).state, 'completed');
  const next = await s.f.admit({ message_id: '3', message: [{ type: 'text', data: { text: '小忆 有大概时间么？' } }] });
  assert.ok(next.status === 'accepted' && next.replyId);
  s.llm.onCall = async model => {
    if (model === 'router') await s.f.repository.transact({ kind: 'metadata', fence: s.f.repository.fence }, draft => {
      draft.memories[draft.activeMemory[s.memoryId!]!]!.freshness = 'pending_refresh';
    });
  };
  s.llm.put('router', { text: '{"mode":"chat"}' });
  s.llm.put('reply', data => {
    const recent = data.recent as { role: string; freshness: string }[];
    assert.ok(recent.some(item => item.role === 'assistant' && item.freshness === 'pending_refresh'));
    return { text: '旧摘要仍可参考，具体时间尚不确定。' };
  });
  const actual = new StageCaller(s.llm);
  const caller: Pick<StageCaller, 'text' | 'structured'> = {
    async text(stage, system, data, ctx) {
      const finalFraming = estimateTextTokens(system) + estimateTextTokens(JSON.stringify(data))
        + ctx.snapshot.budgets.evidenceMaxTokens + 8192 + ctx.snapshot.routes.reply.maxOutputTokens;
      assert.ok(ctx.budget.replyTokenReserve >= finalFraming, 'fresh-to-pending metadata growth is reserved before nonreply calls');
      return actual.text(stage, system, data, ctx);
    },
    async structured<T>(stage: Stage, system: string, data: unknown, parser: SchemaParser<T>, ctx: CallContext): Promise<T> {
      const result = await actual.structured(stage, system, data, parser, ctx);
      ctx.budget.reservedTokens = ctx.budget.maxReservedTokens - ctx.budget.replyTokenReserve;
      return result;
    },
  };
  const pipeline = new OnlinePipeline(s.f.repository, s.policy, s.recall, caller, s.outbox, { signal: s.abort.signal, now: () => s.f.now });
  const result = await pipeline.run(next.replyId);
  assert.equal(result.state, 'completed'); assert.equal(s.transport.sent.length, 2);
  assert.ok(result.provenance.dependencyVersions.some(dep => dep.memoryId === s.memoryId));
});

test('citation subset cannot shrink dependencies already supplied to recall or router recent history', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, noEvidenceDigest); s.llm.put('reply', { text: '谨慎回答。' });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed');
  assert.ok(result.provenance.dependencyVersions.some(dep => dep.memoryId === s.memoryId));
  assert.equal(result.provenance.messageKeys.length, 2);
});

test('router malformed output repairs only router once then degrades to recall without provider fallback', async () => {
  const reports: [string, string][] = [];
  const s = await fixture(true, {}, (component, code) => {
    reports.push([component, code]); throw new Error('broken diagnostic sink');
  });
  s.llm.put('router', { text: 'bad' }, { text: '{"mode":"shell","bankId":"private"}' });
  s.llm.put('recall', plan, digest); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'router', 'recall', 'recall', 'reply']);
  assert.ok(result.stageErrors?.includes('router:invalid-structured-output'));
  assert.deepEqual(reports, [['llm', 'router:invalid-structured-output'], ['llm', 'router:invalid-structured-output'],
    ['online', 'router:invalid-structured-output']]);
});

test('recall planning failure uses bounded literal query, not model-specified bank or document IDs', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"recall"}' });
  s.llm.put('recall', { text: '{"queries":["红茶"],"docIds":["private"]}' }, { text: 'not JSON' }, digest); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.match(s.transport.sent.join(''), /红茶/);
  assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'recall', 'reply']);
});

test('empty model time range is repaired in recall planning then falls back to a literal query', async () => {
  const s = await fixture(true);
  const invalid = { text: '{"queries":["红茶"],"timeRange":{}}' };
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', invalid, invalid, digest); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.match(s.transport.sent.join(''), /红茶/);
  assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'recall', 'reply']);
  assert.ok(result.stageErrors?.includes('recall:invalid-structured-output'));
});

test('fabricated digest citation gets one same-recall repair then raw evidence remains usable', async () => {
  const s = await fixture(true);
  const fake = { text: '{"summary":"fake","evidenceIds":["forged"],"quotes":[]}' };
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, fake, fake); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.ok(result.stageErrors?.includes('recall:invalid-structured-output'));
  assert.match(s.transport.sent.join(''), /红茶/);
});

test('reflect requests missing questions but at most three recall rounds use recall, never a sixth model', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"reflect"}' }); s.llm.put('recall', plan, digest, plan, digest, plan, digest);
  const reflect = (data: Record<string, unknown>): Output => ({ text: JSON.stringify({
    ...JSON.parse(digest(data).text) as Record<string, unknown>, needsMoreEvidence: true, missingQuestions: ['还有其它偏好吗？'],
  }) });
  s.llm.put('reflect', reflect, reflect, reflect); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed');
  assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'reflect', 'recall', 'recall', 'reflect', 'recall', 'recall', 'reflect', 'reply']);
  assert.equal(s.llm.calls.length, 11); assert.equal(s.models().includes('retain'), false);
});

test('reflect failure preserves recall evidence and still uses the independent reply route', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"reflect"}' }); s.llm.put('recall', plan, digest);
  s.llm.put('reflect', { text: 'bad' }, { text: 'bad' }); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.ok(result.stageErrors?.includes('reflect:invalid-structured-output'));
  assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'reflect', 'reflect', 'reply']);
});

for (const failure of ['incomplete', 'fake-citation'] as const) {
  test(`reply ${failure} never persists a sendable partial or creates experience`, async () => {
    const reports: [string, string][] = [];
    const s = await fixture(false, {}, (component, code) => {
      reports.push([component, code]); throw new Error('broken diagnostic sink');
    });
    s.llm.put('router', { text: '{"mode":"chat"}' });
    s.llm.put('reply', failure === 'incomplete' ? { text: 'partial', finish: 'max-tokens' } : { text: '伪引用 [[cite:not-provided]]' });
    const result = await s.pipeline.run(s.replyId);
    assert.equal(result.state, 'failed'); assert.equal(s.transport.sent.length, 0);
    assert.deepEqual(reports, failure === 'incomplete'
      ? [['llm', result.cancellationCode!], ['online', result.cancellationCode!]]
      : [['online', result.cancellationCode!]]);
    assert.equal(Object.keys(s.f.repository.read().segments).length, 0);
    assert.equal(Object.values(s.f.repository.read().tasks).filter(task => task.kind === 'experience').length, 0);
  });
}

test('config change while router is in flight cancels without quality degradation or later model/send', async () => {
  const s = await fixture(); s.llm.put('router', { text: '{"mode":"chat"}' });
  s.llm.onCall = async model => { if (model === 'router') await s.f.changeConfiguration(structuredClone(s.f.current.config)); };
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'cancelled'); assert.deepEqual(s.models(), ['router']); assert.equal(s.transport.sent.length, 0);
});

test('forgetting any actual prior input while reply is in flight prevents output and all experience compensation', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, digest); s.llm.put('reply', reply);
  s.llm.onCall = async model => {
    if (model !== 'reply') return;
    const prior = Object.values(s.f.repository.read().messages).find(message => message.messageId === '1')!;
    await s.f.repository.recordDeletion('forget-prior', { kind: 'messages', messageKeys: [prior.key] });
  };
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'cancelled'); assert.equal(s.transport.sent.length, 0);
  assert.equal(Object.values(s.f.repository.read().tasks).filter(task => task.kind === 'experience').length, 0);
});

test('budget of two calls preserves reply after router; retrieval is code-only and does not reset counts', async () => {
  const s = await fixture(true, { budgets: { onlineMaxLlmCalls: 2 } });
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('reply', reply);
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.deepEqual(s.models(), ['router', 'reply']);
  assert.match(s.transport.sent.join(''), /红茶/); assert.ok(result.stageErrors?.includes('recall:call-budget'));
});

test('normalized escaped synthesis still fits reply reservation after all nonreply capacity is consumed', async () => {
  const s = await fixture(true);
  s.llm.put('router', { text: '{"mode":"recall"}' });
  s.llm.put('recall', plan, data => {
    const id = (data.evidence as { evidenceId: string }[])[0]!.evidenceId;
    return { text: JSON.stringify({ summary: '\u0000'.repeat(1000), evidenceIds: Array(100).fill(id), quotes: [] }) };
  });
  s.llm.put('reply', data => {
    assert.equal((data.synthesis as { evidenceIds: string[] }).evidenceIds.length, 1, 'duplicate IDs are not forwarded');
    return { text: 'reservation survived' };
  });
  const actual = new StageCaller(s.llm); let captured: CallBudget | undefined;
  const wrapper: Pick<StageCaller, 'text' | 'structured'> = {
    text: actual.text.bind(actual),
    async structured<T>(stage: Stage, system: string, data: unknown, parser: SchemaParser<T>, ctx: CallContext): Promise<T> {
      const result = await actual.structured(stage, system, data, parser, ctx);
      if (stage === 'recall' && data !== null && typeof data === 'object' && 'evidence' in data) {
        // Model accumulated earlier legitimate input reservations at the exact nonreply ceiling.
        ctx.budget.reservedTokens = ctx.budget.maxReservedTokens - ctx.budget.replyTokenReserve; captured = ctx.budget;
      }
      return result;
    },
  };
  const pipeline = new OnlinePipeline(s.f.repository, s.policy, s.recall, wrapper, s.outbox, { signal: s.abort.signal, now: () => s.f.now });
  assert.equal((await pipeline.run(s.replyId)).state, 'completed');
  assert.ok(captured); assert.ok(captured.reservedTokens <= captured.maxReservedTokens);
  assert.equal(captured.calls, 4); assert.deepEqual(s.transport.sent, ['reservation survived']);
});

test('serialized synthesis overflow repairs only recall then falls back to raw evidence', async () => {
  const s = await fixture(true);
  const oversized: Script = data => ({ text: JSON.stringify({ summary: '\u0000'.repeat(2048),
    evidenceIds: (data.evidence as { evidenceId: string }[]).map(item => item.evidenceId), quotes: [] }) });
  s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan, oversized, { text: JSON.stringify({
    summary: '\u0000'.repeat(2048), evidenceIds: [], quotes: [] }) });
  s.llm.put('reply', data => { assert.equal(data.synthesis, null); return reply(data); });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'completed'); assert.ok(result.stageErrors?.includes('recall:invalid-structured-output'));
  assert.deepEqual(s.models(), ['router', 'recall', 'recall', 'recall', 'reply']);
});

test('complete output exceeding all-segment budget is a specific failed reply, not an authorization cancellation', async () => {
  const s = await fixture(false, { budgets: { sendCodePoints: 2, sendMaxSegments: 1 } });
  s.llm.put('router', { text: '{"mode":"chat"}' }); s.llm.put('reply', { text: 'ABCDE' });
  const result = await s.pipeline.run(s.replyId);
  assert.equal(result.state, 'failed'); assert.equal(result.cancellationCode, 'reply:outgoing-validation-failed');
  assert.ok(result.stageErrors?.includes('reply:outgoing-validation-failed')); assert.equal(s.transport.sent.length, 0);
  assert.equal(Object.keys(s.f.repository.read().segments).length, 0);
  assert.equal(Object.values(s.f.repository.read().tasks).filter(task => task.kind === 'experience').length, 0);
});

test('expired queued job cannot invoke a model, while same-job callers share one execution and never replay', async () => {
  const expired = await fixture(); expired.f.advance(120_001);
  assert.equal((await expired.pipeline.run(expired.replyId)).state, 'cancelled'); assert.equal(expired.llm.calls.length, 0);
  const s = await fixture(); s.llm.put('router', { text: '{"mode":"chat"}' }); s.llm.put('reply', { text: 'once' });
  const results = await Promise.all([s.pipeline.run(s.replyId), s.pipeline.run(s.replyId)]);
  assert.ok(results.every(result => result.state === 'completed')); assert.equal(s.transport.sent.length, 1);
  await s.pipeline.run(s.replyId); assert.equal(s.llm.calls.length, 2); assert.equal(s.transport.sent.length, 1);
});

test('retrieval authorization/read ambiguity is fatal, not a quality fallback with stale evidence', async () => {
  const s = await fixture(true); s.llm.put('router', { text: '{"mode":"recall"}' }); s.llm.put('recall', plan);
  const pipeline = new OnlinePipeline(s.f.repository, s.policy, { retrieve: async () => { throw new RecallError('recall-authorization-or-read-failed'); } },
    new StageCaller(s.llm), s.outbox, { signal: s.abort.signal, now: () => s.f.now });
  const result = await pipeline.run(s.replyId);
  assert.equal(result.state, 'cancelled'); assert.deepEqual(s.models(), ['router', 'recall']); assert.equal(s.transport.sent.length, 0);
});
