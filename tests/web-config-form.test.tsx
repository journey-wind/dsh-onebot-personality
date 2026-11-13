import test, { after } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import { parseConfig } from '../src/config.js';
import { PersonalityForm } from '../src/client/PersonalityForm.js';
import type { Operation } from '../src/client/draft.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
after(() => { dom.window.close(); });

type MutationArgs = Parameters<ConfigPageForm['mutate']>;
function fixture(options: {
  input?: unknown;
  base?: unknown;
  revision?: number;
  writable?: boolean;
  status?: ConfigPageForm['state']['status'];
  result?: (...args: MutationArgs) => Promise<boolean>;
} = {}) {
  const calls: MutationArgs[] = [];
  const form: ConfigPageForm = {
    state: {
      status: options.status ?? 'ready',
      value: parseConfig(options.input),
      base: options.base ?? {},
      user: {},
      revision: options.revision ?? 17,
      writable: options.writable ?? true,
    },
    mutate: async (...args: MutationArgs) => {
      calls.push(structuredClone(args));
      return options.result ? options.result(...args) : true;
    },
  };
  return { form, calls };
}

async function renderForm(t: TestContext, initial: ConfigPageForm | undefined) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = async (form: ConfigPageForm | undefined) => {
    await act(async () => { root.render(<PersonalityForm form={form} zh={false} />); });
  };
  t.after(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });
  await render(initial);
  const button = (label: string) => {
    const found = [...container.querySelectorAll('button')].find(node => node.textContent?.trim() === label);
    assert.ok(found, `Expected button ${label}`);
    return found;
  };
  const input = (label: string) => {
    const found = [...container.querySelectorAll('label')].find(node => node.textContent?.trim() === label && node.htmlFor);
    assert.ok(found, `Expected input label ${label}`);
    const control = document.getElementById(found.htmlFor);
    assert.ok(control instanceof dom.window.HTMLInputElement, `Expected input for ${label}`);
    return control;
  };
  const change = async (label: string, value: string) => {
    const control = input(label);
    await act(async () => {
      control.value = value;
      Simulate.change(control);
    });
  };
  const click = async (label: string) => {
    await act(async () => { button(label).click(); });
  };
  return { container, render, button, input, change, click };
}

test('personality tool allowlist is editable with explicit external knowledge boundary warning', async t => {
  const { form, calls } = fixture();
  const ui = await renderForm(t, form);
  await ui.click('Personalities');
  const label = [...ui.container.querySelectorAll('label')].find(node => node.textContent?.trim() === 'Allowed Tools');
  assert.ok(label);
  const textarea = document.getElementById(label.htmlFor);
  assert.ok(textarea instanceof dom.window.HTMLTextAreaElement);
  assert.equal(textarea.value, '');
  assert.match(ui.container.textContent ?? '', /without plugin source filtering/);
  assert.match(ui.container.textContent ?? '', /not plugin or group IDs/);
  assert.match(ui.container.textContent ?? '', /select an Agent preset/);
  await act(async () => { textarea.value = 'web_search,'; Simulate.change(textarea); });
  assert.equal(textarea.value, 'web_search,', 'typing a delimiter must not immediately remove it');
  await act(async () => { textarea.value = 'web_search, web_fetch, , '; Simulate.change(textarea); });
  await ui.click('Save configuration');
  const operations = calls[0]?.[0] as Operation[] | undefined;
  const op = operations?.[0];
  assert.ok(op?.op === 'set' && op.path.join('.') === 'personalities');
  assert.ok(Array.isArray(op.value));
  assert.deepEqual((op.value[0] as Record<string, unknown>).allowedTools, ['web_search', 'web_fetch']);
});

test('reply Agent preset is opt-in and saves as a leaf configuration field', async t => {
  const { form, calls } = fixture();
  const ui = await renderForm(t, form);
  await ui.click('Reply Execution');
  assert.equal(ui.input('Agent Preset').value, '');
  await ui.change('Agent Preset', 'standard');
  await ui.click('Save configuration');
  assert.deepEqual(calls, [[[{ op: 'set', path: ['replyExecution', 'agentPreset'], value: 'standard' }], 17]]);
});

