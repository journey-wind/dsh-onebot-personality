import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceQQIds, renderFact, validateAtomicFacts, validateFacts } from '../src/memory/facts.js';
import { RETAIN_SYSTEM } from '../src/memory/retain-prompt.js';
import type { FactEvidence } from '../src/memory/facts.js';
import type { ExtractedFact } from '../src/storage/model.js';
import { runtimeFixture } from './helpers/runtime.js';
import { fingerprint } from '../src/llm/routes.js';

const evidence: FactEvidence = { text: '我喜欢茶，昨天和小林喝茶，生日是1960-01-02。',
  entityScope: 'bank-100-persona/source-300/epoch-1/message-1', qqIds: ['200', '300'], timeZone: 'Asia/Shanghai',
  eventTimeMs: Date.parse('2026-11-04T01:00:00Z') };
function fact(overrides: Partial<ExtractedFact> = {}): ExtractedFact {
  return { content: '用户报告喜欢茶', quote: '我喜欢茶', confidence: 'reported', inferred: false,
    eventTime: { expression: '', precision: 'unknown', ambiguous: true }, entities: [], relations: [], ...overrides };
}
const parse = (value: unknown, context = evidence) => validateFacts({ facts: [value] }, context);
const atomicEvidence: FactEvidence = { ...evidence, evidenceId: 'original-1', author: 'qq:200',
  observedAt: Date.parse('2026-11-04T01:00:00Z'), timeSource: 'message' };
function atomic(overrides: Record<string, unknown> = {}) {
  return { summary: '用户报告喜欢茶', confidence: 'reported', inferred: false, timeliness: 'long-lived',
    support: [{ evidenceId: 'original-1', quote: evidence.text }], opposition: [], ...overrides };
}
const parseAtomic = (value: unknown, items: readonly FactEvidence[] = [atomicEvidence]) => validateAtomicFacts(value, items);

test('new model contract is a strict array with exactly six required properties', () => {
  assert.deepEqual(parseAtomic([]), []);
  for (const value of [{ facts: [atomic()] }, atomic(), [fact()],
    [atomic({ sourceId: 'fake' })], [atomic({ entities: [] })], [atomic({ inferred: 'true' })],
    [atomic({ timeliness: 'forever' })], Array.from({ length: 33 }, () => atomic())]) assert.throws(() => parseAtomic(value));
  for (const key of ['summary', 'confidence', 'inferred', 'timeliness', 'support', 'opposition']) {
    const value: Record<string, unknown> = atomic(); delete value[key];
    assert.throws(() => parseAtomic([value]));
  }
  assert.throws(() => validateFacts({ facts: [atomic()] }, atomicEvidence));
  assert.throws(() => parseAtomic([atomic({ support: [] })]));
  assert.throws(() => parseAtomic([atomic({ summary: 'x'.repeat(8193) })]));
  for (const summary of [' ', '\u0000', '\ud800']) assert.throws(() => parseAtomic([atomic({ summary })]));
});

test('normalization retains full citations, independent inference, timeliness and no guessed subject/indexes', () => {
  const summaries = ['用户昨天和小林喝茶', '用户在昨天喝茶的情境中感到遗憾（推断）'];
  const result = parseAtomic(summaries.map((summary, index) => atomic({ summary, inferred: index === 1, timeliness: 'permanent-effect' })));
  assert.equal(result.length, 2);
  assert.equal(result[1]!.confidence, 'reported'); assert.equal(result[1]!.inferred, true);
  for (const [index, value] of result.entries()) {
    assert.equal(value.content, summaries[index]); assert.equal(value.quote, evidence.text);
    assert.equal(value.timeliness, 'permanent-effect');
    assert.deepEqual(value.entities, []); assert.deepEqual(value.relations, []);
    assert.deepEqual(value.eventTime, { expression: '', precision: 'unknown', ambiguous: true });
  }
  assert.deepEqual(validateFacts({ facts: result }, [atomicEvidence]), result);
  assert.equal(parseAtomic([atomic(), atomic()]).length, 1);
  for (const timeliness of ['ultra-short-lived', 'short-lived', 'long-lived', 'permanent-effect']) {
    assert.equal(parseAtomic([atomic({ timeliness })])[0]!.timeliness, timeliness);
  }
  assert.equal(parseAtomic([atomic({ confidence: 'inferred', inferred: false })])[0]!.inferred, false);
});

