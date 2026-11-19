import { fingerprint } from '../llm/routes.js';
import type { KnowledgeService, DocumentDetail, DocumentSummary } from 'dsh-knowledge/knowledge';
import type { MessageRecord, ControlState, Provenance } from '../storage/model.js';
import { ControlRepository } from '../storage/repository.js';

/** This namespace is separate from every long-term memory bank. */
export const PENDING_TOPIC_GROUP = 'dsh-onebot-personality/pending-topics/v1';
export type TopicKnowledgeService = Pick<KnowledgeService,
  'whenReady' | 'listBases' | 'createBase' | 'getConfigFor' | 'listDocuments' | 'getDocument' |
  'addTextDocument' | 'deleteDocument' | 'search'>;
export interface TopicSelectionInput {
  messages: readonly MessageRecord[];
  topics: readonly { messageKey: string; topic: string; mergeable: boolean; mode?: 'chat' | 'recall' | 'reflect'; provenance?: Provenance }[];
  threshold: number;
  signal: AbortSignal;
  deadlineAt: number;
  authorize: (messageKeys: readonly string[]) => Promise<void>;
  validateLive: () => boolean;
}
export type TopicAuthorityInput = Omit<TopicSelectionInput, 'topics' | 'threshold'>;
export class TopicIndexError extends Error {
  override readonly name = 'TopicIndexError';
  constructor(readonly code: string) { super(code); }
}
const fail = (code: string): never => { throw new TopicIndexError(code); };
const terminal = new Set(['completed', 'partial', 'unknown', 'failed', 'cancelled']);
const MAX_TOPIC_CHARS = 2000; // Knowledge's public single-query character limit.
type Entry = NonNullable<ControlState['topicIndex']>['documents'][string];

