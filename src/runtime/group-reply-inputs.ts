import { TOPIC_MERGE } from '../config.js';
import { CallBudget, StageError } from '../llm/calls.js';
import type { CallContext } from '../llm/calls.js';
import type { ConfigSnapshot } from '../llm/routes.js';
import type { LivePolicy } from '../policy/live.js';
import { unionClosure } from '../policy/scope.js';
import type { MessageRecord, Provenance, ReplyRecord } from '../storage/model.js';
import type { ChatTimelineRow, ContentGuard, ControlRepository } from '../storage/repository.js';
import { GROUP_ROUTER_MAX_HISTORY, GROUP_ROUTER_MAX_TARGETS } from './message-router.js';
import type { GroupRouterItem, GroupRouterRequest, MessageAnalysis, MessageRouter } from './message-router.js';
import { compatible, sameConversation } from './reply-inputs.js';
import type { ReplyImageLimits } from './reply-inputs.js';
import { materializeSnapshot } from './snapshots.js';
import type { PendingTopicIndex } from './topic-index.js';

export interface FrozenGroupBatch { readonly replyIds: readonly string[]; readonly upper: number }

/** Called synchronously after the quiet period, before waiting for a DSH Agent or any external work. */
export function freezeGroupBatch(repository: ControlRepository, leader: ReplyRecord, now: number): FrozenGroupBatch {
  const state = repository.read();
  const seed = state.messages[leader.messageKey]!;
  const snapshot = materializeSnapshot(state.snapshots[leader.snapshotId]);
  const replyIds = Object.values(state.replies)
    .filter(reply => reply.replyId === leader.replyId || (reply.state === 'pending' && !reply.mergedInto
      && reply.deadlineAt > now && reply.configRevision === leader.configRevision && reply.authEpoch === leader.authEpoch
      && reply.bindingRevision === leader.bindingRevision && sameConversation(seed, state.messages[reply.messageKey]!)
      && compatible(snapshot, materializeSnapshot(state.snapshots[reply.snapshotId]))))
    .sort((a, b) => state.messages[a.messageKey]!.sequence - state.messages[b.messageKey]!.sequence)
    .map(reply => reply.replyId);
  return { replyIds, upper: repository.chatTimelineUpperBound() };
}

interface Target { message: MessageRecord; reply: ReplyRecord; sequence: number }
interface Routed extends Target { analysis: MessageAnalysis; provenance: Provenance; cost: CallBudget }
export interface GroupReplyInput {
  readonly leaderId: string;
  readonly members: readonly Routed[];
  readonly provenance: Provenance;
  readonly calls: number;
  readonly mode: 'chat' | 'recall' | 'reflect';
}
interface Options {
  repository: ControlRepository;
  policy: Pick<LivePolicy, 'authorizeReply' | 'routerChatGuard'>;
  router: Pick<MessageRouter, 'analyseGroup' | 'assertGroupCapacity'>;
  batch: FrozenGroupBatch;
  snapshot: ConfigSnapshot;
  signal: AbortSignal;
  now: () => number;
  newBudget: (deadlineAt: number) => CallBudget;
  beforeDispatch?: CallContext['beforeDispatch'];
  waitForIdle?: (message: MessageRecord, context: CallContext) => Promise<void>;
  index?: Pick<PendingTopicIndex, 'select'>;
  imageLimits?: ReplyImageLimits;
  report?: (error: unknown) => void;
  terminate: (ids: readonly string[], error: unknown) => Promise<void>;
  skip: (id: string, provenance: Provenance) => Promise<void>;
}

function projection(text: string, event: string | undefined) {
  const segments = event === undefined ? [] : (JSON.parse(event) as { message: { type: string; data: Record<string, string> }[] }).message;
  // Keep the original admitted text projection except that protocol @ placeholders use the short wire aliases too.
  const mentions = segments.filter(seg => seg.type === 'at').map(seg => seg.data.qq!).filter(Boolean);
  const replyTo = segments.find(seg => seg.type === 'reply')?.data.id;
  return { text, segments, mentions, replyTo };
}

