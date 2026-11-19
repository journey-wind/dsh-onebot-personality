import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, ImageBlock, StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools';
import type { } from '@deepseek-ai/dsh-session';
import type { } from '@deepseek-ai/dsh-session-persistence';
import type { } from '@deepseek-ai/dsh-system-prompt';
import type { } from '@deepseek-ai/dsh-workspace';
import type { } from '@deepseek-ai/dsh-agent-preset-registry';
import { abortable, estimateNativeImageTokens, estimateTextTokens, StageError, reportCallFailure } from './calls.js';
import type { CallContext } from './calls.js';
import { fingerprint } from './routes.js';
import type { ReplyConversation } from './dsh-reply-identity.js';
import { DSH_REPLY_SESSION_PREFIX, dshReplySessionId } from './dsh-reply-identity.js';
import { readStoredSession, readCompletedReply } from './dsh-reply-history.js';
import { createResponseReporter, reportResponse } from '../runtime/response-log.js';
export { readStoredSession, readCompletedReply } from './dsh-reply-history.js';

type SetupStep = (step: string) => void;
async function ensureWorkspace(hostCtx: Context, root: string, personalityId: string, signal: AbortSignal, step: SetupStep) {
  step('workspace-directory');
  const path = join(root, personalityId + '-' + fingerprint(personalityId).slice(0, 16));
  signal.throwIfAborted();
  await mkdir(path, { recursive: true });
  signal.throwIfAborted();
  step('workspace-create');
  const workspace = await hostCtx.workspaceRegistry.create(path);
  signal.throwIfAborted();
  return workspace;
}

interface DshReplyCheckpoint {
  /** Last observed persisted count, for diagnostics only; never authorizes or blocks resume. */
  previousEventCount: number | undefined;
  recordIntent(): Promise<void>;
  /** Record the observed persisted count, not a claim that generation or delivery succeeded. */
  recordCompletion(eventCount: number): Promise<void>;
}
export interface DshReplyInput {
  conversation: ReplyConversation;
  system: string;
  payload: unknown;
  context: CallContext;
  prepareSession(sessionId: string, signal: AbortSignal): Promise<DshReplyCheckpoint>;
}
export interface GenerateDshReply {
  (input: DshReplyInput): Promise<string>;
  /** Prepare/find the DSH Agent and await quiescence without recording reply intent. */
  waitForIdle?(conversation: ReplyConversation, context: CallContext): Promise<void>;
}
type ReplyPrompt = ReturnType<typeof createUserMessage>;
export interface ActiveTurn {
  input: DshReplyInput;
  agent: AgentHandle['agent'];
  prompt: ReplyPrompt;
  signal: AbortSignal;
  turnNumber?: number;
  stepNumber?: number;
  steps: number;
  maxSteps: number;
  streamInFlight: boolean;
  outputBytes: number;
  /** Preserve the actual guard error when the loop records an error instead of throwing it. */
  failure?: StageError;
  /** An initial stream catch already captured the raw provider exception locally. */
  diagnosticReported?: boolean;
  deadlineAt?: number;
}

async function assertTurnLive(turn: ActiveTurn): Promise<void> {
  turn.signal.throwIfAborted();
  await abortable(turn.input.context.authorize(), turn.signal);
  turn.signal.throwIfAborted();
  if (turn.input.context.validateLive?.() !== true) throw new StageError('reply', 'authorization-invalid');
}
function fail(turn: ActiveTurn, code: string): never {
  const error = new StageError('reply', code);
  turn.failure ??= error;
  throw error;
}

