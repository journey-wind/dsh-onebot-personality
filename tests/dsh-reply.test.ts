import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { Message } from '@deepseek-ai/cordis';
import type { Agent, AgentHandle, CreateAgentOptions, ResumeAgentOptions } from '@deepseek-ai/dsh-agent';
import {
  createAssistantMessage, createToolResultMessage, createUserMessage, MessageId, ToolCallId,
} from '@deepseek-ai/dsh-llm';
import type { AssistantStreamRecord, ContentBlock, GenerateOptions, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm';
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence';
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools';
import type { PreToolDecision, ToolDispatchExecution, ToolExecutionResult, ToolExecutionToken } from '@deepseek-ai/dsh-tools';
import { parseConfig, selectPersonality, STAGES } from '../src/config.js';
import { CallBudget } from '../src/llm/calls.js';
import type { CallContext } from '../src/llm/calls.js';
import { createSnapshot, inheritRoute } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import {
  installDshReplyHost, readCompletedReply, readStoredSession,
} from '../src/llm/dsh-reply.js';
import type { GenerateDshReply } from '../src/llm/dsh-reply.js';

const sessionId = SessionId('onebot-personality-test');
const signal = () => new AbortController().signal;
const source = { provider: 'mock', model: 'reply' };

function runtimeContext(): UserMessage {
  // Runtime-context is supplied by agent-loop in production. Its source union is
  // merge-extensible, while that implementation package is not a test dependency.
  const contextSource = {
    kind: 'runtime-context', form: 'snapshot',
    sections: [{ name: 'working-directory:current', text: 'Current working directory: test' }],
  } as unknown as UserMessage['source'];
  return createUserMessage({ content: [{ type: 'text', text: 'Host runtime context' }], source: contextSource });
}

function stream(blocks: readonly ContentBlock[], finish: 'stop' | 'tool-calls' | 'max-tokens' = 'stop'): AssistantStreamRecord[] {
  const records: AssistantStreamRecord[] = blocks.map((block, index) => ({
    type: 'chunk', time: 1, chunk: { type: 'block-end', index, block },
  }));
  records.push({ type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: finish } } });
  return records;
}

function history(options: {
  final?: readonly ContentBlock[];
  finish?: 'stop' | 'max-tokens';
  extraUser?: boolean;
  interrupted?: boolean;
  omitToolResult?: boolean;
} = {}) {
  const session = Session.create(sessionId);
  const events: SessionEvent[] = [];
  const prompt = createUserMessage({ content: [{ type: 'text', text: 'Find the answer' }], source: { kind: 'user' } });
  const record = (event: SessionEvent) => { events.push(event); };
  record(session.append('turn/start', { turn: 1 }));
  record(session.append('step/start', { turn: 1, step: 1 }));
  record(session.append('user/message', prompt, { surfaceOp: 'append' }));
  record(session.append('user/message', runtimeContext(), { surfaceOp: 'append' }));
  const callId = ToolCallId('lookup-1');
  const tool: ContentBlock = { type: 'tool-call', id: callId, name: 'lookup', arguments: '{"query":"answer"}' };
  const intermediate: ContentBlock[] = [{ type: 'text', text: 'Looking it up, not the final answer.' }, tool];
  record(session.append('assistant/message', {
    turn: 1, step: 1, message: createAssistantMessage({ content: intermediate, source }),
    stream: stream(intermediate, 'tool-calls'),
  }, { surfaceOp: 'append' }));
  record(session.append('tool/call', { turn: 1, step: 1, callId, name: 'lookup', arguments: tool.arguments }));
  if (!options.omitToolResult) record(session.append('tool/result', {
    turn: 1, step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text: '42' }], isError: false }),
  }, { surfaceOp: 'append' }));
  record(session.append('step/end', { turn: 1, step: 1 }));
  record(session.append('step/start', { turn: 1, step: 2 }));
  if (options.extraUser) record(session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Unrelated human input' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' }));
  // A recoverable earlier failed attempt must not poison the final successful reply.
  record(session.append('assistant/attempt', { turn: 1, step: 2, stream: [] }));
  const final = options.final ?? [{ type: 'text', text: 'The answer is 42.' }];
  record(session.append('assistant/message', {
    turn: 1, step: 2, message: createAssistantMessage({ content: final, source }),
    stream: stream(final, options.finish ?? 'stop'),
    ...(options.interrupted ? { interrupted: true as const } : {}),
  }, { surfaceOp: 'append' }));
  record(session.append('step/end', { turn: 1, step: 2 }));
  record(session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  return { events, prompt, header: session.header };
}

function readHandle(header: SessionHeader, read: SessionHandle['read'], close: () => Promise<void>): SessionHandle {
  return {
    id: header.id, header, inheritedEventCount: SessionLogOffset(0), access: 'read', read, close,
    append: async () => { throw new Error('Read-only handle must never append'); },
    flush: async () => { throw new Error('Read-only handle must never flush'); },
    [Symbol.asyncDispose]: close,
  };
}

function providePersistence(ctx: Context, open: SessionPersistence['open']) {
  // Only the public read seam is supplied: accidental reliance on stat().eventCount
  // fails immediately instead of being hidden by an overpowered persistence mock.
  ctx.provide('sessionPersistence', { open } as SessionPersistence);
}

test('readStoredSession pages through persisted events without stat eventCount and closes the read handle', async () => {
  const ctx = new Context();
  const session = Session.create(sessionId);
  const header = session.header;
  const events: SessionEvent[] = Array.from({ length: 1207 }, () => session.append('request/context', {
    provider: 'mock', model: 'reply', contextWindow: 1_000_000,
  }));
  const offsets: number[] = [];
  let closed = 0;
  providePersistence(ctx, async (id, access, options) => {
    assert.equal(id, sessionId); assert.equal(access, 'read'); assert.ok(options?.signal);
    return readHandle(header, async (offset = 0, length = events.length, options) => {
      assert.ok(options?.signal); offsets.push(offset);
      return { eventState: 'shared-frozen', events: events.slice(offset, offset + length) };
    }, async () => { closed++; });
  });
  const result = await readStoredSession(ctx, sessionId, signal());
  assert.ok(result); assert.equal(result.header.id, sessionId);
  assert.equal(result.eventCount, events.length); assert.deepEqual(result.events, events);
  assert.ok(offsets.length >= 3, 'history must be read in bounded pages');
  assert.equal(offsets[0], 0);
  assert.ok(offsets.some(offset => offset > 0 && offset < events.length));
  assert.equal(closed, 1);
});

