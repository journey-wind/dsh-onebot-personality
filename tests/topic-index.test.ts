import test from 'node:test';
import assert from 'node:assert/strict';
import type { KnowledgeService, KnowledgeBase, KnowledgeDocument, DocumentSummary, SearchRequest, SearchResult,
  CreateBaseRequest, AddTextDocumentRequest, SearchExecutionOptions } from 'dsh-knowledge/knowledge';
import { PendingTopicIndex, PENDING_TOPIC_GROUP } from '../src/runtime/topic-index.js';
import type { TopicKnowledgeService, TopicSelectionInput } from '../src/runtime/topic-index.js';
import { runtimeFixture } from './helpers/runtime.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

/** Offline seam implementing only the actual public KnowledgeService signatures. */
function fakeKnowledge() {
  const bases: KnowledgeBase[] = [];
  const docs = new Map<string, KnowledgeDocument>();
  const requests: { request: SearchRequest; execution: SearchExecutionOptions | undefined }[] = [];
  let counter = 0;
  let provider: 'local' | 'none' = 'local';
  let afterWrite: (() => Promise<void>) | undefined;
  let rejectCreate = false;
  let failDelete = false;
  let deduplicate = false;
  let scores = new Map<string, number>();
  let transformSearch: ((result: SearchResult) => SearchResult) | undefined;
  const summaries = (baseId: string): DocumentSummary[] => [...docs.values()].filter(doc => doc.baseId === baseId)
    .map(doc => ({ id: doc.id, baseId: doc.baseId, title: doc.title, sourceType: 'text', charCount: doc.charCount,
      chunkCount: doc.chunkCount, embedded: provider !== 'none', status: 'completed', createdAt: doc.createdAt }));
  const service: TopicKnowledgeService = {
    whenReady: async () => {},
    listBases: () => bases.map(base => ({ ...base, documentCount: summaries(base.id).length, chunkCount: summaries(base.id).length,
      charCount: 0, tokenCount: 0, storedDocCount: 0, embedded: provider !== 'none' })),
    createBase: async (request: CreateBaseRequest) => {
      const base: KnowledgeBase = { id: `base-${++counter}`, name: request.name, description: request.description ?? '',
        ...(request.group === undefined ? {} : { group: request.group }),
        ...(request.config === undefined ? {} : { config: request.config }), createdAt: Date.now(), updatedAt: Date.now() };
      bases.push(base);
      if (rejectCreate) throw new Error('private provider text');
      return base;
    },
    getConfigFor: (id?: string) => ({ ...bases.find(base => base.id === id)?.config, embeddingProvider: provider } as ReturnType<KnowledgeService['getConfigFor']>),
    listDocuments: summaries,
    getDocument: (id, options) => {
      const doc = docs.get(id);
      if (!doc) throw new Error('document not found');
      const limit = options?.rawTextLimit ?? Infinity;
      return { id: doc.id, baseId: doc.baseId, title: doc.title, sourceType: doc.sourceType,
        rawText: doc.rawText!.slice(0, limit), rawTextTruncated: doc.rawText!.length > limit,
        charCount: doc.charCount, chunkCount: doc.chunkCount, createdAt: doc.createdAt };
    },
    addTextDocument: async (request: AddTextDocumentRequest) => {
      if (deduplicate && [...docs.values()].some(doc => doc.baseId === request.baseId && doc.rawText === request.content)) {
        throw new Error('duplicate document');
      }
      const doc: KnowledgeDocument = { id: `doc-${++counter}`, baseId: request.baseId, title: request.title,
        sourceType: 'text', rawText: request.content, charCount: request.content.length, chunkCount: 1, createdAt: Date.now() };
      docs.set(doc.id, doc);
      await afterWrite?.();
      return doc;
    },
    deleteDocument: async id => {
      if (failDelete) throw new Error('private SDK failure');
      docs.delete(id);
    },
    search: async (request, execution) => {
      requests.push({ request, execution });
      const result: SearchResult = { query: request.query, mode: 'vector', scoreKind: 'vector_similarity',
        retrieval: { requestedMode: 'vector', effectiveMode: 'vector',
          vector: { attempted: true, succeeded: true, returnedCount: request.filter?.docIds?.length ?? 0 },
          lexical: { attempted: false, succeeded: false, returnedCount: 0 } },
        total: request.filter?.docIds?.length ?? 0, elapsedMs: 0, reranked: false,
        hits: (request.filter?.docIds ?? []).map(id => {
          const doc = docs.get(id)!;
          const meta = JSON.parse(doc.title) as { messageKey: string };
          return { chunkId: `${id}-chunk`, docId: id, baseId: doc.baseId, documentTitle: doc.title, index: 0,
            text: doc.rawText!, score: scores.get(meta.messageKey) ?? 0.95 };
        }) };
      return transformSearch ? transformSearch(result) : result;
    },
  };
  return { service, bases, docs, requests,
    setProvider(value: typeof provider) { provider = value; },
    setAfterWrite(value: typeof afterWrite) { afterWrite = value; },
    rejectCreate() { rejectCreate = true; },
    failDelete(value: boolean) { failDelete = value; },
    deduplicate() { deduplicate = true; },
    scores(value: typeof scores) { scores = value; },
    transformSearch(value: typeof transformSearch) { transformSearch = value; },
  };
}