function requestFor(targets: readonly Target[], history: readonly ChatTimelineRow[], interval: readonly ChatTimelineRow[], snapshot: ConfigSnapshot) {
  const authors = new Map<string, string>();
  const alias = (identity: string) => {
    let value = authors.get(identity);
    if (!value) { value = `u${authors.size + 1}`; authors.set(identity, value); }
    return value;
  };
  const qqAlias = (id: string) => id === snapshotBotId ? 'bot' : id === 'all' ? 'all' : alias(`qq:${id}`);
  const snapshotBotId = targets[0]!.message.botId;
  const members = new Map<string, MessageRecord>();
  type Item = { id: string; sequence: number; author: string; text: string; event?: string | undefined;
    messageId?: string | undefined; contextOnly?: true };
  const background = (row: ChatTimelineRow, id: string, contextOnly?: true): Item => ({ id, sequence: row.timelineSeq,
    author: row.direction === 'outbound' ? 'bot' : row.userId ? qqAlias(row.userId) : alias(`anonymous:${row.anonymousId ?? row.messageKey ?? row.id}`),
    text: row.text, event: row.sanitizedEventJson, messageId: row.onebotMessageId, ...(contextOnly ? { contextOnly } : {}) });
  const older = history.map((row, i) => background(row, `h${i + 1}`));
  const items: Item[] = targets.map(({ message, sequence }, i) => {
    const id = `m${i + 1}`;
    members.set(id, message);
    return { id, sequence, author: message.author.kind === 'qq' ? qqAlias(message.author.qqId) : alias(`anonymous:${message.author.localId}`),
      text: message.text!, event: message.sanitizedEventJson, messageId: message.messageId };
  });
  items.push(...interval.map((row, i) => background(row, `c${i + 1}`, true)));
  items.sort((a, b) => a.sequence - b.sequence);
  const references = new Map<string, Item | undefined>();
  for (const input of [...older, ...items]) if (input.messageId !== undefined) {
    references.set(input.messageId, references.has(input.messageId) ? undefined : input);
  }
  const serialize = (entry: Item): GroupRouterItem => {
    const { text, segments, mentions, replyTo } = projection(entry.text, entry.event);
    // Rewrite only actual @ segments, not lookalikes in user-written text.
    const projectedText = !mentions.length ? text : segments.map(segment => {
      if (segment.type === 'text') return segment.data.text;
      if (segment.type === 'at') return `[at:${qqAlias(segment.data.qq!)}]`;
      if (segment.type === 'reply') return '[reply]';
      return segment.data.placeholder;
    }).join('');
    const quoted = replyTo === undefined ? undefined : references.get(replyTo);
    return { id: entry.id, author: entry.author, text: projectedText,
      ...(entry.contextOnly ? { contextOnly: true } : {}), ...(mentions.length ? { mentions: [...new Set(mentions.map(qqAlias))] } : {}),
      ...(replyTo === undefined ? {} : { replyTo: quoted && quoted.sequence < entry.sequence
        ? { id: quoted.id, author: quoted.author } : { author: 'unknown' } }) };
  };
  const request: GroupRouterRequest = { bot: { name: snapshot.personality.name, aliases: snapshot.personality.aliases },
    history: older.map(serialize), items: items.map(serialize) };
  return { request, members };
}

function catalogue(repository: ControlRepository, bankKey: string) {
  const state = repository.read();
  return Object.values(state.activeMemory).flatMap(key => {
    const mem = state.memories[key];
    return mem?.bankKey === bankKey && mem.active && !mem.stale && !mem.tombstoned && mem.state === 'active'
      ? [{ memoryId: mem.memoryId, version: mem.version }] : [];
  });
}
function combined(options: Options, reply: ReplyRecord, inputs: readonly Provenance[]): Provenance {
  return unionClosure(inputs, catalogue(options.repository, reply.bankKey)) as Provenance;
}
function capacity(error: unknown): boolean {
  return error instanceof StageError && ['group-router-capacity', 'input-budget-or-context-unobservable'].includes(error.code);
}

