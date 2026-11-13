import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { Message } from '@deepseek-ai/cordis';
import * as plugin from '../src/logger.js';
import { Config, createLogExporter, logDirectory } from '../src/logger.js';
import type { LogIO } from '../src/logger.js';

function message(args: unknown[], ts = new Date(2026, 10, 12, 12).getTime(), type: Message['type'] = 'info'): Message {
  return { sn: 1, ts, name: 'fixture', type, level: { error: 0, info: 1, warn: 2, debug: 3 }[type], args };
}

function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function ioFixture(overrides: Partial<LogIO> = {}) {
  const writes: Array<{ path: string; line: string }> = [];
  const terminal: string[] = [];
  const failures: string[] = [];
  const output = createLogExporter(join(tmpdir(), 'offline-logger-port'), {
    append: async (path, line) => { writes.push({ path, line }); },
    terminal: text => { terminal.push(text); },
    failure: text => { failures.push(text); },
    ...overrides,
  });
  return { ...output, writes, terminal, failures };
}

async function temporaryDirectory(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'onebot-host-logger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('logger schema exposes only enabled and defaults to disabled', () => {
  assert.deepEqual(Object.keys(Config.dict!), ['enabled']);
  assert.deepEqual(Config({}), { enabled: false });
  assert.deepEqual(Config({ enabled: true }), { enabled: true });
  assert.throws(() => Config({ enabled: 'true' as unknown as boolean }));
});

test('disabled real Cordis logger registers no exporter, resolves no path and creates no files', async t => {
  const root = await temporaryDirectory(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('profileContext', { home: root, name: 'invalid/profile' });
  const terminal: string[] = [];
  t.mock.method(console, 'log', (text: string) => { terminal.push(text); });
  const exporters = ctx.logger.exporters.size;
  const fiber = ctx.plugin(plugin, {});
  await fiber.await();
  assert.equal(ctx.logger.exporters.size, exporters);
  ctx.logger('unrelated').error('disabled');
  assert.equal(terminal.length, 0);
  assert.deepEqual(await readdir(root), []);
  await fiber.dispose();
});

test('enabled real Cordis logger captures every severity and logger name, drains on disposal and never backfills', async t => {
  const root = await temporaryDirectory(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  ctx.provide('profileContext', { home: root, name: 'fixture-profile' });
  const terminal: string[] = [];
  t.mock.method(console, 'log', (text: string) => { terminal.push(text); });
  ctx.logger('before-enable').info('not-backfilled');
  const exporters = ctx.logger.exporters.size;
  const fiber = ctx.plugin(plugin, { enabled: true });
  await fiber.await();
  assert.equal(ctx.logger.exporters.size, exporters + 1);
  for (const name of ['onebot-personality', 'unrelated-host-plugin']) {
    for (const type of ['error', 'info', 'warn', 'debug'] as const) ctx.logger(name)[type](`${name}:${type}`);
  }
  await fiber.dispose();
  assert.equal(ctx.logger.exporters.size, exporters);
  const directory = join(root, 'logs', 'fixture-profile');
  const files = await readdir(directory);
  const rows = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))))
    .join('').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 9);
  assert.equal(terminal.length, 9);
  assert.equal(rows[0].name, 'host-logger');
  assert.equal(rows[0].args[0], 'logging-enabled');
  assert.equal(rows[0].args[1], directory);
  for (const name of ['onebot-personality', 'unrelated-host-plugin']) {
    assert.deepEqual(rows.filter(row => row.name === name).map(row => row.level), ['error', 'info', 'warn', 'debug']);
  }
  assert.ok(!JSON.stringify(rows).includes('not-backfilled'));
  ctx.logger('after-disposal').error('not-recorded');
  assert.equal(terminal.length, 9);
  assert.equal((await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).join('').trimEnd().split('\n').length, 9);
});

test('log paths prefer profile facts, then home service, then environment without touching real profiles', async t => {
  const root = await temporaryDirectory(t);
  const previousHome = process.env.DSH_HOME;
  const previousProfile = process.env.DSH_PROFILE;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    if (previousProfile === undefined) delete process.env.DSH_PROFILE; else process.env.DSH_PROFILE = previousProfile;
  });
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  process.env.DSH_HOME = join(root, 'environment');
  process.env.DSH_PROFILE = 'environment-profile';
  const unprovideHome = ctx.provide('dshHomePath', (...parts: string[]) => join(root, 'service', ...parts));
  const unprovideProfile = ctx.provide('profileContext', { home: join(root, 'launcher'), name: 'launcher-profile' });
  assert.equal(logDirectory(ctx), join(root, 'launcher', 'logs', 'launcher-profile'));
  unprovideProfile();
  assert.equal(logDirectory(ctx), join(root, 'service', 'logs', 'environment-profile'));
  unprovideHome();
  assert.equal(logDirectory(ctx), join(root, 'environment', 'logs', 'environment-profile'));
  process.env.DSH_HOME = '~/logger-fixture-home';
  assert.equal(logDirectory(ctx), join(homedir(), 'logger-fixture-home', 'logs', 'environment-profile'));
  delete process.env.DSH_HOME;
  delete process.env.DSH_PROFILE;
  assert.equal(logDirectory(ctx), join(homedir(), '.dsh', 'logs', 'web'));
  process.env.DSH_PROFILE = '../invalid';
  assert.throws(() => logDirectory(ctx), /host-logger-invalid-profile/);
  process.env.DSH_PROFILE = 'safe';
  const invalidHome = ctx.provide('profileContext', { home: 'relative-home', name: 'safe' });
  assert.throws(() => logDirectory(ctx), /host-logger-invalid-home/);
  invalidHome();
  assert.deepEqual(await readdir(root), []);
});