async function openAgent(hostCtx: Context, ownerCtx: Context, context: CallContext,
  sessionId: SessionId, workspace: Awaited<ReturnType<typeof ensureWorkspace>>,
  lifetimeSignal: AbortSignal, signal: AbortSignal, step: SetupStep,
  own: (handle: AgentHandle) => void): Promise<Agent> {
  step('history-read');
  const stored = await readStoredSession(hostCtx, sessionId, signal);
  if (stored && (stored.header.id !== sessionId || stored.header.cwd !== workspace.path)) {
    throw new StageError('reply', 'dsh-history-unverified');
  }
  step('session-lookup');
  const agents = ownerCtx.get('agents');
  if (!agents) throw new StageError('reply', 'dsh-reply-host-unavailable');
  const agent = agents.get(sessionId);
  const session = hostCtx.sessions.get(sessionId);

  if (agent) {
    if (agent.session.header.id !== sessionId || agent.session.header.cwd !== workspace.path
      || session !== agent.session) throw new StageError('reply', 'dsh-history-unverified');
    // Existing Agents retain their actual composition, including a different preset.
    return agent;
  }
  const presetId = context.snapshot.replyExecution.agentPreset;
  const presets = presetId ? ownerCtx.get('agentPresets') : undefined;
  if (presetId) {
    step('agent-preset');
    if (!presets) throw new StageError('reply', 'dsh-reply-preset-unavailable');
    await presets.resolve(presetId);
    signal.throwIfAborted();
  }
  const route = context.snapshot.routes.reply;
  const agentStep = stored ? 'agent-resume' : 'agent-create';
  const setup: AgentSetup = async (agentCtx, created) => {
    if (presets) {
      step('agent-preset');
      await presets.mount(agentCtx, presetId);
      lifetimeSignal.throwIfAborted();
      const selected = created.session.snapshotEvents().findLast(event => event.type === 'agent-preset/selected');
      const recorded = selected?.type === 'agent-preset/selected'
        ? selected.data.agentPreset : created.session.header.agentPreset;
      if (recorded !== presetId) created.session.append('agent-preset/selected', { agentPreset: presetId });
    }
    step(agentStep);
  };
  const options = {
    agentOptions: {
      provider: route.provider, model: route.model, maxTokens: route.maxOutputTokens,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(route.reasoningEffort) }),
    }, setup, signal: lifetimeSignal,
  };
  signal.throwIfAborted();
  const opening = (async () => {
    step(agentStep);
    const handle = stored
      ? await agents.resume({ ...options, resumeSessionId: sessionId })
      : await agents.create({
        ...options, sessionId, meta: {
          cwd: workspace.path, ...(presetId ? { agentPreset: presetId } : {}),
        }
      });
    step(agentStep);
    try {
      step('history-verify');
      const loaded = handle.agent.session.snapshotEvents();
      const prefix = stored?.events ?? [];
      if (loaded.length < prefix.length || fingerprint(loaded.slice(0, prefix.length)) !== fingerprint(prefix)
        || loaded.slice(prefix.length).some(event => event.type === 'turn/start' || event.type === 'user/message')
        || handle.agent.inbox.nextTurn.length || handle.agent.inbox.nextStep.length) {
        throw new StageError('reply', 'dsh-history-unverified');
      }
      step('workspace-attach');
      await workspace.attachSession(sessionId);
      // Retain only the lifecycle disposer, never an Agent lookup cache.
      own(handle);
      return handle.agent;
    } catch (error) {
      try { await handle.dispose(); }
      catch (cleanupError) { step('agent-cleanup'); throw cleanupError; }
      throw error;
    }
  })();
  const ready = await opening;
  signal.throwIfAborted();
  return ready;

}

