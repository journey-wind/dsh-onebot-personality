import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { chatAffected, sourceOf } from './chat.js';
import type { ChatBody, ChatMetadata, ChatMutation, ChatReadQuery, ChatScope, StagedChatBody } from './chat.js';
import { provenanceSchema } from './model.js';
import type { Provenance } from './model.js';

export const CHAT_SQL_SCHEMA = {
  chat_messages: `CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL, personality_id TEXT NOT NULL, source TEXT NOT NULL,
    timeline_seq INTEGER NOT NULL UNIQUE CHECK(timeline_seq BETWEEN 1 AND 9007199254740991),
    order_known INTEGER NOT NULL CHECK(order_known IN (0,1)),
    timestamp_ms INTEGER CHECK(timestamp_ms BETWEEN 0 AND 9007199254740991),
    direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
    user_id TEXT, anonymous_id TEXT, message_key TEXT NOT NULL, onebot_message_id TEXT NOT NULL,
    reply_task_id TEXT, segment_index INTEGER CHECK(segment_index BETWEEN 0 AND 9007199254740991),
    provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)),
    content TEXT NOT NULL CHECK(length(content) <= 65536),
    sanitized_event_json TEXT CHECK(length(sanitized_event_json) <= 1048576),
    CHECK((order_known = 0 AND direction = 'outbound') OR (order_known = 1 AND timestamp_ms IS NOT NULL)),
    CHECK((direction = 'inbound' AND reply_task_id IS NULL AND segment_index IS NULL AND ((user_id IS NULL) <> (anonymous_id IS NULL)))
      OR (direction = 'outbound' AND reply_task_id IS NOT NULL AND segment_index IS NOT NULL AND user_id IS NOT NULL AND user_id = bot_id
        AND anonymous_id IS NULL AND sanitized_event_json IS NULL))
  ) STRICT`,
  chat_messages_stack: 'CREATE INDEX chat_messages_stack ON chat_messages(bot_id, personality_id, source, timeline_seq DESC)',
  chat_work: `CREATE TABLE chat_work (
    id TEXT PRIMARY KEY NOT NULL, provenance_json TEXT NOT NULL CHECK(json_valid(provenance_json)),
    content TEXT CHECK(length(content) <= 65536), sanitized_event_json TEXT CHECK(length(sanitized_event_json) <= 1048576),
    CHECK(content IS NOT NULL OR sanitized_event_json IS NOT NULL)
  ) STRICT`,
};

const metadataColumns = 'id, bot_id, personality_id, source, timeline_seq, order_known, timestamp_ms, direction, user_id, anonymous_id, message_key, onebot_message_id, reply_task_id, segment_index, provenance_json';
const scopeWhere = 'bot_id = ? AND personality_id = ? AND source = ?';
const trimStack = `DELETE FROM chat_messages WHERE id IN (
  SELECT id FROM chat_messages WHERE ${scopeWhere} ORDER BY timeline_seq DESC LIMIT -1 OFFSET ?
)`;
const invalid = (): never => { throw new Error('invalid-chat-storage'); };
function text(value: unknown): string { return typeof value === 'string' ? value : invalid(); }
function id(value: unknown): string { const str = text(value); return /^[1-9][0-9]{0,31}$/.test(str) ? str : invalid(); }
function number(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalid(); }
function provenance(value: unknown): Provenance { return provenanceSchema.parse(JSON.parse(text(value))); }
function decodeMetadata(row: Record<string, unknown>): ChatMetadata {
  const source = text(row.source);
  const [conversationType, conversationId] = source.split(':');
  if ((conversationType !== 'group' && conversationType !== 'private') || source !== `${conversationType}:${conversationId}`) return invalid();
  const direction = row.direction;
  if (direction !== 'inbound' && direction !== 'outbound') return invalid();
  const orderKnown = row.order_known === 1;
  if (!orderKnown && row.order_known !== 0) return invalid();
  return {
    id: text(row.id), botId: id(row.bot_id), personalityId: text(row.personality_id), conversationType,
    conversationId: id(conversationId), timelineSeq: number(row.timeline_seq), orderKnown, direction,
    timestampMs: row.timestamp_ms === null ? null : number(row.timestamp_ms), messageKey: text(row.message_key),
    onebotMessageId: text(row.onebot_message_id), provenance: provenance(row.provenance_json),
    ...(row.user_id === null ? {} : { userId: id(row.user_id) }),
    ...(row.anonymous_id === null ? {} : { anonymousId: text(row.anonymous_id) }),
    ...(row.reply_task_id === null ? {} : { replyTaskId: text(row.reply_task_id) }),
    ...(row.segment_index === null ? {} : { segmentIndex: number(row.segment_index) }),
  };
}
function decodeBody(row: Record<string, unknown>): ChatBody {
  return {
    ...(row.content === null ? {} : { text: text(row.content) }),
    ...(row.sanitized_event_json === null ? {} : { sanitizedEventJson: text(row.sanitized_event_json) }),
  };
}

