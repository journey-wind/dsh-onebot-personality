import { fingerprint } from '../llm/routes.js';
import type { ControlState, ReplyRecord, SegmentRecord } from '../storage/model.js';

export const ROUND_LATE_RECEIPT_MS = 120_000;

export function roundTaskId(replyId: string): string { return `round-retain-${fingerprint(replyId)}`; }

export function roundInputs(reply: ReplyRecord): readonly string[] { return reply.inputMessageKeys ?? [reply.messageKey]; }

export function roundSegments(state: Readonly<ControlState>, replyId: string): SegmentRecord[] {
  return Object.values(state.segments).filter(segment => segment.replyId === replyId).sort((a, b) => a.index - b.index);
}

export function isOpenRound(reply: ReplyRecord): boolean {
  return reply.retainMode === 'round' && !reply.retainSeal && !reply.mergedInto;
}

export function isOnlineReply(reply: ReplyRecord): boolean {
  return reply.state === 'pending' || reply.state === 'generating' || reply.state === 'prepared' || reply.state === 'sending';
}

export function inWindowSuccess(segment: SegmentRecord): boolean {
  return segment.state === 'succeeded' && segment.qqMessageId !== undefined && segment.confirmedAt !== undefined
    && segment.awaitingConfirmationUntil !== undefined && segment.confirmedAt < segment.awaitingConfirmationUntil;
}

export function confirmedRoundSegment(segment: SegmentRecord): boolean {
  return segment.roundConfirmed === true && inWindowSuccess(segment);
}

export function roundReady(reply: ReplyRecord, segments: readonly SegmentRecord[], now: number, awaitReceipts = true): boolean {
  return isOpenRound(reply) && !isOnlineReply(reply) && !segments.some(segment =>
    segment.state === 'prepared' || segment.state === 'sending'
    || (awaitReceipts && segment.state === 'unknown' && (segment.awaitingConfirmationUntil ?? 0) > now));
}

/** A new leader's slot becomes its retain task's slot at the seal commit, never two slots. */
export function pendingQueueOccupancy(state: Readonly<ControlState>): number {
  let count = Object.values(state.tasks).filter(task => task.state === 'pending' || task.state === 'running' || task.state === 'retry').length;
  const attempted = new Set(Object.values(state.segments).filter(segment =>
    confirmedRoundSegment(segment) || ((segment.state === 'sending' || segment.state === 'unknown')
      && segment.awaitingConfirmationUntil !== undefined))
    .map(segment => segment.replyId));
  for (const reply of Object.values(state.replies)) {
    if (isOpenRound(reply) && (isOnlineReply(reply) || attempted.has(reply.replyId))) count++;
  }
  return count;
}