test('citations must copy complete original text or original quote with exact stable IDs', () => {
  for (const support of [[{ evidenceId: 'original-1', quote: '我喜欢茶' }],
    [{ evidenceId: '200', quote: evidence.text }], [{ evidenceId: null, quote: evidence.text }],
    [{ evidenceId: 'original-1', quote: evidence.text, extra: true }]]) {
    assert.throws(() => parseAtomic([atomic({ support })]));
  }
  const original = { ...atomicEvidence, text: 'rendered envelope', quote: '完整原始引文。' };
  assert.equal(parseAtomic([atomic({ support: [{ evidenceId: 'original-1', quote: original.quote }] })], [original])[0]!.quote, original.quote);
  const long = { ...atomicEvidence, text: '茶'.repeat(65536) };
  assert.equal(parseAtomic([atomic({ support: [{ evidenceId: 'original-1', quote: long.text }] })], [long])[0]!.quote.length, 65536);
  assert.throws(() => parseAtomic([atomic({ support: [{ evidenceId: 'original-1', quote: long.text + '茶' }] })], [{ ...long, text: long.text + '茶' }]));
  assert.throws(() => parseAtomic([atomic()], [atomicEvidence, atomicEvidence]));
  const normalized = parseAtomic([atomic()])[0]!;
  assert.throws(() => validateFacts({ facts: [{ ...normalized, quote: '我喜欢茶' }] }, atomicEvidence));
  assert.throws(() => validateFacts({ facts: [{ ...normalized, timeliness: undefined }] }, atomicEvidence));
});

test('null citations match missing IDs by complete quote and preserve repeated original identities', () => {
  const { evidenceId: _id, ...missing } = atomicEvidence;
  const value = atomic({ support: [{ evidenceId: null, quote: evidence.text }] });
  assert.equal(parseAtomic([value], [missing])[0]!.support![0]!.evidenceId, null);
  assert.equal(parseAtomic([value], [missing, { ...missing, entityScope: 'other', author: 'qq:300' }]).length, 1);
  assert.throws(() => parseAtomic([{ ...value, confidence: 'corroborated' }], [missing, { ...missing, entityScope: 'other', author: 'qq:300' }]));
  assert.throws(() => parseAtomic([value], [{ ...missing, text: '不同的完整原文。' }]));
  assert.throws(() => parseAtomic([atomic({ support: [{ evidenceId: 'null', quote: evidence.text }] })], [missing]));
});

test('corroboration requires distinct human authors, original items and nonduplicate full quotes', () => {
  const other = { ...atomicEvidence, evidenceId: 'original-2', author: 'qq:300', entityScope: 'message-2', text: '我也确认用户喜欢茶。' };
  const value = atomic({ confidence: 'corroborated', support: [
    { evidenceId: atomicEvidence.evidenceId, quote: atomicEvidence.text }, { evidenceId: other.evidenceId, quote: other.text },
  ] });
  assert.equal(parseAtomic([value], [atomicEvidence, other])[0]!.confidence, 'corroborated');
  const { author: _author, ...missingAuthor } = other;
  for (const second of [{ ...other, author: 'qq:200' }, missingAuthor,
    { ...other, entityScope: atomicEvidence.entityScope }, { ...other, timeSource: 'send' as const },
    { ...other, isFactReference: true }]) {
    assert.throws(() => parseAtomic([value], [atomicEvidence, second]));
  }
  const copied = { ...other, text: atomicEvidence.text };
  assert.throws(() => parseAtomic([atomic({ confidence: 'corroborated', support: [
    { evidenceId: atomicEvidence.evidenceId, quote: atomicEvidence.text }, { evidenceId: copied.evidenceId, quote: copied.text },
  ] })], [atomicEvidence, copied]));
  assert.throws(() => parseAtomic([atomic({ confidence: 'corroborated', support: Array.from({ length: 2 }, () => atomic().support[0]) })]));
});

