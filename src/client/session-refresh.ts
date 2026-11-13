/** Public client API subset; no Host Session/Agent runtime or manager internals. */
export interface SessionListRefresh {
  refresh(): Promise<void>;
}
export interface SessionRemovalEvents {
  $on(event: 'api-session/removed', listener: (sessionId: string) => void): () => void;
}

const OWN_SESSION_PREFIX = 'onebot-personality-';

/**
 * Reconcile only our detached sessions through the Host-authoritative list.
 *
 * refresh() is single-flight: the first await can join a pull that started before
 * removal, whose buffered remove mutation overrides its returned cold row. The
 * second pull starts after that flight settles and restores only rows the Host
 * still lists. Never synthesize added events or retain a Host Agent for the UI.
 */
export function installSessionListRefresh(
  sessions: SessionListRefresh,
  remote: SessionRemovalEvents,
  onError: () => void,
): () => void {
  let stopped = false;
  let revision = 0;
  let attempted = 0;
  let running = false;

  const start = (): void => {
    if (stopped || running) return;
    running = true;
    // Defer beyond all synchronous removed listeners, regardless of their order.
    void Promise.resolve().then(async () => {
      while (!stopped && attempted !== revision) {
        attempted = revision;
        await sessions.refresh(); // Drain a possibly pre-removal single-flight pull.
        if (stopped) return;
        await sessions.refresh(); // New post-removal pull, preserving normal live merges.
      }
    }).catch(() => {
      if (!stopped) onError(); // No prompt bodies, IDs or transport errors in logs.
    }).finally(() => {
      running = false;
      // Also cover removal arriving after the loop returned but before finally.
      // A failed pull is not retried without a new removal notification.
      if (!stopped && attempted !== revision) start();
    });
  };

  const unsubscribe = remote.$on('api-session/removed', sessionId => {
    if (stopped || !sessionId.startsWith(OWN_SESSION_PREFIX)) return;
    revision++;
    start();
  });

  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    // The public refresh API has no cancellation; an in-flight Host read may
    // settle, but no new read or diagnostic starts after this adapter stops.
  };
}