async function* guardedStream(turn: ActiveTurn, request: GenerateOptions,
  next: () => AsyncIterable<StreamChunk>, llm: Pick<Context['llm'], 'imageRequestTarget'>): AsyncIterable<StreamChunk> {
  if (turn.streamInFlight || !turn.steps) fail(turn, 'dsh-unowned-request');
  turn.streamInFlight = true;
  try {
    const call = turn.input.context; const route = call.snapshot.routes.reply;

    if (request.provider !== route.provider || request.model !== route.model
      || request.maxTokens !== route.maxOutputTokens || request.reasoningEffort !== route.reasoningEffort) {
      fail(turn, 'dsh-request-outside-snapshot');
    }
    await assertTurnLive(turn);
    const images = request.messages.flatMap(message => 'content' in message
      ? message.content.filter((block): block is ImageBlock => block.type === 'image' && !block.offloaded) : []);
    let visualInput = 0;
    try { visualInput = estimateNativeImageTokens(images, ref => llm.imageRequestTarget(route.provider, route.model, ref)); }
    catch { fail(turn, 'image-input-invalid'); }
    const estimated = estimateTextTokens(JSON.stringify({
      system: request.system,
      messages: request.messages, tools: request.tools ?? []
    })) + visualInput;
    const actual = turn.agent.session.requestContext();
    if (!actual || actual.provider !== route.provider || actual.model !== route.model
      || actual.contextWindow === undefined || estimated > call.snapshot.replyExecution.maxInputTokens
      || estimated + route.maxOutputTokens > actual.contextWindow) fail(turn, 'input-budget-or-context-unobservable');
    call.budget.assertAvailable('reply');
    if (call.beforeDispatch) await abortable(call.beforeDispatch('reply'), turn.signal);
    await assertTurnLive(turn);
    if (call.images?.length) call.assertImagesLive?.();
    call.budget.claim('reply');
    const textBytes = new Map<number, number>();
    for await (const chunk of next()) {
      turn.signal.throwIfAborted();
      if (chunk.type === 'text-delta') {
        const bytes = Buffer.byteLength(chunk.text, 'utf8');
        textBytes.set(chunk.index, (textBytes.get(chunk.index) ?? 0) + bytes);
        turn.outputBytes += bytes;
      } else if (chunk.type === 'block-end' && chunk.block.type === 'text') {
        turn.outputBytes += Math.max(0, Buffer.byteLength(chunk.block.text, 'utf8') - (textBytes.get(chunk.index) ?? 0));
      }
      if (turn.outputBytes > 131_072) fail(turn, 'output-byte-budget');
      // Tools are assembled, validated and executed by DSH's native tool pipeline.
      yield chunk;
    }
  } catch (error) {
    try {
      reportCallFailure(error, turn.input.context, {
        stage: 'reply', phase: 'dsh-stream', code: error instanceof StageError ? error.code : 'provider-or-authorization-error',
        deadlineAt: turn.deadlineAt ?? Math.min(turn.input.context.budget.deadlineAt, turn.input.context.deadlineAt ?? Infinity), signal: turn.signal,
        sensitiveTexts: [turn.input.system, JSON.stringify(turn.input.payload), JSON.stringify(request.messages), request.system ?? ''],
      });
    } catch { /* Diagnostic serialization must not replace the stream failure. */ }
    turn.diagnosticReported = true;
    if (error instanceof StageError) turn.failure ??= error;
    throw error;
  } finally {
    turn.streamInFlight = false;
  }
}

function installToolGuards(turn: ActiveTurn, active: Map<string, ActiveTurn>): () => void {
  const { agent } = turn;
  const check = async (executionAgent: typeof agent | undefined) => {
    if (executionAgent !== agent || active.get(agent.id) !== turn) fail(turn, 'dsh-unowned-tool');
    await assertTurnLive(turn);
    if (active.get(agent.id) !== turn) fail(turn, 'dsh-unowned-tool');
  };
  const unpre = agent.ctx.on('tools/pre-execute', async (exec, next) => {
    exec.signal.throwIfAborted(); await check(exec.agent);
    const decision = await next(); // Never bypass Host approval/permission policy.
    exec.signal.throwIfAborted(); await check(exec.agent);
    return decision;
  });
  const unexecute = agent.ctx.on('tools/execute', async (exec, next) => {
    await check(exec.agent);
    const original = exec.signal;
    exec.signal = AbortSignal.any([original, turn.signal]);
    try {
      exec.signal.throwIfAborted();
      return await next(); // Drain the body; do not abandon side effects with a raced Promise.
    } finally { exec.signal = original; }
  });
  return () => { unpre(); unexecute(); };
}

