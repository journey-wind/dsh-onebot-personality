import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { parseConfig, STAGES } from '../src/config.js';
import { createSnapshot, fingerprint, inheritRoute } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { bankKeyFor, sourceIdFor } from '../src/runtime/ingress.js';
import { OwnerLock } from '../src/storage/owner.js';
import { CONTROL_DOMAIN, LEDGER_DOMAIN } from '../src/storage/domains.js';
import { OwnedSqliteBackend } from '../src/storage/sqlite.js';
import { emptyControlState, emptyLedger } from '../src/storage/model.js';
import type { ControlState, DeletionLedger, Provenance, SegmentRecord, SourceRecord, TaskRecord } from '../src/storage/model.js';
import { ControlRepository, ledgerEntryHash } from '../src/storage/repository.js';
import type { ChatReadGuard } from '../src/storage/repository.js';

const cfg = parseConfig();
const botId = '100';
const persona = cfg.personalities[0]!;
const routes = Object.fromEntries(STAGES.map(stage => [stage, inheritRoute(persona.models[stage], cfg.models[stage], { provider: 'stub', model: 'stub' }, stage)])) as FiveRoutes;
const snap = createSnapshot(cfg, persona, routes, 'test-config');
const bankKey = bankKeyFor(botId, persona.id);
const now = 20_000;
const group = (conversationId = '800') => ({ botId, personalityId: persona.id, conversationType: 'group' as const, conversationId });
const privateChat = (conversationId = '800') => ({ ...group(conversationId), conversationType: 'private' as const });
const text = (key: string) => `synthetic chat ${key}`;
function task(taskId: string, provenance: Provenance, target: {messageKey: string} | {segmentId: string}): TaskRecord {
  return { taskId, kind: 'messageKey' in target ? 'retain' : 'experience', bankKey, snapshotId: snap.id, provenance, ...target,
    routeFingerprint: fingerprint(snap.routes.retain), state: 'pending', stage: 'ingress_committed', retryCount: 0,
    nextRunAt: now, leaseToken: 0, attemptCount: 0, attemptCalls: 0, calls: 0, reservedTokens: 0, failureCodes: [], checkpoint: {} };
}
function seed(draft: ControlState, key: string, scope: ReturnType<typeof group> | ReturnType<typeof privateChat> = group(), at = now) {
  const bKey = bankKeyFor(scope.botId, scope.personalityId);
  draft.banks[bKey] ??= { bankKey: bKey, botId: scope.botId, personalityId: scope.personalityId, provisionMarker: bKey, state: 'unmapped', revision: 0, generation: 0 };
  draft.snapshots[snap.id] ??= snap;
  const sourceId = sourceIdFor(scope.botId, scope.personalityId, scope.conversationType, scope.conversationId);
  draft.sources[sourceId] ??= { ...scope, sourceId, sourceEpoch: 1, allowed: true, forgotten: false };
  const sourceRef = { sourceId, sourceEpoch: 1 };
  const provenance: Provenance = { complete: true, sourceRefs: [sourceRef], messageKeys: [key], dependencyVersions: [] };
  draft.messages[key] = { ...scope, key, sourceRef, messageId: key, author: { kind: 'qq', qqId: '200' },
    eventTimeMs: at, receivedAt: now, sequence: draft.nextMessageSequence++, snapshotId: snap.id,
    bodyHash: fingerprint(key), text: text(key), sanitizedEventJson: JSON.stringify({ text: text(key) }), state: 'active' };
  const replyId = `reply:${key}`;
  draft.replies[replyId] = { replyId, messageKey: key, snapshotId: snap.id, bankKey: bKey, configRevision: 'test-config', authEpoch: 0,
    bindingRevision: 0, provenance, deadlineAt: now + 1000, state: 'pending' };
  draft.tasks[`retain:${key}`] = { ...task(`retain:${key}`, provenance, { messageKey: key }), bankKey: bKey };
  return provenance;
}
function writeGuard(repository: ControlRepository, provenance: Provenance) {
  return { ...group(), kind: 'content' as const, fence: repository.fence, provenance, validateLive: () => true };
}
function readGuard(repository: ControlRepository, scope: ReturnType<typeof group> | ReturnType<typeof privateChat> = group()): ChatReadGuard {
  return { ...scope, fence: repository.fence, validateLive: () => true };
}
async function inbound(repository: ControlRepository, key: string, scope: ReturnType<typeof group> | ReturnType<typeof privateChat> = group(), at = now) {
  const sourceId = sourceIdFor(scope.botId, scope.personalityId, scope.conversationType, scope.conversationId);
  if (!repository.read().sources[sourceId]) await repository.transact({ kind: 'metadata', fence: repository.fence }, draft => {
    draft.sources[sourceId] = { ...scope, sourceId, sourceEpoch: 1, allowed: true, forgotten: false };
  });
  const closure: Provenance = { complete: true, sourceRefs: [{ sourceId, sourceEpoch: 1 }], messageKeys: [key], dependencyVersions: [] };
  await repository.transact({ ...writeGuard(repository, closure), ...scope, newMessageKeys: [key] }, draft => {
    if (!draft.messages[key]) seed(draft, key, scope, at);
  });
  return closure;
}
function segment(id: string, anchor: string, index: number, provenance: Provenance): SegmentRecord {
  return { segmentId: id, replyId: `reply:${anchor}`, index, provenance, state: 'sending', text: text(id),
    bodyHash: fingerprint({ encoding: 'outbox-text-v1', text: text(id) }) };
}
function confirm(draft: ControlState, id: string, at: number | null, withTask = true): void {
  const row = draft.segments[id]!;
  row.state = 'succeeded'; row.qqMessageId = `receipt:${id}`;
  if (at !== null) row.confirmedAt = at;
  if (withTask) {
    row.experienceTaskId = `experience:${id}`;
    draft.tasks[row.experienceTaskId] = task(row.experienceTaskId, row.provenance, { segmentId: id });
  }
}

