import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fingerprint, freezeDeep } from '../llm/routes.js';
import type { LivePolicy, MemoryCandidate } from '../policy/live.js';
import { unionClosure } from '../policy/scope.js';
import type { AuthorizedScope, DependencyVersion } from '../policy/scope.js';
import type { ConfigurationReader } from '../runtime/configuration.js';
import { memoryVersionKey } from '../storage/model.js';
import type { MemoryVersion, Provenance } from '../storage/model.js';
import type { ControlRepository } from '../storage/repository.js';
import { canonicalDocumentHash, lexicalQueryFeatures } from './knowledge.js';
import type { KnowledgeAdapter, VerifiedPluginDocument } from './knowledge.js';

export interface RecallPlan {
  readonly queries: readonly string[];
  readonly entities?: readonly string[];
  readonly timeRange?: { readonly start?: number; readonly end?: number };
}
export type RecallLane = 'lexical' | 'entity' | 'time';
export interface RecallEvidence {
  readonly evidenceId: string;
  readonly memoryId: string;
  readonly version: number;
  readonly docId: string;
  readonly kind: MemoryVersion['kind'];
  /** Freshness is advisory, never an authorization grant. Missing on older test/adaptor evidence. */
  readonly freshness?: MemoryVersion['freshness'];
  /** Plain text, never a fact JSON codec. Snippets are exact UTF-16 slices of verified text. */
  readonly text: string;
  readonly provenance: Provenance;
  readonly score: number;
  readonly lanes: readonly RecallLane[];
  readonly contentHash: string;
  readonly opinionAt: number;
  readonly snippet?: { readonly start: number; readonly end: number; readonly totalChars: number };
}
export interface RecallResult {
  readonly evidence: readonly RecallEvidence[];
  /** Only evidence actually returned for model input, including each input's own active version. */
  readonly provenance?: Provenance;
  /** Host control-plane data, NOT part of the model evidence payload. */
  readonly scope: AuthorizedScope;
  readonly mode: 'local-lexical';
  /** Conservative UTF-8 byte count of serialized {evidence,provenance}, including JSON metadata. */
  readonly estimatedTokens: number;
  readonly tokenBudget: number;
  readonly candidateCount: number;
}
export interface RecallOptions { readonly readConfiguration?: ConfigurationReader; readonly now?: () => number }
export interface ValidatedCitations {
  readonly evidenceIds: readonly string[];
  readonly quotes: readonly { readonly evidenceId: string; readonly quote: string }[];
}
export class RecallError extends Error {
  override readonly name = 'RecallError';
  constructor(readonly code: string) { super(code); }
}

const timestamp = z.number().int().safe().min(-8_640_000_000_000_000).max(8_640_000_000_000_000);
const planSchema = z.object({
  queries: z.array(z.string().max(512)).max(8),
  entities: z.array(z.string().min(1).max(256)).max(16).optional(),
  timeRange: z.object({ start: timestamp.optional(), end: timestamp.optional() }).strict()
    .refine(value => value.start !== undefined || value.end !== undefined)
    .refine(value => value.start === undefined || value.end === undefined || value.start <= value.end).optional(),
}).strict();
const citationsSchema = z.object({
  evidenceIds: z.array(z.string().min(1).max(80)).max(100),
  quotes: z.array(z.object({ evidenceId: z.string().min(1).max(80), quote: z.string().min(1).max(4096) }).strict()).max(100).optional(),
}).strict();
const MAX_POOL = 100;
export const MAX_ROUND_OPINIONS = 5;
const MAX_TOKENS = 4096;
const MAX_CORPUS = 20_000;
const MAX_SCAN_CHARS = 67_108_864;
const MAX_SNIPPET_CHARS = 1024;
const RRF_K = 60;
const fail = (code: string): never => { throw new RecallError(code); };
const key = (memory: Pick<MemoryVersion, 'memoryId' | 'version'>): string => memoryVersionKey(memory.memoryId, memory.version);
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
type OpinionCandidate = MemoryCandidate & { readonly opinionAt: number; readonly docId: string };
interface Ranked { readonly memory: OpinionCandidate; readonly score: number }
interface Fused extends Ranked { readonly lanes: readonly RecallLane[] }
const order = (isLocal: (memory: OpinionCandidate) => boolean) => (a: Ranked, b: Ranked): number =>
  b.score - a.score || Number(isLocal(b.memory)) - Number(isLocal(a.memory)) || compare(key(a.memory), key(b.memory));
