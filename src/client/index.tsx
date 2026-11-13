import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { PersonalityForm } from './PersonalityForm.js';
import { installSessionListRefresh } from './session-refresh.js';
import type { SessionListRefresh, SessionRemovalEvents } from './session-refresh.js';
import styles from './styles.css';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { onebotPersonality: 'language' | 'summary' }
}
export const inject = ['slots', 'locale'];
export const name = 'onebot-personality-config';
function RowConfig(props: PropsRuntime<'plugins.row.config'> & PropsLocale<'onebotPersonality'>) {
  if (props.view === 'summary') return props.t('summary');
  return <PersonalityForm form={props.form} zh={props.t('language') === 'zh'} />;
}
/** Browser-only settings and optional public session-list lifecycle adaptation. */
export function apply(ctx: Context): void {
  const logger = ctx.logger(name);
  // Optional injection keeps settings usable in clients without the sessions UI.
  // Use only the public refresh/forwarded-event contracts, never manager internals.
  ctx.inject(['sessions', 'remote'], sessionCtx => {
    const sessions = sessionCtx.get('sessions') as unknown as SessionListRefresh;
    const remote = sessionCtx.get('remote') as unknown as SessionRemovalEvents;
    sessionCtx.effect(() => installSessionListRefresh(sessions, remote, () => {
      logger.warn('session list refresh failed');
    }));
  });
  ctx.effect(() => ctx.locale.register('onebotPersonality', {
    zh: { language: 'zh', summary: 'OneBot 连接、人格、模型路由与来源受控的长期记忆。' },
    en: { language: 'en', summary: 'OneBot connection, personalities, model routes and source-restricted long-term memory.' },
  }));
  ctx.effect(() => {
    const style = document.createElement('style');
    style.dataset.plugin = 'dsh-onebot-personality';
    style.textContent = styles;
    document.head.appendChild(style);
    return () => style.remove();
  });
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
    name: 'plugins.row.config', key: 'dsh-onebot-personality#onebot-personality', locale: 'onebotPersonality',
  }, RowConfig));
}
