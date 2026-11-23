import { StageError } from '../llm/calls.js';
import type { StageCaller } from '../llm/calls.js';
import { fingerprint } from '../llm/routes.js';
import type { ConfigSnapshot } from '../llm/routes.js';
import { RuntimeError } from '../runtime/configuration.js';
import { materializeSnapshot } from '../runtime/snapshots.js';
import type { RetainTaskQueue, TaskLease } from '../runtime/tasks.js';
import { StorageError } from '../storage/repository.js';
import type { ControlRepository, ContentGuard } from '../storage/repository.js';
import type { ExtractedFact, MessageRecord, Provenance, TaskRecord } from '../storage/model.js';
import { BankError } from './banks.js';
import type { BankCoordinator } from './banks.js';
import { evidenceQQIds, validateAtomicFacts, validateFacts } from './facts.js';
import { FACT_INDEX_SYSTEM, indexFacts } from './fact-index.js';
import { RETAIN_SYSTEM } from './retain-prompt.js';
import { FactStore, conversationScope, evidenceInput, unionProvenance } from './fact-store.js';
import { RoundRetainWorker } from './round-retain.js';
import type { RoundRetainOptions } from './round-retain.js';

export interface RetainWorkerOptions {
  signal: AbortSignal;
  isLive?: () => boolean;
  now?: () => number;
  derived: { markDirty(lease: TaskLease, memoryIds: readonly string[]): Promise<void> };
  authorizeRetainInputs?: NonNullable<RoundRetainOptions['authorizeRetainInputs']>;
  admitCall?: NonNullable<RoundRetainOptions['admitCall']>;
  beforeCall?: (lease: TaskLease) => Promise<void>;
}
function sameClosure(a: Provenance, b: Provenance): boolean {
  return fingerprint(unionProvenance(a)) === fingerprint(unionProvenance(b));
}
interface Incoming { text: string; message: MessageRecord; identity: string; qqIds: string[]; author: string }
/** Extracts only atomic propositions; messages and confirmed replies never become standalone knowledge documents. */
export class RetainWorker {
  constructor(private readonly repository: ControlRepository, private readonly taskQueue: RetainTaskQueue,
    private readonly bankCoordinator: BankCoordinator, private readonly stageCaller: Pick<StageCaller, 'structured'>,
    private readonly options: RetainWorkerOptions) {}
  private now(): number { return (this.options.now ?? Date.now)(); }
  private live(): boolean { try { return !this.options.signal.aborted && (this.options.isLive?.() ?? true); } catch { return false; } }
  private incoming(task: TaskRecord, snapshot: ConfigSnapshot): Incoming {
    if (!this.live()) throw new RuntimeError('retain-cancelled');
    const state = this.repository.read(); const bank = state.banks[task.bankKey];
    if (!bank || bank.personalityId !== snapshot.personality.id || task.snapshotId !== snapshot.id
      || task.routeFingerprint !== fingerprint(snapshot.routes.retain)) throw new RuntimeError('retain-snapshot-mismatch');
    let message: MessageRecord | undefined; let text: string | undefined; let qqIds: string[]; let identity: unknown; let author: string;
    if (task.kind === 'retain') {
      message = task.messageKey ? state.messages[task.messageKey] : undefined;
      if (!message || task.segmentId !== undefined || message.snapshotId !== task.snapshotId) throw new RuntimeError('retain-message-invalid');
      text = message.text; qqIds = evidenceQQIds(message);
      const original: Provenance = { complete: true, sourceRefs: [message.sourceRef], messageKeys: [message.key], dependencyVersions: [] };
      if (!task.provenance.messageKeys.includes(message.key) || !task.provenance.sourceRefs.some(r => fingerprint(r) === fingerprint(message!.sourceRef))) throw new RuntimeError('retain-provenance-mismatch');
      identity = [message, task.kind, task.snapshotId, task.routeFingerprint, original];
      author = message.author.kind === 'qq' ? `qq:${message.author.qqId}` : `anonymous:${message.author.localId}`;
    } else if (task.kind === 'experience') {
      const segment = task.segmentId ? state.segments[task.segmentId] : undefined;
      const reply = segment && state.replies[segment.replyId]; message = reply && state.messages[reply.messageKey];
      if (!segment || !reply || !message || task.messageKey !== undefined || segment.state !== 'succeeded'
        || !segment.qqMessageId || segment.text === undefined || segment.experienceTaskId !== task.taskId
        || fingerprint({ encoding: 'outbox-text-v1', text: segment.text }) !== segment.bodyHash
        || reply.bankKey !== task.bankKey || reply.snapshotId !== task.snapshotId || message.snapshotId !== task.snapshotId
        || !sameClosure(segment.provenance, reply.provenance) || !task.provenance.messageKeys.includes(message.key)) throw new RuntimeError('retain-experience-invalid');
      text = segment.text; qqIds = [bank.botId]; author = `qq:${bank.botId}`;
      identity = [segment.segmentId, segment.bodyHash, segment.text, segment.state, segment.qqMessageId,
        segment.experienceTaskId, segment.provenance, reply.replyId, reply.bankKey, reply.snapshotId, reply.provenance, message];
    } else throw new RuntimeError('retain-task-kind-invalid');
    if (!message || message.state !== 'active' || message.botId !== bank.botId || message.personalityId !== bank.personalityId || text === undefined) throw new RuntimeError('retain-source-invalid');
    return { text, message, identity: fingerprint(identity), qqIds, author };
  }
  async run(lease: TaskLease): Promise<void> {
    try { await this.runAttempt(lease); }
    catch (error) {
      if (error instanceof StageError || error instanceof RuntimeError || error instanceof StorageError || error instanceof BankError) throw error;
      throw new RuntimeError('retain-worker-failed');
    }
  }
  private async runAttempt(lease: TaskLease): Promise<void> {
    this.taskQueue.guard(lease);
    const original = this.repository.read().tasks[lease.taskId]!;
    if (original.kind === 'round-retain' || original.kind === 'opinion-refresh') {
      await new RoundRetainWorker(this.repository, this.taskQueue, this.bankCoordinator, this.stageCaller, this.options).run(lease);
      return;
    }
    const snapshot = materializeSnapshot(this.repository.read().snapshots[original.snapshotId]);
    const input = this.incoming(original, snapshot);
    const guard = (): ContentGuard => {
      if (!this.live()) throw new RuntimeError('retain-cancelled');
      const base = this.taskQueue.guard(lease); const valid = base.validateLive;
      const result: ContentGuard = { ...base, validateLive: () => {
        if (!this.live() || (valid && !valid())) return false;
        const task = this.repository.read().tasks[lease.taskId];
        return !!task && this.incoming(task, snapshot).identity === input.identity;
      } };
      this.repository.assertContentAllowed(result); return result;
    };
    const current = () => { guard(); return this.repository.read().tasks[lease.taskId]!; };
    const checkpoint = async (stage: TaskRecord['stage'], data: TaskRecord['checkpoint'] = {}) => {
      await this.repository.transact(guard(), draft => {
        const task = draft.tasks[lease.taskId]!; task.stage = stage;
        task.checkpoint = { ...task.checkpoint, ...structuredClone(data) };
      });
    };
    if (current().stage === 'derived_jobs_enqueued') { await this.taskQueue.finish(lease); return; }
    let evidence = current().checkpoint.evidence;
    if (!evidence) {
      const entityScope = fingerprint(['atomic-evidence-v1', original.bankKey, original.kind, input.message.key, original.segmentId ?? null, input.message.sourceRef]);
      const knownTime = original.kind === 'retain' && Number.isSafeInteger(input.message.eventTimeMs) && input.message.eventTimeMs > 0;
      const observedAt = knownTime ? input.message.eventTimeMs : this.now();
      evidence = [{ evidenceId: null, recordId: entityScope, quote: input.text, author: input.author,
        family: original.kind === 'retain' ? 'world' : 'bot-experience', observedAt,
        timeSource: knownTime ? 'message' : 'system', timeZone: snapshot.memory.timeZone,
        entityScope, qqIds: input.qqIds, provenance: structuredClone(original.provenance) }];
      await checkpoint('ingress_committed', { evidence, inputIdentity: input.identity });
    }
    if (current().checkpoint.inputIdentity !== input.identity || evidence.length !== 1 || evidence[0]!.quote !== input.text) throw new RuntimeError('retain-checkpoint-evidence-invalid');
    const store = new FactStore(this.repository, this.taskQueue, this.bankCoordinator, this.stageCaller,
      { ...this.options, now: () => this.now(), guard });
    let facts: ExtractedFact[];
    if (current().checkpoint.facts !== undefined) {
      facts = validateFacts({ facts: current().checkpoint.facts }, evidenceInput(evidence));
      if (fingerprint(facts) !== fingerprint(current().checkpoint.facts)) throw new RuntimeError('retain-checkpoint-facts-invalid');
    } else {
      facts = await store.call(lease, snapshot, RETAIN_SYSTEM, {
        template: 'observation', sourceKind: original.kind === 'experience' ? 'confirmed-bot-behavior' : 'user-world',
        evidence: evidence.map(e => ({ message: e.quote, evidenceId: null, author: e.author, observedAt: e.observedAt,
          timeSource: e.timeSource, timeZone: e.timeZone })),
      }, output => validateAtomicFacts(output, evidenceInput(evidence!)));
      guard(); facts = validateFacts({ facts }, evidenceInput(evidence));
      await checkpoint('extracted_validated', { facts });
    }
    if (facts.length && !current().checkpoint.indexed) {
      const indexed = await store.call(lease, snapshot, FACT_INDEX_SYSTEM, { facts, evidence },
        output => indexFacts(output, facts, evidence!));
      guard(); facts = validateFacts({ facts: indexed }, evidenceInput(evidence));
      await checkpoint('extracted_validated', { facts, indexed: true });
    }
    const scopeKey = conversationScope(input.message.conversationType, input.message.conversationId);
    if (current().stage !== 'facts_active') {
      for (let generation = 0; generation < 2; generation++) {
        try {
          await store.prepare(lease, snapshot, facts, evidence, scopeKey);
          const memoryIds = await store.publish(lease);
          await checkpoint('facts_active', { memoryIds }); break;
        } catch (error) {
          if (!(error instanceof BankError && error.code === 'activation-cas-conflict')) throw error;
          await store.discardBatch(lease);
          if (generation === 1) throw error;
        }
      }
    }
    await this.options.derived.markDirty(lease, current().checkpoint.memoryIds ?? []);
    await checkpoint('derived_jobs_enqueued'); await this.taskQueue.finish(lease);
  }

}
