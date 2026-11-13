import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { extractImageCandidates, normalizeMessageEvent, normalizeSegments, ProtocolError } from '../src/onebot/protocol.js';
import { ImageCandidateCache } from '../src/vision/candidates.js';
import type { ImageCandidate, SegmentOptions } from '../src/onebot/protocol.js';

const direct = [{ index: 1, url: 'https://images.example.test/current.png' }];

test('CQ and array candidates share direct-segment ordering and exactly one CQ escape layer', () => {
  const url = 'https://images.example.test/image?a=1&b=two,three';
  const cq = 'hello[CQ:reply,id=42][CQ:image,url=https://images.example.test/image?a=1&amp;b=two&#44;three,file=ignore.png][CQ:image,file=local.png]';
  const array = [
    { type: 'text', data: { text: 'hello' } }, { type: 'reply', data: { id: '42' } },
    { type: 'image', data: { url, file: 'ignore.png' } }, { type: 'image', data: { file: 'local.png' } },
  ];
  assert.deepEqual(extractImageCandidates(cq), [{ index: 1, url }, { index: 2 }]);
  assert.deepEqual(extractImageCandidates(cq), extractImageCandidates(array));
  assert.deepEqual(normalizeSegments(cq), normalizeSegments(array));
  const escaped = 'https://images.example.test/a?x=1&amp;y=2';
  assert.equal(extractImageCandidates(`[CQ:image,url=${escaped.replace('&', '&amp;')}]`)[0]?.url, escaped);
  assert.equal(extractImageCandidates([{ type: 'image', data: { url: escaped } }])[0]?.url, escaped);
  assert.deepEqual(extractImageCandidates('&#91;CQ:image,url=https://images.example.test/forged.png&#93;'), []);
  assert.deepEqual(extractImageCandidates('[CQ:image,url=https://images.example.test/unclosed.png'), []);
});

test('candidate extraction never traverses quotes, forwards, cards, text or cache filenames', () => {
  const nested = { type: 'image', data: { url: 'https://images.example.test/hidden.png' } };
  const array = [
    { type: 'text', data: { text: '[CQ:image,url=https://images.example.test/text.png]' } },
    { type: 'reply', data: { id: '42', message: [nested] } },
    { type: 'quote', data: { content: [nested] } },
    { type: 'forward', data: { content: [nested] } },
    { type: 'node', data: { content: [nested] } },
    { type: 'json', data: { data: JSON.stringify(nested) } },
    { type: 'xml', data: { data: '<image url="https://images.example.test/xml.png" />' } },
    ...['C:\\QQ\\cache\\photo.png', '../../private.png', '/tmp/photo.png', 'https://images.example.test/file-only.png', 'base64://aGVsbG8=']
      .map(file => ({ type: 'image', data: { file, filename: file, path: file } })),
    { type: 'image', data: { url: 'https://images.example.test/direct.png', file: '../../ignored.png' } },
  ];
  assert.deepEqual(extractImageCandidates(array), [
    { index: 1 }, { index: 2 }, { index: 3 }, { index: 4 }, { index: 5 },
    { index: 6, url: 'https://images.example.test/direct.png' },
  ]);
  assert.deepEqual(extractImageCandidates('[CQ:node,content=&#91;CQ:image&#44;url=https://images.example.test/hidden.png&#93;]'), []);
});

test('candidate extraction suppresses exact configured secrets and recognized credentials without echoing them', () => {
  const urls = [
    'https://images.example.test/image?token=private-value',
    'https://user:password@images.example.test/image',
    'https://images.example.test/KNOWN_PRIVATE_SECRET.png',
    'https://images.example.test/sk-abcdefghijklmnop.png',
    'https://images.example.test/image?authorization=Bearer abcdefgh',
  ];
  const input = urls.map(url => ({ type: 'image', data: { url } }));
  const candidates = extractImageCandidates(input, { knownSecrets: ['KNOWN_PRIVATE_SECRET'] });
  assert.deepEqual(candidates, urls.map((_, index) => ({ index: index + 1 })));
  assert.doesNotMatch(JSON.stringify(candidates), /private-value|password|KNOWN_PRIVATE_SECRET|abcdefghijklmnop/);
  assert.deepEqual(extractImageCandidates([
    { type: 'image', data: { url: '' } }, { type: 'image', data: { url: 123 } },
    { type: 'image', data: { url: `https://images.example.test/${'a'.repeat(8192)}` } },
  ]), [{ index: 1 }, { index: 2 }, { index: 3 }]);
});