/** Called only within the owner/path checked backend. SQL and tables are private to this module. */
export class SqlChat {
  constructor(private readonly db: DatabaseSync, private readonly retention: number) {}
  *allMetadata(): Iterable<ChatMetadata> {
    for (const row of this.db.prepare(`SELECT ${metadataColumns} FROM chat_messages`).iterate()) yield decodeMetadata(row);
  }
  *metadata(query: ChatReadQuery): Iterable<ChatMetadata> {
    const { scope, after, before, through, outboundOnly } = query;
    const statement = this.db.prepare(`SELECT ${metadataColumns} FROM chat_messages
      WHERE ${scopeWhere} AND timeline_seq > ? AND timeline_seq < ? AND timeline_seq <= ? AND order_known = 1
        AND (? = 0 OR direction = 'outbound') ORDER BY timeline_seq DESC`);
    for (const row of statement.iterate(scope.botId, scope.personalityId, sourceOf(scope), after, before, through, Number(outboundOnly))) {
      yield decodeMetadata(row);
    }
  }
  byId(id: string, scope: ChatScope): ChatMetadata | undefined {
    const row = this.db.prepare(`SELECT ${metadataColumns} FROM chat_messages WHERE id = ? AND ${scopeWhere}`)
      .get(id, scope.botId, scope.personalityId, sourceOf(scope));
    return row ? decodeMetadata(row) : undefined;
  }
  body(id: string): ChatBody | undefined {
    const row = this.db.prepare('SELECT content, sanitized_event_json FROM chat_messages WHERE id = ?').get(id);
    return row ? decodeBody(row) : undefined;
  }
  *staged(validate: (id: string, provenance: Provenance) => boolean): Iterable<StagedChatBody> {
    const read = this.db.prepare('SELECT content, sanitized_event_json FROM chat_work WHERE id = ?');
    for (const row of this.db.prepare('SELECT id, provenance_json FROM chat_work').iterate()) {
      const key = text(row.id); const closure = provenance(row.provenance_json);
      if (!validate(key, closure)) continue;
      const body = read.get(key);
      if (!body) invalid();
      yield { id: key, provenance: closure, ...decodeBody(body!) };
    }
  }
  apply(mutation: ChatMutation): void {
    let removeChat: StatementSync | undefined;
    let removeWork: StatementSync | undefined;
    const deleteChat = (id: string) => (removeChat ??= this.db.prepare('DELETE FROM chat_messages WHERE id = ?')).run(id);
    const deleteWork = (id: string) => (removeWork ??= this.db.prepare('DELETE FROM chat_work WHERE id = ?')).run(id);
    for (const id of mutation.deleteIds ?? []) deleteChat(id);
    for (const id of mutation.unstage ?? []) deleteWork(id);
    if (mutation.deleteTargets?.length) {
      const matches = (value: unknown): boolean => {
        const closure = provenance(value);
        return mutation.deleteTargets!.some(target => chatAffected(closure, target));
      };
      // Only metadata is scanned; affected provenance may reference a different chat stack.
      for (const { id, provenance_json } of this.db.prepare('SELECT id, provenance_json FROM chat_messages').all()) {
        if (matches(provenance_json)) deleteChat(text(id));
      }
      for (const { id, provenance_json } of this.db.prepare('SELECT id, provenance_json FROM chat_work').all()) {
        if (matches(provenance_json)) deleteWork(text(id));
      }
    }
    if (mutation.inserts?.length) {
      const insert = this.db.prepare(`INSERT INTO chat_messages(${metadataColumns}, content, sanitized_event_json)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const trim = mutation.trimAll ? undefined : this.db.prepare(trimStack);
      for (const row of mutation.inserts) {
        const source = sourceOf(row);
        insert.run(row.id, row.botId, row.personalityId, source, row.timelineSeq, Number(row.orderKnown), row.timestampMs,
          row.direction, row.userId ?? null, row.anonymousId ?? null, row.messageKey!, row.onebotMessageId!,
          row.replyTaskId ?? null, row.segmentIndex ?? null, JSON.stringify(row.provenance), row.text, row.sanitizedEventJson ?? null);
        trim?.run(row.botId, row.personalityId, source, this.retention);
      }
    }
    if (mutation.stage?.length) {
      const stage = this.db.prepare(`INSERT INTO chat_work(id, provenance_json, content, sanitized_event_json) VALUES(?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET provenance_json=excluded.provenance_json, content=excluded.content, sanitized_event_json=excluded.sanitized_event_json`);
      for (const row of mutation.stage) stage.run(row.id, JSON.stringify(row.provenance), row.text ?? null, row.sanitizedEventJson ?? null);
    }
    if (mutation.trimAll) this.db.prepare(`DELETE FROM chat_messages WHERE id IN (
      SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY bot_id, personality_id, source ORDER BY timeline_seq DESC) AS stack_rank
        FROM chat_messages) WHERE stack_rank > ?
    )`).run(this.retention);
  }
}