test('web form stages changes and saves only leaf operations with the original root revision', async t => {
  const { form, calls } = fixture({ revision: 41 });
  const ui = await renderForm(t, form);
  assert.equal(ui.button('Save configuration').disabled, true);
  await ui.change('Ws Url', 'ws://localhost:3002');
  await ui.change('Action Timeout Ms', '12000');
  await ui.change('Ws Url', 'ws://localhost:3003');
  assert.deepEqual(calls, []);
  assert.match(ui.container.textContent ?? '', /Unsaved changes/);
  assert.equal(ui.button('Save configuration').disabled, false);
  await ui.click('Save configuration');
  assert.deepEqual(calls, [[[
    { op: 'set', path: ['onebot', 'actionTimeoutMs'], value: 12000 },
    { op: 'set', path: ['onebot', 'wsUrl'], value: 'ws://localhost:3003' },
  ], 41]]);
  assert.match(ui.container.textContent ?? '', /Configuration saved\./);
  assert.equal(ui.button('Save configuration').disabled, true);
});

test('web form does not echo Host or inherited tokens and an emptied password preserves the stored token', async t => {
  const { form, calls } = fixture({
    input: { onebot: { token: 'HOST_SECRET_NEVER_ECHO' } },
    base: { onebot: { token: 'BASE_SECRET_NEVER_ECHO' } },
  });
  const ui = await renderForm(t, form);
  assert.equal(ui.input('Token').value, '');
  assert.equal(ui.input('Token').type, 'password');
  assert.equal(ui.input('Token').autocomplete, 'new-password');
  assert.equal(ui.container.innerHTML.includes('HOST_SECRET_NEVER_ECHO'), false);
  assert.equal(ui.container.innerHTML.includes('BASE_SECRET_NEVER_ECHO'), false);
  await ui.change('Token', 'NEW_SECRET_DRAFT');
  await ui.change('Token', '');
  assert.equal(ui.button('Save configuration').disabled, true);
  await ui.change('Ws Url', 'ws://localhost:3002');
  assert.deepEqual(calls, []);
  await ui.click('Save configuration');
  assert.deepEqual(calls, [[[{ op: 'set', path: ['onebot', 'wsUrl'], value: 'ws://localhost:3002' }], 17]]);
  assert.equal(JSON.stringify(calls).includes('SECRET'), false);
  assert.equal(ui.input('Token').value, '');
});

test('web explicit token empty and inheritance reset remain distinct staged actions', async t => {
  const { form, calls } = fixture({ base: { onebot: { token: 'INHERITED_SECRET' } } });
  const ui = await renderForm(t, form);
  await ui.click('Empty token');
  assert.deepEqual(calls, []);
  assert.match(ui.container.textContent ?? '', /explicitly replace the token with an empty value/);
  await ui.click('Save configuration');
  assert.deepEqual(calls, [[[{ op: 'set', path: ['onebot', 'token'], value: '' }], 17]]);
  const secret = ui.input('Token').closest('.obp-secret');
  assert.ok(secret);
  const inherit = [...secret.querySelectorAll('button')].find(node => node.textContent?.trim() === 'Inherit');
  assert.ok(inherit);
  await act(async () => { inherit.click(); });
  assert.match(ui.container.textContent ?? '', /restore inheritance; an inherited token may still apply/);
  assert.equal(ui.input('Token').value, '');
  await ui.click('Save configuration');
  assert.deepEqual(calls[1], [[{ op: 'unset', path: ['onebot', 'token'] }], 17]);
  assert.equal(ui.container.innerHTML.includes('INHERITED_SECRET'), false);
});

