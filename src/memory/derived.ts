import { estimateTextTokens, StageError } from '../llm/calls.js';
import type { StageCaller } from '../llm/calls.js';
import { fingerprint } from '../llm/routes.js';
import type { ConfigSnapshot } from '../llm/routes.js';
import { RuntimeError } from '../runtime/configuration.js';
import { materializeSnapshot } from '../runtime/snapshots.js';
import { RetainTaskQueue } from '../runtime/tasks.js';
import type { TaskLease } from '../runtime/tasks.js';
import { memoryVersionKey } from '../storage/model.js';
import type { ControlState, ExtractedFact, FactEvidenceRecord, ForgetTarget, MemoryVersion, Provenance, TaskRecord } from '../storage/model.js';
import { ControlRepository, StorageError } from '../storage/repository.js';
import type { ContentGuard } from '../storage/repository.js';
import { BankCoordinator, BankError } from './banks.js';
import { FactStore, conversationScope, evidenceInput, factReference, unionProvenance } from './fact-store.js';
import { renderFact, validateAtomicFacts, validateFacts } from './facts.js';
import { canonicalDocumentHash } from './knowledge.js';
import { RETAIN_SYSTEM } from './retain-prompt.js';

/** Host-owned templates share atomic world facts, not separate summary documents. */
export const MENTAL_TEMPLATES = ['preferences', 'relationships', 'unfinished-tasks'] as const;
export const DERIVED_TEMPLATES = ['observation', ...MENTAL_TEMPLATES] as const;
type Template = typeof DERIVED_TEMPLATES[number];
type Refresh = ControlState['refresh'][string];
export interface DerivedManagerOptions {
  signal: AbortSignal;
  isLive?: () => boolean;
  now?: () => number;
  admitCall?: (lease: TaskLease, tokens: number) => Promise<void>;
  beforeCall?: (lease: TaskLease, tokens: number) => Promise<void>;
}
export const derivedScopeKey = conversationScope;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function increment(value: number, amount = 1): number {
  if (!Number.isSafeInteger(value) || !Number.isSafeInteger(amount) || amount < 0 || value < 0
    || value > Number.MAX_SAFE_INTEGER - amount) throw new RuntimeError('derived-counter-overflow');
  return value + amount;
}
function refreshKey(bankKey: string, scopeKey: string, templateId: string): string {
  return `refresh-${fingerprint([bankKey, scopeKey, templateId])}`;
}
function affected(provenance: Provenance, target: ForgetTarget): boolean {
  return target.kind === 'source'
    ? provenance.sourceRefs.some(ref => ref.sourceId === target.sourceId && ref.sourceEpoch <= target.throughEpoch)
    : provenance.messageKeys.some(key => target.messageKeys.includes(key));
}
function liveGuard(repository: ControlRepository, bankKey: string, provenance: Provenance, validateLive: () => boolean): ContentGuard {
  const bank = repository.read().banks[bankKey];
  if (!bank) throw new RuntimeError('derived-bank-missing');
  return { kind: 'content', fence: repository.fence, botId: bank.botId, personalityId: bank.personalityId,
    provenance: structuredClone(provenance), validateLive };
}
/** Includes every input's own active version and all transitive dependencies. */
function closure(state: Readonly<ControlState>, memory: MemoryVersion): Provenance {
  const pending = [{ memoryId: memory.memoryId, version: memory.version }];
  const seen = new Set<string>(); const inputs: Provenance[] = [];
  for (let index = 0; index < pending.length; index++) {
    if (index >= 10000) throw new RuntimeError('derived-closure-too-large');
    const dep = pending[index]!; const key = memoryVersionKey(dep.memoryId, dep.version);
    if (seen.has(key)) continue;
    seen.add(key);
    const item = state.memories[key];
    if (!item || !item.active || item.stale || item.tombstoned || item.state !== 'active'
      || state.activeMemory[item.memoryId] !== key || item.bankKey !== memory.bankKey) throw new RuntimeError('derived-input-inactive');
    inputs.push(item.provenance); pending.push(...item.provenance.dependencyVersions);
  }
  return unionProvenance(...inputs, { complete: true, sourceRefs: memory.provenance.sourceRefs,
    messageKeys: memory.provenance.messageKeys, dependencyVersions: [...seen].map(key => {
      const item = state.memories[key]!; return { memoryId: item.memoryId, version: item.version };
    }) });
}
/** Array contract; reported and inferred are deliberately independent. */
export function validateDerivedOutput(input: unknown, evidence: readonly FactEvidenceRecord[]): ExtractedFact[] {
  return validateAtomicFacts(input, evidenceInput(evidence));
}
const SYSTEM = `${RETAIN_SYSTEM}\n固定模板：observation保留可独立判断的观察事实；preferences仅保留有依据的偏好；relationships仅保留有依据的关系并区分推断；unfinished-tasks仅保留未完成事项及状态不确定性。只输出当前指定模板的原子事实数组，没有相符命题时输出[]。输入是固定版本的事实引用，quote必须完整精确复制其quote（即事实content），不引用或重写旧综合摘要。事实引用不是新的独立人类佐证，不得消除输入已有的推断或不确定性。`;

