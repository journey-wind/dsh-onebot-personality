import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../src/config.js';
import {
  at, canSave, checkDraft, editDraft, editToken, isConflict, resetDraft, startDraft,
} from '../src/client/draft.js';
import type { FormSource, Operation } from '../src/client/draft.js';

function source(input: unknown = {}, revision = 17, base: unknown = {}): FormSource {
  return { value: parseConfig(input), base, revision };
}

function writable(snapshot: FormSource) {
  return { ...snapshot, status: 'ready', writable: true };
}

const tokenPath = ['onebot', 'token'];

test('web draft requires an accepted value and revision before staging', () => {
  assert.throws(() => startDraft({ value: undefined, base: {}, revision: 0 }), /form-not-ready/);
  assert.throws(() => startDraft({ value: {}, base: {}, revision: undefined }), /form-not-ready/);
  assert.equal(startDraft(source({}, 0)).revision, 0);
});

test('web draft never seeds a response credential or an inherited credential into UI state', () => {
  const snapshot = source({ onebot: { token: 'HOST_TOKEN_MUST_NOT_ECHO' } }, 17,
    { onebot: { token: 'BASE_TOKEN_MUST_NOT_ECHO', wsUrl: 'ws://localhost:3002' } });
  const before = structuredClone(snapshot);
  const draft = startDraft(snapshot);
  assert.equal(at(draft.original, tokenPath), '');
  assert.equal(at(draft.value, tokenPath), '');
  assert.equal(at(draft.base, tokenPath), '');
  assert.equal(JSON.stringify(draft).includes('HOST_TOKEN_MUST_NOT_ECHO'), false);
  assert.equal(JSON.stringify(draft).includes('BASE_TOKEN_MUST_NOT_ECHO'), false);
  assert.deepEqual(draft.operations, []);
  assert.deepEqual(snapshot, before);
  assert.equal(canSave(draft, writable(snapshot)), false);
});

test('web draft forbids writing or resetting redacted secret containers as a whole', () => {
  const draft = startDraft(source());
  assert.throws(() => editDraft(draft, ['onebot'], {}), /secret-container-write-forbidden/);
  assert.throws(() => resetDraft(draft, ['onebot']), /secret-container-write-forbidden/);
  assert.throws(() => editDraft(draft, [], {}), /secret-container-write-forbidden/);
});

test('web password blank means preserve, including after replacing or resetting a staged token', () => {
  const original = startDraft(source({ onebot: { token: 'EXISTING_TOKEN' } }));
  assert.deepEqual(editToken(original, '').operations, []);
  const edited = editToken(original, 'NEW_TOKEN');
  assert.deepEqual(edited.operations, [{ op: 'set', path: tokenPath, value: 'NEW_TOKEN' }]);
  assert.equal(at(original.value, tokenPath), '');
  const otherEdit = editDraft(edited, ['onebot', 'wsUrl'], 'ws://localhost:3002');
  const blank = editToken(otherEdit, '');
  assert.equal(at(blank.value, tokenPath), '');
  assert.deepEqual(blank.operations, [{ op: 'set', path: ['onebot', 'wsUrl'], value: 'ws://localhost:3002' }]);
  assert.equal(JSON.stringify(blank).includes('NEW_TOKEN'), false);
  assert.equal(JSON.stringify(blank).includes('EXISTING_TOKEN'), false);
  assert.deepEqual(editToken(resetDraft(original, tokenPath), '').operations, []);
});

test('web credential explicit empty override and inherited reset are distinct leaf operations', () => {
  const snapshot = source({ onebot: { token: 'USER_TOKEN' } }, 17, { onebot: { token: 'INHERITED_TOKEN' } });
  const initial = startDraft(snapshot);
  const clear = editDraft(initial, tokenPath, '');
  assert.deepEqual(clear.operations, [{ op: 'set', path: tokenPath, value: '' }]);
  const reset = resetDraft(editToken(clear, 'REPLACEMENT_TOKEN'), tokenPath);
  assert.deepEqual(reset.operations, [{ op: 'unset', path: tokenPath }]);
  assert.equal(at(reset.value, tokenPath), '');
  assert.equal(JSON.stringify(reset).includes('INHERITED_TOKEN'), false);
  assert.equal(JSON.stringify(reset).includes('REPLACEMENT_TOKEN'), false);
  assert.equal(checkDraft(clear).error, undefined);
  assert.equal(checkDraft(reset).error, undefined);
  assert.equal(canSave(clear, writable(snapshot)), true);
  assert.equal(canSave(reset, writable(snapshot)), true);
});