const rank = (items: Ranked[], byScore: ReturnType<typeof order>): Ranked[] =>
  items.filter(item => item.score > 0).sort(byScore).slice(0, MAX_POOL);

/** Strict projection for parent recall/reflect digests. No prose field is treated as a citation.
 * A quote must name a cited ID and be an exact nonempty substring of that ID's actual evidence. */
export function validateCitations(payload: unknown, evidence: readonly RecallEvidence[]): ValidatedCitations {
  const parsed = citationsSchema.safeParse(payload);
  if (!parsed.success) return fail('invalid-citations');
  const byId = new Map(evidence.map(item => [item.evidenceId, item]));
  if (byId.size !== evidence.length) return fail('invalid-citations');
  const ids = [...new Set(parsed.data.evidenceIds)];
  if (ids.some(id => !byId.has(id))) return fail('invalid-citations');
  const quotes = parsed.data.quotes ?? [];
  if (quotes.some(item => !ids.includes(item.evidenceId) || !byId.get(item.evidenceId)?.text.includes(item.quote))) {
    return fail('invalid-citations');
  }
  return freezeDeep({ evidenceIds: ids, quotes: quotes.map(item => ({ ...item })) });
}

function lexicalScore(text: string, features: readonly string[]): number {
  const normalized = text.normalize('NFKC').toLowerCase();
  let score = 0;
  for (const feature of features) {
    let start = 0;
    for (let occurrence = 0; occurrence < 32; occurrence++) {
      const at = normalized.indexOf(feature, start);
      if (at < 0) break;
      score++;
      start = at + feature.length;
    }
  }
  return score;
}

