import type { Context } from '@deepseek-ai/cordis';
import type { VisionAttachments } from './images.js';

export type AttachmentLease = {
  readonly attachments: VisionAttachments;
  assertLive(): void;
};

export type AttachmentLifetime = {
  ready(): Promise<void>;
  capture(): AttachmentLease | undefined;
  dispose(): Promise<void>;
};

type AttachmentLeaseCode = 'vision-attachments-unavailable' | 'vision-attachments-revoked';

/** Deliberately carries neither provider errors nor their messages/causes. */
export class AttachmentLeaseError extends Error {
  override readonly name = 'AttachmentLeaseError';
  readonly code: AttachmentLeaseCode;
  constructor(code: AttachmentLeaseCode) {
    const safe = code === 'vision-attachments-unavailable' ? code : 'vision-attachments-revoked';
    super(safe);
    this.code = safe;
  }
}

// Cordis 4.0.5 public FiberState values (const enum, not a runtime export).
const LOADING = 1;
const ACTIVE = 2;
const isRunning = (ctx: Context) => ctx.fiber.uid !== null
  && (ctx.fiber.state === LOADING || ctx.fiber.state === ACTIVE);

/** Borrow attachments for exactly one public Cordis inject activation. */
export function observeAttachmentLifetime(ctx: Context): AttachmentLifetime {
  let disposed = false;
  let current: { lease: AttachmentLease; revoke(): void } | undefined;
  let fiber: ReturnType<Context['inject']>;
  const revoke = () => { current?.revoke(); current = undefined; };

  const stop = ctx.effect(() => {
    // Normal (not global) listeners preserve Cordis service-isolation filtering.
    // During a pending load, dependency changes can leave the child LOADING
    // until its callback settles. This synchronous notification closes that gap.
    const unlisten = ctx.on('internal/service', name => {
      if (name === 'attachments') revoke();
    });
    fiber = ctx.inject(['attachments'], child => {
      if (disposed) return;
      revoke();
      const attachments = child.get('attachments') as VisionAttachments | undefined;
      if (!attachments) return;
      let live = true;
      const record = {
        lease: Object.freeze({
          attachments,
          assertLive() {
            // Strict public get is presence only, never service/proxy identity.
            // It rejects provider UNLOADING immediately, before async cleanup.
            let available = false;
            try { available = !!child.get('attachments'); } catch { /* fail closed */ }
            if (!live || disposed || !isRunning(child) || !isRunning(ctx) || !available) {
              live = false;
              throw new AttachmentLeaseError('vision-attachments-revoked');
            }
          },
        }),
        revoke() { live = false; },
      };
      current = record;
      child.effect(() => () => {
        record.revoke();
        if (current === record) current = undefined;
      });
    });
    return () => {
      disposed = true;
      revoke();
      unlisten();
      return fiber.dispose();
    };
  });

  // Fiber.await() waits only current inertia; a missing dependency is PENDING
  // with no inertia, so readiness does not wait indefinitely for a service.
  const settled = fiber!.await().then(() => {}, () => {
    revoke();
    throw new AttachmentLeaseError('vision-attachments-unavailable');
  });
  void settled.catch(() => {});
  let disposal: Promise<void> | undefined;
  return Object.freeze({
    ready: () => settled,
    capture() {
      const lease = current?.lease;
      if (disposed || !lease) return undefined;
      try { lease.assertLive(); return lease; } catch { revoke(); return undefined; }
    },
    dispose() {
      // Revoke before calling Cordis: its effect disposer can await setup/work.
      disposed = true;
      revoke();
      return disposal ??= Promise.resolve(stop());
    },
  });
}
