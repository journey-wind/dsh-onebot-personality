import { fingerprint } from '../llm/routes.js';
import { unionProvenance } from '../memory/fact-store.js';
import { memoryVersionKey } from '../storage/model.js';
import type { ControlState, MemoryVersion, TaskRecord } from '../storage/model.js';
import { ControlRepository, StorageError } from '../storage/repository.js';
import type { ContentGuard } from '../storage/repository.js';
import { RuntimeError } from './configuration.js';
import { pendingQueueOccupancy } from './round-seal.js';

export interface TaskLease { readonly taskId: string; readonly ownerId: string; readonly ownerFence: number; readonly leaseToken: number }
const STAGES: TaskRecord['stage'][] = ['ingress_committed', 'raw_intent', 'raw_text_saved', 'raw_active', 'extracted_validated',
  'fact_versions_written', 'facts_active', 'derived_jobs_enqueued', 'done'];
function derived(task: TaskRecord): boolean { return task.kind === 'observation' || task.kind === 'mental-model'; }
function activeMemory(state: Readonly<ControlState>, memory: MemoryVersion | undefined): memory is MemoryVersion {
  return !!memory && memory.active && memory.state === 'active' && !memory.tombstoned && !memory.stale
    && state.activeMemory[memory.memoryId] === memoryVersionKey(memory.memoryId, memory.version);
}
function refreshReady(state: Readonly<ControlState>, memory: MemoryVersion): boolean {
  const bank = state.banks[memory.bankKey];
  return !!memory.refreshRequested && !!memory.opinion && memory.kind === 'opinion'
    && activeMemory(state, memory) && !memory.referenceOnly && memory.freshness === 'pending_refresh'
    && !!bank && bank.state === 'ready' && !state.pausedBanks[memory.bankKey];
}
const REFRESH_AUTHORIZATION_ERRORS = new Set([
  'bank-paused', 'pending-deletion-block', 'conflicting-source-epochs', 'source-invalid', 'message-forgotten',
  'message-source-invalid', 'dependency-version-invalid', 'incomplete-dependency-closure',
]);
function increment(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) throw new RuntimeError('counter-overflow');
  return value + 1;
}

/** Persistent task leases/checkpoints; no timer or model call is started by this class. */
export class RetainTaskQueue {
  private stopped = false;
  constructor(
    private readonly repository: ControlRepository,
    private readonly options: { now?: () => number; random?: () => number; onlineCongested?: () => boolean; isLive?: () => boolean } = {},
  ) {}
  private now(): number { return (this.options.now ?? Date.now)(); }

  private rootLive(): boolean {
    try { return !this.stopped && (this.options.isLive?.() ?? true); } catch { return false; }
  }
  isLive(lease: TaskLease): boolean {
    if (!this.rootLive() || lease.ownerFence !== this.repository.fence) return false;
    try {
      const state = this.repository.read();
      const task = state.tasks[lease.taskId];
      return state.ownerId === lease.ownerId && task?.state === 'running' && task.ownerId === lease.ownerId
        && task.fence === lease.ownerFence && task.leaseToken === lease.leaseToken && (task.leaseUntil ?? 0) > this.now();
    } catch { return false; }
  }

  /** This guard MUST accompany every checkpoint, write intent, activation and new task from a worker. */
  guard(lease: TaskLease): ContentGuard {
    const state = this.repository.read();
    const task = state.tasks[lease.taskId];
    const bank = task && state.banks[task.bankKey];
    if (!task || !bank || !this.isLive(lease)) throw new RuntimeError('task-lease-invalid');
    return { kind: 'content', fence: lease.ownerFence, botId: bank.botId, personalityId: bank.personalityId,
      provenance: structuredClone(task.provenance), validateLive: () => this.isLive(lease) };
  }