async function fixture(t: TestContext) {
  const parent = realpathSync.native(tmpdir());
  const root = realpathSync.native(mkdtempSync(join(parent, 'onebot-chat-v2-')));
  const stat = lstatSync(root, { bigint: true });
  const path = join(root, `${CONTROL_DOMAIN}.sqlite`);
  const owner = await OwnerLock.acquire(join(root, 'owner.sqlite'));
  const backend = new OwnedSqliteBackend(root, owner);
  const ledgerUnit = await backend.kv.open({ name: LEDGER_DOMAIN, version: 1, hasGlobal: true, tables: [] });
  let ledger = emptyLedger();
  const ledgerCell = { get: () => ledger, async set(value: DeletionLedger) { await ledgerUnit.setGlobal(value); ledger = value; } };
  await ledgerCell.set(ledger);
  t.after(async () => {
    await backend.close(); await owner.close();
    assert.equal(resolve(root), root); assert.equal(dirname(root), parent); assert.match(basename(root), /^onebot-chat-v2-/);
    const check = lstatSync(root, { bigint: true });
    assert.equal(realpathSync.native(root), root); assert.equal(check.ino, stat.ino); assert.equal(check.dev, stat.dev);
    rmSync(root, { recursive: true, force: true });
  });
  function sql<T>(operate: (db: DatabaseSync) => T, writable = false): T {
    const db = new DatabaseSync(path, { readOnly: !writable });
    try { return operate(db); } finally { db.close(); }
  }
  async function open(limit = cfg.persistence.chatMessagesPerSource, sourceAllowed?: (source: SourceRecord) => boolean) {
    const chat = backend.openChatControl(limit);
    try {
      const repo = await ControlRepository.open(undefined, ledgerCell, owner, { chat, ...(sourceAllowed ? { sourceAllowed } : {}) });
      return { repo, close: async () => { try { await repo.close(); } finally { await chat.close(); } } };
    } catch (error) { await chat.close(); throw error; }
  }
  async function legacy(state: ControlState) {
    const unit = await backend.kv.open({ name: CONTROL_DOMAIN, version: 1, hasGlobal: true, tables: [] });
    await unit.setGlobal(state); await unit.close();
  }
  const global = () => sql(db => JSON.parse(String(db.prepare('SELECT value FROM owned_global').get()?.value)) as ControlState);
  const version = () => sql(db => (JSON.parse(String(db.prepare('SELECT value FROM owned_meta').get()?.value)) as { version: number }).version);
  return { open, legacy, sql, global, version, ledgerCell, backend, owner };
}