test('readStoredSession returns undefined only for explicit not-found, not for an open error', async () => {
  const missing = new Context();
  providePersistence(missing, async () => { throw new SessionPersistenceNotFoundError(sessionId); });
  assert.equal(await readStoredSession(missing, sessionId, signal()), undefined);
  const broken = new Context();
  const failure = new Error('permission or storage failure');
  providePersistence(broken, async () => { throw failure; });
  await assert.rejects(readStoredSession(broken, sessionId, signal()), error => error === failure);
});

test('readStoredSession propagates read errors and still closes its handle', async () => {
  const ctx = new Context(); const { header } = history();
  const failure = new Error('invalid durable log'); let closed = 0;
  providePersistence(ctx, async () => readHandle(header, async () => { throw failure; }, async () => { closed++; }));
  await assert.rejects(readStoredSession(ctx, sessionId, signal()), error => error === failure);
  assert.equal(closed, 1);
});

test('readStoredSession closes an acquired handle when cancellation occurs during read', async () => {
  const ctx = new Context(); const { events, header } = history();
  const abort = new AbortController(); let closed = 0;
  providePersistence(ctx, async () => readHandle(header, async () => {
    abort.abort(new Error('test cancelled'));
    return { eventState: 'shared-frozen', events: events.slice(0, 1) };
  }, async () => { closed++; }));
  await assert.rejects(readStoredSession(ctx, sessionId, abort.signal));
  assert.equal(closed, 1);
});

test('readStoredSession does not hide close failures', async () => {
  const ctx = new Context(); const { header } = history(); const failure = new Error('close failed');
  providePersistence(ctx, async () => readHandle(header, async () => ({ eventState: 'shared-frozen', events: [] }), async () => { throw failure; }));
  await assert.rejects(readStoredSession(ctx, sessionId, signal()), error => error === failure);
});



test('installed host guards reject unowned reply agents but leave unrelated agents and LLM requests alone', async t => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose());
  installDshReplyHost(ctx);
  const fakeAgent = (id: string) => ({ id: SessionId(id) }) as Agent;
  let passed = 0;
  const preStep = (id: string) => ctx.waterfall('agent/pre-step', {
    agent: fakeAgent(id), messages: [], turn: 1, step: 1, signal: signal(),
  }, async () => { passed++; return { kind: 'enter' as const, messages: [] }; });
  assert.equal((await preStep('onebot-personality-unowned')).kind, 'reject');
  assert.equal((await preStep('ordinary-session')).kind, 'enter');
  assert.equal(passed, 1);
  const request = (id: string): GenerateOptions => ({
    sessionId: SessionId(id), provider: 'mock', model: 'reply', messages: [],
  });
  const collect = async (id: string) => {
    const chunks: StreamChunk[] = [];
    const output = ctx.waterfall('llm/stream', request(id), async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    for await (const chunk of output) chunks.push(chunk);
    return chunks;
  };
  await assert.rejects(collect('onebot-personality-unowned'), /dsh-unowned-request/);
  assert.equal((await collect('ordinary-session')).length, 1);
});