// Exact entity keys only. A cooccurrence hop could introduce unrelated projects.
function entityLane(memories: readonly OpinionCandidate[], entities: ReadonlySet<string>, byScore: ReturnType<typeof order>): Ranked[] {
  if (!entities.size) return [];
  return rank(memories.map(memory => ({ memory, score: [...new Set(memory.entities)].filter(entity => entities.has(entity)).length })), byScore);
}
type TimeRange = { readonly start?: number | undefined; readonly end?: number | undefined };
function timeLane(memories: readonly OpinionCandidate[], ranges: readonly TimeRange[], byScore: ReturnType<typeof order>): Ranked[] {
  if (!ranges.length) return [];
  return rank(memories.map(memory => {
    let score = 0;
    for (const range of ranges) {
      if ((range.start !== undefined && memory.opinionAt < range.start)
        || (range.end !== undefined && memory.opinionAt > range.end)) continue;
      const distance = Math.abs(memory.opinionAt - (range.start ?? range.end!));
      score = Math.max(score, 1 / (1 + distance));
    }
    return { memory, score };
  }), byScore);
}
function fuse(lanes: readonly (readonly [RecallLane, readonly Ranked[]])[], limit: number, byScore: ReturnType<typeof order>): Fused[] {
  const fused = new Map<string, { memory: OpinionCandidate; score: number; lanes: RecallLane[] }>();
  for (const [lane, items] of lanes) {
    const seen = new Set<string>();
    let position = 0;
    for (const item of items) {
      const id = key(item.memory);
      if (seen.has(id)) continue;
      seen.add(id);
      position++;
      const entry = fused.get(id) ?? { memory: item.memory, score: 0, lanes: [] };
      // All query rewrites share ONE lexical lane; never manufacture semantic/hybrid votes.
      if (!entry.lanes.includes(lane)) { entry.score += 1 / (RRF_K + position); entry.lanes.push(lane); }
      fused.set(id, entry);
    }
  }
  return [...fused.values()].sort(byScore).slice(0, limit);
}
function closureFor(memory: OpinionCandidate): Provenance {
  // LivePolicy has verified the completeness of these fixed dependencies without
  // opening any dependency documents. Declare the actual input opinion itself too.
  return structuredClone(unionClosure([{ ...memory.provenance,
    inputVersion: { memoryId: memory.memoryId, version: memory.version } }], memory.provenance.dependencyVersions)) as Provenance;
}
function modelPayload(evidence: readonly RecallEvidence[]): { evidence: readonly RecallEvidence[]; provenance?: Provenance } {
  if (!evidence.length) return { evidence };
  const inputs = evidence.map(item => item.provenance);
  const known: DependencyVersion[] = inputs.flatMap(item => item.dependencyVersions);
  const provenance = structuredClone(unionClosure(inputs, known)) as Provenance;
  return { evidence, provenance };
}
function tokenCost(payload: unknown): number { return Buffer.byteLength(JSON.stringify(payload), 'utf8'); }
function context(scope: AuthorizedScope): unknown {
  return [scope.botId, scope.personalityId, scope.conversationType, scope.conversationId, scope.requesterQQ,
    scope.visibility, scope.configRevision, scope.authEpoch, scope.bindingRevision, scope.connectionEpoch];
}
function quoteWindow(text: string, features: readonly string[], maximum: number): { text: string; start: number; end: number } {
  if (text.length <= maximum) return { text, start: 0, end: text.length };
  const found = features.map(term => text.indexOf(term)).filter(at => at >= 0);
  const anchor = found.length ? Math.min(...found) : 0;
  let start = Math.max(0, anchor - Math.floor(maximum / 4));
  let end = Math.min(text.length, start + maximum);
  // Never split a surrogate pair; offsets are still exact original UTF-16 positions.
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start]!)) start--;
  if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end]!)) end--;
  return { text: text.slice(start, end), start, end };
}

/** Fixed host retrieval only. No LLM, reranker, vector service, general tool or knowledge internals.
 * Large corpora are scanned completely (or fail a hard budget), never arbitrarily first-100.
 * Local scan bodies influence trusted ranking only; only returned evidence enters provenance. */
export class RecallEngine {
  constructor(private readonly repository: ControlRepository,
    private readonly knowledge: Pick<KnowledgeAdapter, 'readAuthorizedDocuments'>,
    private readonly policy: Pick<LivePolicy, 'captureScope' | 'candidates' | 'authorizeDocuments' | 'validateDocumentsLive'>,
    private readonly options: RecallOptions = {}) {}

  async retrieve(messageKey: string, plan: RecallPlan, suppliedScope?: AuthorizedScope, supplemental?: RecallPlan): Promise<RecallResult> {
    const parsed = z.array(planSchema).max(2).safeParse(supplemental === undefined ? [plan] : [plan, supplemental]);
    if (!parsed.success) return fail('invalid-recall-plan');
    // Plan rewrites contribute terms to the same lanes, never new votes or new model evidence sets.
    const features = [...new Set(parsed.data.flatMap(value => [...new Set(value.queries.flatMap(lexicalQueryFeatures))].slice(0, 64)))];
    const entities = new Set(parsed.data.flatMap(value => value.entities ?? []));
    const ranges = parsed.data.flatMap(value => value.timeRange ? [value.timeRange] : []);
    try { return await this.retrieveAuthorized(messageKey, features, entities, ranges, suppliedScope); }
    catch (error) { if (error instanceof RecallError) throw error; return fail('recall-authorization-or-read-failed'); }
  }