test('retention defaults, strict valid range, and stable source-isolated order', async t => {
  assert.equal(cfg.persistence.chatMessagesPerSource, 50);
  for (const value of [0, 10_001, 1.1, '5']) assert.throws(() => parseConfig({ persistence: { chatMessagesPerSource: value } }));
  assert.equal(parseConfig({ persistence: { chatMessagesPerSource: 1 } }).persistence.chatMessagesPerSource, 1);
  assert.equal(parseConfig({ persistence: { chatMessagesPerSource: 10_000 } }).persistence.chatMessagesPerSource, 10_000);
  const f = await fixture(t);
  let { repo, close } = await f.open();
  for (let index = 1; index <= 51; index++) await inbound(repo, `g${index}`, group(), now - index);
  await inbound(repo, 'private', privateChat());
  await inbound(repo, 'other-conversation', group('801'));
  await inbound(repo, 'other-bot', { ...group(), botId: '101' });
  const upper = repo.chatTimelineUpperBound();
  await inbound(repo, 'g51');
  assert.equal(repo.chatTimelineUpperBound(), upper);
  assert.equal(repo.chatMessageSequence('g1'), 1);
  assert.equal(f.sql(db => db.prepare('SELECT count(*) AS n FROM chat_messages').get()?.n), 53);
  assert.equal(repo.readRetainedChatBody(readGuard(repo), 'inbound:g1'), undefined);
  assert.equal(repo.readRetainedChatBody(readGuard(repo, privateChat()), 'inbound:private'), text('private'));
  assert.equal(repo.readRetainedChatBody(readGuard(repo, { ...group(), botId: '101' }), 'inbound:other-bot'), text('other-bot'));
  assert.equal(repo.readRetainedChatBody(readGuard(repo), 'inbound:private'), undefined);
  assert.equal(repo.read().messages.g1?.text, text('g1')); // working body survives eviction
  assert.equal(f.global().messages.g1?.text, undefined);
  assert.equal(f.global().messages.g51?.sanitizedEventJson, undefined);
  const seen: string[] = [];
  const guard = { ...readGuard(repo), validateLive: (closure: Provenance) => {
    const key = closure.messageKeys[0]!; seen.push(key); return !['g48', 'g49', 'g50', 'g51'].includes(key);
  } };
  assert.deepEqual(repo.readChatHistory(guard, upper + 1, upper, 2).map(row => row.messageKey), ['g46', 'g47']);
  assert.deepEqual(seen, ['g51', 'g50', 'g49', 'g48', 'g47', 'g46']);
  await close();
  ({ repo, close } = await f.open(3));
  assert.equal(repo.chatTimelineUpperBound(), upper);
  assert.deepEqual(repo.readChatHistory(readGuard(repo), upper + 1, upper).map(row => row.messageKey), ['g49', 'g50', 'g51']);
  assert.equal(repo.read().messages.g1?.text, text('g1'));
  await repo.transact({ kind: 'metadata', fence: repo.fence }, draft => { draft.tasks['retain:g1']!.state = 'done'; draft.replies['reply:g1']!.state = 'completed'; });
  assert.equal(repo.read().messages.g1?.text, undefined);
  await close();
  ({ repo, close } = await f.open(50));
  assert.deepEqual(repo.readChatHistory(readGuard(repo), upper + 1, upper).map(row => row.messageKey), ['g49', 'g50', 'g51']);
  await close();
});