export async function selectGroupReplyInputs(options: Options): Promise<GroupReplyInput[]> {
  const { repository, policy, signal, now, snapshot, batch } = options;
  const authorize = async (target: Target, provenance: Provenance = target.reply.provenance): Promise<ContentGuard> => {
    signal.throwIfAborted();
    const current = repository.read().replies[target.reply.replyId];
    if (!current || current.state !== 'pending' || current.mergedInto || now() >= current.deadlineAt) {
      throw new StageError('router', 'authorization-invalid');
    }
    const guard = await policy.authorizeReply({ ...current, provenance }, false);
    repository.assertContentAllowed(guard);
    signal.throwIfAborted();
    return guard;
  };
  const work: Target[] = [];
  for (const id of batch.replyIds) {
    const reply = repository.read().replies[id];
    if (!reply || reply.state !== 'pending' || reply.mergedInto) continue;
    const message = repository.read().messages[reply.messageKey]!;
    const sequence = repository.chatMessageSequence(message.key);
    const target = { message, reply, sequence: sequence ?? -1 };
    try {
      await authorize(target);
      if (sequence === undefined || sequence > batch.upper || message.text === undefined || message.sanitizedEventJson === undefined) {
        throw new StageError('router', 'current-message-unavailable');
      }
      work.push(target);
    } catch (error) { await options.terminate([id], error); }
  }
  if (work.length && options.waitForIdle) {
    const waiting = work[0]!;
    let guard: ContentGuard;
    const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, waiting.reply.deadlineAt - now()))]);
    try {
      guard = await authorize(waiting);
      await options.waitForIdle(waiting.message, { snapshot, budget: options.newBudget(waiting.reply.deadlineAt), signal: waitSignal,
        replyId: waiting.reply.replyId, deadlineAt: waiting.reply.deadlineAt,
        authorize: async () => { guard = await authorize(waiting); }, validateLive: () => {
          try { waitSignal.throwIfAborted(); repository.assertContentAllowed(guard); return true; } catch { return false; }
        } });
    } catch (error) {
      await options.terminate([waiting.reply.replyId], error);
      work.shift();
    }
  }
  const routed: Routed[] = [];
  const unrelated: { id: string; provenance: Provenance }[] = [];
  for (let offset = 0; offset < work.length;) {
    signal.throwIfAborted();
    const head = work[offset]!;
    let attempted: readonly Target[] = [head];
    try {
      await authorize(head);
      const reader = await policy.routerChatGuard(head.reply);
      const history = repository.readChatHistory(reader, head.sequence, batch.upper, GROUP_ROUTER_MAX_HISTORY);
      let count = Math.min(GROUP_ROUTER_MAX_TARGETS, work.length - offset);
      let dropHistory = 0;
      while (true) {
        const targets = work.slice(offset, offset + count);
        attempted = targets;
        const interval = count > 1 ? repository.readChatInterval(reader, head.sequence, targets.at(-1)!.sequence, batch.upper) : [];
        const older = history.slice(dropHistory);
        const provenance = combined(options, head.reply, [...targets.map(({ reply }) => reply.provenance),
          ...older.map(row => row.provenance), ...interval.map(row => row.provenance)]);
        let guard: ContentGuard;
        const deadline = Math.min(...targets.map(item => item.reply.deadlineAt));
        const budget = options.newBudget(deadline);
        const phaseDeadline = deadline - Math.min(snapshot.routes.reply.timeoutMs, Math.floor(Math.max(0, deadline - now()) / 2));
        const subSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, phaseDeadline - now()))]);
        const context: CallContext = { snapshot, budget, signal: subSignal, replyId: head.reply.replyId,
          deadlineAt: phaseDeadline, ...(options.beforeDispatch ? { beforeDispatch: options.beforeDispatch } : {}),
          authorize: async () => {
            for (const target of targets) await authorize(target);
            guard = await authorize(head, provenance);
            subSignal.throwIfAborted();
          },
          validateLive: () => {
            try {
              subSignal.throwIfAborted();
              if (now() >= deadline) return false;
              repository.assertContentAllowed(guard);
              return targets.every(({ reply }) => { const live = repository.read().replies[reply.replyId]; return live?.state === 'pending' && !live.mergedInto; });
            } catch { return false; }
          },
        };
        await context.authorize();
        const { request, members } = requestFor(targets, older, interval, snapshot);
        try { await options.router.assertGroupCapacity(request, members, context); }
        catch (error) {
          if (!capacity(error)) throw error;
          if (count > 1) { count--; continue; }
          if (dropHistory < history.length) { dropHistory++; continue; }
          throw error;
        }
        const decisions = await options.router.analyseGroup(request, members, context);
        await context.authorize();
        if (!context.validateLive?.()) throw new StageError('router', 'authorization-invalid');
        for (const [i, target] of targets.entries()) {
          const result = decisions.get(`m${i + 1}`)!;
          if (result.mode === 'unrelated') unrelated.push({ id: target.reply.replyId, provenance });
          else routed.push({ ...target, analysis: result.analysis, provenance, cost: budget });
        }
        offset += count;
        break;
      }
    } catch (error) {
      await options.terminate(attempted.map(item => item.reply.replyId), error);
      offset += attempted.length;
    }
  }

  // Keep terminal skip writes separate from model input; a skipped message is still a dependency of siblings.
  for (const item of unrelated) {
    try { await options.skip(item.id, item.provenance); }
    catch (error) { await options.terminate([item.id], error); }
  }
  const groups: GroupReplyInput[] = [];
  while (routed.length) {
    signal.throwIfAborted();
    const head = routed[0]!;
    let headGuard: ContentGuard;
    try { headGuard = await authorize(head, head.provenance); }
    catch (error) { await options.terminate([head.reply.replyId], error); routed.shift(); continue; }
    const picked = new Set([head.message.key]);
    let comparisonProvenance = head.provenance;
    let calls = head.cost.calls;
    if (options.index && TOPIC_MERGE.enabled && routed.length > 1) {
      const candidates = [head];
      const costs = new Set([head.cost]);
      let comparedCalls = calls;
      for (const target of routed.slice(1)) {
        const extra = costs.has(target.cost) ? 0 : target.cost.calls;
        // Each compared routing call influences the group, even if its message is not selected.
        if (comparedCalls + extra >= snapshot.budgets.onlineMaxLlmCalls) continue;
        try { await authorize(target, target.provenance); }
        catch (error) {
          await options.terminate([target.reply.replyId], error);
          routed.splice(routed.indexOf(target), 1);
          continue;
        }
        candidates.push(target); costs.add(target.cost); comparedCalls += extra;
      }
      if (candidates.length > 1) try {
        const provenance = combined(options, head.reply, candidates.map(item => item.provenance));
        let guard = await authorize(head, provenance);
        const deadlineAt = Math.min(...candidates.map(item => item.reply.deadlineAt));
        const selected = await options.index.select({ messages: candidates.map(item => item.message),
          topics: candidates.map(item => ({ messageKey: item.message.key, topic: item.analysis.topicText,
            mergeable: true, mode: item.analysis.mode, provenance: item.provenance })),
          threshold: TOPIC_MERGE.similarityThreshold, signal, deadlineAt,
          authorize: async () => { guard = await authorize(head, provenance); },
          validateLive: () => {
            try { signal.throwIfAborted(); repository.assertContentAllowed(guard); return now() < deadlineAt; } catch { return false; }
          } });
        repository.assertContentAllowed(guard);
        for (const key of selected) picked.add(key);
        comparisonProvenance = provenance;
        calls = comparedCalls;
      } catch (error) { options.report?.(error); }
    }
    let images = head.analysis.imageStatus.length;
    const members = [head];
    for (const item of routed.slice(1)) {
      if (!picked.has(item.message.key)) continue;
      const count = item.analysis.imageStatus.length;
      const limits = options.imageLimits;
      if (limits && count && (images + count > limits.maxImages || (images + count) * limits.maxImageBytes > limits.maxMessageBytes)) continue;
      members.push(item); images += count;
    }
    try {
      repository.assertContentAllowed(headGuard);
      const provenance = combined(options, head.reply, [comparisonProvenance, ...members.map(item => item.provenance)]);
      await authorize(head, provenance);
      const mode = members.some(item => item.analysis.mode === 'reflect') ? 'reflect' : members.some(item => item.analysis.mode === 'recall') ? 'recall' : 'chat';
      groups.push({ leaderId: head.reply.replyId, members, provenance, mode, calls });
      for (const item of members) routed.splice(routed.indexOf(item), 1);
    } catch (error) { await options.terminate([head.reply.replyId], error); routed.shift(); }
  }
  return groups;
}