test('file naming follows each message local date and same-day records retain submission order', async () => {
  const f = ioFixture();
  const first = new Date(2026, 10, 12, 23, 59, 59);
  const second = new Date(2026, 10, 13, 0, 0, 1);
  const records = [message(['one'], first.getTime()), message(['two'], first.getTime()), message(['three'], second.getTime())];
  for (const record of records) f.exporter.export(record);
  await f.close();
  assert.deepEqual(f.writes.map(write => write.path), [
    join(tmpdir(), 'offline-logger-port', `host-${localDate(first)}.jsonl`),
    join(tmpdir(), 'offline-logger-port', `host-${localDate(first)}.jsonl`),
    join(tmpdir(), 'offline-logger-port', `host-${localDate(second)}.jsonl`),
  ]);
  assert.deepEqual(f.writes.map(write => JSON.parse(write.line).args[0]), ['one', 'two', 'three']);
  assert.deepEqual(f.writes.map(write => JSON.parse(write.line).timestamp), records.map(record => new Date(record.ts).toISOString()));
  assert.ok(f.writes.every(write => write.line.endsWith('\n') && write.line.trimEnd().split('\n').length === 1));
});

test('close drains already queued appends and immediately rejects later records', async () => {
  let resolveGate!: () => void;
  const gate = { promise: new Promise<void>(resolve => { resolveGate = resolve; }), resolve: () => resolveGate() };
  const calls: string[] = [];
  const f = ioFixture({ append: async (_path, line) => { calls.push(JSON.parse(line).args[0]); await gate.promise; } });
  f.exporter.export(message(['first']));
  f.exporter.export(message(['second']));
  const closing = f.close();
  let closed = false;
  void closing.then(() => { closed = true; });
  f.exporter.export(message(['too-late']));
  await Promise.resolve();
  assert.equal(closed, false);
  assert.deepEqual(calls, ['first']);
  assert.equal(f.terminal.length, 2);
  gate.resolve();
  await closing;
  assert.equal(closed, true);
  assert.deepEqual(calls, ['first', 'second']);
  await f.close();
});

test('file failures do not interrupt terminal output or poison subsequent appends', async () => {
  let attempts = 0;
  const saved: string[] = [];
  const f = ioFixture({ append: async (_path, line) => {
    if (++attempts === 1) throw new Error('PRIVATE_FILESYSTEM_ERROR');
    saved.push(JSON.parse(line).args[0]);
  } });
  assert.doesNotThrow(() => f.exporter.export(message(['first'])));
  f.exporter.export(message(['second']));
  await assert.doesNotReject(f.close());
  assert.equal(f.terminal.length, 2);
  assert.deepEqual(saved, ['second']);
  assert.equal(f.failures.length, 1);
  assert.match(f.failures[0]!, /file-write-failed/u);
  assert.ok(!f.failures[0]!.includes('PRIVATE_FILESYSTEM_ERROR'));
});

test('terminal and fallback failures do not interrupt file output', async () => {
  const f = ioFixture({ terminal: () => { throw new Error('terminal failed'); }, failure: () => { throw new Error('fallback failed'); } });
  assert.doesNotThrow(() => f.exporter.export(message(['still-saved'])));
  await assert.doesNotReject(f.close());
  assert.equal(JSON.parse(f.writes[0]!.line).args[0], 'still-saved');
});

test('records snapshot caller data and retain complete Error and diagnostic stacks, cycles and bigint', async () => {
  const f = ioFixture();
  const stack = 'Error: PRIVATE_RAW_STACK\r\n    at first (C:\\private\\logger.ts:12:3)\r\n' + 'x'.repeat(20_000);
  const error = new Error('PRIVATE_RAW_STACK'); error.stack = stack;
  const diagnostic = { stack, message: 'before-mutation' };
  const cyclic: { amount: bigint; self?: unknown } = { amount: 12345678901234567890n }; cyclic.self = cyclic;
  f.exporter.export(message([error, diagnostic, cyclic]));
  error.stack = 'changed'; diagnostic.stack = 'changed'; diagnostic.message = 'changed'; cyclic.amount = 0n;
  await f.close();
  const args = JSON.parse(f.writes[0]!.line).args;
  assert.equal(args[0].stack, stack);
  assert.equal(args[0].message, 'PRIVATE_RAW_STACK');
  assert.deepEqual(args[1], { stack, message: 'before-mutation' });
  assert.deepEqual(args[2], { amount: '12345678901234567890', self: '[Circular]' });
  assert.ok(f.terminal[0]!.includes('PRIVATE_RAW_STACK'));
  assert.ok(f.terminal[0]!.includes('x'.repeat(20_000)));
  assert.ok(!f.writes[0]!.line.includes('changed'));
});

test('reopening the same day appends instead of truncating old JSONL records', async t => {
  const directory = await temporaryDirectory(t);
  const ts = new Date(2026, 10, 12, 12).getTime();
  const append = (path: string, line: string) => appendFile(path, line, 'utf8');
  for (const text of ['before-reopen', 'after-reopen']) {
    const output = createLogExporter(directory, { append, terminal() {}, failure: text => { assert.fail(text); } });
    output.exporter.export(message([text], ts));
    await output.close();
  }
  const path = resolve(directory, 'host-2026-11-12.jsonl');
  const rows = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.args[0]), ['before-reopen', 'after-reopen']);
});
