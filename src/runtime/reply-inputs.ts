import { TOPIC_MERGE } from '../config.js';
import { StageError } from '../llm/calls.js';
import type { CallContext } from '../llm/calls.js';
import { fingerprint } from '../llm/routes.js';
import { materializeSnapshot } from './snapshots.js';
import type { ConfigSnapshot } from '../llm/routes.js';
import type { MessageRecord, ReplyRecord, Provenance } from '../storage/model.js';
import type { ContentGuard, ControlRepository } from '../storage/repository.js';
import type { LivePolicy } from '../policy/live.js';
import type { PendingTopicIndex } from './topic-index.js';
import type { MessageAnalysis } from './message-router.js';

export interface ReplyImageLimits { maxImages: number; maxImageBytes: number; maxMessageBytes: number }
export interface ReplyInputSelection {
  messages: readonly MessageRecord[];
  guards: readonly ContentGuard[];
  mode: 'chat' | 'recall' | 'reflect';
  analyses: ReadonlyMap<string, MessageAnalysis>;
}
export function sameConversation(a: MessageRecord, b: MessageRecord): boolean {
  return a.botId === b.botId && a.personalityId === b.personalityId
    && a.conversationType === b.conversationType && a.conversationId === b.conversationId;
}
export function compatible(a: ConfigSnapshot, b: ConfigSnapshot): boolean {
  const { id: _a, createdAt: _at, ...left } = a;
  const { id: _b, createdAt: _bt, ...right } = b;
  return fingerprint(left) === fingerprint(right);
}
export function messageProvenance(message: MessageRecord): Provenance {
  return { complete: true, sourceRefs: [message.sourceRef], messageKeys: [message.key], dependencyVersions: [] };
}
function imageCount(message: MessageRecord): number {
  if (!message.sanitizedEventJson) return 0;
  const event = JSON.parse(message.sanitizedEventJson) as { message?: { type: string }[] };
  return event.message?.filter(segment => segment.type === 'image').length ?? 0;
}