/** Temporary source index. SDK mutations are drained, never abandoned by a cancellation race. */
export class PendingTopicIndex {
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly repository: ControlRepository, private readonly knowledge: TopicKnowledgeService,
    private readonly options: { isLive: () => boolean }) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(operation);
    this.tail = pending.then(() => {}, () => {});
    return pending;
  }
  private live(): void { if (this.options.isLive() !== true) fail('topic-index-stopped'); }
  private check(input: TopicAuthorityInput): void {
    this.live(); input.signal.throwIfAborted();
    if (Date.now() >= input.deadlineAt) fail('topic-index-deadline');
    if (input.validateLive() !== true) fail('topic-index-authorization-invalid');
  }
  private async authorize(input: TopicAuthorityInput, keys: readonly string[]): Promise<void> {
    this.check(input); await input.authorize(keys); this.check(input);
    const state = this.repository.read();
    for (const key of keys) {
      if (!state.messages[key] || state.messages[key]!.state !== 'active' || state.forgottenMessages[key]) {
        fail('topic-index-message-unavailable');
      }
    }
  }
  private async metadata(mutate: (state: ControlState) => void): Promise<void> {
    this.live();
    await this.repository.transact({ kind: 'metadata', fence: this.repository.fence }, state => {
      this.live(); mutate(state);
    });
  }
  private baseKey(message: MessageRecord): string {
    return fingerprint([message.botId, message.personalityId, message.conversationType, message.conversationId]);
  }
  private description(baseKey: string): string {
    return JSON.stringify({ namespace: PENDING_TOPIC_GROUP, purpose: 'temporary-message-topics', baseKey });
  }
  private findBase(baseKey: string): string | undefined {
    this.live();
    const remembered = this.repository.read().topicIndex?.bases[baseKey];
    const description = this.description(baseKey);
    const matches = this.knowledge.listBases().filter(base => base.id === remembered || base.description === description);
    if (matches.length > 1) fail('topic-index-base-ambiguous');
    const base = matches[0];
    if (!base) { if (remembered) fail('topic-index-base-missing'); return undefined; }
    if (base.description !== description || base.group !== PENDING_TOPIC_GROUP
      || (remembered && base.id !== remembered)) fail('topic-index-base-conflict');
    return base.id;
  }
  private async base(baseKey: string): Promise<string> {
    this.live(); await this.knowledge.whenReady(); this.live();
    let id = this.findBase(baseKey);
    if (!id) {
      // description + group are the durable provisioning identity, even if create rejects after persisting.
      try {
        await this.knowledge.createBase({ name: 'OneBot pending message topics', group: PENDING_TOPIC_GROUP,
          description: this.description(baseKey), config: {
            autoRetrieve: false, injectUsagePrompt: false, autoRetrieveWeight: 0, searchMode: 'vector',
            smartChunk: false, semanticChunk: false, structuredChunking: false,
            chunkSize: MAX_TOPIC_CHARS + 1, chunkOverlap: 0, chunkTokenLimit: 0,
          } });
      } catch { /* Enumerate the authoritative public list before considering another create. */ }
      id = this.findBase(baseKey);
      if (!id) fail('topic-index-base-create-unconfirmed');
    }
    const config = this.knowledge.getConfigFor(id);
    if (config.autoRetrieve !== false || config.injectUsagePrompt !== false || config.autoRetrieveWeight !== 0
      || config.smartChunk !== false || config.semanticChunk !== false || config.structuredChunking !== false
      || config.chunkSize < MAX_TOPIC_CHARS || config.chunkOverlap !== 0 || config.chunkTokenLimit !== 0) {
      fail('topic-index-base-config-conflict');
    }
    if (this.repository.read().topicIndex?.bases[baseKey] !== id) {
      const baseId = id!;
      await this.metadata(state => { state.topicIndex ??= { bases: {}, documents: {} }; state.topicIndex.bases[baseKey] = baseId; });
    }
    return id!;
  }
  private title(marker: string, message: MessageRecord): string {
    return JSON.stringify({ namespace: PENDING_TOPIC_GROUP, marker, botId: message.botId,
      personalityId: message.personalityId, messageKey: message.key,
      ...(message.conversationType === 'group' ? { group_id: message.conversationId } : { user_id: message.conversationId }) });
  }
  private hasMarker(title: string, marker: string): boolean {
    try {
      const value: unknown = JSON.parse(title);
      return !!value && typeof value === 'object' && 'namespace' in value && value.namespace === PENDING_TOPIC_GROUP
        && 'marker' in value && value.marker === marker;
    } catch { return false; }
  }
  private documents(baseId: string, entry: Entry): DocumentSummary[] {
    this.live();
    const docs = this.knowledge.listDocuments(baseId);
    if (docs.some(doc => doc.baseId !== baseId)) fail('topic-index-document-scope-conflict');
    const matches = docs.filter(doc => this.hasMarker(doc.title, entry.marker));
    if (entry.docId && docs.some(doc => doc.id === entry.docId && !this.hasMarker(doc.title, entry.marker))) {
      fail('topic-index-document-marker-conflict');
    }
    return matches;
  }
  private marker(baseKey: string, topic: string, provenance?: Provenance): string {
    return provenance ? fingerprint(['pending-group-topic/v1', baseKey, topic, provenance])
      : fingerprint(['pending-topic/v1', baseKey, topic]);
  }
  private readTopic(baseId: string, summary: DocumentSummary, message: MessageRecord, entry: Entry): DocumentDetail {
    const { marker, provenance } = entry;
    this.live();
    const doc = this.knowledge.getDocument(summary.id, { includeChunks: false, rawTextLimit: MAX_TOPIC_CHARS + 1 });
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(doc.title) as Record<string, unknown>; }
    catch { return fail('topic-index-document-invalid'); }
    if (doc.id !== summary.id || doc.baseId !== baseId || doc.sourceType !== 'text'
      || !this.hasMarker(doc.title, marker) || metadata.botId !== message.botId || metadata.personalityId !== message.personalityId
      || (message.conversationType === 'group' ? metadata.group_id !== message.conversationId : metadata.user_id !== message.conversationId)
      || typeof metadata.messageKey !== 'string' || doc.rawTextTruncated || doc.rawText === undefined
      || doc.rawText.length !== doc.charCount || !doc.rawText.trim() || doc.rawText.length > MAX_TOPIC_CHARS
      || this.marker(this.baseKey(message), doc.rawText, provenance) !== marker) {
      fail('topic-index-document-invalid');
    }
    return doc;
  }
  private async index(baseId: string, message: MessageRecord, topic: string, mergeable: boolean, input: TopicSelectionInput,
    mode: 'chat' | 'recall' | 'reflect' = 'recall', provenance?: Provenance) {
    await this.authorize(input, [message.key]);
    const baseKey = this.baseKey(message);
    const marker = this.marker(baseKey, topic, provenance);
    let entry = this.repository.read().topicIndex?.documents[message.key];
    if (entry && provenance && entry.marker !== marker) {
      await this.removeEntry(baseId, message.key, entry);
      await this.authorize(input, [message.key]);
      entry = undefined;
    }
    if (!entry) {
      await this.metadata(state => {
        this.check(input); state.topicIndex ??= { bases: {}, documents: {} };
        state.topicIndex.documents[message.key] ??= { marker, baseKey, mergeable, mode, ...(provenance ? { provenance } : {}) };
      });
      entry = this.repository.read().topicIndex!.documents[message.key]!;
    }
    if (entry.baseKey !== this.baseKey(message)) fail('topic-index-document-scope-conflict');
    let matches = this.documents(baseId, entry);
    if (!matches.length) {
      if (entry.docId) fail('topic-index-document-missing');
      await this.authorize(input, [message.key]);
      try {
        await this.knowledge.addTextDocument({ baseId, title: this.title(entry.marker, message), content: topic });
      } catch { /* A rejection may follow the durable write: reconcile without re-submission. */ }
      // No cancellation check before recording the actual outcome: a late write must remain discoverable.
      matches = this.documents(baseId, entry);
      if (!matches.length) fail('topic-index-document-write-unconfirmed');
    }
    if (matches.length !== 1) fail('topic-index-document-ambiguous');
    const summary = matches[0]!;
    // A late SDK write stays discoverable by its marker, even if authorization has since been revoked.
    await this.authorize(input, [message.key]);
    const doc = this.readTopic(baseId, summary, message, entry);
    if (entry.docId !== doc.id) {
      const marker = entry.marker;
      await this.metadata(state => {
        const current = state.topicIndex?.documents[message.key];
        if (!current || current.marker !== marker) fail('topic-index-intent-changed');
        current!.docId = doc.id;
      });
    }
    this.check(input);
    return { docId: doc.id, topic: doc.rawText!, mergeable: entry.mergeable === true, ready: summary.embedded && summary.status !== 'failed'
      && summary.status !== 'processing' && summary.status !== 'pending' && !summary.embeddingError && doc.chunkCount === 1 };
  }

  /** First successful index is authoritative; callers need not rerun router for waiting messages. */
  readTopics(input: TopicAuthorityInput): Promise<readonly { messageKey: string; topic: string; mergeable: boolean; mode?: 'chat' | 'recall' | 'reflect' }[]> {
    return this.serial(async () => {
      await this.authorize(input, input.messages.map(message => message.key));
      await this.knowledge.whenReady(); this.check(input);
      const result: { messageKey: string; topic: string; mergeable: boolean; mode?: 'chat' | 'recall' | 'reflect' }[] = [];
      for (const message of input.messages) {
        const entry = this.repository.read().topicIndex?.documents[message.key];
        if (!entry || entry.provenance) continue;
        if (entry.baseKey !== this.baseKey(message)) fail('topic-index-document-scope-conflict');
        const baseId = this.findBase(entry.baseKey);
        if (!baseId) fail('topic-index-base-missing');
        const matches = this.documents(baseId!, entry);
        if (!matches.length && !entry.docId) continue;
        if (matches.length !== 1) fail('topic-index-document-ambiguous');
        const doc = this.readTopic(baseId!, matches[0]!, message, entry);
        await this.authorize(input, [message.key]);
        result.push({ messageKey: message.key, topic: doc.rawText!, mergeable: entry.mergeable === true, mode: entry.mode ?? 'recall' });
      }
      this.check(input);
      return result;
    });
  }

  select(input: TopicSelectionInput): Promise<string[]> {
    return this.serial(async () => {
      try { return await this.selectNow(input); }
      catch (error) {
        if (error instanceof TopicIndexError || input.signal.aborted) throw error;
        throw new TopicIndexError('topic-index-operation-failed');
      }
    });
  }
  private async selectNow(input: TopicSelectionInput): Promise<string[]> {
    this.check(input);
    if (!Number.isFinite(input.threshold) || input.threshold < 0 || input.threshold > 1
      || !Number.isFinite(input.deadlineAt)) fail('topic-index-invalid-input');
    const messages = [...input.messages].sort((a, b) => a.sequence - b.sequence || a.key.localeCompare(b.key));
    const seed = messages[0];
    if (!seed) return [];
    const keys = messages.map(message => message.key);
    if (new Set(keys).size !== keys.length || input.topics.length !== messages.length) fail('topic-index-invalid-input');
    const topics = new Map(input.topics.map(topic => [topic.messageKey, topic]));
    if (topics.size !== messages.length || messages.some(message => message.botId !== seed.botId
      || message.personalityId !== seed.personalityId || message.conversationType !== seed.conversationType
      || message.conversationId !== seed.conversationId || !topics.has(message.key))) fail('topic-index-invalid-input');
    for (const topic of topics.values()) {
      if (!topic.topic.trim() || topic.topic.length > MAX_TOPIC_CHARS || typeof topic.mergeable !== 'boolean') {
        fail('topic-index-invalid-topic');
      }
    }
    await this.authorize(input, keys);
    const baseId = await this.base(this.baseKey(seed));
    const indexed = new Map<string, Awaited<ReturnType<PendingTopicIndex['index']>>>();
    for (const message of messages) {
      const topic = topics.get(message.key)!;
      indexed.set(message.key, await this.index(baseId, message, topic.topic, topic.mergeable, input, topic.mode, topic.provenance));
    }
    await this.authorize(input, keys);
    if (this.knowledge.getConfigFor(baseId).embeddingProvider === 'none' || !indexed.get(seed.key)!.mergeable) return [seed.key];
    if ([...indexed.values()].some(item => !item.ready)) fail('topic-index-embedding-unavailable');
    const candidates = messages.filter(message => message.key !== seed.key && indexed.get(message.key)!.mergeable);
    const selected = new Set([seed.key]);
    // Every score compares to seed only, never to another newly selected message.
    for (let offset = 0; offset < candidates.length; offset += 50) {
      const group = candidates.slice(offset, offset + 50);
      await this.authorize(input, [seed.key, ...group.map(message => message.key)]);
      const docKeys = new Map<string, string[]>();
      for (const message of group) {
        const id = indexed.get(message.key)!.docId;
        docKeys.set(id, [...(docKeys.get(id) ?? []), message.key]);
      }
      const result = await this.knowledge.search({ baseId, query: indexed.get(seed.key)!.topic, mode: 'vector',
        threshold: input.threshold, topK: group.length, mmr: false, filter: { docIds: [...docKeys.keys()] } },
      { rerank: 'skip', signal: input.signal, deadlineAt: input.deadlineAt });
      this.check(input);
      if (result.mode !== 'vector' || result.scoreKind !== 'vector_similarity' || result.reranked
        || result.retrieval?.effectiveMode !== 'vector' || result.retrieval.vector.succeeded !== true
        || result.retrieval.vector.attempted !== true) fail('topic-index-vector-required');
      for (const hit of result.hits) {
        if (hit.baseId !== baseId || !docKeys.has(hit.docId) || !Number.isFinite(hit.score)) fail('topic-index-search-scope-conflict');
        if (hit.score >= input.threshold) for (const key of docKeys.get(hit.docId)!) selected.add(key);
      }
    }
    await this.authorize(input, keys);
    return keys.filter(key => selected.has(key));
  }

  private finished(messageKey: string): boolean {
    const state = this.repository.read();
    const message = state.messages[messageKey];
    if (!message || message.state !== 'active' || state.forgottenMessages[messageKey]) return true;
    const replies = Object.values(state.replies).filter(reply => reply.messageKey === messageKey);
    return replies.length > 0 && replies.every(reply => {
      const seen = new Set<string>();
      let current = reply;
      while (current.mergedInto) {
        if (seen.has(current.replyId)) return false;
        seen.add(current.replyId);
        const leader = state.replies[current.mergedInto];
        if (!leader) return false;
        current = leader;
      }
      return terminal.has(current.state);
    });
  }
  private removable(messageKey: string, entry: Entry): boolean {
    if (this.finished(messageKey)) return true;
    const message = this.repository.read().messages[messageKey];
    if (!entry.provenance || !message) return false;
    try {
      this.repository.assertContentAllowed({ kind: 'content', fence: this.repository.fence,
        botId: message.botId, personalityId: message.personalityId, provenance: entry.provenance });
      return false;
    } catch { return true; }
  }
  private async removeEntry(baseId: string, key: string, entry: Entry): Promise<void> {
    const shared = Object.entries(this.repository.read().topicIndex?.documents ?? {})
      .some(([otherKey, other]) => otherKey !== key && other.baseKey === entry.baseKey
        && (other.marker === entry.marker || (entry.docId !== undefined && other.docId === entry.docId))
        && !this.removable(otherKey, other));
    if (!shared) {
      for (const doc of this.documents(baseId, entry)) {
        this.live();
        try { await this.knowledge.deleteDocument(doc.id); }
        catch { /* Deletion may have committed before rejection; enumerate below. */ }
      }
      if (this.documents(baseId, entry).length) fail('topic-index-cleanup-incomplete');
    }
    await this.metadata(state => {
      if (state.topicIndex?.documents[key]?.marker === entry.marker) delete state.topicIndex.documents[key];
    });
  }
  cleanup(): Promise<void> {
    return this.serial(async () => {
      try {
        this.live(); await this.knowledge.whenReady(); this.live();
        const entries = Object.entries(this.repository.read().topicIndex?.documents ?? {});
        let failed = false;
        for (const [key, entry] of entries) {
          if (!this.removable(key, entry)) continue;
          try {
            const baseId = this.findBase(entry.baseKey);
            if (!baseId) fail('topic-index-base-missing');
            await this.removeEntry(baseId!, key, entry);
          } catch { failed = true; }
        }
        if (failed) fail('topic-index-cleanup-incomplete');
      } catch (error) {
        if (error instanceof TopicIndexError) throw error;
        throw new TopicIndexError('topic-index-cleanup-failed');
      }
    });
  }
}