// Queue the whole prepare/turn/flush/cleanup window across all bindings of one Host.
const queues = new WeakMap<Map<string, ActiveTurn>, Map<string, Promise<void>>>();
async function queued<T>(tails: Map<string, Promise<void>>, id: string, signal: AbortSignal,
  run: () => Promise<T>): Promise<T> {
  const previous = tails.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  tails.set(id, tail);
  try {
    await abortable(previous, signal);
    signal.throwIfAborted();
    return await run();
  } finally {
    release();
    void tail.then(() => { if (tails.get(id) === tail) tails.delete(id); });
  }
}

function installTurn(turn: ActiveTurn, active: Map<string, ActiveTurn>, step: SetupStep): () => void {
  const removers: (() => void)[] = [];
  const cleanup = () => { for (const remove of removers.reverse()) remove(); };
  try {
    const { agent, input, signal } = turn;
    const allowed = new Set(input.context.snapshot.personality.allowedTools);
    step('agent-tools');
    removers.push(agent.ctx.tools.restrict({ allow: [...allowed] }));
    removers.push(agent.ctx.tools.guard(exec => {
      if (exec.agent !== agent || active.get(agent.id) !== turn || signal.aborted
        || input.context.validateLive?.() !== true) return 'OneBot reply authorization is no longer valid.';
      const transport = exec.name === RUN_CODE_NAME && !exec.parent && allowed.size > 0;
      return allowed.has(exec.name) || transport ? undefined : 'Tool is outside this personality allowlist.';
    }));
    step('agent-prompt');
    removers.push(agent.ctx.systemPrompt.section({
      name: 'onebot-personality:reply', order: 0,
      text: input.system, complete: true, interpolate: false
    }));
    removers.push(installToolGuards(turn, active));
    removers.push(agent.ctx.on('agent/request', async (request, next) => {
      const config = await next();
      if (request.agent !== agent || active.get(agent.id) !== turn) fail(turn, 'dsh-unowned-request');
      await assertTurnLive(turn);
      return { ...config, maxTokens: input.context.snapshot.routes.reply.maxOutputTokens };
    }));
    return cleanup;
  } catch (error) { cleanup(); throw error; }
}

