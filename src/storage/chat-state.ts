import { fingerprint } from '../llm/routes.js';
import { confirmedRoundSegment, isOpenRound, roundInputs } from '../runtime/round-seal.js';
import { chatAffected, originalChatProvenance, sourceOf } from './chat.js';
import type { ChatMetadata, ChatMutation, ChatWrite, StagedChatBody } from './chat.js';
import type { ControlState, ForgetTarget, MessageRecord, Provenance, SegmentRecord } from './model.js';

type CanStore = (message: MessageRecord, provenance: Provenance) => boolean;
const noRecovery = new Set(['completed', 'partial', 'unknown', 'failed', 'cancelled']);
function textHash(text: string): string { return fingerprint({ encoding: 'outbox-text-v1', text }); }
function hostMessage(state: ControlState, segment: SegmentRecord): MessageRecord {
  const reply = state.replies[segment.replyId];
  const message = reply && state.messages[reply.messageKey];
  const bank = reply && state.banks[reply.bankKey];
  if (!message || !bank || bank.botId !== message.botId || bank.personalityId !== message.personalityId) throw new Error('chat-reply-identity-invalid');
  return message;
}
function scope(message: MessageRecord) {
  return { botId: message.botId, personalityId: message.personalityId,
    conversationType: message.conversationType, conversationId: message.conversationId, messageKey: message.key };
}
function messageMetadata(message: MessageRecord, timelineSeq: number): ChatMetadata {
  return { ...scope(message), id: `inbound:${message.key}`, timelineSeq, direction: 'inbound',
    provenance: originalChatProvenance(message), onebotMessageId: message.messageId,
    ...(message.author.kind === 'qq' ? { userId: message.author.qqId } : { anonymousId: message.author.localId }),
    timestampMs: message.eventTimeMs, orderKnown: true };
}
function segmentMetadata(message: MessageRecord, segment: SegmentRecord, timelineSeq: number, legacy: boolean): ChatMetadata {
  return { ...scope(message), id: `outbound:${segment.segmentId}`, timelineSeq, direction: 'outbound',
    provenance: segment.provenance, onebotMessageId: segment.qqMessageId!, userId: message.botId,
    replyTaskId: segment.replyId, segmentIndex: segment.index,
    timestampMs: segment.confirmedAt ?? null, orderKnown: !legacy };
}
function requireClosure(outer: Provenance, inner: Provenance): void {
  if (!inner.sourceRefs.every(ref => outer.sourceRefs.some(other => other.sourceId === ref.sourceId && other.sourceEpoch === ref.sourceEpoch))
    || !inner.messageKeys.every(key => outer.messageKeys.includes(key))
    || !inner.dependencyVersions.every(dep => outer.dependencyVersions.some(other => other.memoryId === dep.memoryId && other.version === dep.version))) {
    throw new Error('chat-output-closure-invalid');
  }
}
function messageIdentity(state: ControlState, message: MessageRecord): void {
  const source = state.sources[message.sourceRef.sourceId];
  if (!source || source.botId !== message.botId || source.personalityId !== message.personalityId
    || sourceOf(source) !== sourceOf(message) || state.snapshots[message.snapshotId]?.personality.id !== message.personalityId) {
    throw new Error('chat-message-identity-invalid');
  }
}
/** Check each retained row against the control identities before opening its body. */
export function assertChatMetadata(state: ControlState, row: ChatMetadata): void {
  const message = row.messageKey === undefined ? undefined : state.messages[row.messageKey];
  if (!message) throw new Error('chat-anchor-missing');
  messageIdentity(state, message);
  let expected: ChatMetadata;
  if (row.direction === 'inbound') {
    const sequence = state.chatTimeline?.messages[message.key];
    if (sequence === undefined) throw new Error('chat-sequence-missing');
    expected = messageMetadata(message, sequence);
  } else {
    const segmentId = row.id.slice('outbound:'.length);
    const segment = state.segments[segmentId];
    const sequence = state.chatTimeline?.segments[segmentId];
    if (!segment || sequence === undefined || hostMessage(state, segment) !== message
      || segment.state !== 'succeeded' || !segment.qqMessageId || state.replies[segment.replyId]!.imageInput
      || state.replies[segment.replyId]!.mergedImageInput) throw new Error('chat-segment-invalid');
    requireClosure(segment.provenance, state.replies[segment.replyId]!.provenance);
    requireClosure(segment.provenance, originalChatProvenance(message));
    expected = segmentMetadata(message, segment, sequence, !row.orderKnown);
    if (row.orderKnown && segment.confirmedAt === undefined) throw new Error('chat-confirmation-missing');
  }
  if (fingerprint(row) !== fingerprint(expected)) throw new Error('chat-metadata-mismatch');
}
export function validateTimeline(state: ControlState): void {
  const timeline = state.chatTimeline;
  if (!timeline) return;
  const seen = new Set<number>();
  for (const [spec, control] of [[timeline.messages, state.messages], [timeline.segments, state.segments]] as const) {
    for (const [key, seq] of Object.entries(spec)) {
      if (!Object.hasOwn(control, key) || seen.has(seq) || seq > timeline.highWater) throw new Error('chat-sequence-invalid');
      seen.add(seq);
    }
  }
  // Neither retention nor deletion erases stable order metadata.
  if (seen.size !== timeline.highWater) throw new Error('chat-watermark-invalid');
}