test('all matching raw identities participate in independent-pair checks regardless of input order', () => {
  const first = { ...atomicEvidence, evidenceId: null, author: 'qq:200' };
  const repeated = { ...first, author: 'qq:300', entityScope: 'another-original' };
  const other = { ...first, entityScope: 'third-original', text: '独立的另一条完整报告。' };
  const value = atomic({ confidence: 'corroborated', support: [
    { evidenceId: null, quote: first.text }, { evidenceId: null, quote: other.text },
  ] });
  assert.equal(parseAtomic([value], [first, repeated, other])[0]!.confidence, 'corroborated');
  assert.equal(parseAtomic([value], [repeated, first, other])[0]!.confidence, 'corroborated');
  assert.throws(() => parseAtomic([value], [first, { ...repeated, isFactReference: true }, other]));
});

test('opposition is preserved and rendered, disputed requires actual cited opposition', () => {
  const other = { ...atomicEvidence, evidenceId: 'opposing-1', entityScope: 'message-2', text: '用户说自己不喜欢茶。' };
  const opposition = [{ evidenceId: other.evidenceId, quote: other.text }];
  assert.throws(() => parseAtomic([atomic({ confidence: 'disputed' })]));
  assert.throws(() => parseAtomic([atomic({ opposition: atomic().support })]));
  for (const confidence of ['reported', 'disputed']) {
    const normalized = parseAtomic([atomic({ confidence, opposition })], [atomicEvidence, other])[0]!;
    assert.deepEqual(normalized.opposition, opposition);
    assert.match(renderFact(normalized), /反证 \[opposing-1\]：用户说自己不喜欢茶。/);
    assert.match(renderFact(normalized), /时效：long-lived/);
  }
});

test('raw citation rendering omits IDs and duplicate quotes without changing stored citations', () => {
  const raw = { ...atomicEvidence, evidenceId: null };
  const citation = { evidenceId: null, quote: raw.text };
  const normalized = parseAtomic([atomic({ support: [citation, citation] })], [raw])[0]!;
  const rendered = renderFact(normalized);
  assert.equal(rendered.split(raw.text).length - 1, 1);
  assert.ok(rendered.includes(`支持：${raw.text}`));
  assert.ok(!rendered.includes('[null]')); assert.ok(!rendered.includes('原文引文：'));
  assert.equal(normalized.support!.length, 2);
  const long = { ...raw, text: '茶'.repeat(65536) };
  const longFact = parseAtomic([atomic({ support: [{ evidenceId: null, quote: long.text }] })], [long])[0]!;
  assert.ok(renderFact(longFact).length < 131072);
});

test('host fixed clock metadata never becomes an event timestamp or drifts during validation', () => {
  const { eventTimeMs: _eventTime, ...withoutEventTime } = atomicEvidence;
  const context = { ...withoutEventTime, timeSource: 'system' as const, observedAt: 123456789 };
  const first = parseAtomic([atomic()], [context]);
  assert.deepEqual(parseAtomic([atomic()], [context]), first);
  assert.equal(first[0]!.eventTime.start, undefined);
});

test('shared retain prompt preserves complete semantic rules and fixed-host-time policy', () => {
  for (const section of ['一、事实拆分与推断', '二、证据与可信度', '三、时效处理', '四、输出格式',
    '从用户自述中推断出的情绪同样使用 confidence:"reported"', '完整原始 message 作为 quote',
    '使用宿主提供的系统当前时间补全', '每个对象只表达一个可独立判断真假的命题',
    '11. 以上时间处理不得改变证据', '不因证据较新就删除仍然成立的历史事实', 'inferred与confidence独立',
    '原始证据 evidenceId=null', 'quote=该固定版本完整 summary', '不把事实引用当独立佐证']) {
    assert.ok(RETAIN_SYSTEM.includes(section), section);
  }
});

test('strict extraction shape rejects host provenance/class and limits the number of facts', () => {
  assert.throws(() => validateFacts({ facts: [], sourceId: 'fake' }, evidence));
  assert.throws(() => parse({ ...fact(), kind: 'experience' }));
  assert.throws(() => parse({ ...fact(), sourceRef: { sourceId: 'fake', sourceEpoch: 1 } }));
  assert.throws(() => validateFacts({ facts: Array.from({ length: 33 }, () => fact()) }, evidence));
  assert.throws(() => parse({ ...fact(), eventTime: { expression: '', precision: 'unknown', ambiguous: true, invented: true } }));
});

