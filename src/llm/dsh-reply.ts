import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session/types';
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools';
import type { } from '@deepseek-ai/dsh-session';
import type { } from '@deepseek-ai/dsh-session-persistence';
import type { } from '@deepseek-ai/dsh-system-prompt';
import type { } from '@deepseek-ai/dsh-workspace';
import type { } from '@deepseek-ai/dsh-agent-preset-registry';
import { abortable, estimateTextTokens, StageError, reportCallFailure } from './calls.js';
import type { CallContext } from './calls.js';
import { fingerprint } from './routes.js';
import type { ResolvedRoute } from './routes.js';
import type { ReplyConversation } from './dsh-reply-identity.js';
import { DSH_REPLY_SESSION_PREFIX, dshReplySessionId } from './dsh-reply-identity.js';
import { readStoredSession, readCompletedReply } from './dsh-reply-history.js';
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
export type GenerateDshReply = (input: DshReplyInput) => Promise<string>;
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

async function openAgent(hostCtx: Context, ownerCtx: Context, input: DshReplyInput,
  checkpoint: DshReplyCheckpoint, sessionId: SessionId,
  workspace: Awaited<ReturnType<typeof ensureWorkspace>>, route: ResolvedRoute,
  setup: AgentSetup, signal: AbortSignal, step: SetupStep): Promise<AgentHandle> {
  step('history-read');
  const stored = await readStoredSession(hostCtx, sessionId, signal);
  if (stored && (stored.header.id !== sessionId || stored.header.cwd !== workspace.path)) {
    throw new StageError('reply', 'dsh-history-unverified');
  }
  step('session-lookup');
  const agents = ownerCtx.get('agents');
  if (!agents) {
    throw new StageError('reply', 'dsh-reply-host-unavailable');
  }
  ownerCtx.logger.warn('当前sessionId：' + sessionId);
  if (agents.get(sessionId) || hostCtx.sessions.get(sessionId)) {
    throw new StageError('reply', 'dsh-session-busy');
  }
  const presetId = input.context.snapshot.replyExecution.agentPreset;
  const presets = presetId ? ownerCtx.get('agentPresets') : undefined;
  if (presetId) {
    step('agent-preset');
    if (!presets) throw new StageError('reply', 'dsh-reply-preset-unavailable');
    await presets.resolve(presetId);
    signal.throwIfAborted();
  }
  step('authorize');
  await input.context.authorize();
  signal.throwIfAborted();
  if (input.context.validateLive?.() !== true) throw new StageError('reply', 'authorization-invalid');
  step('intent-record');
  await checkpoint.recordIntent();
  const agentStep = stored ? 'agent-resume' : 'agent-create';
  const tracedSetup: AgentSetup = async (agentCtx, agent) => {
    if (presets) {
      step('agent-preset');
      await presets.mount(agentCtx, presetId);
      signal.throwIfAborted();
      // Existing reply sessions may predate preset support. Record the composition
      // used for this turn so cold viewers/resume do not infer a preset-free scope.
      const selected = agent.session.snapshotEvents().findLast(event => event.type === 'agent-preset/selected');
      const recordedPreset = selected?.type === 'agent-preset/selected'
        ? selected.data.agentPreset : agent.session.header.agentPreset;
      if (recordedPreset !== presetId) agent.session.append('agent-preset/selected', { agentPreset: presetId });
    }
    const result = await setup(agentCtx, agent);
    step(agentStep);
    return result;
  };
  const options = {
    agentOptions: {
      provider: route.provider, model: route.model,
      maxTokens: route.maxOutputTokens, ...(route.reasoningEffort === undefined ? {} : {
        reasoningEffort: ReasoningEffortId(route.reasoningEffort),
      })
    }, setup: tracedSetup, signal
  };
  step(agentStep);
  const handle = stored
    ? await agents.resume({ ...options, resumeSessionId: sessionId })
    : await agents.create({
      ...options, sessionId, meta: {
        cwd: workspace.path, ...(presetId ? { agentPreset: presetId } : {}),
      }
    });
  // A successful setup callback is followed by Host factory work. Its failures
  // must be attributed to create/resume, not the last successful setup callback.
  step(agentStep);
  try {
    step('history-verify');
    // Creation hooks may append metadata, but must not consume input or change the verified prefix.
    const loaded = handle.agent.session.snapshotEvents();
    const prefix = stored?.events ?? [];
    if (loaded.length < prefix.length || fingerprint(loaded.slice(0, prefix.length)) !== fingerprint(prefix)
      || loaded.slice(prefix.length).some(event => event.type === 'turn/start' || event.type === 'user/message')
      || handle.agent.inbox.nextTurn.length || handle.agent.inbox.nextStep.length) {
      throw new StageError('reply', 'dsh-history-unverified');
    }
    step('workspace-attach');
    await workspace.attachSession(sessionId);
    signal.throwIfAborted();
    return handle;
  } catch (error) {
    try { await handle.dispose(); }
    catch (cleanupError) { step('agent-cleanup'); throw cleanupError; }
    throw error;
  }
}