async function fixture(count = 3, privateChat = false) {
  const f = await runtimeFixture();
  for (let i = 0; i < count; i++) await f.admit({ message_id: `${i + 1}`,
    ...(privateChat ? { message_type: 'private', group_id: undefined } : {}),
    message: [{ type: 'at', data: { qq: '100' } }, { type: 'text', data: { text: `question ${i}` } }] });
  const messages = Object.values(f.repository.read().messages).sort((a, b) => a.sequence - b.sequence);
  const knowledge = fakeKnowledge();
  let live = true;
  const index = new PendingTopicIndex(f.repository, knowledge.service, { isLive: () => live });
  const controller = new AbortController();
  const authorized: string[][] = [];
  const input: TopicSelectionInput = { messages,
    topics: messages.map((message, i) => ({ messageKey: message.key, topic: `topic ${i}`, mergeable: true })),
    threshold: 0.85, signal: controller.signal, deadlineAt: Date.now() + 60_000,
    authorize: async keys => { authorized.push([...keys]); }, validateLive: () => live };
  const finish = async (keys = messages.map(message => message.key)) => f.repository.transact({ kind: 'metadata', fence: f.repository.fence }, state => {
    for (const reply of Object.values(state.replies)) if (keys.includes(reply.messageKey)) reply.state = 'completed';
  });
  return { f, knowledge, index, controller, input, messages, authorized, finish, stop: () => { live = false; } };
}

test('conversation bases isolate identical topics; identical topics share one document and retain first classification', async () => {
  const f = await fixture(3); f.knowledge.deduplicate();
  const topics = f.input.topics.map(topic => ({ ...topic, topic: 'same exact topic' }));
  assert.deepEqual(await f.index.select({ ...f.input, topics }), f.messages.map(message => message.key));
  assert.equal(f.knowledge.docs.size, 1);
  const base = f.knowledge.bases[0]!;
  assert.equal(base.group, PENDING_TOPIC_GROUP);
  assert.equal(JSON.parse(base.description).purpose, 'temporary-message-topics');
  assert.equal(base.config?.autoRetrieve, false); assert.equal(base.config?.injectUsagePrompt, false);
  assert.equal(base.config?.autoRetrieveWeight, 0);
  const doc = [...f.knowledge.docs.values()][0]!;
  assert.equal(doc.rawText, 'same exact topic');
  const meta = JSON.parse(doc.title);
  assert.equal(meta.botId, '100'); assert.equal(meta.group_id, '300'); assert.equal(meta.user_id, undefined);
  assert.equal(meta.personalityId, f.messages[0]!.personalityId); assert.equal(meta.messageKey, f.messages[0]!.key);
  const first = await f.index.readTopics(f.input);
  assert.equal(first.length, 3); assert.ok(first.every(topic => topic.topic === 'same exact topic' && topic.mergeable));
  await f.index.select({ ...f.input, topics: topics.map(topic => ({ ...topic, topic: 'changed', mergeable: false })) });
  assert.equal(f.knowledge.docs.size, 1);
  const privateFixture = await fixture(1, true);
  const privateIndex = new PendingTopicIndex(privateFixture.f.repository, f.knowledge.service, { isLive: () => true });
  await privateIndex.select({ ...privateFixture.input, topics: [{ messageKey: privateFixture.messages[0]!.key, topic: 'same exact topic', mergeable: true }] });
  assert.equal(f.knowledge.bases.length, 2); assert.equal(f.knowledge.docs.size, 2);
  const privateDoc = [...f.knowledge.docs.values()].find(item => item.id !== doc.id)!;
  assert.equal(JSON.parse(privateDoc.title).user_id, '200');
});