test('confirmed segments participate in ordering, late outcomes do not replay, and deletion follows provenance across chats', async t => {
  const f = await fixture(t);
  const { repo, close } = await f.open(10);
  const p = await inbound(repo, 'seed');
  const external = await inbound(repo, 'external', group('801'));
  const both = { ...p, sourceRefs: [...p.sourceRefs, ...external.sourceRefs], messageKeys: [...p.messageKeys, ...external.messageKeys] };
  await inbound(repo, 'first');
  await repo.transact(writeGuard(repo, both), draft => {
    draft.replies['reply:seed']!.provenance = both;
    for (let i = 1; i <= 3; i++) draft.segments[`s${i}`] = segment(`s${i}`, 'seed', i - 1, both);
  });
  await repo.transact(writeGuard(repo, both), draft => {
    confirm(draft, 's1', 42);
    const uncertain = draft.segments.s2!; uncertain.state = 'unknown'; uncertain.awaitingConfirmationUntil = Date.now() + 10_000;
  });
  const beforeLate = repo.chatTimelineUpperBound();
  assert.equal(repo.readRetainedChatBody(readGuard(repo), 'outbound:s2'), undefined);
  await repo.transact(writeGuard(repo, both), draft => { confirm(draft, 's2', 43); confirm(draft, 's3', 44); });
  await inbound(repo, 'last');
  const frozen = repo.chatTimelineUpperBound();
  const from = repo.chatMessageSequence('first')!;
  const to = repo.chatMessageSequence('last')!;
  const rows = repo.readChatInterval(readGuard(repo), from, to, frozen);
  assert.deepEqual(rows.map(row => [row.id, row.timestampMs, row.userId, row.segmentIndex]), [
    ['outbound:s1', 42, botId, 0], ['outbound:s2', 43, botId, 1], ['outbound:s3', 44, botId, 2],
  ]);
  assert.deepEqual(repo.readChatInterval(readGuard(repo), from, to, beforeLate).map(row => row.id), ['outbound:s1']);
  assert.ok(rows.every(row => row.provenance.messageKeys.includes('external')));
  await repo.transact(writeGuard(repo, both), () => {}); // repeated confirmation preserves first state/sequence
  assert.equal(repo.chatTimelineUpperBound(), frozen);
  assert.equal(f.global().segments.s1?.text, undefined);
  assert.equal(repo.read().segments.s1?.text, text('s1'));
  await repo.recordDeletion('forget-external', { kind: 'messages', messageKeys: ['external'] });
  assert.deepEqual(repo.readChatInterval(readGuard(repo), from, to, frozen), []);
  assert.equal(repo.read().segments.s1?.text, undefined);
  assert.equal(f.sql(db => db.prepare("SELECT count(*) AS n FROM chat_work WHERE id LIKE 'outbound:%'").get()?.n), 0);
  assert.equal(f.sql(db => db.prepare("SELECT count(*) AS n FROM chat_messages WHERE id LIKE 'outbound:%'").get()?.n), 0);
  assert.equal(repo.chatTimelineUpperBound(), frozen);
  await close();
});