/** Frozen candidate selection. Does not consume a message or start a DSH turn. */
export async function selectReplyInputs(options: {
  repository: ControlRepository; policy: Pick<LivePolicy, 'authorizeReply'>;
  index: Pick<PendingTopicIndex, 'readTopics' | 'select'>;
  analyse: (message: MessageRecord, context: CallContext, prior?: { topicText: string; mode: 'chat' | 'recall' | 'reflect'; mergeable: boolean }) => Promise<MessageAnalysis>;
  leader: ReplyRecord; snapshot: ConfigSnapshot;
  context: CallContext; now: () => number; imageLimits?: ReplyImageLimits;
  report: (error: unknown) => void;
}): Promise<ReplyInputSelection> {
  const { repository, leader, snapshot, context, policy } = options;
  context.signal.throwIfAborted();
  const state = repository.read();
  const seed = state.messages[leader.messageKey]!;
  const candidates = Object.values(state.replies).filter(reply => reply.replyId === leader.replyId
    || (reply.state === 'pending' && !reply.mergedInto && reply.deadlineAt > options.now()
      && reply.configRevision === leader.configRevision && reply.authEpoch === leader.authEpoch
      && reply.bindingRevision === leader.bindingRevision
      && sameConversation(seed, state.messages[reply.messageKey]!)
      && compatible(snapshot, materializeSnapshot(state.snapshots[reply.snapshotId]!))))
    .sort((a, b) => state.messages[a.messageKey]!.sequence - state.messages[b.messageKey]!.sequence);
  // The scheduler supplies the oldest pending message. Never jump ahead of an earlier active task.
  if (candidates[0]?.replyId !== leader.replyId) throw new StageError('router', 'topic-input-order-conflict');
  const guards = new Map<string, ContentGuard>();
  const replies = new Map(candidates.map(reply => [reply.messageKey, reply]));
  const authorize = async (keys: readonly string[]) => {
    for (const key of keys) {
      context.signal.throwIfAborted();
      const current = repository.read().replies[replies.get(key)!.replyId]!;
      if (current.mergedInto || current.deadlineAt <= options.now()
        || (current.replyId === leader.replyId ? current.state !== 'generating' : current.state !== 'pending')) {
        throw new StageError('router', 'authorization-invalid');
      }
      const guard = await policy.authorizeReply(current, false);
      repository.assertContentAllowed(guard); guards.set(key, guard);
    }
    context.signal.throwIfAborted();
  };
  const validateLive = () => {
    try {
      context.signal.throwIfAborted();
      for (const guard of guards.values()) repository.assertContentAllowed(guard);
      return true;
    } catch { return false; }
  };
  const messages: MessageRecord[] = [];
  for (const reply of candidates) {
    try {
      await authorize([reply.messageKey]);
      const message = repository.read().messages[reply.messageKey]!;
      if (message.text === undefined || message.sanitizedEventJson === undefined) throw new StageError('router', 'current-message-unavailable');
      messages.push(message);
    } catch (error) {
      if (reply.replyId === leader.replyId || context.signal.aborted) throw error;
      guards.delete(reply.messageKey); options.report(error);
    }
  }
  if (!messages.length) throw new StageError('router', 'current-message-unavailable');
  let selectedKeys = [seed.key];
  const modes = new Map<string, 'chat' | 'recall' | 'reflect'>();
  const analyses = new Map<string, MessageAnalysis>();
  if (TOPIC_MERGE.enabled) {
    try {
      const deadlineAt = leader.deadlineAt;
      const input = { messages, signal: context.signal, deadlineAt, authorize, validateLive };
      const cached = await options.index.readTopics(input);
      const topics = new Map(cached.map(topic => [topic.messageKey, topic]));
      for (const topic of cached) modes.set(topic.messageKey, topic.mode ?? 'recall');
      for (const message of messages) {
        const reply = replies.get(message.key)!;
        const prior = topics.get(message.key);
        const value = await options.analyse(message, {
          ...context, replyId: reply.replyId, deadlineAt: Math.min(reply.deadlineAt, leader.deadlineAt),
          authorize: () => authorize([message.key]), validateLive,
        }, prior ? { topicText: prior.topic, mode: prior.mode ?? 'recall', mergeable: prior.mergeable } : undefined);
        analyses.set(message.key, value);
        topics.set(message.key, { messageKey: message.key, topic: value.topicText, mergeable: value.mergeable, mode: value.mode });
        modes.set(message.key, value.mode);
      }
      selectedKeys = await options.index.select({ ...input, topics: messages.map(message => topics.get(message.key)!),
        threshold: TOPIC_MERGE.similarityThreshold });
    } catch (error) {
      // Optional grouping failure never dispatches/replays a reply or cancels another conversation.
      await context.authorize(); context.signal.throwIfAborted(); options.report(error);
    }
  }
  const keys = new Set(selectedKeys);
  const selected: MessageRecord[] = [];
  let images = 0;
  const limits = options.imageLimits;
  for (const message of messages) {
    if (!keys.has(message.key)) continue;
    const count = imageCount(message);
    // Keep the original single-message behavior for a seed that already exceeds a limit.
    // Followers are atomic: no locator consumption, partial images, or token calculation here.
    if (selected.length && limits && count && (images + count > limits.maxImages
      || (images + count) * limits.maxImageBytes > limits.maxMessageBytes)) continue;
    selected.push(message); images += count;
  }
  await authorize(selected.map(message => message.key));
  for (const message of selected) {
    if (!analyses.has(message.key)) {
      const value = await options.analyse(message, { ...context, authorize: () => authorize([message.key]), validateLive });
      analyses.set(message.key, value); modes.set(message.key, value.mode);
    }
  }
  const memberModes = selected.map(message => modes.get(message.key) ?? 'recall');
  const mode = memberModes.includes('reflect') ? 'reflect' : memberModes.includes('recall') ? 'recall' : 'chat';
  return { messages: selected, guards: selected.map(message => guards.get(message.key)!), mode, analyses };
}