test('legacy quotes are exact original substrings and control/bounds are checked', () => {
  for (const invalid of [fact({ quote: '我讨厌茶' }), fact({ content: '\u0000secret' }), fact({ content: ' ' }),
    fact({ content: 'a'.repeat(8193) }),
    fact({ content: '\ud800' })]) assert.throws(() => parse(invalid));
  assert.equal(parse(fact({ confidence: 'inferred', inferred: true }))[0]!.inferred, true);
  assert.equal(parse(fact({ confidence: 'reported', inferred: true }))[0]!.inferred, true);
});

test('single independent evidence cannot claim corroboration even with repeated facts or quotes', () => {
  const corroborated = fact({ confidence: 'corroborated' });
  assert.throws(() => parse(corroborated));
  assert.throws(() => validateFacts({ facts: [corroborated, corroborated] }, evidence));
  assert.equal(parse(fact({ confidence: 'reported' }))[0]!.confidence, 'reported');
});

test('QQ identity uses only host-author/explicit at; numeric text/nickname/JSON metadata confer no identity', async () => {
  const f = await runtimeFixture();
  await f.admit({ message: [{ type: 'at', data: { qq: '400' } }, { type: 'text', data: { text: 'QQ 999，小林' } }] });
  const message = Object.values(f.repository.read().messages)[0]!;
  assert.deepEqual(evidenceQQIds(message), ['200', '400']);
  assert.deepEqual(evidenceQQIds({ ...message, sanitizedEventJson: '{broken' }), ['200']);
  assert.deepEqual(evidenceQQIds({ ...message, sanitizedEventJson: JSON.stringify({ sender: { user_id: '999' }, message: [] }) }), ['200']);
  assert.throws(() => parse(fact({ entities: [{ key: 'x', kind: 'qq', label: '小林', qqId: '999' }] })));
  assert.throws(() => parse(fact({ entities: [{ key: 'x', kind: 'uncertain', label: '茶', qqId: '200' }] })));
});

test('host generates stable qq/uncertain keys and remaps known relation endpoints without nickname merging', () => {
  const input = fact({ quote: '昨天和小林喝茶', entities: [
    { key: 'author', kind: 'qq', label: '作者', qqId: '200' }, { key: 'nickname', kind: 'uncertain', label: '小林' },
  ], relations: [{ from: 'author', to: 'nickname', relation: '喝茶', inferred: false }] });
  const normalized = parse(input)[0]!;
  assert.ok(normalized.entities.some(entity => entity.key === 'qq:200'));
  assert.equal(normalized.entities.find(entity => entity.kind === 'qq')!.label, '200');
  const uncertain = normalized.entities.find(entity => entity.kind === 'uncertain')!;
  assert.match(uncertain.key, /^entity-[a-f0-9]{64}$/);
  assert.equal(normalized.relations[0]!.to, uncertain.key);
  assert.equal(normalized.relations[0]!.from, 'qq:200');
  assert.deepEqual(validateFacts({ facts: [normalized] }, evidence), [normalized]);
  assert.notEqual(parse(input, { ...evidence, entityScope: 'another-bank' })[0]!.entities.find(entity => entity.kind === 'uncertain')!.key, uncertain.key);
  assert.throws(() => parse(fact({ entities: [{ key: 'x', kind: 'uncertain', label: '不存在' }] })));
  assert.throws(() => parse(fact({ relations: [{ from: 'missing', to: 'also-missing', relation: '关系', inferred: false }] })));
  assert.throws(() => parse({ ...input, relations: [{ ...input.relations[0], inferred: true }] }));
});

test('uncertain keys are per-source-item/epoch and retry-stable while exact QQ IDs remain canonical', () => {
  const input = fact({ quote: '昨天和小林喝茶', entities: [
    { key: 'author', kind: 'qq', label: '作者', qqId: '200' }, { key: 'nickname', kind: 'uncertain', label: '小林' },
  ] });
  const key = (scope: string) => parse(input, { ...evidence, entityScope: scope })[0]!.entities;
  const one = key('bank/source-300/epoch-1/message-1');
  assert.deepEqual(key('bank/source-300/epoch-1/message-1'), one);
  for (const other of ['bank/source-301/epoch-1/message-1', 'bank/source-300/epoch-1/message-2', 'bank/source-300/epoch-2/message-1']) {
    const next = key(other);
    assert.notEqual(next.find(entity => entity.kind === 'uncertain')!.key, one.find(entity => entity.kind === 'uncertain')!.key);
    assert.equal(next.find(entity => entity.kind === 'qq')!.key, 'qq:200');
  }
});