function callContext(workspaceRoot: string, options: { maxSteps?: number; allowedTools?: string[]; agentPreset?: string } = {}): CallContext {
  const config = parseConfig({ replyExecution: { backend: 'dsh-session', workspaceRoot, maxSteps: options.maxSteps ?? 4,
    agentPreset: options.agentPreset ?? '' },
    personalities: [{ id: 'assistant-main', name: '小忆', systemPrompt: 'test', allowedTools: options.allowedTools ?? ['lookup'] }],
  });
  const persona = selectPersonality(config, 'private', '200');
  const routes = Object.fromEntries(STAGES.map(stage => [stage,
    inheritRoute(persona.models[stage], config.models[stage], { provider: 'mock', model: 'reply' }, stage),
  ])) as FiveRoutes;
  return {
    snapshot: createSnapshot(config, persona, routes, 'test-config'),
    budget: new CallBudget(Date.now() + 30_000, 12, 10_000_000),
    signal: signal(), authorize: async () => {}, validateLive: () => true,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
interface ToolProbe {
  agent: Agent;
  execute(name: string, options?: {
    parent?: ToolExecutionToken;
    agent?: Agent;
    callerSignal?: AbortSignal;
    policy?: () => Promise<PreToolDecision>;
    afterAdmission?: () => void;
    body?: (exec: ToolDispatchExecution) => Promise<ToolExecutionResult>;
  }): Promise<ToolExecutionResult>;
}
interface GeneratorOptions {
  diagnostics?: Pick<CallContext, 'replyId' | 'reportError' | 'diagnosticOptions'>;
  providerError?: unknown;
  setupFailure?: { step: 'checkpoint-prepare' | 'history-read' | 'intent-record' | 'agent-create' | 'agent-resume' | 'agent-tools' | 'agent-prompt' | 'workspace-attach'; error: unknown };
  maxSteps?: number;
  maxCalls?: number;
  allowedTools?: string[];
  agentPreset?: string;
  presetService?: 'missing' | 'resolve-failure' | 'mount-failure';
  flush?: 'false' | 'throw';
  persistedMetadata?: boolean;
  omitPersistedTurnEnd?: boolean;
  titleDuringReply?: boolean;
  titleFailure?: boolean;
  replyRequest?: Partial<GenerateOptions>;
  opening?: ReturnType<typeof deferred<void>>;
  toolProbe?: (probe: ToolProbe) => Promise<void>;
}

/** Real Cordis waterfall/listener delivery with only the Agent driver and I/O mocked. */
async function generatorFixture(finalText = 'Final result.', fixture: GeneratorOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'onebot-dsh-reply-test-'));
  const ctx = new Context();
  const stored = new Map<string, { header: SessionHeader; events: SessionEvent[] }>();
  const operations: string[] = [];
  const flushCounts: { live: number; persisted: number }[] = [];
  let createCount = 0; let resumeCount = 0; let dispatchCount = 0; let completed: number | undefined;
  let bodyCount = 0; let policyCount = 0; let cancelCount = 0;
  const driverErrors: unknown[] = [];
  let authorized = true;
  const taskAbort = new AbortController();
  const openingStarted = deferred<void>();
  const provide = (name: string, service: unknown) => { ctx.provide(name, service); };
  const failSetup = (step: NonNullable<GeneratorOptions['setupFailure']>['step']) => {
    if (fixture.setupFailure?.step === step) throw fixture.setupFailure.error;
  };
  provide('llm', {}); provide('agentLoop', {});
  const toolGuards: Parameters<Context['tools']['guard']>[0][] = [];
  let allowedTools: readonly string[] = [];
  const registeredTools = new Set(['lookup']);
  if (fixture.presetService !== 'missing') provide('agentPresets', {
    resolve: async (id: string) => {
      operations.push(`preset-resolve:${id}`);
      if (fixture.presetService === 'resolve-failure') throw new Error('Unknown preset');
      return { id };
    },
    mount: async (agentCtx: Context, id: string) => {
      assert.equal(agentCtx, ctx);
      operations.push(`preset-mount:${id}`);
      if (fixture.presetService === 'mount-failure') throw new Error('Preset mount failed');
      for (const name of ['read', 'write', 'edit', 'pwsh', 'glob', 'grep', 'job_list', 'job_output', 'job_kill']) registeredTools.add(name);
      return { id };
    },
  });
  provide('tools', {
    restrict: (filter: { allow: readonly string[] }) => {
      failSetup('agent-tools');
      for (const name of filter.allow) assert.ok(registeredTools.has(name), `Unknown global tool: ${name}`);
      operations.push('tools-restrict'); allowedTools = filter.allow;
      return () => { operations.push('tools-unrestrict'); };
    },
    guard: (guard: Parameters<Context['tools']['guard']>[0]) => {
      toolGuards.push(guard);
      return () => { const index = toolGuards.indexOf(guard); if (index >= 0) toolGuards.splice(index, 1); };
    },
  });
  const prompts: string[] = [];
  provide('systemPrompt', { section: (section: { text: string }) => {
    failSetup('agent-prompt'); prompts.push(section.text);
    return () => { prompts.splice(prompts.indexOf(section.text), 1); };
  } });
  provide('workspaceRegistry', { create: async (path: string) => ({ path, attachSession: async () => { failSetup('workspace-attach'); } }) });
  providePersistence(ctx, async (id, access) => {
    failSetup('history-read');
    assert.equal(access, 'read'); const row = stored.get(id);
    if (!row) throw new SessionPersistenceNotFoundError(id);
    return readHandle(row.header, async (offset = 0, length = 512) => ({
      eventState: 'shared-frozen', events: row.events.slice(offset, offset + length),
    }), async () => { operations.push('read-close'); });
  });
  const live = new Map<string, Agent>();
  const handles = new Map<string, AgentHandle>();
  const lifecycleSignals: (AbortSignal | undefined)[] = [];
  provide('sessions', {
    get: (id: string) => live.get(id)?.session,
    flush: async (session: Session) => {
      operations.push('flush');
      if (fixture.flush === 'throw') throw new Error('test flush failed');
      if (fixture.flush === 'false') return false;
      const events = [...session.snapshotEvents()];
      if (fixture.omitPersistedTurnEnd) {
        assert.equal(events.at(-1)?.type, 'turn/end');
        events.pop();
      }
      if (fixture.persistedMetadata) {
        const persisted = Session.create(session.id, events, session.header);
        persisted.append('request/context', { provider: 'mock', model: 'reply', contextWindow: 1_000_000 });
        events.push(...persisted.snapshotEvents().slice(events.length));
      }
      flushCounts.push({ live: session.seq, persisted: events.length });
      stored.set(session.id, { header: session.header, events });
      return true;
    },
  });

  async function make(options: CreateAgentOptions | ResumeAgentOptions): Promise<AgentHandle> {
    const id = 'sessionId' in options ? options.sessionId : options.resumeSessionId;
    const previous = stored.get(id);
    const session = Session.create(id, previous?.events, previous?.header ?? {
      version: 4, id, createdAt: Date.now(), isSeeded: false,
      ...('meta' in options ? options.meta : {}),
    });
    let pending: Promise<void> = Promise.resolve();
    const emit = (event: SessionEvent) => { ctx.emit('session/event', session, event); };
    let turnNumber = previous?.events.filter(event => event.type === 'turn/start').length ?? 0;
    const agentOptions = options.agentOptions ?? {};
    let phase: 'idle' | 'maintenance' | 'running' = 'idle';
    let queuedPrompt: UserMessage | undefined;
    let selection = { provider: agentOptions.provider ?? 'mock', model: agentOptions.model ?? 'reply',
      ...(agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: agentOptions.reasoningEffort }) };
    const start = (prompt: UserMessage) => {
      phase = 'running'; turnNumber++;
      pending = drive(prompt).catch(error => {
        driverErrors.push(error);
        emit(session.append('turn/end', { turn: turnNumber, reason: {
          kind: 'error', error: { message: String(error), code: 'UNKNOWN' },
        } }));
      }).finally(() => { phase = 'idle'; });
    };
    const agent = {
      id, session, ctx, options: agentOptions, inbox: { nextTurn: [], nextStep: [] },
      get status() { return phase === 'running' ? 'running' : 'idle'; },
      model: {
        current: () => selection,
        select: (next: typeof selection) => {
          selection = next;
          // Installed rc.3 declarations predate the current Host's model-selection event.
          (session.append as unknown as (type: 'model/selection', data: typeof selection) => unknown)('model/selection', next);
        },
      },
      cancel: () => { cancelCount++; },
      whenIdle: async () => {
        let observed: Promise<void>;
        do { await (observed = pending); } while (observed !== pending);
      },
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => {
        if (phase !== 'idle') throw new Error(`agent "${id}" already has active work`);
        phase = 'maintenance';
        const done = deferred<void>(); pending = done.promise;
        return (async () => {
          try { await task(signal()); }
          finally {
            phase = 'idle';
            if (queuedPrompt) { const prompt = queuedPrompt; queuedPrompt = undefined; start(prompt); }
            done.resolve();
          }
        })();
      },
      followup: (prompt: UserMessage) => {
        if (phase === 'maintenance') queuedPrompt = prompt;
        else start(prompt);
      },
    } as unknown as Agent;
    const success = (): ToolExecutionResult => ({ isError: false, value: 'done', content: [{ type: 'text', text: 'done' }] });
    const execute: ToolProbe['execute'] = async (name, execOptions = {}) => {
      const callId = ToolCallId(`probe-${turnNumber}-${bodyCount}-${policyCount}`);
      const exec: ToolDispatchExecution = {
        callId, rootCallId: callId, token: Symbol('mock-registry-token') as ToolExecutionToken,
        name, arguments: {}, agent: execOptions.agent ?? agent,
        signal: execOptions.callerSignal ?? signal(),
        ...(execOptions.parent === undefined ? {} : { parent: execOptions.parent }),
      };
      const decision = await ctx.waterfall('tools/pre-execute', exec, async (): Promise<PreToolDecision> => {
        policyCount++; return execOptions.policy ? execOptions.policy() : { kind: 'allow' };
      });
      if (decision.kind !== 'allow') return {
        isError: true, error: { message: decision.kind === 'deny' ? decision.reason : decision.kind },
        content: [{ type: 'text', text: 'Host tool policy refused' }],
      };
      for (const guard of toolGuards) {
        const reason = guard(exec);
        if (reason) return { isError: true, error: { message: reason }, content: [{ type: 'text', text: reason }] };
      }
      execOptions.afterAdmission?.();
      return ctx.waterfall('tools/execute', exec, async () => {
        bodyCount++; operations.push(`body:${name}`);
        return execOptions.body ? execOptions.body(exec) : success();
      });
    };

    async function drive(prompt: UserMessage): Promise<void> {
      emit(session.append('turn/start', { turn: turnNumber }));
      const callId = ToolCallId(`tool-${turnNumber}`);
      for (let step = 1; step <= 2; step++) {
        const messages = step === 1 ? [prompt] : [];
        const decision = await ctx.waterfall('agent/pre-step', {
          agent, messages, turn: turnNumber, step, signal: signal(),
        }, async () => ({ kind: 'enter' as const, messages: [...messages, runtimeContext()] }));
        assert.equal(decision.kind, 'enter', 'the owned tool-followup step must be admitted');
        if (decision.kind !== 'enter') throw new Error('unexpected pre-step rejection');
        emit(session.append('step/start', { turn: turnNumber, step }));
        for (const message of decision.messages) emit(session.append('user/message', message, { surfaceOp: 'append' }));
        emit(session.append('request/context', { provider: 'mock', model: 'reply', contextWindow: 1_000_000 }));
        const blocks: ContentBlock[] = step === 1
          ? [{ type: 'tool-call', id: callId, name: 'lookup', arguments: '{}' }]
          : [{ type: 'text', text: finalText }];
        const chunks: StreamChunk[] = blocks.map((block, index) => ({ type: 'block-end', index, block }));
        chunks.push({ type: 'finish', reason: { kind: step === 1 ? 'tool-calls' : 'stop' } });
        const config = await ctx.waterfall('agent/request', { agent, turn: turnNumber, step, signal: signal() },
          async () => ({ ...selection, maxTokens: agentOptions.maxTokens ?? 1536 }));
        const request: GenerateOptions = {
          ...config,
          sessionId: id, messages: [{ role: 'user', content: [{ type: 'text', text: 'request' }] }],
          tools: [{ name: 'lookup', description: 'Mock lookup', parameters: { type: 'object', properties: {} } }],
          ...fixture.replyRequest,
        };
        const output = ctx.waterfall('llm/stream', request, async function* () {
          dispatchCount++;
          if (fixture.providerError !== undefined) throw fixture.providerError;
          if (fixture.titleDuringReply && step === 1) {
            // Match Host behavior: an auxiliary request on the same session while
            // the reply stream is in flight, with independent route/output controls.
            const title = ctx.waterfall('llm/stream', {
              ...request, purpose: 'session-title', model: 'title-model', maxTokens: 32,
            }, async function* (): AsyncIterable<StreamChunk> {
              operations.push('title-dispatch');
              if (fixture.titleFailure) throw new Error('title provider failed');
              yield { type: 'finish', reason: { kind: 'stop' } };
            });
            try { for await (const _chunk of title) { /* Host owns title output. */ } }
            catch { operations.push('title-failed'); /* Host title errors do not fail the Agent turn. */ }
          }
          yield* chunks;
        });
        for await (const _chunk of output) { /* Consume the guarded stream as the real driver does. */ }
        emit(session.append('assistant/message', {
          turn: turnNumber, step, message: createAssistantMessage({ content: blocks, source }),
          stream: stream(blocks, step === 1 ? 'tool-calls' : 'stop'),
        }, { surfaceOp: 'append' }));
        if (step === 1) {
          emit(session.append('tool/call', { turn: turnNumber, step, callId, name: 'lookup', arguments: '{}' }));
          if (fixture.toolProbe) await fixture.toolProbe({ agent, execute });
          const result = await execute('lookup');
          emit(session.append('tool/result', {
            turn: turnNumber, step,
            message: createToolResultMessage({ callId, content: result.content, isError: result.isError }),
          }, { surfaceOp: 'append' }));
        }
        emit(session.append('step/end', { turn: turnNumber, step }));
      }
      emit(session.append('turn/end', { turn: turnNumber, reason: { kind: 'completed' } }));
    }
    openingStarted.resolve();
    if (fixture.opening) await fixture.opening.promise;
    const commit = await options.setup?.(ctx, agent); commit?.commit();
    live.set(id, agent);
    let disposed = false;
    const handle = { agent, dispose: async () => {
      if (disposed) return;
      disposed = true; operations.push('dispose'); await agent.whenIdle();
      stored.set(id, { header: session.header, events: [...session.snapshotEvents()] });
      if (live.get(id) === agent) live.delete(id);
    } };
    handles.set(id, handle); lifecycleSignals.push(options.signal);
    return handle;

  }
  provide('agents', {
    get: (id: string) => live.get(id),
    create: async (options: CreateAgentOptions) => { createCount++; failSetup('agent-create'); return make(options); },
    resume: async (options: ResumeAgentOptions) => { resumeCount++; failSetup('agent-resume'); return make(options); },
  });
  const generate: GenerateDshReply = installDshReplyHost(ctx).bind(ctx);
  const makeContext = (overrides: Partial<CallContext> = {}) => {
    const context = callContext(root, fixture);
    Object.assign(context, fixture.diagnostics);
    context.signal = taskAbort.signal;
    context.authorize = async () => { if (!authorized) throw new Error('test authorization revoked'); };
    context.validateLive = () => authorized;
    if (fixture.maxCalls !== undefined) context.budget = new CallBudget(Date.now() + 30_000, fixture.maxCalls, 10_000_000);
    return Object.assign(context, overrides);
  };
  const conversation = { botId: '100', personalityId: 'assistant-main', conversationType: 'private' as const, conversationId: '200' };
  const run = (overrides: Partial<CallContext> = {}, system = 'Test persona') => {
    const context = makeContext(overrides);
    return generate({
    conversation: { botId: '100', personalityId: 'assistant-main', conversationType: 'private', conversationId: '200' },
    system, payload: { text: 'Find the answer' }, context,
    prepareSession: async () => {
      failSetup('checkpoint-prepare');
      return {
        previousEventCount: completed,
        recordIntent: async () => { failSetup('intent-record'); operations.push('intent'); },
        recordCompletion: async count => { operations.push('checkpoint'); completed = count; },
      };
    },
  });
  };
  return {
    ctx, run, operations, stored, flushCounts, driverErrors, taskAbort, openingStarted: openingStarted.promise,
    generate, conversation, makeContext, live, prompts, lifecycleSignals,
    waitForIdle: (overrides: Partial<CallContext> = {}) => generate.waitForIdle!(conversation, makeContext(overrides)),
    detach: async () => { for (const handle of handles.values()) await handle.dispose(); },
    guardCount: () => toolGuards.length,
    revoke: () => { authorized = false; },
    setPreviousEventCount: (count: number | undefined) => { completed = count; },
    allowedTools: () => allowedTools,
    counts: () => ({ createCount, resumeCount, dispatchCount, completed }),
    toolCounts: () => ({ bodyCount, policyCount, cancelCount }),
    cleanup: async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); },
  };
}

