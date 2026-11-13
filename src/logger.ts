import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { formatWithOptions, inspect } from 'node:util';
import type { Context, Exporter, Message } from '@deepseek-ai/cordis';
import S from '@deepseek-ai/schemastery';

export const name = 'host-logger';
export interface Config { enabled: boolean }
export const Config = S.object({
  enabled: S.boolean().default(false).description('启用服务端全部级别日志，同时输出到终端和 DSH home 下的每日 JSONL 文件。完整堆栈可能包含敏感信息。'),
});

/** Internal ports for offline tests; these are not user configuration. */
export interface LogIO {
  append(path: string, line: string): Promise<void>;
  terminal(text: string): void;
  failure(text: string): void;
}

function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const inspectOptions = { depth: null, maxArrayLength: null, maxStringLength: null, colors: false, customInspect: false, getters: false } as const;

function record(message: Message): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify({ timestamp: new Date(message.ts).toISOString(), name: message.name, level: message.type, args: message.args }, (_key, value: unknown) => {
      if (typeof value === 'bigint') return value.toString();
      if (typeof value === 'function' || typeof value === 'symbol') return String(value);
      if (value && typeof value === 'object') {
        if (seen.has(value)) return '[Circular]';
        seen.add(value);
        if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack, cause: value.cause };
      }
      return value;
    }) + '\n';
  } catch {
    // A provider can log cyclic/hostile objects. Keep a readable representation
    // without allowing failed serialization to break another exporter or caller.
    return JSON.stringify({ timestamp: new Date(message.ts).toISOString(), name: message.name, level: message.type,
      args: [inspect(message.args, inspectOptions)] }) + '\n';
  }
}

/** One synchronous snapshot, two independent sinks, ordered best-effort file writes. */
export function createLogExporter(directory: string, io: LogIO): { exporter: Exporter; close(): Promise<void> } {
  let pending = Promise.resolve();
  let stopped = false;
  const failure = (code: string): void => {
    try { io.failure(`[host-logger] ${code}: ${directory}\n`); } catch { /* Do not log through logger recursively. */ }
  };
  return {
    exporter: {
      levels: { default: 3 },
      export(message) {
        if (stopped) return;
        const date = new Date(message.ts);
        const path = join(directory, `host-${localDate(date)}.jsonl`);
        const line = record(message);
        pending = pending.then(() => io.append(path, line)).catch(() => { failure('file-write-failed'); });
        try {
          io.terminal(`${date.toISOString()} [${message.type.toUpperCase()}] ${message.name} ${formatWithOptions(inspectOptions, ...message.args)}`);
        } catch { failure('terminal-write-failed'); }
      },
    },
    close() { stopped = true; return pending; },
  };
}

/** Prefer launcher facts; the environment fallback supports non-profile Cordis hosts. */
export function logDirectory(ctx: Context): string {
  const profile = ctx.get('profileContext') as { home: string; name: string } | undefined;
  const homePath = ctx.get('dshHomePath') as ((...parts: string[]) => string) | undefined;
  const profileName = profile?.name ?? process.env.DSH_PROFILE ?? 'web';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(profileName) || profileName === '..') throw new Error('host-logger-invalid-profile');
  const home = profile?.home;
  if (home !== undefined) {
    if (!isAbsolute(home)) throw new Error('host-logger-invalid-home');
    return join(home, 'logs', profileName);
  }
  if (homePath) return homePath('logs', profileName);
  const configured = process.env.DSH_HOME;
  const expanded = configured?.replace(/^~(?=$|[\\/])/u, homedir());
  return join(resolve(expanded?.trim() ? expanded : join(homedir(), '.dsh')), 'logs', profileName);
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return;
  const directory = logDirectory(ctx);
  const output = createLogExporter(directory, {
    append: async (path, line) => {
      await mkdir(directory, { recursive: true });
      await appendFile(path, line, { encoding: 'utf8', mode: 0o600 });
    },
    terminal: text => { console.log(text); },
    failure: text => { process.stderr.write(text); },
  });
  ctx.effect(() => {
    const unregister = ctx.logger.exporter(output.exporter);
    return () => { unregister(); return output.close(); };
  });
  ctx.logger(name).info('logging-enabled', directory);
}
