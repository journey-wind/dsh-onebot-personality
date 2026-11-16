import { Logger, type Context } from '@deepseek-ai/cordis';
import { assistantStreamChunks } from '@deepseek-ai/dsh-llm';
import type { MessageId } from '@deepseek-ai/dsh-llm';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import { StageError } from './calls.js';

/** Read the authoritative contiguous log, not the backend's optional stat metrics. */
export async function readStoredSession(hostCtx: Context, sessionId: SessionId, signal: AbortSignal) {
  signal.throwIfAborted();
  let handle;
  try {
    handle = await hostCtx.sessionPersistence.open(sessionId, 'read', { signal });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SessionPersistenceNotFoundError) return undefined;
    throw error;
  }
  try {
    const events: SessionEvent[] = [];
    for (;;) {
      signal.throwIfAborted();
      const page = await handle.read(events.length, 512, { signal });
      if (!page.events.length) break;
      for (const event of page.events) {
        if (event.seq !== events.length) throw new StageError('reply', 'dsh-history-unverified');
        events.push(event);
      }
    }
    signal.throwIfAborted();
    return { header: handle.header, events, eventCount: events.length };
  } finally {
    // An acquired read handle must close even after business cancellation.
    await handle.close();
  }
}

/** One owned user input/turn, many model/tool steps; only its final text is sent to QQ. */
export function readCompletedReply(events: readonly SessionEvent[], promptId: MessageId, logger?: Pick<Logger, 'warn'>,): string {
  const starts = events.filter(event => event.type === 'turn/start');
  const ends = events.filter(event => event.type === 'turn/end');
  const users = events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user');
  const [start] = starts; const [end] = ends; const [user] = users;
  
logger?.warn("readCompletedReply",{
  events:events,
})

  if (starts.length !== 1 || ends.length !== 1 || users.length !== 1
    || !start || !end || !user || user.type !== 'user/message'
    || user.data.id !== promptId || end.data.turn !== start.data.turn
    || end.data.reason.kind !== 'completed' || !(start.seq < user.seq && user.seq < end.seq)) {
    throw new StageError('reply', 'dsh-incomplete-turn');
  }
  const steps = new Set<number>();
  const openSteps = new Set<number>();
  const pending = new Map<string, number>();
  const seenCalls = new Set<string>();
  for (const event of events) {
    if (event.type === 'step/start' || event.type === 'step/end'
      || event.type === 'assistant/message' || event.type === 'assistant/attempt'
      || event.type === 'tool/call' || event.type === 'tool/result') {
      if (event.data.turn !== start.data.turn || event.seq <= start.seq || event.seq >= end.seq) {
        throw new StageError('reply', 'dsh-incomplete-turn');
      }
      const step = event.data.step;
      if (event.type === 'step/start') {
        if (steps.has(step) || openSteps.size) throw new StageError('reply', 'dsh-incomplete-turn');
        steps.add(step); openSteps.add(step);
      } else if (event.type === 'step/end') {
        if (!openSteps.delete(step) || [...pending.values()].includes(step)) {
          throw new StageError('reply', 'dsh-incomplete-tools');
        }
      } else if (!openSteps.has(step)) {
        throw new StageError('reply', 'dsh-incomplete-turn');
      }
      if (event.type === 'tool/call') {
        if (seenCalls.has(event.data.callId)) throw new StageError('reply', 'dsh-incomplete-tools');
        seenCalls.add(event.data.callId); pending.set(event.data.callId, step);
      } else if (event.type === 'tool/result') {
        const id = event.data.message.toolCallId;
        if (pending.get(id) !== step) throw new StageError('reply', 'dsh-incomplete-tools');
        pending.delete(id);
      }
    }
  }
  if (openSteps.size || pending.size) throw new StageError('reply', 'dsh-incomplete-tools');
  const replies = events.filter(event => event.type === 'assistant/message');
  const reply = replies.at(-1);
  if (!reply || reply.data.interrupted || reply.seq <= user.seq) {
    throw new StageError('reply', 'dsh-incomplete-turn');
  }
  // A tool may conclude a turn without a final model response. Do not send its preamble as the answer.
  const finishes = assistantStreamChunks(reply.data.stream, 'finish');
  if (finishes.length !== 1 || finishes[0]?.reason.kind !== 'stop') {
    throw new StageError('reply', 'incomplete-output');
  }
  const blocks = reply.data.message.content;
  if (blocks.some(block => block.type !== 'text' && block.type !== 'reasoning')) {
    throw new StageError('reply', 'dsh-no-final-text');
  }
  if (events.some(event => event.seq > reply.seq
    && (event.type === 'step/start' || event.type === 'assistant/attempt' || event.type === 'tool/call'))) {
    throw new StageError('reply', 'dsh-incomplete-turn');
  }
  const text = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
  if (!text.trim() || Buffer.byteLength(text, 'utf8') > 131_072) throw new StageError('reply', 'dsh-invalid-output');
  return text;
}