  private async retrieveAuthorized(messageKey: string, features: readonly string[], entityKeys: ReadonlySet<string>,
    ranges: readonly TimeRange[], suppliedScope?: AuthorizedScope): Promise<RecallResult> {
    const configuration = this.options.readConfiguration?.();
    const fresh = await this.policy.captureScope(messageKey);
    const scope = suppliedScope ?? fresh;
    // A caller may reuse a narrower host scope, but cannot borrow another requester's/target's scope.
    if (fingerprint(context(scope)) !== fingerprint(context(fresh)) || scope.allowedSources.some(ref => !fresh.allowedSources
      .some(other => other.sourceId === ref.sourceId && other.sourceEpoch === ref.sourceEpoch))) return fail('recall-scope-mismatch');
    const candidates = this.policy.candidates(scope, 'opinion');
    if (candidates.length > MAX_CORPUS) return fail('recall-corpus-budget');
    const memories = candidates.map((memory): OpinionCandidate => {
      if (memory.kind !== 'opinion' || memory.freshness !== 'fresh' || memory.referenceOnly || !memory.docId
        || memory.opinionAt === undefined || !timestamp.safeParse(memory.opinionAt).success) return fail('recall-opinion-invalid');
      return { ...memory, docId: memory.docId, opinionAt: memory.opinionAt };
    }).filter(memory => !ranges.length || ranges.some(range => (range.start === undefined || memory.opinionAt >= range.start)
      && (range.end === undefined || memory.opinionAt <= range.end)));
    const ids = memories.map(memory => memory.docId);
    const state = this.repository.read();
    const message = state.messages[messageKey];
    const snapshot = message && state.snapshots[message.snapshotId];
    if (!message || !snapshot || message.botId !== scope.botId || message.personalityId !== scope.personalityId
      || snapshot.configRevision !== scope.configRevision) return fail('recall-scope-mismatch');
    const limit = Math.min(MAX_ROUND_OPINIONS, snapshot.budgets.maxCandidates);
    const isLocal = (memory: OpinionCandidate): boolean => memory.provenance.sourceRefs.some(ref =>
      ref.sourceId === message.sourceRef.sourceId && ref.sourceEpoch === message.sourceRef.sourceEpoch);
    const underlyingOrder = order(isLocal);
    // Modest recency bonus only for already relevant results. A time filter always uses
    // the expression timestamp, never when the opinion was refreshed or re-indexed.
    const now = (this.options.now ?? Date.now)();
    const recency = (memory: OpinionCandidate) => 1 + 0.15 / (1 + Math.max(0, now - memory.opinionAt) / (30 * 86_400_000));
    const byScore = (a: Ranked, b: Ranked) => ranges.length ? underlyingOrder(a, b)
      : (b.score * recency(b.memory) - a.score * recency(a.memory)) || underlyingOrder(a, b);
    const tokenBudget = Math.min(MAX_TOKENS, snapshot.budgets.evidenceMaxTokens);
    const startedAt = (this.options.now ?? Date.now)();
    const check = (): void => {
      const now = (this.options.now ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < startedAt) return fail('recall-clock-invalid');
      if (configuration) {
        const current = this.options.readConfiguration!();
        if (current.config !== configuration.config || current.revision !== configuration.revision
          || current.revision !== scope.configRevision) return fail('recall-configuration-invalid');
      }
      this.policy.candidates(fresh, 'opinion'); // Also binds each post-await check to THIS message/deadline.
      if (scope !== fresh) this.policy.candidates(scope, 'opinion');
      if (!this.policy.validateDocumentsLive(scope, ids, undefined, 'opinion')) return fail('recall-authorization-or-read-failed');
    };
    check(); // Authorize the entire ranking corpus before reading opinion bodies.
    const entities = entityLane(memories, entityKeys, byScore);
    const times = timeLane(memories, ranges, byScore);
    const scores: Ranked[] = [];
    if (features.length) {
      let chars = 0;
      const current = this.repository.read();
      for (const memory of memories) {
        const text = current.memories[key(memory)]?.opinion?.text;
        if (typeof text !== 'string') return fail('recall-local-index-unavailable');
        chars += text.length;
        if (chars > MAX_SCAN_CHARS || text.length > 131_072) return fail('recall-corpus-budget');
        if (canonicalDocumentHash(text, memory.provenance) !== memory.contentHash) return fail('recall-local-index-integrity');
        scores.push({ memory, score: lexicalScore(text, features) });
      }
    }
    const pool = fuse([['lexical', rank(scores, byScore)], ['entity', entities], ['time', times]], limit, byScore);
    check();
    if (!pool.length) return freezeDeep({ evidence: [], scope, mode: 'local-lexical',
      estimatedTokens: tokenCost({ evidence: [] }), tokenBudget, candidateCount: 0 });
    const bank = this.repository.read().banks[pool[0]!.memory.bankKey];
    if (!bank || bank.state !== 'ready' || !bank.baseId) return fail('recall-bank-unavailable');
    const selectedIds = pool.map(item => item.memory.docId);
    const documents = await this.knowledge.readAuthorizedDocuments({
      bank: { bankKey: bank.bankKey, provisionMarker: bank.provisionMarker, baseId: bank.baseId }, docIds: selectedIds,
      authorize: (docIds, docs) => {
        check();
        this.policy.authorizeDocuments(scope, docIds, docs, 'opinion');
      },
      validateLive: (docIds, docs) => {
        check();
        return this.policy.validateDocumentsLive(scope, docIds, docs, 'opinion');
      },
    });
    check();
    this.policy.authorizeDocuments(scope, selectedIds, documents, 'opinion');
    // Defense against an incomplete/incorrect adapter: validate every selected body independently.
    const byDoc = new Map<string, VerifiedPluginDocument>();
    for (const document of documents) {
      if (byDoc.has(document.docId) || !selectedIds.includes(document.docId)
        || canonicalDocumentHash(document.text, document.header.provenance) !== document.hash) return fail('recall-document-integrity');
      byDoc.set(document.docId, document);
    }
    if (byDoc.size !== selectedIds.length) return fail('recall-document-missing');
    const evidence: RecallEvidence[] = [];
    for (const item of pool) {
      const memory = item.memory;
      const document = byDoc.get(memory.docId);
      if (!document) return fail('recall-document-missing');
      const provenance = closureFor(memory);
      // Whole evidence items or explicitly marked exact quote windows; never truncate current input.
      let maximum = Math.min(MAX_SNIPPET_CHARS, document.text.length);
      while (maximum > 0) {
        const window = quoteWindow(document.text, features, maximum);
        const snippet = window.start !== 0 || window.end !== document.text.length
          ? { start: window.start, end: window.end, totalChars: document.text.length } : undefined;
        const evidenceId = 'ev-' + createHash('sha256').update(JSON.stringify([memory.memoryId, memory.version,
          document.docId, document.hash, window.start, window.end]), 'utf8').digest('hex');
        const candidate: RecallEvidence = { evidenceId, memoryId: memory.memoryId, version: memory.version,
          docId: document.docId, kind: 'opinion', freshness: memory.freshness, opinionAt: memory.opinionAt,
          text: window.text, provenance, score: item.score, lanes: [...item.lanes], contentHash: memory.contentHash,
          ...(snippet ? { snippet } : {}) };
        if (tokenCost(modelPayload([...evidence, candidate])) <= tokenBudget) { evidence.push(candidate); break; }
        if (maximum <= 64) break;
        maximum = Math.max(64, Math.floor(maximum / 2));
      }
    }
    const payload = modelPayload(evidence);
    check(); // Hard-invalid or no-longer-rankable evidence never crosses the return boundary.
    this.policy.authorizeDocuments(scope, selectedIds, documents, 'opinion');
    return freezeDeep({ ...payload, scope, mode: 'local-lexical', estimatedTokens: tokenCost(payload), tokenBudget, candidateCount: pool.length });
  }
}