test('web draft fixes the root revision fence and refuses changes elsewhere in the same namespace', () => {
  const snapshot = source({}, 17);
  const first = editDraft(startDraft(snapshot), ['onebot', 'wsUrl'], 'ws://localhost:3002');
  const next = editDraft(first, ['memory', 'cleanupBatch'], 60);
  assert.equal(first.revision, 17);
  assert.equal(next.revision, 17);
  assert.equal(isConflict(next, snapshot), false);
  assert.equal(canSave(next, writable(snapshot)), true);
  // An unrelated Host field still invalidates the whole namespace's fence.
  const changed = source({ budgets: { onlineConcurrency: 6 } }, 18);
  assert.equal(isConflict(next, changed), true);
  assert.equal(canSave(next, writable(changed)), false);
  assert.equal(next.revision, 17);
  assert.equal(at(next.value, ['memory', 'cleanupBatch']), 60);
  assert.equal(canSave(next, { ...writable(snapshot), writable: false }), false);
  assert.equal(canSave(next, { ...writable(snapshot), status: 'loading' }), false);
  assert.equal(canSave(next, { ...writable(snapshot), status: 'unavailable' }), false);
  assert.equal(canSave(undefined, writable(snapshot)), false);
});

test('web nested edits and resets send only field paths without restating the onebot container', () => {
  const snapshot = source({ onebot: { token: 'DO_NOT_RESTATE_TOKEN' } }, 17,
    { onebot: { wsUrl: 'ws://localhost:3003', actionTimeoutMs: 8000 } });
  let draft = startDraft(snapshot);
  draft = editDraft(draft, ['onebot', 'wsUrl'], 'ws://localhost:3002');
  draft = editDraft(draft, ['onebot', 'actionTimeoutMs'], 9000);
  draft = editDraft(draft, ['onebot', 'wsUrl'], 'ws://localhost:3004');
  draft = resetDraft(draft, ['onebot', 'actionTimeoutMs']);
  const operations: Operation[] = [
    { op: 'set', path: ['onebot', 'wsUrl'], value: 'ws://localhost:3004' },
    { op: 'unset', path: ['onebot', 'actionTimeoutMs'] },
  ];
  assert.deepEqual(draft.operations, operations);
  assert.equal(at(draft.value, ['onebot', 'actionTimeoutMs']), 8000);
  assert.equal(at(draft.value, ['onebot', 'enabled']), false);
  assert.equal(JSON.stringify(draft.operations).includes('DO_NOT_RESTATE_TOKEN'), false);
  assert.equal(draft.operations.some(operation => operation.path.length < 2), false);
  assert.equal(draft.operations.some(operation => operation.path.includes('token')), false);
});

test('web array element edits coalesce at the outermost array root and preserve sibling edits', () => {
  const initial = startDraft(source());
  let draft = editDraft(initial, ['personalities', '0', 'name'], '新名字');
  draft = editDraft(draft, ['personalities', '0', 'aliases', '0'], '新别名');
  draft = editDraft(draft, ['personalities', '0', 'models', 'reply', 'timeoutMs'], 5000);
  draft = editDraft(draft, ['onebot', 'wsUrl'], 'ws://localhost:3002');
  const arrays = draft.operations.filter(operation => operation.path[0] === 'personalities');
  assert.equal(arrays.length, 1);
  const array = arrays[0];
  assert.ok(array?.op === 'set');
  assert.deepEqual(array.path, ['personalities']);
  assert.deepEqual(array.value, at(draft.value, ['personalities']));
  assert.equal(at(array.value, ['0', 'name']), '新名字');
  assert.equal(at(array.value, ['0', 'aliases', '0']), '新别名');
  assert.equal(at(array.value, ['0', 'models', 'reply', 'timeoutMs']), 5000);
  assert.equal(at(initial.value, ['personalities', '0', 'name']), '小忆');
  assert.equal(draft.operations.length, 2);
  assert.equal(checkDraft(draft).error, undefined);
  const reset = resetDraft(draft, ['personalities']);
  assert.deepEqual(reset.operations, [
    { op: 'set', path: ['onebot', 'wsUrl'], value: 'ws://localhost:3002' },
    { op: 'unset', path: ['personalities'] },
  ]);
  assert.equal(at(reset.value, ['personalities', '0', 'name']), '小忆');
});

