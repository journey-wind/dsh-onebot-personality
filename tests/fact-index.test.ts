import test from 'node:test';
import assert from 'node:assert/strict';
import { FACT_INDEX_SYSTEM, indexFacts } from '../src/memory/fact-index.js';
import { validateAtomicFacts } from '../src/memory/facts.js';
import type { FactEvidenceRecord } from '../src/storage/model.js';

const evidence: FactEvidenceRecord = {
  evidenceId: 'message-1', quote: '昨天小林和我喝茶，我喜欢茶。', author: 'qq:200', family: 'world',
  observedAt: Date.parse('2026-11-04T01:00:00Z'), timeSource: 'message', timeZone: 'Asia/Shanghai',
  entityScope: 'source-1/epoch-1/message-1', qqIds: ['200', '300'],
  provenance: { complete: true, sourceRefs: [{ sourceId: 'source-1', sourceEpoch: 1 }], messageKeys: ['message-1'], dependencyVersions: [] },
};
const facts = validateAtomicFacts([{
  summary: '用户昨天和小林喝茶', confidence: 'reported', inferred: false, timeliness: 'permanent-effect',
  support: [{ evidenceId: evidence.evidenceId, quote: evidence.quote }], opposition: [],
}], [{ ...evidence, text: evidence.quote }]);
const emptyIndex = { index: 0, eventTime: { expression: '', precision: 'unknown', ambiguous: true }, entities: [], relations: [] };
const proposal = {
  index: 0, eventTime: { expression: '昨天', precision: 'unknown', ambiguous: true },
  entities: [{ key: 'author', kind: 'qq', label: '作者', qqId: '200' }, { key: 'lin', kind: 'uncertain', label: '小林' }],
  relations: [{ from: 'author', to: 'lin', relation: '喝茶', inferred: false }],
};

test('index proposal only enriches indexes while preserving the complete atomic proposition', () => {
  const result = indexFacts({ indexes: [proposal] }, facts, [evidence]);
  const enriched = result[0]!;
  const { eventTime: _beforeTime, entities: _beforeEntities, relations: _beforeRelations, ...before } = facts[0]!;
  const { eventTime: _afterTime, entities: _afterEntities, relations: _afterRelations, ...after } = enriched;
  assert.deepEqual(after, before);
  assert.equal(enriched.eventTime.start, Date.parse('2026-11-02T16:00:00Z'));
  assert.equal(enriched.eventTime.ambiguous, false);
  assert.equal(enriched.entities.find(item => item.kind === 'qq')!.key, 'qq:200');
  const uncertain = enriched.entities.find(item => item.kind === 'uncertain')!;
  assert.match(uncertain.key, /^entity-[a-f0-9]{64}$/);
  assert.equal(enriched.relations[0]!.from, 'qq:200'); assert.equal(enriched.relations[0]!.to, uncertain.key);
  assert.deepEqual(indexFacts({ indexes: [proposal] }, facts, [evidence]), result);
  assert.deepEqual(facts[0]!.entities, []);
});

test('indexes are strict, bounded and exactly cover input positions, independently of proposal order', () => {
  const second = { ...facts[0]!, content: '用户报告喜欢茶' };
  const result = indexFacts({ indexes: [{ ...emptyIndex, index: 1 }, proposal] }, [facts[0]!, second], [evidence]);
  assert.equal(result[0]!.content, facts[0]!.content); assert.equal(result[1]!.content, second.content);
  for (const input of [{}, [], { indexes: [] }, { indexes: [emptyIndex], extra: true },
    { indexes: [{ ...emptyIndex, summary: '覆盖事实' }] }, { indexes: [{ ...emptyIndex, index: 1 }] },
    { indexes: [emptyIndex, emptyIndex] }, { indexes: [{ ...emptyIndex, index: 0.5 }] },
    { indexes: [{ ...emptyIndex, eventTime: { ...emptyIndex.eventTime, start: 0 } }] },
    { indexes: Array.from({ length: 33 }, () => emptyIndex) }]) {
    assert.throws(() => indexFacts(input, facts, [evidence]));
  }
  assert.throws(() => indexFacts({ indexes: [emptyIndex, emptyIndex] }, [facts[0]!, second], [evidence]));
  assert.deepEqual(indexFacts({ indexes: [] }, [], []), []);
});

