import { Buffer } from 'node:buffer';
import type { ImageCandidate } from '../onebot/protocol.js';

/** Fixed, bounded, process-local locators. No bytes, durable refs, eviction of in-use work or replay. */
export class ImageCandidateCache {
  private readonly entries = new Map<string, { token: object; hash: string; candidates: readonly ImageCandidate[]; bytes: number; timer: ReturnType<typeof setTimeout> }>();
  private bytes = 0;
  constructor(private readonly maxEntries = 64, private readonly maxBytes = 1_048_576) {}

  reserve(key: string, hash: string, candidates: readonly ImageCandidate[], ttlMs: number): object | undefined {
    if (!candidates.length || this.entries.has(key)) return undefined;
    const size = Buffer.byteLength(JSON.stringify(candidates), 'utf8');
    if (this.entries.size >= this.maxEntries || this.bytes + size > this.maxBytes) return undefined;
    const token = Object.freeze({});
    const timer = setTimeout(() => this.release(key, token), Math.max(1, ttlMs)); timer.unref();
    this.entries.set(key, { token, hash, candidates: structuredClone(candidates), bytes: size, timer }); this.bytes += size;
    return token;
  }
  /** Only the accepted message's bound identity/hash may consume the locators. */
  take(key: string, hash: string): readonly ImageCandidate[] | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.hash !== hash) return undefined;
    this.release(key, entry.token);
    return entry.candidates;
  }
  release(key: string, token: object): void {
    const entry = this.entries.get(key);
    if (!entry || entry.token !== token) return;
    clearTimeout(entry.timer); this.entries.delete(key); this.bytes -= entry.bytes;
  }
  prune(keep: (key: string) => boolean): void {
    for (const [key, entry] of this.entries) if (!keep(key)) this.release(key, entry.token);
  }
  clear(): void { this.prune(() => false); }
  getStatus(): { entries: number; candidateBytes: number } { return { entries: this.entries.size, candidateBytes: this.bytes }; }
}
