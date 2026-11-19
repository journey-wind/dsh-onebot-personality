import test from 'node:test';
import assert from 'node:assert/strict';
import { Config, parseConfig, PlainConfig, RETIRED_TOKEN_BUDGET_FIELDS, selectPersonality, STAGES } from '../src/config.js';
import { createSnapshot, inheritRoute, resolveFiveRoutes } from '../src/llm/routes.js';
import type { ModelSelection } from '../src/llm/routes.js';

const defaultModel: ModelSelection = { provider: 'default-provider', model: 'default-model', reasoningEffort: 'default-effort' };
function personaConfig(input: unknown = {}) {
  const config = parseConfig(input);
  return { config, persona: selectPersonality(config, 'group', '123') };
}

test('default configuration is disabled with empty allowlists and distinct stage budgets', () => {
  const { config, persona } = personaConfig();
  assert.equal(config.onebot.enabled, false);
  assert.deepEqual(config.allow.groupIds, []);
  assert.deepEqual(config.allow.privateUserIds, []);
  assert.equal(persona.id, 'assistant-main');
  assert.equal(inheritRoute(persona.models.router, config.models.router, defaultModel, 'router').maxOutputTokens, 256);
  assert.equal(inheritRoute(persona.models.retain, config.models.retain, defaultModel, 'retain').timeoutMs, 60000);
});

test('new message quiet period defaults to five seconds and accepts bounded integer milliseconds', () => {
  assert.equal(parseConfig().budgets.newMessageWaitMs, 5000);
  for (const newMessageWaitMs of [0, 1000, 5000, 600_000]) {
    assert.equal(parseConfig({ budgets: { newMessageWaitMs } }).budgets.newMessageWaitMs, newMessageWaitMs);
  }
  for (const newMessageWaitMs of [-1, 0.5, 600_001, NaN, Infinity, '5000']) {
    assert.throws(() => parseConfig({ budgets: { newMessageWaitMs } }));
  }
});

test('legacy token quotas are stripped without hiding unrelated config mistakes or capacity limits', () => {
  const retired = Object.fromEntries(RETIRED_TOKEN_BUDGET_FIELDS.map(key => [key, 1]));
  const legacy = Object.freeze({ budgets: Object.freeze({ ...retired, onlineRequestsPerMinute: 5, evidenceMaxTokens: 128 }),
    models: { reply: { maxOutputTokens: 100 } } });
  const parsed = parseConfig(legacy);
  assert.equal(parsed.onebot.enabled, false);
  assert.equal(parsed.budgets.onlineRequestsPerMinute, 5);
  assert.equal(parsed.budgets.evidenceMaxTokens, 128);
  assert.equal(parsed.models.reply.maxOutputTokens, 100);
  for (const key of RETIRED_TOKEN_BUDGET_FIELDS) {
    assert.equal(Object.hasOwn(parsed.budgets, key), false);
    assert.equal(Object.hasOwn(legacy.budgets, key), true);
    assert.equal(Object.hasOwn(PlainConfig.dict!.budgets!.dict!, key), false);
    assert.equal(Object.hasOwn(Config.dict!.budgets!.dict!, key), false);
  }
  assert.throws(() => parseConfig({ budgets: { ...retired, unexpectedQuota: 12 } }), /unknown-config-field/);
  assert.throws(() => parseConfig({ onlineTokensPerMinute: 1 }), /unknown-config-field/);
});

test('route pairs cannot be partial, implicit or whitespace-padded', () => {
  for (const router of [
    { selection: 'explicit', provider: 'p' },
    { selection: 'explicit', model: 'm' },
    { selection: 'inherit', provider: 'p', model: 'm' },
    { selection: 'explicit', provider: ' p ', model: 'm' },
  ]) assert.throws(() => parseConfig({ models: { router } }));
});

test('DSH session workspace accepts POSIX and Windows absolute paths without Node built-ins', () => {
  for (const workspaceRoot of ['/workspace', '/', 'C:\\workspace', 'C:/workspace', '\\\\server\\share\\workspace', '\\workspace']) {
    assert.doesNotThrow(() => parseConfig({ replyExecution: { backend: 'dsh-session', workspaceRoot } }), workspaceRoot);
  }
  for (const workspaceRoot of ['', 'workspace', './workspace', '../workspace', 'C:workspace', 'C:', 'file:///workspace']) {
    assert.throws(() => parseConfig({ replyExecution: { backend: 'dsh-session', workspaceRoot } }),
      { code: 'dsh-reply-workspace-root-required' }, workspaceRoot);
  }
  assert.doesNotThrow(() => parseConfig({ replyExecution: { backend: 'direct', workspaceRoot: '' } }));
});

test('personality tool allowlist is explicit, empty by default and rejects duplicates/transports', () => {
  const defaults = parseConfig();
  assert.deepEqual(defaults.personalities[0]!.allowedTools, []);
  assert.equal(defaults.replyExecution.maxSteps, 6);
  assert.equal(defaults.replyExecution.agentPreset, '');
  assert.equal(parseConfig({ replyExecution: { agentPreset: 'standard' } }).replyExecution.agentPreset, 'standard');
  const persona = { id: 'p', name: '测试', systemPrompt: 'test', allowedTools: ['web_search', 'web_fetch'] };
  assert.deepEqual(parseConfig({ personalities: [persona], bindings: { defaultPersonalityId: 'p' } }).personalities[0]!.allowedTools,
    ['web_search', 'web_fetch']);
  for (const allowedTools of [['web_search', 'web_search'], ['run_code'], [' web_search'], ['*']]) {
    assert.throws(() => parseConfig({ personalities: [{ ...persona, allowedTools }], bindings: { defaultPersonalityId: 'p' } }));
  }
  for (const maxSteps of [0, 33, 1.5]) assert.throws(() => parseConfig({ replyExecution: { maxSteps } }));
});