test('candidate extraction and admission reject the same malformed syntax and resource limits', () => {
  const cases: Array<{ message: unknown; options?: SegmentOptions }> = [
    { message: '[CQ:image,url=one,url=two]' },
    { message: '[CQ:image,url=[CQ:image,url=hidden]]' },
    { message: '[CQ:image,no-equals]' },
    { message: [{ type: 'image', data: null }] },
    { message: [{ type: 'image', data: {} }, { type: 'image', data: {} }], options: { limits: { maxSegments: 1 } } },
    { message: 'text[CQ:image,url=https://images.example.test/image]', options: { limits: { maxEventBytes: 10 } } },
    { message: [{ type: 'text', data: { text: 'too long' } }], options: { limits: { maxTextBytes: 2 } } },
  ];
  for (const { message, options } of cases) {
    let admissionCode: string | undefined;
    assert.throws(() => normalizeSegments(message, options), (error: unknown) => {
      assert.ok(error instanceof ProtocolError); admissionCode = error.code; return true;
    });
    assert.throws(() => extractImageCandidates(message, options), (error: unknown) => {
      assert.ok(error instanceof ProtocolError); assert.equal(error.code, admissionCode); return true;
    });
  }
});

test('normalized event projection contains image placeholders but no candidate locators or filenames', () => {
  const event = normalizeMessageEvent({
    post_type: 'message', self_id: '100', user_id: '200', message_type: 'private', message_id: '300', time: 123,
    message: [{ type: 'image', data: { url: direct[0]!.url, file: 'C:\\private\\photo.png', attachment: 'fake-ref' } }],
  }, { expectedSelfId: '100' });
  assert.ok(event);
  assert.equal(event.text, '[image]');
  assert.deepEqual(event.sanitizedEvent.message, [{ type: 'image', data: { placeholder: '[image]' } }]);
  assert.doesNotMatch(JSON.stringify(event), /https:|photo\.png|fake-ref/);
});

test('candidate cache binds key and body hash, clones input, never overwrites and consumes once', () => {
  const cache = new ImageCandidateCache();
  const input: ImageCandidate[] = structuredClone(direct);
  const token = cache.reserve('message', 'body-a', input, 60_000);
  assert.ok(token); assert.equal(Object.isFrozen(token), true);
  const bytes = Buffer.byteLength(JSON.stringify(input));
  assert.deepEqual(cache.getStatus(), { entries: 1, candidateBytes: bytes });
  input[0] = { index: 1, url: 'https://images.example.test/mutated.png' };
  assert.equal(cache.reserve('message', 'body-a', input, 60_000), undefined);
  assert.equal(cache.reserve('message', 'body-b', input, 60_000), undefined);
  assert.equal(cache.take('different-key', 'body-a'), undefined);
  assert.equal(cache.take('message', 'body-b'), undefined);
  assert.deepEqual(cache.getStatus(), { entries: 1, candidateBytes: bytes });
  cache.release('message', {});
  assert.deepEqual(cache.take('message', 'body-a'), direct);
  assert.equal(cache.take('message', 'body-a'), undefined);
  assert.deepEqual(cache.getStatus(), { entries: 0, candidateBytes: 0 });
});

test('candidate cache release tokens cannot delete replacement reservations', () => {
  const cache = new ImageCandidateCache();
  const stale = cache.reserve('message', 'old', direct, 60_000)!;
  cache.release('message', stale);
  const current = cache.reserve('message', 'new', direct, 60_000)!;
  assert.notEqual(stale, current);
  cache.release('message', stale);
  assert.deepEqual(cache.take('message', 'new'), direct);
});

test('candidate cache strictly accounts entry and UTF-8 byte limits and releases capacity', () => {
  const unicode = [{ index: 1, url: 'https://images.example.test/图片.png' }];
  const size = Buffer.byteLength(JSON.stringify(unicode), 'utf8');
  assert.equal(new ImageCandidateCache(1, size - 1).reserve('oversized', 'hash', unicode, 60_000), undefined);
  const cache = new ImageCandidateCache(1, size);
  assert.equal(cache.reserve('empty', 'hash', [], 60_000), undefined);
  const token = cache.reserve('one', 'hash', unicode, 60_000)!;
  assert.ok(token);
  assert.equal(cache.reserve('two', 'hash', direct, 60_000), undefined);
  assert.deepEqual(cache.getStatus(), { entries: 1, candidateBytes: size });
  cache.release('one', token);
  assert.ok(cache.reserve('two', 'hash', unicode, 60_000));
  cache.clear();
  assert.deepEqual(cache.getStatus(), { entries: 0, candidateBytes: 0 });
  assert.equal(cache.take('two', 'hash'), undefined);
});

test('candidate cache TTL, prune, clear and process-local lifetime cannot replay locators', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cache = new ImageCandidateCache();
  cache.reserve('expired', 'hash', direct, 10);
  cache.reserve('keep', 'hash', direct, 100);
  t.mock.timers.tick(10);
  assert.equal(cache.take('expired', 'hash'), undefined);
  assert.equal(cache.getStatus().entries, 1);
  cache.reserve('prune', 'hash', direct, 100);
  cache.prune(key => key === 'keep');
  assert.equal(cache.take('prune', 'hash'), undefined);
  assert.equal(new ImageCandidateCache().take('keep', 'hash'), undefined);
  assert.deepEqual(cache.take('keep', 'hash'), direct);
  cache.reserve('clear', 'hash', direct, 100);
  cache.clear();
  t.mock.timers.tick(1000);
  assert.deepEqual(cache.getStatus(), { entries: 0, candidateBytes: 0 });
});