for (const step of ['checkpoint-prepare', 'history-read', 'intent-record', 'agent-create', 'agent-resume', 'agent-tools', 'agent-prompt', 'workspace-attach'] as const) {
  test(`setup diagnostic identifies ${step} without changing thrown error or dispatching a model`, async t => {
    const rows: import('../src/runtime/diagnostics.js').ErrorDiagnostic[] = [];
    const error = new Error('original setup failure');
    const options: GeneratorOptions = {
      diagnostics: { reportError: (_component, _code, details) => { if (details) rows.push(details); } },
    };
    const f = await generatorFixture('Final result.', options);
    t.after(f.cleanup);
    if (step === 'agent-resume') { await f.run(); await f.detach(); rows.length = 0; }
    const before = f.counts().dispatchCount;
    options.setupFailure = { step, error };
    await assert.rejects(f.run(), candidate => candidate === error);
    assert.equal(f.counts().dispatchCount, before);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.phase, 'dsh-setup');
    assert.equal(rows[0]!.setupStep, step);
    assert.equal(rows[0]!.stack, error.stack);
  });
}

test('DSH stream captures original provider diagnostics with reply context before the driver records failure', async t => {
  const rows: { code: string; details: import('../src/runtime/diagnostics.js').ErrorDiagnostic | undefined }[] = [];
  const f = await generatorFixture('Final result.', {
    providerError: Object.assign(new Error('HTTP 503 Bearer DSH_PRIVATE response={"text":"Find the answer"}'), {
      status: 503, cause: Object.assign(new Error('socket'), { code: 'ECONNREFUSED' }),
    }),
    diagnostics: { replyId: 'reply-dsh-1', diagnosticOptions: { includeStack: true },
      reportError: (_component, code, details) => { rows.push({ code, details }); } },
  });
  t.after(f.cleanup);
  await assert.rejects(f.run());
  const row = rows.find(entry => entry.details?.phase === 'dsh-stream'); assert.ok(row);
  assert.equal(row.code, 'reply:provider-or-authorization-error');
  assert.equal(row.details?.replyId, 'reply-dsh-1'); assert.equal(row.details?.stage, 'reply');
  assert.equal(row.details?.httpStatus, 503); assert.equal(row.details?.networkCode, 'ECONNREFUSED');
  assert.equal(row.details?.cancelled, false); assert.equal(row.details?.deadlineExceeded, false);
  assert.ok(row.details?.stack?.includes('DSH_PRIVATE'));
  assert.ok(row.details?.stack?.includes('Find the answer'));
  const nonStackFields = JSON.stringify(rows, (key, value: unknown) => key === 'stack' ? undefined : value);
  assert.ok(!nonStackFields.includes('DSH_PRIVATE'));
  assert.ok(!nonStackFields.includes('Find the answer'));
});