test('global explicit route drops default effort; persona inherits budget independently', () => {
  const { config, persona } = personaConfig({ models: { reply: { selection: 'explicit', provider: 'global', model: 'reply', maxOutputTokens: 500 } } });
  const route = inheritRoute({ ...persona.models.reply, timeoutMs: 3000 }, config.models.reply, defaultModel, 'reply');
  assert.deepEqual(route, { provider: 'global', model: 'reply', maxOutputTokens: 500, timeoutMs: 3000 });
  const overridden = inheritRoute({ ...persona.models.reply, selection: 'explicit', provider: 'personal', model: 'other' },
    { ...config.models.reply, reasoningEffort: 'global-effort' }, defaultModel, 'reply');
  assert.equal(overridden.provider, 'personal');
  assert.equal(overridden.reasoningEffort, undefined);
});

test('unknown bindings, duplicate identities, unsafe IDs and shared mode fail closed', () => {
  const p = { id: 'p', name: '测试', systemPrompt: 'test' };
  assert.throws(() => parseConfig({ bindings: { defaultPersonalityId: 'unknown' } }));
  assert.throws(() => parseConfig({ bindings: { groups: [{ id: '123', personalityId: 'unknown' }] } }));
  assert.throws(() => parseConfig({ personalities: [p, p] }));
  assert.throws(() => parseConfig({ allow: { groupIds: [9007199254740992] } }));
  assert.throws(() => parseConfig({ personalities: [{ ...p, visibility: 'fully-shared' }], bindings: { defaultPersonalityId: 'p' } }));
  assert.doesNotThrow(() => parseConfig({
    personalities: [{ ...p, visibility: 'fully-shared' }], bindings: { defaultPersonalityId: 'p' },
    security: { confirmSharedPrivateToGroups: true },
  }));
});

test('WS rejects credentials, token URLs and unconfirmed remote cleartext', () => {
  for (const wsUrl of ['ws://bot:secret@localhost', 'ws://localhost/?token=secret', 'https://localhost', 'ws://remote.example']) {
    assert.throws(() => parseConfig({ onebot: { wsUrl } }));
  }
  assert.throws(() => parseConfig({ onebot: { enabled: true } }));
  assert.doesNotThrow(() => parseConfig({ onebot: { wsUrl: 'wss://remote.example', expectedSelfId: '123', enabled: true } }));
});

test('five routes resolve to exact host configs, snapshots have no WS token and remain detached', async () => {
  const globalModels = Object.fromEntries(STAGES.map(stage => [stage, { selection: 'explicit', provider: `provider-${stage}`, model: `model-${stage}` }]));
  const { config, persona } = personaConfig({ models: globalModels, onebot: { token: 'TOKEN_MUST_NOT_PERSIST' } });
  const seen: string[] = [];
  const routes = await resolveFiveRoutes({ resolveCallConfig: async call => {
    seen.push(`${call.provider}:${call.model}`);
    return call;
  } }, config, persona, defaultModel);
  assert.equal(seen.length, 5);
  for (const stage of STAGES) assert.equal(routes[stage].provider, `provider-${stage}`);
  const snapshot = createSnapshot(config, persona, routes, 'revision-1');
  assert.equal(JSON.stringify(snapshot).includes('TOKEN_MUST_NOT_PERSIST'), false);
  assert.equal(Object.isFrozen(snapshot.routes.reply), true);
  config.budgets.onlineConcurrency = 9;
  assert.equal(snapshot.budgets.onlineConcurrency, 4);
});

test('immutable host config is detached, undeclared fields and cycles are rejected without echoing secrets', () => {
  const frozen = Object.freeze({ onebot: Object.freeze({ token: 'DO_NOT_ECHO' }) });
  assert.equal(parseConfig(frozen).onebot.token, 'DO_NOT_ECHO');
  for (const input of [
    { onebot: { extraCredential: 'DO_NOT_ECHO' } },
    { models: { router: { apiKey: 'DO_NOT_ECHO' } } },
    { budgets: { onlineConcurrency: NaN } },
    { personalities: [{ id: 'p', name: '小\n忆', systemPrompt: 'test' }], bindings: { defaultPersonalityId: 'p' } },
  ]) assert.throws(() => parseConfig(input), error => !String(error).includes('DO_NOT_ECHO'));
  const cycle: Record<string, unknown> = {};
  cycle.onebot = cycle;
  assert.throws(() => parseConfig(cycle));
});

test('host route failures never substitute another provider', async () => {
  const { config, persona } = personaConfig();
  let calls = 0;
  await assert.rejects(resolveFiveRoutes({ resolveCallConfig: async () => {
    calls++;
    throw new Error('model removed');
  } }, config, persona, defaultModel));
  assert.equal(calls, 1);
});