test('selection uses seed only, chunks candidate document scopes at fifty and requires actual vector results', async () => {
  const f = await fixture(54);
  f.knowledge.scores(new Map([[f.messages[1]!.key, 0.3]]));
  const selected = await f.index.select({ ...f.input, messages: [...f.messages].reverse() });
  assert.equal(selected.length, 53); assert.ok(!selected.includes(f.messages[1]!.key));
  assert.deepEqual(f.knowledge.requests.map(call => call.request.filter!.docIds!.length), [50, 3]);
  for (const call of f.knowledge.requests) {
    assert.equal(call.request.query, 'topic 0'); assert.equal(call.request.mode, 'vector');
    assert.equal(call.request.mmr, false); assert.equal(call.execution?.rerank, 'skip');
    assert.ok(call.request.topK! <= 50);
  }
  f.knowledge.transformSearch(result => ({ ...result, mode: 'lexical', scoreKind: 'lexical_relevance' }));
  await assert.rejects(f.index.select(f.input), /topic-index-vector-required/);
  f.knowledge.transformSearch(result => ({ ...result, retrieval: { ...result.retrieval!, vector: {
    attempted: true, succeeded: false, returnedCount: 0 } } }));
  await assert.rejects(f.index.select(f.input), /topic-index-vector-required/);
  f.knowledge.setProvider('none');
  assert.deepEqual(await f.index.select(f.input), [f.messages[0]!.key]);
  assert.equal(f.knowledge.docs.size, 54);
});

test('shared document remains until last reference finishes; merged leader completion and delete retry are durable', async () => {
  const f = await fixture(3);
  await f.index.select({ ...f.input, topics: f.input.topics.map(topic => ({ ...topic, topic: 'shared' })) });
  await f.finish([f.messages[0]!.key]);
  assert.equal(Object.values(f.f.repository.read().replies).filter(reply => reply.messageKey === f.messages[0]!.key && reply.state === 'completed').length, 1);
  await f.index.cleanup();
  assert.equal(f.knowledge.docs.size, 1); assert.equal(Object.keys(f.f.repository.read().topicIndex!.documents).length, 2);
  const replies = Object.values(f.f.repository.read().replies);
  const [main, follower] = replies.slice(1) as [typeof replies[number], typeof replies[number]];
  const provenance = { ...main.provenance, messageKeys: [main.messageKey, follower.messageKey] };
  await f.f.repository.transact({ kind: 'content', fence: f.f.repository.fence, botId: f.messages[1]!.botId,
    personalityId: f.messages[1]!.personalityId, provenance }, state => {
    state.replies[follower.replyId]!.mergedInto = main.replyId;
    Object.assign(state.replies[main.replyId]!, { state: 'completed', provenance, inputMessageKeys: provenance.messageKeys });
  });
  f.knowledge.failDelete(true);
  await assert.rejects(f.index.cleanup(), /topic-index-cleanup-incomplete/);
  assert.equal(Object.keys(f.f.repository.read().topicIndex!.documents).length, 2);
  assert.equal(f.f.repository.read().replies[replies[1]!.replyId]!.state, 'completed');
  f.knowledge.failDelete(false); await f.index.cleanup();
  assert.equal(f.knowledge.docs.size, 0); assert.deepEqual(f.f.repository.read().topicIndex!.documents, {});
});

test('new group topic replaces the legacy value; forgetting a chat dependency deletes every derived document', async () => {
  const f = await fixture(3);
  await f.index.select(f.input);
  const provenance = { complete: true as const, sourceRefs: [f.messages[0]!.sourceRef],
    messageKeys: f.messages.map(message => message.key), dependencyVersions: [] };
  await f.index.select({ ...f.input, topics: f.input.topics.map(topic => ({ ...topic, topic: 'from new batch', provenance })) });
  assert.deepEqual([...f.knowledge.docs.values()].map(doc => doc.rawText), ['from new batch']);
  assert.deepEqual(await f.index.readTopics(f.input), []);
  await f.f.repository.recordDeletion('forget-topic-context', { kind: 'messages', messageKeys: [f.messages[2]!.key] });
  await f.index.cleanup();
  assert.equal(f.knowledge.docs.size, 0);
  assert.deepEqual(f.f.repository.read().topicIndex!.documents, {});
});

test('late cancelled write and writes rejecting after persistence reconcile before cleanup, including forgotten intents', async () => {
  const f = await fixture(1); f.knowledge.rejectCreate();
  const written = deferred<void>(); const release = deferred<void>();
  f.knowledge.setAfterWrite(async () => { written.resolve(); await release.promise; throw new Error('secret'); });
  const selecting = f.index.select(f.input); const rejected = assert.rejects(selecting);
  await written.promise;
  assert.ok(f.f.repository.read().topicIndex!.documents[f.messages[0]!.key]!.marker);
  assert.equal(f.f.repository.read().topicIndex!.documents[f.messages[0]!.key]!.docId, undefined);
  f.controller.abort();
  await f.f.repository.recordDeletion('forget-topic', { kind: 'messages', messageKeys: [f.messages[0]!.key] });
  const cleanup = f.index.cleanup();
  release.resolve(); await rejected; await cleanup;
  assert.equal(f.knowledge.bases.length, 1); assert.equal(f.knowledge.docs.size, 0);
  assert.deepEqual(f.f.repository.read().topicIndex!.documents, {});
});
