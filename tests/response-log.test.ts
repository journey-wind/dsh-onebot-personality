import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import type { Message } from '@deepseek-ai/cordis';
import { STAGES } from '../src/config.js';
import { createResponseReporter, reportResponse } from '../src/runtime/response-log.js';

test('response reporter uses slot logger names and info with only the unchanged text argument', async t => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose());
  const rows: Message[] = [];
  ctx.logger.exporter({ export: message => { rows.push(message); } });
  const report = createResponseReporter(name => ctx.logger(name));
  const output = ' 原始正文 %s\n{"value":1} ';
  for (const stage of STAGES) reportResponse(report, stage, output);
  assert.equal(rows.length, 5);
  for (const [index, row] of rows.entries()) {
    assert.equal(row.name, `onebot-personality:${STAGES[index]}`);
    assert.equal(row.type, 'info');
    assert.deepEqual(row.args, [output]);
  }
});

test('response logging contains callback, logger lookup and exporter failures without fallback', async t => {
  t.mock.method(console, 'log', () => { assert.fail('no console fallback'); });
  t.mock.method(console, 'error', () => { assert.fail('no console fallback'); });
  assert.doesNotThrow(() => reportResponse(undefined, 'retain', 'output'));
  assert.doesNotThrow(() => reportResponse(() => { throw new Error('callback failed'); }, 'retain', 'output'));
  assert.doesNotThrow(() => createResponseReporter(() => { throw new Error('lookup failed'); })('retain', 'output'));
  const ctx = new Context(); t.after(() => ctx.fiber.dispose());
  const rows: Message[] = [];
  const remove = ctx.logger.exporter({ export: () => { throw new Error('export failed'); } });
  const report = createResponseReporter(name => ctx.logger(name));
  assert.doesNotThrow(() => report('reply', 'first'));
  remove();
  ctx.logger.exporter({ export: message => { rows.push(message); } });
  report('reply', 'next');
  assert.deepEqual(rows.map(row => row.args), [['next']]);
});