test('web resetting a nested array member still writes its outer array, not a numeric unset', () => {
  const defaults = parseConfig();
  const initial = startDraft(source({}, 17, defaults));
  const renamed = editDraft(initial, ['personalities', '0', 'name'], '新名字');
  const reset = resetDraft(renamed, ['personalities', '0', 'name']);
  assert.equal(reset.operations.length, 1);
  assert.ok(reset.operations[0]?.op === 'set');
  assert.deepEqual(reset.operations[0].path, ['personalities']);
  assert.equal(at(reset.operations[0].value, ['0', 'name']), '小忆');
});

test('web validation reports only sanitized codes, never credential or invalid input literals', () => {
  const marker = 'SECRET_MUST_NOT_APPEAR_IN_VALIDATION';
  const original = editToken(startDraft(source()), marker);
  for (const invalid of [
    editDraft(original, ['onebot', 'wsUrl'], `ws://user:${marker}@localhost:3001`),
    editDraft(original, ['onebot', 'connectTimeoutMs'], marker),
    editDraft(original, ['onebot', 'unexpectedCredential'], marker),
  ]) {
    const result = checkDraft(invalid);
    assert.equal(result.config, undefined);
    assert.match(result.error ?? '', /^[a-z-]+$/);
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(canSave(invalid, writable(source())), false);
  }
});

test('web defaults validate and cross-field validation gates save rather than individual field validity alone', () => {
  const snapshot = source();
  const initial = startDraft(snapshot);
  const checked = checkDraft(initial);
  assert.equal(checked.error, undefined);
  assert.equal(checked.config?.onebot.enabled, false);
  assert.deepEqual(checked.config?.allow.groupIds, []);
  assert.equal(canSave(initial, writable(snapshot)), false);
  const cases = [
    { path: ['onebot', 'enabled'], value: true, error: 'expected-self-id-required' },
    { path: ['memory', 'refreshDebounceMs'], value: 600000, error: 'invalid-refresh-range' },
    { path: ['models', 'router', 'selection'], value: 'explicit', error: 'route-pair-required' },
    { path: ['bindings', 'defaultPersonalityId'], value: 'missing', error: 'unknown-default-personality' },
    { path: ['personalities', '0', 'visibility'], value: 'fully-shared', error: 'shared-private-to-groups-confirmation-required' },
  ] as const;
  for (const item of cases) {
    const invalid = editDraft(initial, [...item.path], item.value);
    assert.equal(checkDraft(invalid).error, item.error);
    assert.equal(canSave(invalid, writable(snapshot)), false);
  }
  const reconnect = editDraft(editDraft(initial, ['onebot', 'reconnectInitialMs'], 5000),
    ['onebot', 'reconnectMaxMs'], 1000);
  assert.equal(checkDraft(reconnect).error, 'invalid-reconnect-range');
  assert.equal(canSave(reconnect, writable(snapshot)), false);
  const retry = editDraft(editDraft(initial, ['memory', 'retryInitialMs'], 5000),
    ['memory', 'retryMaxMs'], 1000);
  assert.equal(checkDraft(retry).error, 'invalid-retry-range');
  assert.equal(canSave(retry, writable(snapshot)), false);
  const enabled = editDraft(initial, ['onebot', 'enabled'], true);
  const ready = editDraft(enabled, ['onebot', 'expectedSelfId'], '123');
  assert.equal(checkDraft(ready).error, undefined);
  assert.equal(canSave(ready, writable(snapshot)), true);
});
