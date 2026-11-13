import type { Context } from '@deepseek-ai/cordis';
import type { GenerateDshReply } from './llm/dsh-reply.js';
import { installDshReplyHost } from './llm/dsh-reply.js';

export interface OneBotDshReplyHost {
  readonly generation: symbol;
  bind(ownerCtx: Context): GenerateDshReply;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    onebotDshReplyHost: OneBotDshReplyHost;
  }
}

export const name = 'onebot-personality-reply-host';

export const inject = [
  'llm',
  'agents',
  'agentLoop',
  'sessions',
  'sessionPersistence',
  'workspaceRegistry',
  'systemPrompt',
  'tools',
];

export function apply(ctx: Context): void {
  const host = installDshReplyHost(ctx);
  ctx.provide('onebotDshReplyHost', host);
}