test('DSH response logger records only one final model text per turn through the existing exporter', async t => {
  const output = ' Final result.\n原始正文 %s ';
  const f = await generatorFixture(output, { titleDuringReply: true }); t.after(f.cleanup);
  const rows: Message[] = [];
  f.ctx.logger.exporter({ export: message => { rows.push(message); } });
  assert.equal(await f.run(), output);
  assert.equal(await f.run(), output);
  const responses = rows.filter(row => row.name === 'onebot-personality:reply');
  assert.equal(responses.length, 2);
  assert.deepEqual(responses.map(row => ({ type: row.type, args: row.args })), [
    { type: 'info', args: [output] }, { type: 'info', args: [output] },
  ]);
  assert.equal(f.counts().dispatchCount, 4);
});

test('DSH response logger failure does not alter the returned reply, checkpoint or model calls', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  f.ctx.logger.exporter({ export: message => {
    if (message.name === 'onebot-personality:reply') throw new Error('response logger failed');
  } });
  assert.equal(await f.run(), 'Final result.');
  assert.equal(f.counts().dispatchCount, 2);
  assert.ok(f.counts().completed! > 0);
  assert.equal(f.guardCount(), 0);
});

for (const failure of [{ omitPersistedTurnEnd: true }, { providerError: new Error('mock provider failed') }] as const) {
  test(`DSH rejected output has no response log: ${Object.keys(failure)[0]}`, async t => {
    const f = await generatorFixture('not a completed reply', failure); t.after(f.cleanup);
    const rows: Message[] = [];
    f.ctx.logger.exporter({ export: message => { rows.push(message); } });
    await assert.rejects(f.run());
    assert.deepEqual(rows.filter(row => row.name === 'onebot-personality:reply'), []);
  });
}