export function createBoundDshReplyGenerator({ hostCtx, ownerCtx, active, hostSignal }: {
  hostCtx: Context; ownerCtx: Context; active: Map<string, ActiveTurn>; hostSignal: AbortSignal;
}): GenerateDshReply {
  const reportOutput = createResponseReporter(name => hostCtx.logger(name));
  const ownerLifetime = new AbortController();
  const disposers = new Set<AgentHandle['dispose']>();
  const boundSignal = AbortSignal.any([hostSignal, ownerLifetime.signal]);
  const pending = new Set<Promise<unknown>>();
  ownerCtx.effect(() => async () => {
    ownerLifetime.abort(new StageError('reply', 'dsh-reply-owner-stopped'));
    await Promise.allSettled([...pending]);
    const results = await Promise.allSettled([...disposers].map(dispose => dispose()));
    disposers.clear();
    const failed = results.filter(result => result.status === 'rejected');
    if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'DSH reply Agent cleanup failed');
  });
  let tails = queues.get(active);
  if (!tails) { tails = new Map(); queues.set(active, tails); }
  const queue = tails;
  const own = (handle: AgentHandle) => { disposers.add(handle.dispose); };
  const track = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation);
    void operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  };
  const requestSignal = (context: CallContext) => {
    boundSignal.throwIfAborted(); context.signal.throwIfAborted();
    const deadlineAt = Math.min(context.budget.deadlineAt, context.deadlineAt ?? Infinity,
      Date.now() + context.snapshot.routes.reply.timeoutMs);
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      const error = new StageError('reply', 'deadline');
      reportCallFailure(error, context, { stage: 'reply', phase: 'budget', code: 'deadline', deadlineAt });
      throw error;
    }
    return { deadlineAt, signal: AbortSignal.any([boundSignal, context.signal, AbortSignal.timeout(remaining)]) };
  };
  const prepare = async (conversation: ReplyConversation, context: CallContext, signal: AbortSignal, step: SetupStep) => {
    const workspace = await ensureWorkspace(hostCtx, context.snapshot.replyExecution.workspaceRoot,
      context.snapshot.personality.id, signal, step);
    return { workspace, sessionId: SessionId(dshReplySessionId(conversation, workspace.path)) };
  };
  const resolveIdle = async (context: CallContext, sessionId: SessionId,
    workspace: Awaited<ReturnType<typeof ensureWorkspace>>, signal: AbortSignal, step: SetupStep): Promise<Agent> => {
    for (; ;) {
      signal.throwIfAborted();
      step('authorize');
      await abortable(context.authorize(), signal);
      if (context.validateLive?.() !== true) throw new StageError('reply', 'authorization-invalid');
      const agent = await openAgent(hostCtx, ownerCtx, context, sessionId, workspace, boundSignal, signal, step, own);
      step('session-wait-idle');
      await abortable(agent.whenIdle(), signal);
      signal.throwIfAborted();
      const agents = ownerCtx.get('agents');
      if (!agents) {
        throw new StageError('reply', 'dsh-reply-host-unavailable');
      }
      if (agents.get(sessionId) !== agent) continue;
      if (hostCtx.sessions.get(sessionId) !== agent.session) throw new StageError('reply', 'dsh-history-unverified');
      await abortable(context.authorize(), signal);
      signal.throwIfAborted();
      if (context.validateLive?.() !== true) throw new StageError('reply', 'authorization-invalid');
      return agent;
    }
  };
  const generate: GenerateDshReply = input => track((async () => {
    const { context } = input; const route = context.snapshot.routes.reply;
    const { deadlineAt, signal } = requestSignal(context);
    const serialized = JSON.stringify(input.payload);
    if (serialized === undefined) throw new StageError('reply', 'non-json-input');
    const prompt = createUserMessage({ content: [{ type: 'text', text: serialized }, ...(context.images ?? [])], source: { kind: 'user' } });
    let setupStep = 'workspace-directory';
    const step: SetupStep = value => { setupStep = value; };
    let turn: ActiveTurn | undefined;
    try {
      const { workspace, sessionId } = await prepare(input.conversation, context, signal, step);
      
      return await queued(queue, sessionId, signal, async () => {
        let agent: Agent | undefined;
        let cleanup: (() => void) | undefined;
        let cancel: (() => void) | undefined;
        let submitted = false; let turnStartOffset = 0;
        try {
          step('checkpoint-prepare');
          const checkpoint = await input.prepareSession(sessionId, signal);
          for (; ;) {
            agent = await resolveIdle(context, sessionId, workspace, signal, step);
            // Only this synchronous acquisition error is retryable; callback failures are not.
            let maintenance: Promise<void>;
            try {
              maintenance = agent.runMaintenance(async maintenanceSignal => {
                signal.throwIfAborted(); maintenanceSignal.throwIfAborted();
                const agents = ownerCtx.get('agents');
                if (!agents) {
                  throw new StageError('reply', 'dsh-reply-host-unavailable');
                }
                if (agents.get(sessionId) !== agent) {
                  throw new StageError('reply', 'dsh-agent-replaced');
                }
                if (agent!.inbox.nextTurn.length || agent!.inbox.nextStep.length) throw new StageError('reply', 'dsh-history-unverified');
                step('authorize');
                await abortable(context.authorize(), signal);
                if (context.validateLive?.() !== true) throw new StageError('reply', 'authorization-invalid');
                step('intent-record'); await checkpoint.recordIntent();
                signal.throwIfAborted(); maintenanceSignal.throwIfAborted();
                turn = {
                  input, agent: agent!, prompt, signal, deadlineAt, steps: 0,
                  maxSteps: context.snapshot.replyExecution.maxSteps, streamInFlight: false, outputBytes: 0
                };
                active.set(sessionId, turn);
                cleanup = installTurn(turn, active, step);
                const model = (agent as Agent & {
                  model?: {
                    select(selection: {
                      provider: string; model: string; reasoningEffort?: ReturnType<typeof ReasoningEffortId>;
                    }): void
                  }
                }).model;
                if (!model || typeof model.select !== 'function') throw new StageError('reply', 'dsh-reply-host-incompatible');
                model.select({
                  provider: route.provider, model: route.model,
                  ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(route.reasoningEffort) })
                });
                await assertTurnLive(turn);
                step('turn-init');
                turnStartOffset = agent!.session.seq;
                cancel = () => { if (submitted && active.get(sessionId) === turn) agent!.cancel({ kind: 'hook', reason: 'onebot-reply-stopped' }); };
                signal.addEventListener('abort', cancel, { once: true });
                signal.throwIfAborted(); maintenanceSignal.throwIfAborted();
                submitted = true;
                agent!.followup(prompt);
              });
            } catch (error) {
              if (error instanceof Error && error.message === `agent "${agent.id}" already has active work`) continue;
              throw error;
            }
            await maintenance;
            break;
          }
          await abortable(agent.whenIdle(), signal);
          await assertTurnLive(turn!);
          if (!await hostCtx.sessions.flush(agent.session)) throw new StageError('reply', 'dsh-flush-unverified');
          const stored = await readStoredSession(hostCtx, sessionId, signal);
          if (!stored || stored.header.id !== sessionId || stored.header.cwd !== workspace.path) {
            throw new StageError('reply', 'dsh-checkpoint-unavailable');
          }
          await assertTurnLive(turn!);
          await checkpoint.recordCompletion(stored.eventCount);
          if (turn!.failure) throw turn!.failure;
          const output = readCompletedReply(stored.events.slice(turnStartOffset), prompt.id, hostCtx.logger('onebot-personality:reply-history'));
          reportResponse(reportOutput, 'reply', output);
          return output;
        } finally {
          // A cancelled waiter never cancels another caller. Once submitted, drain OUR work
          // with the guards still installed before releasing the same-session queue.
          try { if (submitted) await agent!.whenIdle(); }
          finally {
            if (cancel) signal.removeEventListener('abort', cancel);
            try { cleanup?.(); }
            finally { if (turn && active.get(sessionId) === turn) active.delete(sessionId); }
          }
        }
      });
    } catch (error) {
      if (!turn?.diagnosticReported) reportCallFailure(error, context, {
        stage: 'reply', phase: turn && setupStep === 'turn-init' ? 'dsh-turn' : 'dsh-setup', setupStep,
        code: error instanceof StageError ? error.code : setupStep.startsWith('workspace-') ? 'dsh-workspace-unavailable' : 'dsh-reply-runtime-error',
        deadlineAt, signal, sensitiveTexts: [input.system, serialized],
      });
      throw error;
    }
  })());
  generate.waitForIdle = (conversation, context) => track((async () => {
    const { signal, deadlineAt } = requestSignal(context);
    let setupStep = 'workspace-directory';
    const step: SetupStep = value => { setupStep = value; };
    try {
      step('authorize');
      await abortable(context.authorize(), signal);
      signal.throwIfAborted();
      if (context.validateLive?.() !== true) throw new StageError('reply', 'authorization-invalid');
      const { workspace, sessionId } = await prepare(conversation, context, signal, step);
      await queued(queue, sessionId, signal, async () => { await resolveIdle(context, sessionId, workspace, signal, step); });
    } catch (error) {
      reportCallFailure(error, context, {
        stage: 'reply', phase: 'dsh-setup', setupStep,
        code: error instanceof StageError ? error.code : 'dsh-reply-runtime-error', deadlineAt, signal
      });
      throw error;
    }
  })());
  return generate;
}