  /** Converts durable refresh requests to runnable tasks only when the shared queue has room. */
  async enqueueOpinionRefresh(maxPendingTasks: number, limit: number): Promise<number> {
    if (!Number.isSafeInteger(maxPendingTasks) || maxPendingTasks < 1 || maxPendingTasks > 100_000
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new RuntimeError('invalid-refresh-enqueue-limit');
    if (!this.rootLive()) return 0;
    const initial = this.repository.read();
    if (pendingQueueOccupancy(initial) >= maxPendingTasks) return 0;
    const requests = Object.values(initial.memories).filter(memory => refreshReady(initial, memory))
      .sort((a, b) => a.refreshRequested!.at - b.refreshRequested!.at || a.memoryId.localeCompare(b.memoryId) || a.version - b.version);
    let enqueued = 0;
    for (const candidate of requests) {
      if (!this.rootLive() || enqueued >= limit) break;
      const state = this.repository.read();
      if (pendingQueueOccupancy(state) >= maxPendingTasks) break;
      const opinionKey = memoryVersionKey(candidate.memoryId, candidate.version);
      const opinion = state.memories[opinionKey];
      if (!opinion || !refreshReady(state, opinion)) continue;
      const request = opinion.refreshRequested!;
      const requestedKey = memoryVersionKey(request.target.memoryId, request.target.version);
      const replacement = state.memories[requestedKey];
      const reply = opinion.originReplyId && state.replies[opinion.originReplyId];
      const snapshot = reply && state.snapshots[reply.snapshotId];
      if (!activeMemory(state, replacement) || replacement.kind !== 'event' || !replacement.event
        || replacement.bankKey !== opinion.bankKey || replacement.scopeKey !== opinion.scopeKey
        || !reply || reply.retainSeal?.state !== 'sealed' || reply.bankKey !== opinion.bankKey || !snapshot) continue;
      const target = { memoryId: opinion.memoryId, version: opinion.version };
      const taskId = `opinion-refresh-${fingerprint([target, replacement.memoryId, replacement.version])}`;
      const bank = state.banks[opinion.bankKey]!;
      const provenance = unionProvenance(reply.provenance, opinion.provenance, replacement.provenance,
        { complete: true, sourceRefs: [], messageKeys: [], dependencyVersions: [target, request.target] });
      const guard: ContentGuard = { kind: 'content', fence: this.repository.fence, botId: bank.botId, personalityId: bank.personalityId,
        provenance, validateLive: () => this.rootLive() };
      try {
        const result = await this.repository.transact(guard, draft => {
          const live = draft.memories[opinionKey];
          const marker = live?.refreshRequested;
          if (!live || !marker || !refreshReady(draft, live) || marker.at !== request.at
            || memoryVersionKey(marker.target.memoryId, marker.target.version) !== requestedKey) return false;
          if (draft.tasks[taskId]) { delete live.refreshRequested; return false; }
          if (pendingQueueOccupancy(draft) >= maxPendingTasks) return false;
          // Keep only one actionable refresh for a fixed opinion; a newer request stays
          // durable if an earlier one is already queued or running.
          if (Object.values(draft.tasks).some(task => task.kind === 'opinion-refresh' && task.refreshTarget?.memoryId === target.memoryId
            && task.refreshTarget.version === target.version && ['pending', 'running', 'retry'].includes(task.state))) return false;
          draft.tasks[taskId] = { taskId, kind: 'opinion-refresh', bankKey: bank.bankKey, snapshotId: snapshot.id,
            replyId: reply.replyId, refreshTarget: target, provenance: structuredClone(provenance),
            routeFingerprint: fingerprint(snapshot.routes.retain), state: 'pending', stage: 'ingress_committed',
            retryCount: 0, nextRunAt: request.at, leaseToken: 0, attemptCount: 0, attemptCalls: 0,
            checkpoint: {}, calls: 0, reservedTokens: 0, failureCodes: [] };
          delete live.refreshRequested;
          return true;
        });
        if (result) enqueued++;
      } catch (error) {
        if (!this.rootLive()) break;
        // A deletion or source check can win while waiting for the commit barrier. Do not
        // schedule from that snapshot; the ledger projection owns permanent invalidation.
        if (!(error instanceof StorageError) || !REFRESH_AUTHORIZATION_ERRORS.has(error.code)) throw error;
      }
    }
    return enqueued;
  }

  async claimNext(leaseMs = 120_000): Promise<TaskLease | undefined> {
    if (!this.rootLive() || this.options.onlineCongested?.()) return undefined;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3_600_000) throw new RuntimeError('invalid-task-lease-duration');
    const now = this.now();
    const state = this.repository.read();
    const candidates = Object.values(state.tasks).filter(task =>
      ((task.state === 'pending' || task.state === 'retry') && task.nextRunAt <= now)
      || (task.state === 'running' && (task.leaseUntil ?? 0) <= now))
      .sort((a, b) => a.nextRunAt - b.nextRunAt || a.taskId.localeCompare(b.taskId));
    for (const candidate of candidates) {
      const snapshot = state.snapshots[candidate.snapshotId];
      const bank = state.banks[candidate.bankKey];
      if (!snapshot || !bank) throw new RuntimeError('task-reference-invalid');
      if (state.pausedBanks[bank.bankKey] || ['blocked', 'retiring', 'suspended'].includes(bank.state)) continue;
      const running = Object.values(this.repository.read().tasks).filter(task => task.state === 'running' && (task.leaseUntil ?? 0) > now);
      if (running.length >= snapshot.budgets.retainConcurrency) return undefined;
      if (derived(candidate) && running.some(task => derived(task) && task.bankKey === candidate.bankKey)) continue;
      const result = await this.repository.transact<TaskLease | undefined>({
        kind: 'content', fence: this.repository.fence, botId: bank.botId, personalityId: bank.personalityId,
        provenance: structuredClone(candidate.provenance), validateLive: () => this.rootLive() && !this.options.onlineCongested?.(),
      }, draft => {
        const task = draft.tasks[candidate.taskId];
        if (!task || !(['pending', 'retry', 'running'].includes(task.state)) || task.nextRunAt > now
          || (task.state === 'running' && (task.leaseUntil ?? 0) > now)) return undefined;
        const active = Object.values(draft.tasks).filter(other => other.state === 'running' && (other.leaseUntil ?? 0) > now);
        if (active.length >= snapshot.budgets.retainConcurrency
          || (derived(task) && active.some(other => derived(other) && other.bankKey === task.bankKey))) return undefined;
        task.state = 'running';
        task.ownerId = draft.ownerId;
        task.fence = this.repository.fence;
        task.leaseToken = increment(task.leaseToken);
        task.attemptCount = increment(task.attemptCount);
        task.attemptCalls = 0;
        task.leaseUntil = now + leaseMs;
        return { taskId: task.taskId, ownerId: draft.ownerId, ownerFence: this.repository.fence, leaseToken: task.leaseToken };
      });
      if (result) return result;
    }
    return undefined;
  }