test('installed reply host looks up and reuses the same Agent for consecutive turns', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  assert.equal(await f.run(), 'Final result.');
  assert.deepEqual({ ...f.counts(), completed: undefined }, {
    createCount: 1, resumeCount: 0, dispatchCount: 4, completed: undefined,
  });
  assert.ok(f.counts().completed! > 0);
  assert.equal(f.operations.filter(operation => operation === 'checkpoint').length, 2);
  assert.equal(f.operations.filter(operation => operation === 'dispose').length, 0);
  assert.equal(f.live.size, 1);
  assert.equal(f.guardCount(), 0);
  assert.deepEqual(f.prompts, []);
  assert.equal(f.operations.filter(operation => operation === 'tools-unrestrict').length, 2);
});

for (const count of [undefined, 0, 1_000_000]) {
  test(`resume treats previous event count ${count} as diagnostic only`, async t => {
    const f = await generatorFixture(); t.after(f.cleanup);
    assert.equal(await f.run(), 'Final result.');
    await f.detach();
    const row = [...f.stored.values()][0]!;
    const metadata = Session.create(row.header.id, row.events, row.header);
    metadata.append('request/context', { provider: 'mock', model: 'reply', contextWindow: 1_000_000 });
    row.events = [...metadata.snapshotEvents()];
    f.setPreviousEventCount(count);
    assert.equal(await f.run(), 'Final result.');
    assert.equal(f.counts().createCount, 1);
    assert.equal(f.counts().resumeCount, 1);
    assert.equal(f.counts().dispatchCount, 4, 'only the new turn runs; old inputs are not replayed');
  });
}

test('missing stored history does not make a diagnostic count block creation of a new turn', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  f.setPreviousEventCount(123);
  assert.equal(await f.run(), 'Final result.');
  assert.equal(f.counts().createCount, 1);
});

test('post-flush metadata may change the persisted count without rejecting the final reply', async t => {
  const f = await generatorFixture('Final result.', { persistedMetadata: true }); t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  assert.notEqual(f.flushCounts[0]!.persisted, f.flushCounts[0]!.live);
  assert.equal(f.counts().completed, f.flushCounts[0]!.persisted, 'records the observed persisted count');
});

test('a lower persisted count still rejects an actually incomplete current turn', async t => {
  const f = await generatorFixture('Final result.', { omitPersistedTurnEnd: true }); t.after(f.cleanup);
  await assert.rejects(f.run(), /dsh-incomplete-turn/);
  assert.ok(f.flushCounts[0]!.persisted < f.flushCounts[0]!.live);
  assert.equal(f.counts().completed, f.flushCounts[0]!.persisted);
});

for (const titleFailure of [false, true]) {
  test(`concurrent Host title request (${titleFailure ? 'failed' : 'successful'}) cannot poison the reply or consume its call budget`, async t => {
    const f = await generatorFixture('Final result.', { titleDuringReply: true, titleFailure, maxCalls: 2 });
    t.after(f.cleanup);
    assert.equal(await f.run(), 'Final result.');
    assert.equal(f.operations.filter(operation => operation === 'title-dispatch').length, 1);
    assert.equal(f.operations.includes('title-failed'), titleFailure);
    assert.equal(f.counts().dispatchCount, 2);
    assert.equal(f.driverErrors.length, 0);
  });
}

test('reply requests without purpose still enforce the exact reply route', async t => {
  const f = await generatorFixture('Final result.', {
    replyRequest: { model: 'outside-snapshot' },
  });
  t.after(f.cleanup);
  await assert.rejects(f.run(), /dsh-request-outside-snapshot/);
  assert.equal(f.counts().dispatchCount, 0);
});

// Only Host-owned title generation bypasses the reply route guard.
for (const purpose of ['session-title'] as const) {
  test(`requests with purpose ${JSON.stringify(purpose)} bypass the reply route guard`, async t => {
    const f = await generatorFixture('Final result.', {
      replyRequest: { model: 'outside-snapshot', purpose },
    });
    t.after(f.cleanup);
    assert.equal(await f.run(), 'Final result.');
    assert.equal(f.counts().dispatchCount, 2);
    assert.equal(f.driverErrors.length, 0);
  });
}

test('stored workspace mismatch is still rejected independently of event counts', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  const row = [...f.stored.values()][0]!;
  row.header = { ...row.header, cwd: 'another-workspace' };
  f.setPreviousEventCount(undefined);
  await assert.rejects(f.run(), /dsh-history-unverified/);
  assert.equal(f.counts().resumeCount, 0);
});

test('generator records durable checkpoint before rejecting invalid final output, permitting next resume', async t => {
  const f = await generatorFixture('   '); t.after(f.cleanup);
  await assert.rejects(f.run());
  assert.ok(f.counts().completed! > 0, 'invalid output must not leave a missing durable checkpoint');
  assert.ok(f.operations.indexOf('flush') < f.operations.indexOf('checkpoint'));
  await assert.rejects(f.run());
  assert.equal(f.counts().resumeCount, 0, 'next turn reuses the same Agent without replaying input');
  assert.equal(f.operations.filter(operation => operation === 'checkpoint').length, 2);
});

// These probes execute the installed Cordis policy waterfalls. The mock registry
// invokes personality guards after pre-execute, matching DSH's monotonic gate.
test('tool execution delegates Host approval, preserves denials, and checks the exact owning Agent', async t => {
  const f = await generatorFixture('Final result.', { toolProbe: async ({ agent, execute }) => {
    const denied = await execute('lookup', { policy: async () => ({ kind: 'deny', reason: 'Host says no' }) });
    assert.equal(denied.isError, true);
    if (denied.isError) assert.equal(denied.error.message, 'Host says no');
    const foreign = { ...agent, id: SessionId('another-agent') } as Agent;
    await assert.rejects(execute('lookup', { agent: foreign }), /dsh-unowned-tool/);
  } });
  t.after(f.cleanup);
  // The ownership violation is retained as turn.failure even if a caller catches it.
  await assert.rejects(f.run(), /dsh-unowned-tool/);
  assert.equal(f.toolCounts().bodyCount, 1, 'only the driver-owned allowed lookup body executes');
  assert.ok(f.toolCounts().policyCount >= 2, 'the Host policy must run for normal owned calls');
});

