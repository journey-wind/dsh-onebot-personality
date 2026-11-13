import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
test('Web export is a lazy DSH factory using the shell React, with scoped registration and cleanup', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.exports['./client'].default, './dist/client.js');
  assert.equal(manifest.exports['./client'].types, './dist/src/client/index.d.ts');
  assert.equal(manifest.dsh.client.platform, 'web');
  const code = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
  try {
    let registration: { id: string; factory: (resolve: (id: string) => unknown) => Record<string, unknown> } | undefined;
    const requested: string[] = [];
    runInNewContext(code, {
      window: { __ModuleLoader__: { load: (value: typeof registration) => { registration = value; } } },
      document: dom.window.document, structuredClone, URL, Intl,
    });
    assert.equal(registration?.id, 'dsh-onebot-personality');
    assert.equal(dom.window.document.head.children.length, 0, 'registration must not activate the plugin');
    const plugin = registration!.factory(id => {
      requested.push(id);
      assert.ok(['react', 'react/jsx-runtime'].includes(id), `unexpected runtime module: ${id}`);
      return require(id);
    });
    assert.deepEqual(Array.from(plugin.inject as string[]), ['slots', 'locale']);
    assert.ok(requested.includes('react'));
    const disposers: (() => void)[] = [];
    let slot: Record<string, string> | undefined;
    let render: ((props: Record<string, unknown>) => unknown) | undefined;
    let disposedLocale = false;
    let disposedSlot = false;
    let refreshes = 0;
    let removed: ((id: string) => void) | undefined;
    let removedUnsubscribed = false;
    let failRefresh = false;
    const warnings: unknown[][] = [];
    const ctx = {
      logger: (name: string) => {
        assert.equal(name, 'onebot-personality-config');
        return { warn: (...args: unknown[]) => { warnings.push(args); } };
      },
      inject: (names: string[], callback: (scope: unknown) => void) => {
        assert.deepEqual(Array.from(names), ['sessions', 'remote']);
        callback({
          get: (name: string) => name === 'sessions'
            ? { refresh: async () => { refreshes++; if (failRefresh) throw new Error('PRIVATE_TRANSPORT'); } }
            : { $on: (event: string, listener: (id: string) => void) => {
              assert.equal(event, 'api-session/removed'); removed = listener;
              return () => { removedUnsubscribed = true; };
            } },
          effect: (effect: () => (() => void)) => { disposers.push(effect()); },
        });
      },
      effect: (effect: () => (() => void)) => { disposers.push(effect()); },
      locale: { register: (ns: string, dictionary: { zh: { summary: string }; en: { summary: string } }) => {
        assert.equal(ns, 'onebotPersonality'); assert.ok(dictionary.zh.summary); assert.ok(dictionary.en.summary);
        return () => { disposedLocale = true; };
      } },
      slots: {
        inject: (name: string, effect: () => (() => void)) => { assert.equal(name, 'plugins.row.config'); disposers.push(effect()); },
        register: (entry: Record<string, string>, component: typeof render) => {
          slot = entry; render = component; return () => { disposedSlot = true; };
        },
      },
    };
    (plugin.apply as (context: typeof ctx) => void)(ctx);
    assert.equal(slot?.name, 'plugins.row.config');
    assert.equal(slot?.key, 'dsh-onebot-personality#onebot-personality');
    assert.equal(slot?.locale, 'onebotPersonality');
    assert.equal(dom.window.document.head.querySelectorAll('style[data-plugin="dsh-onebot-personality"]').length, 1);
    assert.equal(render!({ view: 'summary', t: () => 'summary' }), 'summary');
    removed!('session-foreign');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(refreshes, 0);
    removed!('onebot-personality-owned');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(refreshes, 2, 'factory installs the public post-removal reconciliation');
    assert.deepEqual(warnings, []);
    failRefresh = true;
    removed!('onebot-personality-owned');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(warnings, [['session list refresh failed']]);
    for (const dispose of disposers.reverse()) dispose();
    assert.equal(removedUnsubscribed, true);
    assert.equal(dom.window.document.head.children.length, 0);
    assert.equal(disposedLocale, true);
    assert.equal(disposedSlot, true);
  } finally { dom.window.close(); }
});
