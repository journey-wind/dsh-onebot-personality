import test from 'node:test';
import assert from 'node:assert/strict';
import { installSessionListRefresh } from '../src/client/session-refresh.js';
import type { SessionRemovalEvents } from '../src/client/session-refresh.js';

const own = 'onebot-personality-test';
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
interface Row { id: string; running: boolean }

/** Models the public refresh contract's single-flight + chronological mutation merge. */
class Catalog {
  rows: Row[] = [{ id: own, running: false }];
  calls = 0;
  pulls: { resolve: (rows: Row[]) => void; mutations: ((rows: Row[]) => Row[])[] }[] = [];
  private flight: Promise<void> | undefined;
  private mutations: ((rows: Row[]) => Row[])[] | undefined;
  refresh(): Promise<void> {
    this.calls++;
    if (this.flight) return this.flight;
    let resolve!: (rows: Row[]) => void;
    const result = new Promise<Row[]>(done => { resolve = done; });
    const mutations: ((rows: Row[]) => Row[])[] = [];
    this.mutations = mutations;
    this.pulls.push({ resolve, mutations });
    const flight = result.then(rows => {
      this.rows = mutations.reduce((current, change) => change(current), rows);
    }).finally(() => { this.flight = undefined; this.mutations = undefined; });
    this.flight = flight;
    return flight;
  }
  remove(id: string): void { this.change(rows => rows.filter(row => row.id !== id)); }
  resume(id: string): void {
    this.change(rows => [{ id, running: true }, ...rows.filter(row => row.id !== id)]);
  }
  private change(change: (rows: Row[]) => Row[]): void {
    this.mutations?.push(change);
    this.rows = change(this.rows);
  }
}
class Remote implements SessionRemovalEvents {
  readonly listeners = new Set<(id: string) => void>();
  $on(_event: 'api-session/removed', listener: (id: string) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(id: string): void { for (const listener of this.listeners) listener(id); }
}
function fixture(adapterFirst = false) {
  const catalog = new Catalog(); const remote = new Remote(); let errors = 0;
  const hostListener = () => remote.$on('api-session/removed', id => catalog.remove(id));
  if (!adapterFirst) hostListener();
  const dispose = installSessionListRefresh(catalog, remote, () => { errors++; });
  if (adapterFirst) hostListener();
  return { catalog, remote, dispose, errors: () => errors };
}
async function finishPair(catalog: Catalog, firstIndex: number, rows: Row[] = [{ id: own, running: false }]) {
  catalog.pulls[firstIndex]!.resolve(rows); await tick();
  catalog.pulls[firstIndex + 1]!.resolve(rows); await tick();
}

for (const adapterFirst of [false, true]) {
  test(`own disposal restores durable cold row, adapter listener first=${adapterFirst}`, async () => {
    const f = fixture(adapterFirst);
    f.remote.emit(own);
    assert.deepEqual(f.catalog.rows, []);
    assert.equal(f.catalog.pulls.length, 0, 'wait for all synchronous removal listeners');
    await tick();
    await finishPair(f.catalog, 0);
    assert.deepEqual(f.catalog.rows, [{ id: own, running: false }]);
    assert.equal(f.catalog.pulls.length, 2);
    f.dispose();
  });
}

test('an already running refresh loses its returned row to removal; second refresh recovers it', async () => {
  const f = fixture();
  const previous = f.catalog.refresh();
  f.remote.emit(own); await tick();
  assert.equal(f.catalog.pulls.length, 1, 'adapter must join the existing pull');
  f.catalog.pulls[0]!.resolve([{ id: own, running: false }]);
  await previous;
  assert.deepEqual(f.catalog.rows, [], 'Host remove mutation wins even over a durable returned row');
  await tick();
  assert.equal(f.catalog.pulls.length, 2);
  f.catalog.pulls[1]!.resolve([{ id: own, running: false }]); await tick();
  assert.deepEqual(f.catalog.rows, [{ id: own, running: false }]);
  f.dispose();
});

test('rapid resume during reconciliation preserves the Host live mutation', async () => {
  const f = fixture(); f.remote.emit(own); await tick();
  f.catalog.pulls[0]!.resolve([{ id: own, running: false }]); await tick();
  f.catalog.resume(own);
  f.catalog.pulls[1]!.resolve([{ id: own, running: false }]); await tick();
  assert.deepEqual(f.catalog.rows, [{ id: own, running: true }]);
  f.dispose();
});

test('bursts coalesce and another disposal during the second pull gets a fresh reconciliation', async () => {
  const f = fixture();
  f.remote.emit(own); f.remote.emit('onebot-personality-other'); await tick();
  assert.equal(f.catalog.pulls.length, 1);
  f.catalog.pulls[0]!.resolve([{ id: own, running: false }]); await tick();
  f.remote.emit(own);
  f.catalog.pulls[1]!.resolve([{ id: own, running: false }]); await tick();
  assert.deepEqual(f.catalog.rows, []);
  await finishPair(f.catalog, 2);
  assert.equal(f.catalog.pulls.length, 4);
  assert.deepEqual(f.catalog.rows, [{ id: own, running: false }]);
  f.dispose();
});

test('foreign removals do not refresh and absent durable sessions are not fabricated', async () => {
  const f = fixture();
  f.remote.emit('session-foreign'); await tick();
  assert.equal(f.catalog.pulls.length, 0);
  f.remote.emit(own); await tick(); await finishPair(f.catalog, 0, []);
  assert.deepEqual(f.catalog.rows, []);
  f.dispose();
});

test('dispose unsubscribes and prevents follow-up reads after an in-flight refresh', async () => {
  const f = fixture(); f.remote.emit(own); await tick();
  f.dispose(); f.dispose();
  f.catalog.pulls[0]!.resolve([{ id: own, running: false }]); await tick();
  assert.equal(f.catalog.pulls.length, 1);
  f.remote.emit(own); await tick();
  assert.equal(f.catalog.pulls.length, 1);
  assert.equal(f.remote.listeners.size, 1, 'only the Host listener remains');
});

test('dispose before deferred removal work starts prevents every refresh', async () => {
  const f = fixture(); f.remote.emit(own); f.dispose(); await tick();
  assert.equal(f.catalog.pulls.length, 0);
});

test('refresh rejection reports once without automatic retry; a new removal may retry', async () => {
  const remote = new Remote(); let calls = 0; let errors = 0;
  const dispose = installSessionListRefresh({ refresh: async () => { calls++; throw new Error('secret'); } },
    remote, () => { errors++; });
  remote.emit(own); await tick();
  assert.equal(calls, 1); assert.equal(errors, 1);
  await tick(); assert.equal(calls, 1);
  remote.emit(own); await tick();
  assert.equal(calls, 2); assert.equal(errors, 2);
  dispose();
});