test('personality allowlist applies to direct and PTC inner tools, allowing only the root PTC transport', async t => {
  const f = await generatorFixture('Final result.', { toolProbe: async ({ execute }) => {
    const parent = Symbol('ptc-transport') as ToolExecutionToken;
    const direct = await execute('delete_everything');
    assert.equal(direct.isError, true);
    const inner = await execute('delete_everything', { parent });
    assert.equal(inner.isError, true);
    const nestedTransport = await execute(RUN_CODE_NAME, { parent });
    assert.equal(nestedTransport.isError, true, 'a nested transport must not bypass the allowlist');
    assert.equal((await execute('lookup', { parent })).isError, false);
    assert.equal((await execute(RUN_CODE_NAME)).isError, false);
  } });
  t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  assert.deepEqual(f.allowedTools(), ['lookup']);
  assert.equal(f.toolCounts().bodyCount, 3, 'allowed inner tool, root transport, and normal lookup only');
});

test('explicit preset is mounted once and per-turn restrictions are refreshed on reuse', async t => {
  const names = ['read', 'write', 'edit', 'pwsh', 'glob', 'grep', 'job_list', 'job_output', 'job_kill'];
  const f = await generatorFixture('Final result.', { agentPreset: 'standard', allowedTools: names,
    toolProbe: async ({ execute }) => {
      assert.equal((await execute('read')).isError, false);
      assert.equal((await execute('pwsh')).isError, false);
      assert.equal((await execute('subagent')).isError, true);
    },
  });
  t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  assert.equal(await f.run(), 'Final result.');
  assert.deepEqual(f.allowedTools(), names);
  assert.equal(f.counts().createCount, 1);
  assert.equal(f.counts().resumeCount, 0);
  assert.deepEqual(f.operations.filter(op => op.startsWith('preset-') || op === 'tools-restrict'), [
    'preset-resolve:standard', 'preset-mount:standard', 'tools-restrict',
    'tools-restrict',
  ]);
});

test('an existing idle Agent retains its preset even when configured preset changes', async t => {
  const options: GeneratorOptions = {};
  const f = await generatorFixture('Final result.', options); t.after(f.cleanup);
  await f.run();
  const original = [...f.live.values()][0]!;
  options.agentPreset = 'not-installed'; options.presetService = 'resolve-failure';
  assert.equal(await f.run(), 'Final result.');
  assert.equal([...f.live.values()][0], original);
  assert.equal(f.operations.some(op => op.startsWith('preset-')), false);
  assert.equal(original.session.snapshotEvents().some(event => event.type === 'agent-preset/selected'), false);
});

for (const presetService of ['missing', 'resolve-failure', 'mount-failure'] as const) {
  test(`explicit preset ${presetService} fails without a model dispatch`, async t => {
    const f = await generatorFixture('Final result.', { agentPreset: 'standard', presetService });
    t.after(f.cleanup);
    await assert.rejects(f.run(), /dsh-reply-preset-unavailable|Unknown preset|Preset mount failed/);
    assert.equal(f.counts().dispatchCount, 0);
  });
}

test('plugin IDs are not expanded or silently ignored as tool names', async t => {
  const f = await generatorFixture('Final result.', { agentPreset: 'standard',
    allowedTools: ['compaction', 'tool-fs', 'persistent-shell'] });
  t.after(f.cleanup);
  await assert.rejects(f.run(), /Unknown global tool: compaction/);
  assert.equal(f.counts().dispatchCount, 0);
});

test('an empty personality allowlist denies both tools and the PTC transport', async t => {
  const f = await generatorFixture('Final result.', { allowedTools: [], toolProbe: async ({ execute }) => {
    assert.equal((await execute('lookup')).isError, true);
    assert.equal((await execute(RUN_CODE_NAME)).isError, true);
  } });
  t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  assert.equal(f.toolCounts().bodyCount, 0);
  assert.deepEqual(f.allowedTools(), []);
  assert.equal(f.operations.some(op => op.startsWith('preset-')), false, 'legacy configuration must not mount a preset');
});

test('authorization revoked while Host approval awaits prevents dispatch', async t => {
  const f = await generatorFixture('Final result.', { toolProbe: async ({ execute }) => {
    await assert.rejects(execute('lookup', { policy: async () => {
      await Promise.resolve(); f.revoke(); return { kind: 'allow' };
    } }), /authorization revoked/);
  } });
  t.after(f.cleanup);
  await assert.rejects(f.run(), /authorization revoked/);
  assert.equal(f.toolCounts().bodyCount, 0);
  assert.equal(f.counts().completed, undefined);
  assert.equal(f.operations.includes('checkpoint'), false);
});

test('tools/execute rechecks authorization after pre-execute and before invoking its body', async t => {
  const f = await generatorFixture('Final result.', { toolProbe: async ({ execute }) => {
    // Revoke after the full pre-execute waterfall and monotonic guards, so
    // only the around-dispatch tools/execute authorization can catch this.
    await assert.rejects(execute('lookup', { afterAdmission: () => f.revoke() }), /authorization revoked/);
  } });
  t.after(f.cleanup);
  await assert.rejects(f.run(), /authorization revoked/);
  assert.equal(f.toolCounts().bodyCount, 0);
});

test('tool body receives caller cancellation and restores the original signal', async t => {
  const f = await generatorFixture('Final result.', { toolProbe: async ({ execute }) => {
    const caller = new AbortController();
    let captured: ToolDispatchExecution | undefined;
    const result = await execute('lookup', { callerSignal: caller.signal, body: async exec => {
      captured = exec;
      assert.notEqual(exec.signal, caller.signal, 'reply guard must fuse the task lifetime');
      assert.equal(exec.signal.aborted, false);
      caller.abort(new Error('caller stopped'));
      assert.equal(exec.signal.aborted, true);
      await Promise.resolve();
      return { isError: false, value: null, content: [] };
    } });
    assert.equal(result.isError, false);
    assert.equal(captured?.signal, caller.signal, 'around-dispatch must restore the original signal');
  } });
  t.after(f.cleanup);
  assert.equal(await f.run(), 'Final result.');
  assert.equal(f.toolCounts().bodyCount, 2);
});

