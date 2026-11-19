import { chatAffected, DEFAULT_CHAT_LIMIT, sourceOf } from './chat.js';
import type { ChatMetadata, ChatMutation, ChatReadQuery, ChatScope, ChatWrite } from './chat.js';

/** Mirrors the timeline for repositories injected with test cells, never a production fallback. */
export class MemoryChat {
  private readonly rows = new Map<string, ChatWrite>();
  constructor(private readonly retention = DEFAULT_CHAT_LIMIT) {}
  apply(mutation: ChatMutation): void {
    for (const id of mutation.deleteIds ?? []) this.rows.delete(id);
    if (mutation.deleteTargets?.length) for (const row of this.rows.values()) {
      if (mutation.deleteTargets.some(target => chatAffected(row.provenance, target))) this.rows.delete(row.id);
    }
    for (const row of mutation.inserts ?? []) {
      this.rows.set(row.id, structuredClone(row));
      const stack = [...this.rows.values()].filter(item => this.matches(item, row)).sort((a, b) => b.timelineSeq - a.timelineSeq);
      for (const older of stack.slice(this.retention)) this.rows.delete(older.id);
    }
  }
  private matches(row: ChatMetadata, scope: ChatScope): boolean {
    return row.botId === scope.botId && row.personalityId === scope.personalityId && sourceOf(row) === sourceOf(scope);
  }
  private metadataOnly({ text: _text, sanitizedEventJson: _event, ...row }: ChatWrite): ChatMetadata { return structuredClone(row); }
  *metadata(query: ChatReadQuery): Iterable<ChatMetadata> {
    for (const row of [...this.rows.values()].sort((a, b) => b.timelineSeq - a.timelineSeq)) {
      if (row.orderKnown && this.matches(row, query.scope) && row.timelineSeq > query.after && row.timelineSeq < query.before
        && row.timelineSeq <= query.through && (!query.outboundOnly || row.direction === 'outbound')) yield this.metadataOnly(row);
    }
  }
  byId(id: string, scope: ChatScope): ChatMetadata | undefined {
    const row = this.rows.get(id);
    return row && this.matches(row, scope) ? this.metadataOnly(row) : undefined;
  }
  body(id: string) { const row = this.rows.get(id); return row && { text: row.text, sanitizedEventJson: row.sanitizedEventJson }; }
}
