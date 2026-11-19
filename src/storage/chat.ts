import type { ControlState, ForgetTarget, MessageRecord, Provenance } from './model.js';

export const CONTROL_DOMAIN = 'onebot_personality_control';
export const DEFAULT_CHAT_LIMIT = 50;
export const MAX_CHAT_LIMIT = 10_000;

export interface ChatScope {
  botId: string;
  personalityId: string;
  conversationType: 'group' | 'private';
  conversationId: string;
}

export interface ChatReadGuard extends ChatScope {
  fence: number;
  /** Configuration, membership, and cancellation must still authorize this exact closure. */
  validateLive: (provenance: Provenance) => boolean;
}

export interface ChatTimelineRow {
  id: string;
  timelineSeq: number;
  direction: 'inbound' | 'outbound';
  text: string;
  provenance: Provenance;
  userId?: string;
  anonymousId?: string;
  messageKey?: string;
  onebotMessageId?: string;
  sanitizedEventJson?: string;
  replyTaskId?: string;
  segmentIndex?: number;
  timestampMs: number | null;
}

export interface ChatMetadata extends Omit<ChatTimelineRow, 'text' | 'sanitizedEventJson'>, ChatScope {
  orderKnown: boolean;
}
export interface ChatBody { text?: string; sanitizedEventJson?: string }
export interface ChatWrite extends ChatMetadata, ChatBody { text: string }
export interface StagedChatBody extends ChatBody { id: string; provenance: Provenance }
export interface ChatMutation {
  inserts?: readonly ChatWrite[];
  stage?: readonly StagedChatBody[];
  unstage?: readonly string[];
  deleteIds?: readonly string[];
  deleteTargets?: readonly ForgetTarget[];
  trimAll?: boolean;
}
export interface ChatReadQuery {
  scope: ChatScope;
  after: number;
  before: number;
  through: number;
  outboundOnly: boolean;
}

/** Internal synchronous owned interface. No raw DB access or async gap inside commit. */
export interface ChatPersistence {
  readonly legacy: boolean;
  get(): unknown;
  commit(state: ControlState, mutation: ChatMutation): void;
  staged(validate: (id: string, provenance: Provenance) => boolean): Iterable<StagedChatBody>;
  allMetadata(): Iterable<ChatMetadata>;
  metadata(query: ChatReadQuery): Iterable<ChatMetadata>;
  byId(id: string, scope: ChatScope): ChatMetadata | undefined;
  body(id: string): ChatBody | undefined;
  close(): Promise<void>;
}

export function sourceOf(scope: Pick<ChatScope, 'conversationType' | 'conversationId'>): string {
  return `${scope.conversationType}:${scope.conversationId}`;
}
export function originalChatProvenance(message: MessageRecord): Provenance {
  return { complete: true, sourceRefs: [message.sourceRef], messageKeys: [message.key], dependencyVersions: [] };
}
export function chatAffected(provenance: Provenance, target: ForgetTarget): boolean {
  return target.kind === 'source'
    ? provenance.sourceRefs.some(ref => ref.sourceId === target.sourceId && ref.sourceEpoch <= target.throughEpoch)
    : provenance.messageKeys.some(message => target.messageKeys.includes(message));
}