test('task cancellation drains the in-flight tool before releasing the turn', async t => {
  const entered = deferred<void>(); const release = deferred<void>();
  let bodySignal: AbortSignal | undefined;
  const f = await generatorFixture('Final result.', { toolProbe: async ({ execute }) => {
    await execute('lookup', { body: async exec => {
      bodySignal = exec.signal; entered.resolve(); await release.promise;
      return { isError: false, value: null, content: [] };
    } });
  } });
  t.after(f.cleanup);
  const running = f.run();
  const rejected = assert.rejects(running, /task stopped/);
  await entered.promise;
  f.taskAbort.abort(new Error('task stopped'));
  assert.equal(bodySignal?.aborted, true);
  let settled = false; void rejected.then(() => { settled = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, false, 'generator must not settle before tool body drains');
  release.resolve(); await rejected;
  assert.ok(f.toolCounts().cancelCount > 0);
  assert.equal(f.operations.includes('checkpoint'), false);
});

for (const [name, options, expected] of [
  ['Agent step limit', { maxSteps: 1 }, /dsh-step-budget/],
  ['shared LLM call budget', { maxCalls: 1 }, /call-budget/],
] as const) {
  test(`generator stops at the ${name} without dispatching another model request`, async t => {
    const f = await generatorFixture('Final result.', options); t.after(f.cleanup);
    await assert.rejects(f.run(), expected);
    assert.equal(f.counts().dispatchCount, 1);
    assert.equal(f.driverErrors.length, 1, 'driver records the guard error and converges to idle');
    assert.ok(f.counts().completed! > 0, 'the stopped but settled turn must still get a durable boundary');
    assert.equal(f.operations.filter(operation => operation === 'dispose').length, 0);
  });
}

test('same-session calls wait through Agent creation instead of failing busy', async t => {
  const opening = deferred<void>();
  const f = await generatorFixture('Final result.', { opening }); t.after(f.cleanup);
  const first = f.run(); await f.openingStarted;
  const second = f.run();
  assert.equal(f.counts().createCount, 1);
  opening.resolve();
  assert.deepEqual(await Promise.all([first, second]), ['Final result.', 'Final result.']);
  assert.equal(f.counts().createCount, 1);
  assert.equal(f.counts().resumeCount, 0);
  const events = [...f.live.values()][0]!.session.snapshotEvents();
  assert.deepEqual(events.filter(event => event.type === 'turn/start').map(event => event.data.turn), [1, 2]);
});

test('waitForIdle prepares one Agent without intent or prompt, and later calls find it in DSH', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  await f.waitForIdle();
  const original = [...f.live.values()][0]!;
  assert.equal(f.counts().createCount, 1);
  assert.equal(f.counts().dispatchCount, 0);
  assert.equal(f.operations.includes('intent'), false);
  assert.deepEqual(f.prompts, []);
  assert.equal(f.guardCount(), 0);
  assert.equal(await f.run(), 'Final result.');
  assert.equal([...f.live.values()][0], original);
  assert.equal(f.counts().createCount, 1);
});

test('waiting for an existing busy Agent is cancellable without cancelling its owner', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  await f.waitForIdle();
  const original = [...f.live.values()][0]!;
  const entered = deferred<void>(); const release = deferred<void>();
  const busy = { ...original, status: 'running', whenIdle: () => { entered.resolve(); return release.promise; } } as Agent;
  f.live.set(original.id, busy);
  const abort = new AbortController();
  const waiting = f.waitForIdle({ signal: abort.signal });
  const rejected = assert.rejects(waiting, /wait stopped/);
  await entered.promise;
  assert.equal(f.operations.includes('intent'), false);
  abort.abort(new Error('wait stopped')); await rejected;
  assert.equal(f.toolCounts().cancelCount, 0);
  f.live.set(original.id, original); release.resolve();
  assert.equal(await f.run(), 'Final result.');
});

test('generation waits for the DSH Agent and rechecks identity after it becomes idle', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  await f.waitForIdle();
  const original = [...f.live.values()][0]!;
  const entered = deferred<void>(); const release = deferred<void>();
  const busy = { ...original, status: 'running', whenIdle: () => { entered.resolve(); return release.promise; } } as Agent;
  f.live.set(original.id, busy);
  const running = f.run(); await entered.promise;
  assert.equal(f.counts().dispatchCount, 0);
  assert.equal(f.operations.includes('intent'), false);
  f.live.set(original.id, original); release.resolve();
  assert.equal(await running, 'Final result.');
  assert.equal(f.counts().createCount, 1);
});

test('finished-turn cancellation cannot poison the next turn and owned Agents dispose only on owner stop', async t => {
  const f = await generatorFixture(); t.after(f.cleanup);
  const first = new AbortController();
  assert.equal(await f.run({ signal: first.signal }, 'First prompt'), 'Final result.');
  first.abort(new Error('old turn stopped'));
  assert.equal(f.lifecycleSignals[0]?.aborted, false, 'Agent lifecycle does not capture the per-turn signal');
  assert.equal(await f.run({}, 'Second prompt'), 'Final result.');
  assert.equal(f.guardCount(), 0); assert.deepEqual(f.prompts, []);
  assert.equal(f.operations.includes('dispose'), false);
  await f.ctx.fiber.dispose();
  assert.equal(f.operations.filter(op => op === 'dispose').length, 1);
  assert.equal(f.live.size, 0);
});

for (const flush of ['false', 'throw'] as const) {
  test(`flush ${flush} does not record a completion checkpoint`, async t => {
    const f = await generatorFixture('Final result.', { flush }); t.after(f.cleanup);
    await assert.rejects(f.run(), flush === 'false' ? /dsh-flush-unverified/ : /test flush failed/);
    assert.equal(f.counts().completed, undefined);
    assert.equal(f.operations.includes('checkpoint'), false);
    assert.equal(f.operations.filter(operation => operation === 'dispose').length, 0);
  });
}
