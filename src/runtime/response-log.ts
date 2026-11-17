import type { Logger } from '@deepseek-ai/cordis';
import type { Stage } from '../config.js';

export type ResponseReporter = (stage: Stage, output: string) => void;

/** Log only completed model text; exporter failures never affect model/repair behavior. */
export function reportResponse(reporter: ResponseReporter | undefined, stage: Stage, output: string): void {
  try { reporter?.(stage, output); }
  catch { /* No console or file fallback. */ }
}

/** Slot names belong to logger metadata; the sole log argument is the original model text. */
export function createResponseReporter(logger: (name: string) => Pick<Logger, 'info'>): ResponseReporter {
  return (stage, output) => {
    try { logger(`onebot-personality:${stage}`).info(output); }
    catch { /* Logger/exporter failures must not change business control flow. */ }
  };
}