test('valid v1 migration validates independent ledger first, preserves unknown order, and strips global bodies', async t => {
  const f = await fixture(t);
  const v1 = emptyControlState();
  const p = seed(v1, 'old');
  seed(v1, 'forgotten');
  seed(v1, 'new');
  seed(v1, 'withdrawn', group('801'));
  v1.snapshots[snap.id] = { ...v1.snapshots[snap.id]!, budgets: { ...cfg.budgets,
    ...{ onlineTokensPerMinute: 120_000, retainTokensPerMinute: 60_000, maxRetainTaskTokens: 100_000 },
  } };
  v1.segments.legacy = segment('legacy', 'old', 0, p);
  confirm(v1, 'legacy', null, false);
  const unsigned = { sequence: 1, previousHash: emptyLedger().headHash, operationId: 'old-forget', at: now,
    target: { kind: 'messages' as const, messageKeys: ['forgotten'] }, action: 'forget' as const };
  const entry = { ...unsigned, entryHash: ledgerEntryHash(unsigned) };
  await f.ledgerCell.set({ ...emptyLedger(), sequence: 1, headHash: entry.entryHash, entries: [entry] });
  await f.legacy(v1);
  const { repo, close } = await f.open(3, source => source.conversationId !== '801');
  assert.equal(f.ledgerCell.get().entries.at(-1)?.action, 'revoke');
  assert.equal(repo.read().messages.withdrawn?.state, 'quarantined');
  assert.equal(repo.readRetainedChatBody(readGuard(repo, group('801')), 'inbound:withdrawn'), undefined);
  assert.equal(f.version(), 2);
  assert.equal(f.global().messages.old?.text, undefined);
  assert.equal(Object.hasOwn(f.global().snapshots[snap.id]!.budgets, 'onlineTokensPerMinute'), false);
  assert.equal(f.global().segments.legacy?.text, undefined);
  assert.equal(f.global().messages.forgotten?.state, 'forgotten');
  assert.equal(repo.read().messages.old?.text, text('old'));
  const guard = readGuard(repo);
  const high = repo.chatTimelineUpperBound();
  assert.deepEqual(repo.readChatHistory(guard, high + 1, high).map(row => row.id), ['inbound:old', 'inbound:new']);
  assert.equal(repo.readRetainedChatBody(guard, 'outbound:legacy'), text('legacy'));
  const unknown = f.sql(db => db.prepare("SELECT order_known, timestamp_ms FROM chat_messages WHERE id = 'outbound:legacy'").get());
  assert.equal(unknown?.order_known, 0); assert.equal(unknown?.timestamp_ms, null);
  await close();
});

test('invalid legacy identity is rejected before schema version changes', async t => {
  const f = await fixture(t);
  const legacy = emptyControlState();
  seed(legacy, 'm'); legacy.messages.m!.conversationId = '999';
  await f.legacy(legacy);
  await assert.rejects(f.open(), /chat-message-identity-invalid/);
  assert.equal(f.version(), 1);
  assert.equal(f.global().messages.m?.text, text('m'));
  assert.equal(f.sql(db => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='chat_messages'").get()?.n), 0);
});

test('a write lock aborts legacy migration; a failed trim rolls back insert and control together', async t => {
  const f = await fixture(t);
  const legacy = emptyControlState(); seed(legacy, 'm1');
  await f.legacy(legacy);
  const blocker = f.backend.openChatControl(1);
  try {
    f.sql(db => {
      db.exec('BEGIN IMMEDIATE');
      assert.throws(() => blocker.commit(legacy, {}), /unknown-state/);
      db.exec('ROLLBACK');
    }, true);
  } finally { await blocker.close(); }
  assert.equal(f.version(), 1);
  assert.equal(f.global().messages.m1?.text, text('m1'));
  const { repo, close } = await f.open(1);
  f.sql(db => db.exec("CREATE TRIGGER broken_trim BEFORE DELETE ON chat_messages BEGIN SELECT RAISE(ABORT, 'test failure'); END"), true);
  await assert.rejects(inbound(repo, 'm2'), /control-commit-failed/);
  assert.equal(f.global().messages.m2, undefined);
  assert.deepEqual(f.sql(db => db.prepare('SELECT id FROM chat_messages').all().map(row => row.id)), ['inbound:m1']);
  await close();
  await assert.rejects(f.open(), /malformed-medium/); // added SQL objects are foreign format
  f.sql(db => db.exec('DROP TRIGGER broken_trim'), true);
  const reopened = await f.open(1);
  await inbound(reopened.repo, 'm2');
  assert.deepEqual(f.sql(db => db.prepare('SELECT id FROM chat_messages').all().map(row => row.id)), ['inbound:m2']);
  await reopened.close();
});