function enqueueInbound(message: MessageRecord, sequence: number, insert: ChatWrite[], allowed: CanStore): void {
  const row = messageMetadata(message, sequence);
  if (message.text !== undefined && allowed(message, row.provenance)) {
    insert.push({ ...row, text: message.text, ...(message.sanitizedEventJson === undefined ? {} : { sanitizedEventJson: message.sanitizedEventJson }) });
  }
}
function enqueueOutbound(state: ControlState, segment: SegmentRecord, next: () => number, insert: ChatWrite[], allowed: CanStore, legacy: boolean): void {
  const reply = state.replies[segment.replyId]!;
  if (reply.imageInput || reply.mergedImageInput || segment.state !== 'succeeded' || segment.text === undefined) return;
  const message = hostMessage(state, segment);
  const experience = segment.experienceTaskId === undefined ? undefined : state.tasks[segment.experienceTaskId];
  if (!segment.qqMessageId || textHash(segment.text) !== segment.bodyHash) return;
  if (reply.retainMode === 'round') {
    if (!confirmedRoundSegment(segment)) return;
  } else if (!legacy && (!experience || experience.kind !== 'experience' || experience.segmentId !== segment.segmentId)) return;
  requireClosure(segment.provenance, reply.provenance);
  requireClosure(segment.provenance, originalChatProvenance(message));
  if (!allowed(message, segment.provenance)) return;
  const sequence = next();
  state.chatTimeline!.segments[segment.segmentId] = sequence;
  insert.push({ ...segmentMetadata(message, segment, sequence, legacy), text: segment.text });
}

export function projectChatInserts(before: Readonly<ControlState> | undefined, draft: ControlState,
  allowed: CanStore, mode: 'legacy' | 'content' | 'metadata', now: number): ChatWrite[] {
  const timeline = draft.chatTimeline ??= { highWater: 0, messages: {}, segments: {} };
  const next = (): number => {
    if (timeline.highWater >= Number.MAX_SAFE_INTEGER) throw new Error('chat-counter-overflow');
    return ++timeline.highWater;
  };
  const insert: ChatWrite[] = [];
  const newMessages = Object.values(draft.messages).filter(message => before === undefined || !Object.hasOwn(before.messages, message.key));
  newMessages.sort((a, b) => a.sequence - b.sequence || a.key.localeCompare(b.key));
  // Unknown sends are oldest for retention but are never supplied to the Router.
  if (mode === 'legacy') {
    const legacySegments = Object.values(draft.segments).sort((a, b) => a.segmentId.localeCompare(b.segmentId));
    for (const segment of legacySegments) enqueueOutbound(draft, segment, next, insert, allowed, true);
  }
  for (const message of newMessages) {
    messageIdentity(draft, message);
    const sequence = next();
    timeline.messages[message.key] = sequence;
    if (mode !== 'metadata') enqueueInbound(message, sequence, insert, allowed);
  }
  if (mode === 'content') for (const segment of Object.values(draft.segments)) {
    const old = before?.segments[segment.segmentId];
    if (segment.state === 'succeeded' && (old?.state === 'sending' || old?.state === 'unknown')
      && !Object.hasOwn(timeline.segments, segment.segmentId)) {
      segment.confirmedAt ??= now;
      enqueueOutbound(draft, segment, next, insert, allowed, false);
    }
  }
  return insert;
}