test('web form discard clears credential and ordinary drafts without writing', async t => {
  const { form, calls } = fixture();
  const ui = await renderForm(t, form);
  await ui.change('Ws Url', 'ws://localhost:3999');
  await ui.change('Token', 'DISCARDED_SECRET');
  assert.equal(ui.button('Discard').disabled, false);
  await ui.click('Discard');
  assert.deepEqual(calls, []);
  assert.equal(ui.input('Ws Url').value, 'ws://127.0.0.1:3001');
  assert.equal(ui.input('Token').value, '');
  assert.equal(ui.container.innerHTML.includes('DISCARDED_SECRET'), false);
  assert.equal(ui.button('Save configuration').disabled, true);
  assert.equal(ui.button('Discard').disabled, true);
  assert.match(ui.container.textContent ?? '', /Synced with Host configuration/);
});

test('web form read-only state disables editing and saving without invoking mutate', async t => {
  const { form, calls } = fixture({ writable: false });
  const ui = await renderForm(t, form);
  assert.match(ui.container.textContent ?? '', /read-only/);
  for (const control of ui.container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')) assert.equal(control.disabled, true);
  await ui.change('Ws Url', 'ws://localhost:3999');
  await ui.click('Empty token');
  await ui.click('Save configuration');
  assert.deepEqual(calls, []);
  assert.equal(ui.input('Ws Url').value, 'ws://127.0.0.1:3001');
  assert.equal(ui.button('Save configuration').disabled, true);
});

test('web form loading, missing and unavailable snapshots expose no editable controls', async t => {
  const { form, calls } = fixture();
  const ui = await renderForm(t, undefined);
  for (const candidate of [
    undefined,
    { ...form, state: { ...form.state, status: 'unavailable' as const } },
    { ...form, state: { ...form.state, status: 'ready' as const, value: undefined } },
    { ...form, state: { ...form.state, status: 'ready' as const, revision: undefined } },
  ]) {
    await ui.render(candidate);
    assert.match(ui.container.textContent ?? '', /not exposed this row configuration/);
    assert.equal(ui.container.querySelector('input, textarea, select, button'), null);
  }
  await ui.render({ ...form, state: { ...form.state, status: 'loading' } });
  assert.match(ui.container.textContent ?? '', /Loading configuration/);
  assert.equal(ui.container.querySelector('input, textarea, select, button'), null);
  assert.deepEqual(calls, []);
});

test('web concurrent root revision change preserves drafts and blocks save until discard', async t => {
  const { form, calls } = fixture({ revision: 11 });
  const ui = await renderForm(t, form);
  await ui.change('Ws Url', 'ws://localhost:3999');
  await ui.change('Token', 'CONCURRENT_SECRET_DRAFT');
  const updated: ConfigPageForm = {
    ...form,
    state: { ...form.state, value: parseConfig({ onebot: { wsUrl: 'ws://localhost:3002' } }), revision: 12 },
  };
  await ui.render(updated);
  assert.equal(ui.input('Ws Url').value, 'ws://localhost:3999');
  assert.equal(ui.input('Token').value, 'CONCURRENT_SECRET_DRAFT');
  assert.match(ui.container.querySelector('[role="alert"]')?.textContent ?? '', /changed elsewhere/);
  assert.equal(ui.button('Save configuration').disabled, true);
  await ui.click('Save configuration');
  assert.deepEqual(calls, []);
  await ui.click('Discard');
  assert.equal(ui.input('Ws Url').value, 'ws://localhost:3002');
  assert.equal(ui.input('Token').value, '');
  assert.equal(ui.container.querySelector('[role="alert"]'), null);
  await ui.change('Action Timeout Ms', '13000');
  await ui.click('Save configuration');
  assert.deepEqual(calls, [[[{ op: 'set', path: ['onebot', 'actionTimeoutMs'], value: 13000 }], 12]]);
});

test('web Host refusal retains staged values and does not claim a successful save', async t => {
  const { form, calls } = fixture({ result: async () => false });
  const ui = await renderForm(t, form);
  await ui.change('Ws Url', 'ws://localhost:3999');
  await ui.click('Save configuration');
  assert.equal(calls.length, 1);
  assert.equal(ui.input('Ws Url').value, 'ws://localhost:3999');
  assert.match(ui.container.textContent ?? '', /Host refused the save/);
  assert.doesNotMatch(ui.container.textContent ?? '', /Configuration saved\./);
});

test('web transport failure reports unknown outcome, retains drafts and prevents blind resubmission', async t => {
  const { form, calls } = fixture({ result: async () => { throw new Error('TRANSPORT_PRIVATE_ERROR'); } });
  const ui = await renderForm(t, form);
  await ui.change('Ws Url', 'ws://localhost:3999');
  await ui.click('Save configuration');
  assert.equal(calls.length, 1);
  assert.equal(ui.input('Ws Url').value, 'ws://localhost:3999');
  assert.match(ui.container.textContent ?? '', /outcome is unknown/);
  assert.doesNotMatch(ui.container.textContent ?? '', /Configuration saved\.|TRANSPORT_PRIVATE_ERROR/);
  assert.equal(ui.button('Save configuration').disabled, true);
  await ui.click('Save configuration');
  assert.equal(calls.length, 1);
  await ui.click('Discard');
  await ui.change('Action Timeout Ms', '13000');
  assert.equal(ui.button('Save configuration').disabled, true);
  assert.match(ui.container.querySelector('[role="alert"]')?.textContent ?? '', /Further saves are blocked/);
  await ui.click('Save configuration');
  assert.equal(calls.length, 1);
});

test('web all eleven sections render and personality additions, edits, removal and bindings save as array roots', async t => {
  const { form, calls } = fixture({ revision: 23 });
  const ui = await renderForm(t, form);
  const navigation = ui.container.querySelector('nav[aria-label="Configuration sections"]');
  assert.ok(navigation);
  const labels = [...navigation.querySelectorAll('button')].map(button => button.textContent?.trim());
  assert.deepEqual(labels, ['Onebot', 'Persistence', 'Allow', 'Personalities', 'Bindings', 'Models', 'Vision', 'Budgets', 'Memory', 'Security', 'Reply Execution']);
  for (const label of labels) {
    assert.ok(label);
    await ui.click(label);
    assert.equal(ui.button(label).getAttribute('aria-current'), 'page');
    const section = ui.container.querySelector('.obp-content');
    assert.equal(section?.getAttribute('aria-label'), label);
    assert.ok(section?.querySelector('input, textarea, select'), `${label} should render its controls`);
  }
  await ui.click('Personalities');
  await ui.click('+ Add Personalities');
  const newPersonality = ui.container.querySelectorAll('.obp-array-item')[1];
  assert.ok(newPersonality);
  const nameLabel = [...newPersonality.querySelectorAll('label')].find(label => label.textContent?.trim() === 'Name');
  assert.ok(nameLabel);
  const name = document.getElementById(nameLabel.htmlFor);
  assert.ok(name instanceof dom.window.HTMLInputElement);
  await act(async () => { name.value = 'Edited Personality'; Simulate.change(name); });
  await ui.click('+ Add Personalities');
  assert.equal(ui.container.querySelectorAll('.obp-array-item').length, 3);
  await ui.click('Remove #3');
  assert.equal(ui.container.querySelectorAll('.obp-array-item').length, 2);
  assert.equal(name.value, 'Edited Personality');

  await ui.click('Bindings');
  const defaultLabel = [...ui.container.querySelectorAll('label')].find(label => label.textContent?.trim() === 'Default Personality Id');
  assert.ok(defaultLabel);
  const defaultPersonality = document.getElementById(defaultLabel.htmlFor);
  assert.ok(defaultPersonality instanceof dom.window.HTMLSelectElement);
  assert.deepEqual([...defaultPersonality.options].map(option => option.value), ['assistant-main', 'personality-2']);
  await act(async () => { defaultPersonality.value = 'personality-2'; Simulate.change(defaultPersonality); });
  await ui.click('+ Add Groups');
  await ui.change('Id', '123');
  const bindingLabel = [...ui.container.querySelectorAll('label')].find(label => label.textContent?.trim() === 'Personality Id');
  assert.ok(bindingLabel);
  const bindingPersonality = document.getElementById(bindingLabel.htmlFor);
  assert.ok(bindingPersonality instanceof dom.window.HTMLSelectElement);
  assert.equal(bindingPersonality.value, 'personality-2');
  assert.deepEqual([...bindingPersonality.options].map(option => option.value), ['assistant-main', 'personality-2']);
  assert.deepEqual(calls, []);
  assert.equal(ui.button('Save configuration').disabled, false);
  await ui.click('Save configuration');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[1], 23);
  const operations = calls[0]?.[0] as readonly Operation[];
  assert.equal(operations.length, 3);
  const array = operations.find(operation => operation.path.join('.') === 'personalities');
  assert.ok(array?.op === 'set');
  const saved = array.value as { id: string; name: string }[];
  assert.deepEqual(saved.map(item => ({ id: item.id, name: item.name })), [
    { id: 'assistant-main', name: '小忆' }, { id: 'personality-2', name: 'Edited Personality' },
  ]);
  assert.deepEqual(operations.find(operation => operation.path.join('.') === 'bindings.defaultPersonalityId'),
    { op: 'set', path: ['bindings', 'defaultPersonalityId'], value: 'personality-2' });
  assert.deepEqual(operations.find(operation => operation.path.join('.') === 'bindings.groups'),
    { op: 'set', path: ['bindings', 'groups'], value: [{ id: '123', personalityId: 'personality-2' }] });
  assert.equal(operations.some(operation => operation.path.some(key => /^\d+$/.test(key))), false);
});

