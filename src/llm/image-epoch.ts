import type { Context } from '@deepseek-ai/cordis';

// Optional loader event from the pinned Host's public ABI. Do not import/activate a loader.
declare module '@deepseek-ai/cordis' {
  interface Events { 'loader/volatile-update'(paths: readonly (readonly string[])[]): void }
}

/** Public, metadata-only global event hooks. Sibling provider volatile events are fiber-filtered,
 * so ordinary ctx.on would NOT observe them. Never inspect event arguments or provider secrets. */
export function observeImageEpoch(ctx: Pick<Context, 'on'>): { read: () => object | undefined; dispose: () => void } {
  let token: object | undefined = Object.freeze({});
  const bump = () => { if (token) token = Object.freeze({}); };
  const removers = [
    ctx.on('llm/adapters-updated', bump, { global: true, prepend: true }),
    ctx.on('loader/volatile-update', bump, { global: true, prepend: true }),
  ];
  return { read: () => token, dispose: () => { token = undefined; for (const remove of removers.splice(0)) remove(); } };
}