test('canonical entity/relation order and checkpoint fingerprints use deterministic code-unit order', () => {
  const input = fact({ entities: [
    { key: 'q300', kind: 'qq', label: '300', qqId: '300' }, { key: 'tea', kind: 'uncertain', label: '茶' },
    { key: 'q200', kind: 'qq', label: '200', qqId: '200' },
  ], relations: [
    { from: 'q300', to: 'tea', relation: '提及', inferred: false },
    { from: 'q200', to: 'tea', relation: '喜欢', inferred: false },
  ] });
  const first = parse(input)[0]!;
  const second = parse({ ...input, entities: [...input.entities].reverse(), relations: [...input.relations].reverse() })[0]!;
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const keys = first.entities.map(entity => entity.key); const hashes = first.relations.map(relation => fingerprint(relation));
  assert.deepEqual(keys, [...keys].sort(order)); assert.deepEqual(hashes, [...hashes].sort(order));
  assert.deepEqual(first, second); assert.equal(fingerprint(first), fingerprint(second));
});

test('dedup runs after host normalization and readable fact text contains evidence instead of JSON', () => {
  const normalized = validateFacts({ facts: [fact(), fact()] }, evidence);
  assert.equal(normalized.length, 1);
  const text = renderFact(normalized[0]!);
  assert.match(text, /用户报告喜欢茶/); assert.match(text, /原文引文：我喜欢茶/);
  assert.equal(text.startsWith('{'), false);
});

test('dates must occur in quote; host validates ISO calendar days including pre-1970 dates', () => {
  const input = fact({ quote: '生日是1960-01-02', eventTime: { expression: '1960-01-02', precision: 'unknown', ambiguous: true } });
  const time = parse(input)[0]!.eventTime;
  assert.equal(time.start, Date.parse('1960-01-01T16:00:00Z'));
  assert.equal(time.end, Date.parse('1960-01-02T16:00:00Z') - 1);
  assert.equal(time.precision, 'day'); assert.equal(time.ambiguous, false);
  assert.throws(() => parse(fact({ eventTime: { expression: '2026-01-01', precision: 'day', ambiguous: false } })));
  assert.throws(() => parse({ ...input, eventTime: { ...input.eventTime, start: 0 } }));
  const impossible = fact({ quote: '2026-02-30', eventTime: { expression: '2026-02-30', precision: 'day', ambiguous: false } });
  assert.deepEqual(parse(impossible, { ...evidence, text: impossible.quote })[0]!.eventTime,
    { expression: '2026-02-30', precision: 'unknown', ambiguous: true });
});

test('relative days use source eventTime and explicit snapshot timezone, including DST-length days', () => {
  const yesterday = fact({ quote: '昨天和小林喝茶', eventTime: { expression: '昨天', precision: 'unknown', ambiguous: true } });
  assert.equal(parse(yesterday)[0]!.eventTime.start, Date.parse('2026-11-02T16:00:00Z'));
  const today = fact({ quote: '今天', eventTime: { expression: '今天', precision: 'unknown', ambiguous: true } });
  const time = parse(today, { ...evidence, text: '今天', timeZone: 'America/New_York', eventTimeMs: Date.parse('2026-11-01T12:00:00Z') })[0]!.eventTime;
  assert.equal(time.start, Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(time.end! - time.start! + 1, 25 * 3_600_000);
  const { eventTimeMs: _removed, ...botEvidence } = evidence;
  assert.equal(parse(yesterday, botEvidence)[0]!.eventTime.start, undefined);
});

test('unsupported or unanchored times remain ambiguous; fabricated model epochs fail closed', () => {
  const input = fact({ quote: '下个月', eventTime: { expression: '下个月', precision: 'month', ambiguous: false } });
  assert.equal(parse(input, { ...evidence, text: '下个月' })[0]!.eventTime.ambiguous, true);
  assert.throws(() => parse({ ...input, eventTime: { ...input.eventTime, start: Date.parse('2026-12-01T00:00:00Z') } }, { ...evidence, text: '下个月' }));
  assert.throws(() => parse(fact({ eventTime: { expression: '', precision: 'instant', ambiguous: false, start: 123 } })));
});