test('web enabling a connection requires identity and separate explicit confirmation before saving', async t => {
  const { form, calls } = fixture();
  const ui = await renderForm(t, form);
  const enabled = ui.input('Enabled');
  await act(async () => { enabled.checked = true; Simulate.change(enabled); });
  assert.match(ui.container.querySelector('[role="alert"]')?.textContent ?? '', /expected-self-id-required/);
  assert.equal(ui.button('Save configuration').disabled, true);
  await ui.change('Expected Self Id', '123');
  assert.equal(ui.container.querySelector('p[role="alert"]'), null);
  assert.equal(ui.button('Save configuration').disabled, true);
  assert.match(ui.container.querySelector('.obp-badge')?.textContent ?? '', /Configured: disabled/);
  await ui.click('Save configuration');
  assert.deepEqual(calls, []);
  const confirmationLabel = [...ui.container.querySelectorAll('label')].find(label =>
    label.textContent?.includes('I have verified allowlists, identity, private storage and separate authorizations'));
  assert.ok(confirmationLabel);
  const confirmation = confirmationLabel.querySelector('input');
  assert.ok(confirmation);
  assert.equal(confirmation.checked, false);
  await act(async () => { confirmation.checked = true; Simulate.change(confirmation); });
  assert.equal(ui.button('Save configuration').disabled, false);
  assert.deepEqual(calls, []);
  await ui.click('Save configuration');
  assert.deepEqual(calls, [[[
    { op: 'set', path: ['onebot', 'enabled'], value: true },
    { op: 'set', path: ['onebot', 'expectedSelfId'], value: '123' },
  ], 17]]);
});

test('web cross-field validation prevents saving and renders sanitized feedback', async t => {
  const { form, calls } = fixture();
  const ui = await renderForm(t, form);
  await ui.change('Reconnect Initial Ms', '5000');
  await ui.change('Reconnect Max Ms', '1000');
  assert.match(ui.container.querySelector('[role="alert"]')?.textContent ?? '', /invalid-reconnect-range/);
  assert.equal(ui.button('Save configuration').disabled, true);
  await ui.click('Save configuration');
  assert.deepEqual(calls, []);
  await ui.change('Reconnect Max Ms', '10000');
  assert.equal(ui.container.querySelector('[role="alert"]'), null);
  assert.equal(ui.button('Save configuration').disabled, false);
  await ui.change('Ws Url', 'ws://user:DO_NOT_ECHO_IN_FEEDBACK@localhost:3001');
  const alert = ui.container.querySelector('[role="alert"]')?.textContent ?? '';
  assert.match(alert, /ws-url-must-not-contain-credentials-query-or-fragment/);
  assert.equal(alert.includes('DO_NOT_ECHO_IN_FEEDBACK'), false);
  assert.equal(ui.button('Save configuration').disabled, true);
  assert.deepEqual(calls, []);
});
