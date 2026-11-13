import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { observeImageEpoch } from '../src/llm/image-epoch.js';

test('real Cordis global metadata observer sees sibling fiber-filtered provider updates and disposes', async t => {
  const root = new Context(); let provider: Context | undefined;
  let observer: ReturnType<typeof observeImageEpoch> | undefined; let ordinaryCalls = 0;
  const one = root.plugin((ctx: Context) => { provider = ctx; });
  const two = root.plugin((ctx: Context) => {
    observer = observeImageEpoch(ctx);
    ctx.on('loader/volatile-update', () => { ordinaryCalls++; });
  });
  t.after(async () => { await two.dispose(); await one.dispose(); });
  await one.await(); await two.await(); assert.ok(provider && observer);
  const scoped = Object.create(provider) as Context & { [Context.filter]: (owner: Context) => boolean };
  scoped[Context.filter] = (owner: Context) => owner.fiber === provider!.fiber;
  const before = observer.read();
  provider.emit(scoped, 'loader/volatile-update', [['models', 'imagePixelBudget']]);
  assert.equal(ordinaryCalls, 0, 'a normal sibling hook cannot see this provider update');
  assert.notEqual(observer.read(), before, 'global hook fences image pricing');
  const second = observer.read();
  provider.emit('llm/adapters-updated'); assert.notEqual(observer.read(), second);
  observer.dispose(); assert.equal(observer.read(), undefined);
  provider.emit(scoped, 'loader/volatile-update', [['models']]); assert.equal(observer.read(), undefined);
});