interface WorkOwner { message: MessageRecord; segment?: SegmentRecord; provenance: Provenance }
export function workOwners(state: ControlState, now: number, cold = false): Map<string, WorkOwner> {
  const owners = new Map<string, WorkOwner>();
  const keepMessage = (message: MessageRecord) => owners.set(`inbound:${message.key}`, { message, provenance: originalChatProvenance(message) });
  const keepSegment = (segment: SegmentRecord) => {
    const message = hostMessage(state, segment);
    owners.set(`outbound:${segment.segmentId}`, { message, segment, provenance: segment.provenance });
    return message;
  };
  const openConfirmations = new Set<string>();
  for (const segment of Object.values(state.segments)) {
    const reply = state.replies[segment.replyId]!;
    if (!isOpenRound(reply)) continue;
    if (confirmedRoundSegment(segment)) {
      openConfirmations.add(reply.replyId);
      if (!reply.imageInput && !reply.mergedImageInput) keepSegment(segment);
    } else if (segment.state === 'unknown' && segment.awaitingConfirmationUntil !== undefined) {
      // Keep staged inputs until the seal transaction; an in-window receipt may be finishing
      // authorization while any unrelated transaction sees the wall clock past the deadline.
      openConfirmations.add(reply.replyId);
    }
  }
  for (const reply of Object.values(state.replies)) {
    if (!noRecovery.has(reply.state) || openConfirmations.has(reply.replyId)) {
      for (const key of roundInputs(reply)) keepMessage(state.messages[key]!);
    }
  }
  for (const task of Object.values(state.tasks)) {
    // Explicit manual retries of dead letters are supported; they still own work until done/cancelled.
    if (task.state === 'done' || task.state === 'cancelled') continue;
    if (task.kind === 'retain' && task.messageKey) keepMessage(state.messages[task.messageKey]!);
    if (task.kind === 'experience' && task.segmentId) keepMessage(keepSegment(state.segments[task.segmentId]!));
    if (task.kind === 'round-retain' && task.replyId) {
      const reply = state.replies[task.replyId]!;
      for (const key of roundInputs(reply)) keepMessage(state.messages[key]!);
      for (const id of reply.retainSeal?.segmentIds ?? []) keepSegment(state.segments[id]!);
    }
  }
  for (const segment of Object.values(state.segments)) {
    const reply = state.replies[segment.replyId]!;
    if (segment.state === 'prepared' || segment.state === 'sending'
      || (segment.state === 'unknown' && (reply.retainMode === 'round'
        ? !cold && isOpenRound(reply) && segment.awaitingConfirmationUntil !== undefined
        : (segment.awaitingConfirmationUntil ?? 0) > now))) {
      keepSegment(segment);
    }
  }
  return owners;
}

export function restoreWork(row: StagedChatBody, owner: WorkOwner): void {
  const { message, segment } = owner;
  if (segment) {
    if (row.text === undefined || textHash(row.text) !== segment.bodyHash || row.sanitizedEventJson !== undefined) throw new Error('chat-work-invalid');
    segment.text = row.text;
  } else {
    if (row.text !== undefined) message.text = row.text;
    if (row.sanitizedEventJson !== undefined) message.sanitizedEventJson = row.sanitizedEventJson;
  }
}

/** Writes only changed staging rows. In-memory state holds the active working set, not history. */
export function projectChatWork(before: Readonly<ControlState> | undefined, draft: ControlState, now: number, allowed: CanStore,
  priorIds?: ReadonlySet<string>, targets: readonly ForgetTarget[] = [], cold = false): ChatMutation {
  const current = workOwners(draft, now, cold);
  const stage: StagedChatBody[] = [];
  const unstage = new Set(priorIds);
  if (before && !priorIds) {
    for (const message of Object.values(before.messages)) if (message.text !== undefined || message.sanitizedEventJson !== undefined) unstage.add(`inbound:${message.key}`);
    for (const segment of Object.values(before.segments)) if (segment.text !== undefined) unstage.add(`outbound:${segment.segmentId}`);
  }
  const retained = new Set<string>();
  for (const [id, owner] of current) {
    const { message, segment, provenance } = owner;
    const text = segment ? segment.text : message.text;
    const json = segment ? undefined : message.sanitizedEventJson;
    if ((text === undefined && json === undefined) || targets.some(target => chatAffected(provenance, target)) || !allowed(message, provenance)) continue;
    retained.add(id);
    unstage.delete(id);
    const prior = segment ? before?.segments[segment.segmentId] : before?.messages[message.key];
    const priorJson = before?.messages[message.key]?.sanitizedEventJson;
    if (prior?.text !== text || (!segment && priorJson !== json)
      || (segment && prior && 'provenance' in prior && fingerprint(prior.provenance) !== fingerprint(provenance))) {
      stage.push({ id, provenance, ...(text === undefined ? {} : { text }), ...(json === undefined ? {} : { sanitizedEventJson: json }) });
    }
  }
  for (const message of Object.values(draft.messages)) if (!retained.has(`inbound:${message.key}`)) {
    delete message.text; delete message.sanitizedEventJson;
  }
  for (const segment of Object.values(draft.segments)) if (!retained.has(`outbound:${segment.segmentId}`)) delete segment.text;
  return { stage, unstage: [...unstage] };
}

export function bodyFreeControl(state: ControlState): ControlState {
  const messages = Object.fromEntries(Object.entries(state.messages).map(([key, { text: _text, sanitizedEventJson: _event, ...record }]) => [key, record]));
  const segments = Object.fromEntries(Object.entries(state.segments).map(([key, { text: _text, ...record }]) => [key, record]));
  return { ...state, messages, segments };
}

export function startupChatAuthority(state: ControlState, message: MessageRecord, provenance: Provenance): boolean {
  if (message.state !== 'active' || state.forgottenMessages[message.key] || !provenance.messageKeys.every(key =>
    state.messages[key]?.state === 'active' && !state.forgottenMessages[key])) return false;
  return provenance.sourceRefs.every(ref => {
    const source = state.sources[ref.sourceId];
    return !!source && source.allowed && !source.forgotten && source.sourceEpoch === ref.sourceEpoch
      && (state.forgottenSources[ref.sourceId] ?? 0) < ref.sourceEpoch;
  });
}