  async renew(lease: TaskLease, leaseMs = 120_000): Promise<void> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3_600_000) throw new RuntimeError('invalid-task-lease-duration');
    await this.repository.transact(this.guard(lease), draft => { draft.tasks[lease.taskId]!.leaseUntil = this.now() + leaseMs; });
  }

  async checkpoint(lease: TaskLease, stage: TaskRecord['stage'], checkpoint: TaskRecord['checkpoint']): Promise<void> {
    await this.repository.transact(this.guard(lease), draft => {
      const task = draft.tasks[lease.taskId]!;
      if (stage === 'done' || STAGES.indexOf(stage) < STAGES.indexOf(task.stage)) throw new RuntimeError('invalid-checkpoint-transition');
      task.stage = stage;
      task.checkpoint = structuredClone(checkpoint);
    });
  }

  /** Persisted BEFORE each retain call, including format repairs, under the original snapshot. */
  async reserveCall(lease: TaskLease): Promise<void> {
    await this.repository.transact(this.guard(lease), draft => {
      const task = draft.tasks[lease.taskId]!;
      const snapshot = draft.snapshots[task.snapshotId]!;
      if (task.calls >= snapshot.budgets.retainMaxLlmCalls) throw new RuntimeError('retain-task-call-budget');
      task.attemptCalls = increment(task.attemptCalls);
      task.calls = increment(task.calls);
    });
  }

  async finish(lease: TaskLease): Promise<void> {
    await this.repository.transact(this.guard(lease), draft => {
      const task = draft.tasks[lease.taskId]!;
      if (task.stage !== 'derived_jobs_enqueued') throw new RuntimeError('task-derived-enqueue-not-confirmed');
      task.stage = 'done'; task.state = 'done';
      delete task.ownerId; delete task.fence; delete task.leaseUntil;
    });
  }

  async fail(lease: TaskLease, code: string): Promise<void> {
    const safeCode = /^[a-zA-Z0-9:_-]{1,96}$/.test(code) ? code : 'worker-failed';
    const now = this.now();
    const random = (this.options.random ?? Math.random)();
    if (!Number.isFinite(random) || random < 0 || random >= 1) throw new RuntimeError('invalid-retry-random');
    await this.repository.transact({ kind: 'metadata', fence: lease.ownerFence }, draft => {
      const task = draft.tasks[lease.taskId];
      if (!task || task.state !== 'running' || task.ownerId !== lease.ownerId || task.fence !== lease.ownerFence
        || task.leaseToken !== lease.leaseToken) return; // Old callback cannot reset a new/cancelled task.
      const snapshot = draft.snapshots[task.snapshotId]!;
      task.failureCodes = [...task.failureCodes, safeCode].slice(-100);
      if (task.retryCount >= snapshot.budgets.retainMaxRetries) task.state = 'dead-letter';
      else {
        task.retryCount++;
        const delay = Math.min(snapshot.memory.retryMaxMs, snapshot.memory.retryInitialMs * 2 ** Math.min(task.retryCount - 1, 20));
        task.nextRunAt = now + Math.floor(delay * (0.75 + random * 0.5));
        task.state = 'retry';
      }
      delete task.ownerId; delete task.fence; delete task.leaseUntil;
    });
  }

  /** Capacity admission failed before dispatch. Preserve retry/cost history instead of burning failure attempts. */
  async defer(lease: TaskLease, nextRunAt: number, code = 'dispatch-deferred'): Promise<void> {
    if (!Number.isSafeInteger(nextRunAt) || nextRunAt <= this.now()) throw new RuntimeError('invalid-defer-time');
    const safeCode = /^[a-zA-Z0-9:_-]{1,96}$/.test(code) ? code : 'dispatch-deferred';
    await this.repository.transact({ kind: 'metadata', fence: lease.ownerFence }, draft => {
      const task = draft.tasks[lease.taskId];
      if (!task || task.state !== 'running' || task.ownerId !== lease.ownerId || task.fence !== lease.ownerFence
        || task.leaseToken !== lease.leaseToken) return;
      task.state = 'retry'; task.nextRunAt = nextRunAt;
      task.failureCodes = [...task.failureCodes, safeCode].slice(-100);
      delete task.ownerId; delete task.fence; delete task.leaseUntil;
    });
  }

  /** Explicit host administration only. Never revives cancelled/quarantined/tombstoned work. */
  async retryDeadLetter(taskId: string): Promise<void> {
    const state = this.repository.read();
    const task = state.tasks[taskId];
    const bank = task && state.banks[task.bankKey];
    if (!task || !bank || task.state !== 'dead-letter' || !state.snapshots[task.snapshotId]) throw new RuntimeError('task-not-retryable');
    await this.repository.transact({ kind: 'content', fence: this.repository.fence, botId: bank.botId, personalityId: bank.personalityId,
      provenance: structuredClone(task.provenance), validateLive: () => this.rootLive() }, draft => {
      const current = draft.tasks[taskId]!;
      if (current.state !== 'dead-letter') throw new RuntimeError('task-not-retryable');
      current.state = 'retry'; current.nextRunAt = this.now();
      // History, route, checkpoint and all cumulative counters intentionally survive.
    });
  }

  stop(): void { this.stopped = true; }
}