async function* guardedStream(turn: ActiveTurn, request: GenerateOptions,
  next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  if (turn.streamInFlight || !turn.steps) fail(turn, 'dsh-unowned-request');
  turn.streamInFlight = true;
  try {
    const call = turn.input.context; const route = call.snapshot.routes.reply;

    if (request.provider !== route.provider || request.model !== route.model
      || request.maxTokens !== route.maxOutputTokens || request.reasoningEffort !== route.reasoningEffort) {
      fail(turn, 'dsh-request-outside-snapshot');
    }
    await assertTurnLive(turn);
    const estimated = estimateTextTokens(JSON.stringify({
      system: request.system,
      messages: request.messages, tools: request.tools ?? []
    })) + (call.imageTokenReserve ?? 0);
    const actual = turn.agent.session.requestContext();
    const tokens = estimated + route.maxOutputTokens;
    if (!actual || actual.provider !== route.provider || actual.model !== route.model
      || actual.contextWindow === undefined || estimated > call.snapshot.replyExecution.maxInputTokens
      || tokens > actual.contextWindow) fail(turn, 'input-budget-or-context-unobservable');
    call.budget.assertAvailable('reply', estimated, route.maxOutputTokens);
    if (call.beforeDispatch) await abortable(call.beforeDispatch('reply', tokens), turn.signal);
    await assertTurnLive(turn);
    call.budget.claim('reply', estimated, route.maxOutputTokens);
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

// Share the reservation with every binding of one Host activation, including the opening/closing window.
const reservations = new WeakMap<Map<string, ActiveTurn>, Set<string>>();
export function createBoundDshReplyGenerator({ hostCtx, ownerCtx, active, hostSignal }: {
  hostCtx: Context; ownerCtx: Context; active: Map<string, ActiveTurn>; hostSignal: AbortSignal;
}): GenerateDshReply {
  const ownerLifetime = new AbortController();
  ownerCtx.effect(() => () => { ownerLifetime.abort(new StageError('reply', 'dsh-reply-owner-stopped')); });
  const boundSignal = AbortSignal.any([hostSignal, ownerLifetime.signal]);
  let busy = reservations.get(active);
  if (!busy) { busy = new Set(); reservations.set(active, busy); }
  const held = busy;
  return async input => {
    const { context } = input; const route = context.snapshot.routes.reply;
    boundSignal.throwIfAborted(); context.signal.throwIfAborted();
    const deadlineAt = Math.min(context.budget.deadlineAt, context.deadlineAt ?? Infinity,
      Date.now() + route.timeoutMs);
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      const error = new StageError('reply', 'deadline');
      reportCallFailure(error, context, { stage: 'reply', phase: 'budget', code: 'deadline', deadlineAt });
      throw error;
    }
    const signal = AbortSignal.any([boundSignal, context.signal, AbortSignal.timeout(remaining)]);
    const serialized = JSON.stringify(input.payload);
    if (serialized === undefined) throw new StageError('reply', 'non-json-input');
    const prompt = createUserMessage({ content: [{ type: 'text', text: serialized }, ...(context.images ?? [])], source: { kind: 'user' } });
    let setupStep = 'workspace-directory';
    const step: SetupStep = value => { setupStep = value; };
    let workspace: Awaited<ReturnType<typeof ensureWorkspace>>;
    try {
      workspace = await ensureWorkspace(hostCtx, context.snapshot.replyExecution.workspaceRoot,
        context.snapshot.personality.id, signal, step);
    } catch (error) {
      reportCallFailure(error, context, {
        stage: 'reply', phase: 'dsh-setup', setupStep, code: 'dsh-workspace-unavailable', deadlineAt, signal,
        sensitiveTexts: [input.system, serialized]
      });
      throw error;
    }
    const sessionId = SessionId(dshReplySessionId(input.conversation, workspace.path));

    hostCtx.logger.warn('llm/stream', {
      sessionId: sessionId,
      workspace: workspace.path,
    });

    if (held.has(sessionId) || active.has(sessionId)) throw new StageError('reply', 'dsh-session-busy');
    held.add(sessionId);
    let handle: AgentHandle | undefined; let turn: ActiveTurn | undefined;
    let untools: (() => void) | undefined;
    let cancel: (() => void) | undefined;
    try {
      step('checkpoint-prepare');
      const checkpoint = await input.prepareSession(sessionId, signal);
      signal.throwIfAborted();
      handle = await openAgent(hostCtx, ownerCtx, input, checkpoint, sessionId, workspace, route, (agentCtx, agent) => {
        step('agent-tools');
        const allowed = new Set(context.snapshot.personality.allowedTools);
        agentCtx.tools.restrict({ allow: [...allowed] });
        // Monotonic guard also covers scope-local tools and PTC inner dispatches.
        agentCtx.tools.guard(exec => {
          if (exec.agent !== agent || signal.aborted || context.validateLive?.() !== true) {
            return 'OneBot reply authorization is no longer valid.';
          }
          const transport = exec.name === RUN_CODE_NAME && !exec.parent && allowed.size > 0;
          return allowed.has(exec.name) || transport ? undefined : 'Tool is outside this personality allowlist.';
        });
        step('agent-prompt');
        agentCtx.systemPrompt.section({
          name: 'onebot-personality:reply', order: 0,
          text: input.system, complete: true, interpolate: false
        });
      }, signal, step);
      step('turn-init');
      const { agent } = handle;
      turn = {
        input, agent, prompt, signal, deadlineAt, steps: 0,
        maxSteps: context.snapshot.replyExecution.maxSteps, streamInFlight: false, outputBytes: 0
      };
      active.set(sessionId, turn);
      untools = installToolGuards(turn, active);
      cancel = () => agent.cancel({ kind: 'hook', reason: 'onebot-reply-stopped' });
      signal.addEventListener('abort', cancel, { once: true });
      signal.throwIfAborted();
      await assertTurnLive(turn);
      const turnStartOffset = agent.session.seq;
      agent.followup(prompt);
      await abortable(agent.whenIdle(), signal);
      await assertTurnLive(turn);
      if (!await hostCtx.sessions.flush(agent.session)) throw new StageError('reply', 'dsh-flush-unverified');
      const stored = await readStoredSession(hostCtx, sessionId, signal);
      if (!stored || stored.header.id !== sessionId || stored.header.cwd !== workspace.path) {
        throw new StageError('reply', 'dsh-checkpoint-unavailable');
      }
      await assertTurnLive(turn);
      await checkpoint.recordCompletion(stored.eventCount);
      if (turn.failure) throw turn.failure;
      return readCompletedReply(stored.events.slice(turnStartOffset), prompt.id, hostCtx.logger('onebot-personality:reply-history'));
    } catch (error) {
      if (!turn?.diagnosticReported) reportCallFailure(error, context, {
        stage: 'reply', phase: turn ? 'dsh-turn' : 'dsh-setup', ...(!turn ? { setupStep } : {}),
        code: error instanceof StageError ? error.code : 'dsh-reply-runtime-error', deadlineAt, signal,
        sensitiveTexts: [input.system, serialized]
      });
      throw error;
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
      // Keep guards and the reservation until all tools/driver/persistence have drained.
      try { await handle?.dispose(); }
      finally {
        untools?.();
        if (turn && active.get(sessionId) === turn) active.delete(sessionId);
        held.delete(sessionId);
      }
    }
  };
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
  hostCtx.on('llm/stream', (request, next) => {
    // Host title generation shares the session ID but owns its route, deadline and budget.
    // It is not an Agent reply step and must not mutate the active reply's failure/budget state.
    hostCtx.logger.warn('llm/stream', {
      sessionId: request.sessionId,
      purpose: request.purpose,
    });

    if (request.purpose === 'session-title') return next();

    const id = request.sessionId;
    if (!id?.startsWith(DSH_REPLY_SESSION_PREFIX)) return next();
    if (hostSignal.aborted) throw new StageError('reply', 'dsh-reply-host-stopped');
    const turn = active.get(id);
    if (!turn || turn.agent.id !== id) throw new StageError('reply', 'dsh-unowned-request');
    return guardedStream(turn, request, next);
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
