import { fingerprint } from './routes.js';

export interface ReplyConversation {
  botId: string;
  personalityId: string;
  conversationType: 'private' | 'group';
  conversationId: string;
}

export const DSH_REPLY_SESSION_PREFIX = 'onebot-personality-';

export function dshReplySessionId(
  conversation: ReplyConversation,
  workspacePath: string,
): string {
  return DSH_REPLY_SESSION_PREFIX + fingerprint([
    workspacePath,
    conversation.botId,
    conversation.personalityId,
    conversation.conversationType,
    conversation.conversationId,
  ]);
}