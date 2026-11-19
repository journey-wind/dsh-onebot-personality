import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { controlSchema, emptyControlState, emptyLedger, ledgerSchema } from './model.js';
import { ControlRepository, StorageError } from './repository.js';
import type { OwnerIdentity } from './repository.js';
import { CONTROL_DOMAIN, DEFAULT_CHAT_LIMIT } from './chat.js';
import type { SourceRecord } from './model.js';
import type { OwnedSqliteBackend } from './sqlite.js';

/** Keep the ledger outside any body-backup rollback set; separate names alone do not ensure that. */
export { CONTROL_DOMAIN } from './chat.js';
export const LEDGER_DOMAIN = 'onebot_personality_deletion_ledger';
export const controlDomainSpec = defineDomain({
  name: CONTROL_DOMAIN, version: 2, layout: 'single',
  global: { schema: controlSchema, initial: emptyControlState() }, tables: {},
});
/** Legacy import/test descriptor, never used to create the production control unit. */
export const legacyControlDomainSpec = defineDomain({
  name: CONTROL_DOMAIN, version: 1, layout: 'single',
  global: { schema: controlSchema, initial: emptyControlState() }, tables: {},
});
export const deletionLedgerSpec = defineDomain({
  name: LEDGER_DOMAIN, version: 1, layout: 'single',
  global: { schema: ledgerSchema, initial: emptyLedger() }, tables: {},
});

/**
 * The deletion ledger remains a public independent domain. Control uses the owned atomic chat
 * extension under the same dedicated owner, never an injected Host or knowledge database.
 * This module never opens knowledge's database and never closes an injected shared service.
 */
export async function openDomains(facility: Pick<DomainFacility, 'open'>, owner: OwnerIdentity, isLive: () => boolean = () => true,
  options?: { backend: OwnedSqliteBackend; chatMessagesPerSource?: number; sourceAllowed?: (source: SourceRecord) => boolean }) {
  const live = () => { try { return isLive() === true; } catch { return false; } };
  const check = () => { if (!owner.isHeld()) throw new StorageError('owner-lock-required');
    if (!live()) throw new StorageError('domain-startup-cancelled'); };
  check();
  const ledger = await facility.open(deletionLedgerSpec);
  try {
    check();
    const chat = options?.backend.openChatControl(options.chatMessagesPerSource ?? DEFAULT_CHAT_LIMIT);
    const control = chat ?? await facility.open(legacyControlDomainSpec);
    try {
      check();
      const repository = await ControlRepository.open('global' in control ? control.global : undefined, ledger.global, owner,
        { ...(chat ? { chat } : {}), ...(options?.sourceAllowed ? { sourceAllowed: options.sourceAllowed } : {}) });
      if (!live()) { await repository.close(); throw new StorageError('domain-startup-cancelled'); }
      let closed = false;
      return {
        repository,
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          try { await repository.close(); }
          finally {
            try { await control.close(); }
            finally { await ledger.close(); }
          }
        },
      };
    } catch (error) {
      await control.close();
      throw error;
    }
  } catch (error) {
    await ledger.close();
    throw error;
  }
}