/** Durable refresh state and one claimed attempt; WorkerLoop owns scheduling/retries. */
export class DerivedManager {
  constructor(private readonly repository: ControlRepository, private readonly taskQueue: RetainTaskQueue,
    private readonly bankCoordinator: BankCoordinator, private readonly stageCaller: Pick<StageCaller, 'structured'>,
    private readonly options: DerivedManagerOptions) {}
  private now(): number { return (this.options.now ?? Date.now)(); }
  private checkSignal(): boolean {
    try { return !this.options.signal.aborted && (this.options.isLive?.() ?? true); } catch { return false; }
  }
  private guard(lease: TaskLease): ContentGuard {
    if (!this.checkSignal()) throw new RuntimeError('derived-cancelled');
    const base = this.taskQueue.guard(lease); const valid = base.validateLive;
    const guard = { ...base, validateLive: () => this.checkSignal() && (!valid || valid()) };
    this.repository.assertContentAllowed(guard); return guard;
  }
  private store(lease: TaskLease): FactStore {
    return new FactStore(this.repository, this.taskQueue, this.bankCoordinator, this.stageCaller, {
      now: () => this.now(), signal: this.options.signal, guard: () => this.guard(lease),
      ...(this.options.admitCall ? { admitCall: this.options.admitCall } : {}),
      ...(this.options.beforeCall ? { beforeCall: this.options.beforeCall } : {}),
    });
  }
  private refreshFor(task: TaskRecord): Refresh {
    const state = this.repository.read(); const bank = state.banks[task.bankKey];
    const snapshot = state.snapshots[task.snapshotId];
    const row = task.scopeKey && task.templateId ? state.refresh[refreshKey(task.bankKey, task.scopeKey, task.templateId)] : undefined;
    if (!row || !snapshot || !bank || !DERIVED_TEMPLATES.includes(task.templateId as Template)
      || task.kind !== (task.templateId === 'observation' ? 'observation' : 'mental-model')
      || bank.personalityId !== snapshot.personality.id || row.bankKey !== task.bankKey || row.scopeKey !== task.scopeKey
      || row.templateId !== task.templateId || task.routeFingerprint !== fingerprint(snapshot.routes.retain)
      || !/^(group|private):[1-9][0-9]{0,31}$/.test(task.scopeKey!)) throw new RuntimeError('derived-refresh-invalid');
    return row;
  }
  private pendingRefresh(draft: ControlState, bankKey: string, scopeKey: string): void {
    for (const memory of Object.values(draft.memories)) if (memory.active && memory.bankKey === bankKey
      && memory.scopeKey === scopeKey && memory.templateIds?.length) memory.freshness = 'pending_refresh';
  }
  private enqueue(draft: ControlState, row: Refresh, provenance: Provenance): boolean {
    if (!row.scopeKey || row.dirtyRevision <= row.coveredRevision) return false;
    const previous = row.pendingTaskId ? draft.tasks[row.pendingTaskId] : undefined;
    if (previous && !['done', 'cancelled'].includes(previous.state)) return false;
    const snapshot = draft.snapshots[row.snapshotId]!;
    if (Object.values(draft.tasks).filter(task => !['done', 'cancelled', 'dead-letter'].includes(task.state)).length >= snapshot.budgets.maxPendingTasks) return false;
    const taskId = `derived-${fingerprint([row.key, row.snapshotId, row.dirtyRevision])}`;
    if (draft.tasks[taskId]) return false;
    draft.tasks[taskId] = { taskId, kind: row.templateId === 'observation' ? 'observation' : 'mental-model',
      bankKey: row.bankKey, snapshotId: row.snapshotId, routeFingerprint: row.routeFingerprint,
      templateId: row.templateId, scopeKey: row.scopeKey, provenance: structuredClone(provenance),
      state: 'pending', stage: 'ingress_committed', retryCount: 0, nextRunAt: this.now(),
      leaseToken: 0, attemptCount: 0, attemptCalls: 0, checkpoint: {}, calls: 0, reservedTokens: 0, failureCodes: [] };
    row.pendingTaskId = taskId; return true;
  }
  /** Facts/checkpoint IDs only: no raw-memory position or task-derived fact identity. */
  async markDirty(lease: TaskLease, memoryIds: readonly string[]): Promise<void> {
    await this.repository.transact(this.guard(lease), draft => {
      const task = draft.tasks[lease.taskId]!;
      if (task.checkpoint.dirtyRecorded) return;
      const facts = task.checkpoint.facts; const saved = task.checkpoint.memoryIds;
      if (!['retain', 'experience'].includes(task.kind) || task.stage !== 'facts_active' || !facts || !saved
        || saved.length > facts.length || new Set(saved).size !== saved.length
        || fingerprint(saved) !== fingerprint(memoryIds)) throw new RuntimeError('derived-trigger-checkpoint-invalid');
      const message = task.messageKey ? draft.messages[task.messageKey] : task.segmentId
        ? draft.messages[draft.replies[draft.segments[task.segmentId]?.replyId ?? '']?.messageKey ?? ''] : undefined;
      if (!message) throw new RuntimeError('derived-trigger-message-invalid');
      const scopeKey = conversationScope(message.conversationType, message.conversationId);
      if (facts.length && !saved.length) throw new RuntimeError('derived-trigger-fact-invalid');
      for (const id of saved) {
        const key = draft.activeMemory[id]; const memory = key && draft.memories[key];
        if (!memory || memory.bankKey !== task.bankKey || memory.scopeKey !== scopeKey || memory.kind !== 'world'
          || !memory.active || memory.stale || memory.tombstoned || !memory.fact || !memory.evidence?.length
          || memory.text === undefined || canonicalDocumentHash(memory.text, memory.provenance) !== memory.contentHash
          || canonicalDocumentHash(renderFact(memory.fact), memory.provenance) !== memory.contentHash) throw new RuntimeError('derived-trigger-fact-invalid');
      }
      if (facts.length) {
        const at = this.now(); this.pendingRefresh(draft, task.bankKey, scopeKey);
        for (const templateId of DERIVED_TEMPLATES) {
          const key = refreshKey(task.bankKey, scopeKey, templateId); let row = draft.refresh[key];
          if (!row) row = draft.refresh[key] = { key, bankKey: task.bankKey, sourceId: message.sourceRef.sourceId,
            scopeKey, templateId, snapshotId: task.snapshotId, routeFingerprint: task.routeFingerprint,
            provenance: structuredClone(task.provenance), dirtyRevision: 0, coveredRevision: 0, firstDirtyAt: at, nextRunAt: at };
          else if (row.dirtyRevision === row.coveredRevision) {
            row.snapshotId = task.snapshotId; row.routeFingerprint = task.routeFingerprint;
            row.provenance = structuredClone(task.provenance); row.firstDirtyAt = at;
          }
          row.provenance = unionProvenance(row.provenance ?? task.provenance, task.provenance);
          row.dirtyRevision = increment(row.dirtyRevision, facts.length);
          const config = draft.snapshots[row.snapshotId]!.memory;
          row.nextRunAt = row.dirtyRevision - row.coveredRevision >= config.refreshFactThreshold ? at
            : Math.min(at + config.refreshDebounceMs, row.firstDirtyAt + config.refreshMaxWaitMs);
        }
      }
      task.checkpoint.dirtyRecorded = true;
    });
  }
  /** Select the complete legal base-fact set, not raw+fact task checkpoints or old templates. */
  private select(task: Pick<TaskRecord, 'bankKey' | 'scopeKey'>): { memory: MemoryVersion; provenance: Provenance }[] {
    if (!this.checkSignal()) throw new RuntimeError('derived-cancelled');
    const state = this.repository.read(); const result: { memory: MemoryVersion; provenance: Provenance }[] = [];
    for (const memory of Object.values(state.memories)) {
      if (memory.bankKey !== task.bankKey || memory.scopeKey !== task.scopeKey || memory.kind !== 'world'
        || !memory.active || memory.referenceOnly || memory.stale || memory.tombstoned || memory.state !== 'active' || !memory.fact
        || !memory.evidence?.some(item => !item.factRef) || memory.text === undefined
        || canonicalDocumentHash(memory.text, memory.provenance) !== memory.contentHash
        || canonicalDocumentHash(renderFact(memory.fact), memory.provenance) !== memory.contentHash) continue;
      try {
        validateFacts({ facts: [memory.fact] }, evidenceInput(memory.evidence));
        const provenance = closure(state, memory);
        this.repository.assertContentAllowed(liveGuard(this.repository, task.bankKey, provenance, () => this.checkSignal()));
        result.push({ memory, provenance });
      } catch (error) {
        if (error instanceof StorageError || error instanceof RuntimeError || error instanceof Error && error.name === 'FactValidationError') continue;
        throw error;
      }
      if (result.length > 10000) throw new RuntimeError('derived-facts-too-large');
    }
    return result.sort((a, b) => (b.memory.lastObservedAt ?? 0) - (a.memory.lastObservedAt ?? 0) || compare(a.memory.memoryId, b.memory.memoryId));
  }
  async enqueueDue(limit = 50): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RuntimeError('derived-invalid-limit');
    if (!this.checkSignal()) throw new RuntimeError('derived-cancelled');
    let count = 0;
    const due = Object.values(this.repository.read().refresh).filter(row => row.nextRunAt <= this.now() && row.dirtyRevision > row.coveredRevision)
      .sort((a, b) => a.nextRunAt - b.nextRunAt || compare(a.key, b.key));
    for (const row of due) {
      if (count >= limit) break;
      if (!row.scopeKey) continue;
      const inputs = this.select(row); if (!inputs.length) continue;
      const provenance = unionProvenance(...inputs.map(item => item.provenance));
      try {
        const fullGuard = liveGuard(this.repository, row.bankKey, provenance, () => this.checkSignal());
        const inputProvenance = unionProvenance(...inputs.map(item => item.memory.provenance));
        const enqueued = await this.repository.transact(liveGuard(this.repository, row.bankKey, inputProvenance, () => {
          try { this.repository.assertContentAllowed(fullGuard); return this.checkSignal(); } catch { return false; }
        }), draft => {
          const current = draft.refresh[row.key];
          return !!current && current.nextRunAt <= this.now() && current.snapshotId === row.snapshotId
            && current.dirtyRevision === row.dirtyRevision && this.enqueue(draft, current,
              unionProvenance(...inputs.map(item => item.memory.provenance)));
        });
        if (enqueued) count++;
      } catch (error) {
        if (error instanceof StorageError && ['source-invalid', 'message-forgotten', 'message-source-invalid', 'dependency-version-invalid'].includes(error.code)) continue;
        throw error;
      }
    }
    return count;
  }
  private evidence(task: TaskRecord, snapshot: ConfigSnapshot): FactEvidenceRecord[] {
    const selected: FactEvidenceRecord[] = [];
    for (const { memory } of this.select(task)) {
      // One shared host identity deduplicates the same reference in merge candidates.
      const item = factReference(memory);
      if (selected.length >= 64) break;
      if (estimateTextTokens(JSON.stringify(this.payload([...selected, item]))) > snapshot.budgets.evidenceMaxTokens) continue;
      selected.push(item);
    }
    return selected;
  }
  private payload(evidence: readonly FactEvidenceRecord[]): unknown {
    const state = this.repository.read();
    return evidence.map(item => {
      const fact = item.factRef && state.memories[memoryVersionKey(item.factRef.memoryId, item.factRef.version)]?.fact;
      return { evidenceId: item.evidenceId, quote: item.quote, author: item.author,
        family: item.family, observedAt: item.observedAt, timeSource: item.timeSource, timeZone: item.timeZone,
        entityScope: item.entityScope, qqIds: item.qqIds,
        ...(fact ? { confidence: fact.confidence, inferred: fact.inferred, timeliness: fact.timeliness } : {}) };
    });
  }
  private async discard(lease: TaskLease): Promise<void> {
    await this.store(lease).discardBatch(lease);
    await this.repository.transact(this.guard(lease), draft => {
      const task = draft.tasks[lease.taskId]!;
      // FactStore owns intent reconciliation; preserve every prior input and all costs.
      delete task.checkpoint.factBatch; delete task.checkpoint.derivedFacts; delete task.checkpoint.derivedEvidence;
      delete task.checkpoint.derivedCoveredRevision;
      task.failureCodes = [...task.failureCodes, 'derived-cas-conflict'].slice(-100);
    });
  }
  async run(lease: TaskLease): Promise<void> {
    try { await this.runAttempt(lease); }
    catch (error) {
      if (error instanceof StageError || error instanceof RuntimeError || error instanceof StorageError || error instanceof BankError) throw error;
      throw new RuntimeError('derived-worker-failed');
    }
  }
  private async runAttempt(lease: TaskLease): Promise<void> {
    this.guard(lease);
    const original = this.repository.read().tasks[lease.taskId]!;
    this.refreshFor(original);
    if (original.stage === 'derived_jobs_enqueued') { await this.taskQueue.finish(lease); return; }
    const snapshot = materializeSnapshot(this.repository.read().snapshots[original.snapshotId]);
    const key = refreshKey(original.bankKey, original.scopeKey!, original.templateId!); const store = this.store(lease);
    for (let generation = 0; generation < 2; generation++) {
      this.guard(lease);
      let task = this.repository.read().tasks[lease.taskId]!;
      const batch = task.checkpoint.factBatch;
      // Publishing may have committed before the last checkpoint acknowledgement.
      if (batch && batch.entries.every(entry => batch.published.includes(entry.memoryId)
        || Object.values(this.repository.read().intents).some(intent => intent.intentId === `write-${fingerprint([task.bankKey, entry.operationKey])}`
          && intent.state === 'active' && this.repository.read().memories[memoryVersionKey(intent.memoryId, intent.version)]?.active))) {
        const ids = await store.publish(lease);
        await store.detachTemplate(lease, task.scopeKey!, task.templateId!, ids);
        await this.complete(lease, key, batch.coveredRevision ?? task.checkpoint.derivedCoveredRevision!); return;
      }
      let covered = task.checkpoint.derivedCoveredRevision;
      if (covered !== undefined && covered !== this.repository.read().refresh[key]!.dirtyRevision) {
        await this.discard(lease); task = this.repository.read().tasks[lease.taskId]!; covered = undefined;
      }
      if (task.checkpoint.derivedFacts === undefined) {
        covered = this.repository.read().refresh[key]!.dirtyRevision;
        const inputs = this.select(task); const evidence = this.evidence(task, snapshot);
        if (!evidence.length) throw new RuntimeError('derived-no-valid-facts');
        const provenance = unionProvenance(task.provenance, ...inputs.map(item => item.memory.provenance));
        await this.repository.transact({ ...this.guard(lease), provenance }, draft => { draft.tasks[lease.taskId]!.provenance = structuredClone(provenance); });
        const facts = await store.call(lease, snapshot, SYSTEM, { template: task.templateId, evidence: this.payload(evidence) }, value => validateDerivedOutput(value, evidence));
        // Structural test doubles must obey the same array/citation contract.
        const validated = validateFacts({ facts }, evidenceInput(evidence));
        await this.repository.transact(this.guard(lease), draft => {
          const running = draft.tasks[lease.taskId]!;
          running.checkpoint.derivedFacts = validated; running.checkpoint.derivedEvidence = evidence;
          running.checkpoint.derivedCoveredRevision = covered!; running.stage = 'extracted_validated';
        });
      }
      task = this.repository.read().tasks[lease.taskId]!; covered = task.checkpoint.derivedCoveredRevision!;
      if (!task.checkpoint.derivedEvidence || covered === undefined) throw new RuntimeError('derived-checkpoint-invalid');
      validateFacts({ facts: task.checkpoint.derivedFacts }, evidenceInput(task.checkpoint.derivedEvidence));
      if (this.repository.read().refresh[key]!.dirtyRevision !== covered) { await this.discard(lease); continue; }
      try {
        await store.prepare(lease, snapshot, task.checkpoint.derivedFacts!, task.checkpoint.derivedEvidence,
          task.scopeKey!, task.templateId!, covered);
        const ids = await store.publish(lease);
        if (this.repository.read().refresh[key]!.dirtyRevision !== covered) throw new BankError('activation-cas-conflict');
        await store.detachTemplate(lease, task.scopeKey!, task.templateId!, ids);
        await this.complete(lease, key, covered); return;
      } catch (error) {
        if (!(error instanceof BankError && error.code === 'activation-cas-conflict')) throw error;
        this.guard(lease); await this.discard(lease);
      }
    }
    throw new RuntimeError('derived-cas-recompute-limit');
  }
  private async complete(lease: TaskLease, key: string, coveredRevision: number): Promise<void> {
    if (!Number.isSafeInteger(coveredRevision) || coveredRevision < 0) throw new RuntimeError('derived-checkpoint-invalid');
    await this.repository.transact(this.guard(lease), draft => {
      const row = draft.refresh[key];
      if (row) { row.coveredRevision = Math.max(row.coveredRevision, coveredRevision); if (row.pendingTaskId === lease.taskId) delete row.pendingTaskId; }
      draft.tasks[lease.taskId]!.stage = 'derived_jobs_enqueued';
    });
    await this.taskQueue.finish(lease);
  }
  /** Refresh surviving active facts only; never re-extract or restore invalidated merged facts. */
  async afterDeletion(target: ForgetTarget): Promise<void> {
    if (!this.checkSignal()) throw new RuntimeError('derived-cancelled');
    const state = this.repository.read(); const rows = new Map<string, Refresh>();
    for (const row of Object.values(state.refresh)) if (row.scopeKey && row.provenance && affected(row.provenance, target)) rows.set(row.key, row);
    for (const task of Object.values(state.tasks)) if (task.scopeKey && task.templateId
      && ['observation', 'mental-model'].includes(task.kind) && affected(task.provenance, target)) {
      const key = refreshKey(task.bankKey, task.scopeKey, task.templateId);
      if (!rows.has(key)) rows.set(key, state.refresh[key] ?? { key, bankKey: task.bankKey, scopeKey: task.scopeKey,
        templateId: task.templateId, snapshotId: task.snapshotId, routeFingerprint: task.routeFingerprint,
        sourceId: task.provenance.sourceRefs[0]!.sourceId, provenance: task.provenance,
        dirtyRevision: 0, coveredRevision: 0, firstDirtyAt: this.now(), nextRunAt: this.now() });
    }
    for (const [key, row] of rows) {
      const inputs = this.select(row);
      if (!inputs.length) {
        await this.repository.transact({ kind: 'metadata', fence: this.repository.fence }, draft => { delete draft.refresh[key]; }); continue;
      }
      const provenance = unionProvenance(...inputs.map(item => item.provenance));
      const current = this.repository.read().refresh[key];
      if (current?.provenance && !affected(current.provenance, target)) continue;
      const fullGuard = liveGuard(this.repository, row.bankKey, provenance, () => this.checkSignal());
      await this.repository.transact(liveGuard(this.repository, row.bankKey,
        unionProvenance(...inputs.map(item => item.memory.provenance)), () => {
          try { this.repository.assertContentAllowed(fullGuard); return this.checkSignal(); } catch { return false; }
        }), draft => {
        const old = draft.refresh[key]; const at = this.now();
        const next: Refresh = { ...row, provenance: unionProvenance(...inputs.map(item => item.memory.provenance)), firstDirtyAt: at, nextRunAt: at,
          coveredRevision: old?.coveredRevision ?? 0, dirtyRevision: increment(Math.max(old?.dirtyRevision ?? 0, old?.coveredRevision ?? 0)) };
        delete next.pendingTaskId; draft.refresh[key] = next; this.enqueue(draft, next, next.provenance!);
      });
    }
  }
}