export interface OneBotDshReplyHost {
  readonly generation: symbol;
  bind(ownerCtx: Context): GenerateDshReply;
}
declare module '@deepseek-ai/cordis' { interface Context { onebotDshReplyHost: OneBotDshReplyHost } }

function installReplyGuards(hostCtx: Context, active: Map<string, ActiveTurn>, hostSignal: AbortSignal): void {
  hostCtx.on('agent/pre-step', async (request, next) => {
    const { agent } = request;

    if (!agent.id.startsWith(DSH_REPLY_SESSION_PREFIX)) return next();

    const turn = active.get(agent.id);
    if (!turn || turn.agent !== agent || hostSignal.aborted) return { kind: 'reject' };
    await assertTurnLive(turn);
    if (turn.steps >= turn.maxSteps) fail(turn, 'dsh-step-budget');
    if (turn.turnNumber !== undefined && turn.turnNumber !== request.turn) fail(turn, 'dsh-unowned-turn');
    if (turn.stepNumber !== undefined && request.step !== turn.stepNumber + 1) fail(turn, 'dsh-unowned-step');

    const decision = await next();
    if (decision.kind === 'reject') return decision;
    const ordinary = decision.messages.filter(message => message.source.kind === 'user');
    if (!turn.steps) {
      if (ordinary.length !== 1 || ordinary[0]?.id !== turn.prompt.id) fail(turn, 'dsh-prompt-mismatch');
    } else if (ordinary.length) fail(turn, 'dsh-unowned-input');
    await assertTurnLive(turn);
    turn.turnNumber = request.turn; turn.stepNumber = request.step; turn.steps++;
    return decision;
  });
  hostCtx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec.agent;
    if (!agent?.id.startsWith(DSH_REPLY_SESSION_PREFIX)) return next();
    if (active.get(agent.id)?.agent !== agent || hostSignal.aborted) {
      return { kind: 'deny', reason: 'OneBot reply has no active authorized turn.' };
    }
    return next();
  });
  hostCtx.on('tools/execute', async (exec, next) => {
    const agent = exec.agent;
    if (agent?.id.startsWith(DSH_REPLY_SESSION_PREFIX)
      && (active.get(agent.id)?.agent !== agent || hostSignal.aborted)) throw new StageError('reply', 'dsh-unowned-tool');
    return next();
  });
  hostCtx.on('llm/stream', (request, next) => {
    // Host title generation shares the session ID but owns its route, deadline and budget.
    // It is not an Agent reply step and must not mutate the active reply's failure/budget state.

    if (request.purpose === 'session-title') return next();

    const id = request.sessionId;
    if (!id?.startsWith(DSH_REPLY_SESSION_PREFIX)) return next();
    if (hostSignal.aborted) throw new StageError('reply', 'dsh-reply-host-stopped');
    const turn = active.get(id);
    if (!turn || turn.agent.id !== id) throw new StageError('reply', 'dsh-unowned-request');
    return guardedStream(turn, request, next, hostCtx.llm);
  });
}
const REPLY_HOST_SERVICES = ['llm', 'agents', 'agentLoop', 'sessions', 'sessionPersistence', 'workspaceRegistry', 'systemPrompt', 'tools'] as const;
function assertCompatibleReplyHost(hostCtx: Context, ownerCtx: Context): void {
  if (hostCtx.root !== ownerCtx.root) throw new StageError('reply', 'dsh-reply-host-incompatible');
  for (const name of REPLY_HOST_SERVICES) {
    const hostScope = hostCtx[Context.isolate][name]; const ownerScope = ownerCtx[Context.isolate][name];
    if (hostScope === undefined || ownerScope === undefined || hostScope !== ownerScope) {
      throw new StageError('reply', 'dsh-reply-host-incompatible');
    }
    if (hostCtx.get(name) == null || ownerCtx.get(name) == null) throw new StageError('reply', 'dsh-reply-host-unavailable');
  }
}
export function installDshReplyHost(hostCtx: Context): OneBotDshReplyHost {
  const generation = Symbol('onebot-dsh-reply-host');
  const lifetime = new AbortController(); const active = new Map<string, ActiveTurn>();
  installReplyGuards(hostCtx, active, lifetime.signal);
  hostCtx.effect(() => () => {
    lifetime.abort();
    for (const turn of active.values()) turn.agent.cancel({ kind: 'hook', reason: 'onebot-reply-host-stopped' });
  });
  return {
    generation, bind(ownerCtx) {
      assertCompatibleReplyHost(hostCtx, ownerCtx);
      return createBoundDshReplyGenerator({ hostCtx, ownerCtx, active, hostSignal: lifetime.signal });
    }
  };
}