test('index identities and time use first support evidence, not author guesses or other cited identities', () => {
  assert.deepEqual(indexFacts({ indexes: [emptyIndex] }, facts, [evidence])[0]!.entities, []);
  assert.throws(() => indexFacts({ indexes: [{ ...emptyIndex, entities: [{ key: 'x', kind: 'qq', label: '小林', qqId: '999' }] }] }, facts, [evidence]));
  assert.throws(() => indexFacts({ indexes: [{ ...emptyIndex, entities: [{ key: 'x', kind: 'uncertain', label: '不存在' }] }] }, facts, [evidence]));
  assert.throws(() => indexFacts({ indexes: [{ ...emptyIndex, eventTime: { expression: '今天', precision: 'day', ambiguous: false } }] }, facts, [evidence]));
  assert.throws(() => indexFacts({ indexes: [emptyIndex] }, facts, [{ ...evidence, evidenceId: 'other' }]));
  const other = { ...evidence, evidenceId: 'message-2', quote: '第二条报告。', qqIds: ['999'], entityScope: 'other' };
  const combined = [{ ...facts[0]!, support: [...facts[0]!.support!, { evidenceId: other.evidenceId, quote: other.quote }] }];
  assert.throws(() => indexFacts({ indexes: [{ ...emptyIndex, entities: [{ key: 'x', kind: 'qq', label: '999', qqId: '999' }] }] }, combined, [other, evidence]));
  const originalKey = indexFacts({ indexes: [proposal] }, facts, [evidence])[0]!.entities.find(item => item.kind === 'uncertain')!.key;
  const otherKey = indexFacts({ indexes: [proposal] }, facts, [{ ...evidence, entityScope: 'other-message' }])[0]!.entities.find(item => item.kind === 'uncertain')!.key;
  assert.notEqual(originalKey, otherKey);
});

test('index relations cannot change fact inference, and unsupported times remain unknown', () => {
  assert.throws(() => indexFacts({ indexes: [{ ...proposal, relations: [{ ...proposal.relations[0], inferred: true }] }] }, facts, [evidence]));
  assert.throws(() => indexFacts({ indexes: [{ ...emptyIndex, relations: [{ from: 'x', to: 'y', relation: '虚构', inferred: false }] }] }, facts, [evidence]));
  const unsupported = { ...evidence, quote: '下个月计划喝茶。' };
  const input = [{ ...facts[0]!, content: '用户下个月计划喝茶', quote: unsupported.quote,
    support: [{ evidenceId: unsupported.evidenceId, quote: unsupported.quote }] }];
  const result = indexFacts({ indexes: [{ ...emptyIndex, eventTime: { expression: '下个月', precision: 'month', ambiguous: false } }] }, input, [unsupported]);
  assert.deepEqual(result[0]!.eventTime, { expression: '下个月', precision: 'unknown', ambiguous: true });
});

test('nullable repeated raw quotations use the first matching original index metadata', () => {
  const raw = { ...evidence, evidenceId: null, recordId: 'host-message-1' };
  const second = { ...raw, recordId: 'host-message-2', entityScope: 'second-message', observedAt: Date.parse('2026-11-06T01:00:00Z') };
  const rawFacts = [{ ...facts[0]!, support: [{ evidenceId: null, quote: raw.quote }] }];
  const first = indexFacts({ indexes: [proposal] }, rawFacts, [raw, second]);
  const next = indexFacts({ indexes: [proposal] }, rawFacts, [second, raw]);
  assert.equal(first[0]!.eventTime.start, Date.parse('2026-11-02T16:00:00Z'));
  assert.equal(next[0]!.eventTime.start, Date.parse('2026-11-04T16:00:00Z'));
  assert.notEqual(first[0]!.entities.find(item => item.kind === 'uncertain')!.key,
    next[0]!.entities.find(item => item.kind === 'uncertain')!.key);
});

test('system fallback clock is fixed and explicit source time never silently overrides the first citation', () => {
  const fallback = { ...evidence, observedAt: Date.parse('2026-11-06T01:00:00Z'), timeSource: 'system' as const };
  const result = indexFacts({ indexes: [proposal] }, facts, [fallback]);
  assert.equal(result[0]!.eventTime.start, Date.parse('2026-11-04T16:00:00Z'));
  assert.deepEqual(indexFacts({ indexes: [proposal] }, facts, [fallback]), result);
  assert.ok(FACT_INDEX_SYSTEM.includes('作者只是证据作者，不自动是命题主体'));
  assert.ok(FACT_INDEX_SYSTEM.includes('而不是完整 quote 中的其他命题'));
  assert.ok(FACT_INDEX_SYSTEM.includes('不能为了索引修改事实的 inferred'));
});
