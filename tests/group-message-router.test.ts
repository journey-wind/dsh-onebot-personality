import assert from 'node:assert/strict';
import test from 'node:test';
import type { GenerateOptions, ImageBlock, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm';
import { parseConfig, STAGES } from '../src/config.js';
import { CallBudget, StageCaller, StageError } from '../src/llm/calls.js';
import type { CallContext } from '../src/llm/calls.js';
import { createSnapshot, inheritRoute } from '../src/llm/routes.js';
import type { FiveRoutes } from '../src/llm/routes.js';
import { MessageRouter } from '../src/runtime/message-router.js';
import type { GroupRouterRequest, MessageRouterVision } from '../src/runtime/message-router.js';
import type { MessageRecord } from '../src/storage/model.js';

const request: GroupRouterRequest = {
  bot: { name: '小忆', aliases: ['忆酱'] },
  history: [{ id: 'h1', author: 'bot', text: '网关地址须与配置一致。' }],
  items: [
    { id: 'm1', author: 'u1', text: '  端口也照填吗？\n第二行原文  ', replyTo: { id: 'h1', author: 'bot' } },
    { id: 'c1', author: 'bot', text: '端口也需一致。', contextOnly: true },
    { id: 'm2', author: 'u2', text: '一起吃饭吗？', mentions: ['u3'] },
  ],
};

function targetsFor(input: GroupRouterRequest, counts: Readonly<Record<string, number>> = {}) {
  return new Map(input.items.filter(item => !item.contextOnly).map((item, index): [string, MessageRecord] => [item.id, {
    key: `internal-${item.id}`, bodyHash: 'a'.repeat(64), text: item.text,
    botId: '100', personalityId: 'persona', conversationType: 'group', conversationId: '300', messageId: String(index + 1),
    sourceRef: { sourceId: 'test-group', sourceEpoch: 1 },
    author: { kind: 'qq', qqId: '200' }, eventTimeMs: 1, receivedAt: 1, sequence: index + 1, snapshotId: 'test', state: 'active',
    sanitizedEventJson: JSON.stringify({ message: Array.from({ length: counts[item.id] ?? 0 }, () => ({ type: 'image' })) }),
  }]));
}
function image(n: number): ImageBlock {
  return { type: 'image', attachment: { attachmentId: `sha256:${String(n).repeat(64)}` as ImageBlock['attachment']['attachmentId'],
    bytes: 128, width: 16, height: 16, mediaType: 'image/png' } };
}
const observe = (index: number, description = '路由器') => ({ index, kind: 'factual', description, uncertainty: '' });
const item1 = { id: 'm1', mode: 'recall', topic: '网关端口' };
const item2 = { id: 'm2', mode: 'unrelated' };

/** In-memory SDK and attachment stubs; real StageCaller dispatch, validation and repair bookkeeping. */
function fixture(outputs: readonly unknown[], opts: {
  vision?: MessageRouterVision; classify?: boolean; window?: number; output?: number;
  onDispatch?: () => void; validateLive?: () => boolean; bytes?: number; maxImages?: number;
} = {}) {
  const config = parseConfig({
    vision: opts.vision ? { enabled: true, confirmImageDisclosure: true,
      classifyWithRouter: opts.classify ?? true, allowedHosts: ['images.example.com'], maxImages: opts.maxImages ?? 4,
      maxImageBytes: 256, maxMessageBytes: opts.bytes ?? 1024 } : {},
  });
  const persona = config.personalities[0]!;
  const routes = Object.fromEntries(STAGES.map(stage => [stage, {
    ...inheritRoute(persona.models[stage], config.models[stage], { provider: 'test', model: stage }, stage),
    ...(stage === 'router' && opts.output !== undefined ? { maxOutputTokens: opts.output } : {}),
  }])) as FiveRoutes;
  const calls: GenerateOptions[] = [];
  let charges = 0;
  const llm: Pick<LlmRuntime, 'prepareCall'> = {
    prepareCall: async requested => ({ config: requested, context: { contextWindow: opts.window ?? 1_000_000 }, adapterDefaults: {},
      inputModalities: ['text', 'image'],
      retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      stream: async function* (call): AsyncIterable<StreamChunk> {
        const result = outputs[calls.length];
        calls.push(call); opts.onDispatch?.();
        if (result instanceof Error) throw result;
        const text = typeof result === 'string' ? result : JSON.stringify(result ?? {});
        yield { type: 'text-delta', text, index: 0 };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    }),
  };
  const context: CallContext = { snapshot: createSnapshot(config, persona, routes, 'config'),
    budget: new CallBudget(Date.now() + 10_000, 8, 1_000_000), signal: AbortSignal.timeout(10_000),
    authorize: async () => {}, validateLive: opts.validateLive ?? (() => true), beforeDispatch: async () => { charges++; },
  };
  const epoch = {};
  return { router: new MessageRouter(new StageCaller(llm, 131_072, () => epoch), opts.vision), calls, context,
    get charges() { return charges; } };
}
function payload(call: GenerateOptions) {
  const text = call.messages[0]?.content[0];
  assert.equal(text?.type, 'text');
  return JSON.parse(text!.text) as Omit<GroupRouterRequest, 'items'> & {
    items: (GroupRouterRequest['items'][number] & { availableImageIndices?: readonly number[] })[];
  };
}
function code(expected: string) {
  return (error: unknown) => error instanceof StageError && error.stage === 'router' && error.code === expected;
}

test('group router dispatches once and maps out-of-order IDs, preserving only the ordered data projection', async () => {
  const f = fixture([{ items: [item2, { ...item1, topic: '  网关端口  ' }] }]);
  const supplied = { ...request, bot: { ...request.bot, systemPrompt: 'HOST_PERSONA_SECRET' },
    items: [{ ...request.items[0]!, source: 'HOST_SOURCE_SECRET' }, ...request.items.slice(1)] };
  const targets = targetsFor(supplied);
  await f.router.assertGroupCapacity(supplied, targets, f.context);
  assert.equal(f.charges, 0);
  const result = await f.router.analyseGroup(supplied, targets, f.context);
  assert.equal(f.charges, 1);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(payload(f.calls[0]!), request);
  assert.match(f.calls[0]!.system!, /忽略后续条目/);
  assert.doesNotMatch(JSON.stringify(f.calls[0]), /HOST_.*_SECRET|internal-m1/);
  assert.deepEqual([...result], [
    ['m1', { mode: 'recall', analysis: { mode: 'recall', topicText: '网关端口', mergeable: true,
      nativeImages: [], imageStatus: [], classificationIncomplete: false } }],
    ['m2', { mode: 'unrelated' }],
  ]);
});

test('group router rejects wrong discriminated shape, missing/extra/duplicate IDs and unexpected fields without fallback', async t => {
  const cases = {
    unknown: { items: [item1, { ...item2, id: 'm9' }] },
    context: { items: [item1, item2, { ...item2, id: 'c1' }] },
    history: { items: [item1, { ...item2, id: 'h1' }] },
    duplicate: { items: [item1, item1] },
    missing: { items: [item1] },
    extra: { items: [item1, item2], diagnostics: null },
    unrelatedTopic: { items: [item1, { ...item2, topic: '饭' }] },
    unrelatedImages: { items: [item1, { ...item2, images: [] }] },
    noImages: { items: [{ ...item1, images: [] }, item2] },
    missingTopic: { items: [{ id: 'm1', mode: 'chat' }, item2] },
    emptyTopic: { items: [{ ...item1, topic: ' \n\t  ' }, item2] },
    invalidMode: { items: [{ ...item1, mode: 'lookup' }, item2] },
    mergeable: { items: [{ ...item1, mergeable: true }, item2] },
  };
  for (const [name, invalid] of Object.entries(cases)) {
    await t.test(name, async () => {
      const f = fixture([invalid, invalid]);
      await assert.rejects(f.router.analyseGroup(request, targetsFor(request), f.context), code('invalid-structured-output'));
      assert.equal(f.calls.length, 2, 'one same-batch repair, never one request per message');
      assert.equal(f.charges, 2);
    });
  }
});

test('single repair uses the same batch and does not cache a second independent group call', async () => {
  const f = fixture(['not JSON', { items: [item1, item2] }, { items: [item2, { ...item1, mode: 'reflect' }] }]);
  const targets = targetsFor(request);
  assert.equal((await f.router.analyseGroup(request, targets, f.context)).get('m1')?.mode, 'recall');
  const repair = payload(f.calls[1]!) as unknown as { task: unknown; previousOutput: string };
  assert.deepEqual(repair.task, request);
  assert.equal(repair.previousOutput, 'not JSON');
  assert.equal((await f.router.analyseGroup(request, targets, f.context)).get('m1')?.mode, 'reflect');
  assert.equal(f.calls.length, 3);
});

test('group rejects SDK failure and drops responses on authority revocation instead of fabricating decisions', async () => {
  const f = fixture([new Error('stub provider failure')]);
  await assert.rejects(f.router.analyseGroup(request, targetsFor(request), f.context), code('provider-or-authorization-error'));
  assert.equal(f.calls.length, 1);
  let live = true;
  const revoked = fixture([{ items: [item1, item2] }], { validateLive: () => live, onDispatch: () => { live = false; } });
  await assert.rejects(revoked.router.analyseGroup(request, targetsFor(request), revoked.context), code('authorization-invalid'));
  assert.equal(revoked.calls.length, 1);
  await assert.rejects(revoked.router.analyseGroup(request, targetsFor(request), revoked.context), code('authorization-invalid'));
  assert.equal(revoked.calls.length, 1);
});

test('capacity preflight is non-dispatch and rejects model window, output, serialized byte and target mismatch', async () => {
  const shortWindow = fixture([], { window: 400 });
  const smallOutput = fixture([], { output: 48 });
  await assert.rejects(shortWindow.router.assertGroupCapacity(request, targetsFor(request), shortWindow.context),
    code('input-budget-or-context-unobservable'));
  await assert.rejects(smallOutput.router.assertGroupCapacity(request, targetsFor(request), smallOutput.context), code('group-router-capacity'));
  const f = fixture([]);
  const full = { ...request, history: [{ ...request.history[0]!, text: '原'.repeat(44_000) }] };
  await assert.rejects(f.router.assertGroupCapacity(full, targetsFor(full), f.context), code('group-router-capacity'));
  const lackingTarget = targetsFor(request); lackingTarget.delete('m2');
  await assert.rejects(f.router.analyseGroup(request, lackingTarget, f.context), code('invalid-group-router-request'));
  assert.ok([shortWindow, smallOutput, f].every(stub => stub.charges === 0 && stub.calls.length === 0));
});

function visionStub() {
  const takes: string[] = [];
  const preparations: number[][] = [];
  const vision: MessageRouterVision = {
    takeCandidates: key => {
      takes.push(key);
      return [{ index: 1, url: 'https://images.example.com/local-only' }, { index: 2, url: 'https://images.example.com/local-only' }];
    },
    processor: { prepare: async (candidates, _policy, context) => {
      await context.authorize(); context.check();
      preparations.push(candidates.map(candidate => candidate.index));
      return { images: candidates.filter(candidate => candidate.index > 1).map(candidate => image(candidate.index)),
        status: candidates.map(({ index }) => index === 1 ? { index, state: 'unavailable', code: 'image-input-unavailable' }
          : { index, state: 'ready', code: 'image-ready' }) };
    } },
  };
  return { vision, takes, preparations };
}

test('native group images map positionally by message and original indices, not output order', async () => {
  const { vision, takes, preparations } = visionStub();
  const f = fixture([{ items: [{ id: 'm2', mode: 'chat', topic: '第二条', images: [observe(1)] },
    { ...item1, images: [observe(2)] }] }], { vision, output: 1024 });
  const targets = targetsFor(request, { m1: 2, m2: 1 });
  await f.router.assertGroupCapacity(request, targets, f.context);
  assert.deepEqual(takes, []);
  const result = await f.router.analyseGroup(request, targets, f.context);
  assert.deepEqual(takes, ['internal-m1', 'internal-m2']);
  assert.deepEqual(preparations, [[1, 2, 3]]);
  const call = f.calls[0]!;
  assert.equal(f.calls.length, 1);
  assert.deepEqual(payload(call).items.map(item => item.availableImageIndices), [[2], undefined, [1]]);
  assert.deepEqual(call.messages[0]!.content.slice(1), [image(2), image(3)]);
  assert.doesNotMatch(JSON.stringify(call), /images\.example\.com/);
  const first = result.get('m1'); const second = result.get('m2');
  assert.ok(first?.mode === 'recall' && second?.mode === 'chat');
  assert.deepEqual(first.analysis.nativeImages, [image(2)]);
  assert.deepEqual(second.analysis.nativeImages, [image(3)]);
  assert.deepEqual(first.analysis.imageStatus.map(status => [status.index, status.state]), [[1, 'unavailable'], [2, 'ready']]);
  assert.deepEqual(second.analysis.images, [observe(1)]);
  assert.equal(second.analysis.mode, 'chat', 'factual image does not override group routing mode');
});

test('group images enforce both candidate aggregate ceilings and ownership in the response', async () => {
  const { vision, takes } = visionStub();
  const targets = targetsFor(request, { m1: 2, m2: 1 });
  for (const limits of [{ maxImages: 2 }, { bytes: 700 }]) {
    const rejected = fixture([], { vision, output: 1024, ...limits });
    await assert.rejects(rejected.router.assertGroupCapacity(request, targets, rejected.context), code('group-router-capacity'));
    assert.equal(rejected.calls.length, 0);
  }
  assert.deepEqual(takes, []);
  const wrongOwner = { items: [{ ...item1, images: [observe(1)] }, item2] };
  const f = fixture([wrongOwner, wrongOwner], { vision, output: 1024 });
  await assert.rejects(f.router.analyseGroup(request, targets, f.context), code('invalid-structured-output'));
  assert.deepEqual(takes, ['internal-m1', 'internal-m2']);
  assert.equal(f.calls.length, 2);
});

test('without router-image disclosure, only relevant reply inputs acquire native images', async () => {
  const { vision, takes } = visionStub();
  const f = fixture([{ items: [item1, item2] }], { vision, classify: false });
  const result = await f.router.analyseGroup(request, targetsFor(request, { m1: 2, m2: 2 }), f.context);
  assert.deepEqual(payload(f.calls[0]!), request);
  assert.equal(f.calls[0]!.messages[0]!.content.length, 1);
  assert.deepEqual(takes, ['internal-m1']);
  const relevant = result.get('m1');
  assert.ok(relevant?.mode === 'recall');
  assert.deepEqual(relevant.analysis.nativeImages, [image(2)]);
  assert.equal(relevant.analysis.classificationIncomplete, false);
});
