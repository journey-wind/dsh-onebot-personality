import type { Logger } from '@deepseek-ai/cordis';
import { sanitizeDiagnostic, type ErrorDiagnostic } from './diagnostics.js';

export type ErrorReporter = (component: string, code: string, details?: ErrorDiagnostic) => void;

/** Optional diagnostics must never interfere with the caller's lifecycle. */
export function reportError(reporter: ErrorReporter | undefined, component: string, code: string, details?: ErrorDiagnostic): void {
  try {
    // Preserve the existing two-argument callback contract when no valid detail exists.
    const diagnostic = details === undefined ? undefined : sanitizeDiagnostic(details);
    if (diagnostic) reporter?.(component, code, diagnostic);
    else reporter?.(component, code);
  } catch { /* Diagnostic callbacks are best-effort. */ }
}

const COMPONENT = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const CODE = /^[A-Za-z][A-Za-z0-9:_-]*$/u;

function validIdentifier(value: unknown, pattern: RegExp, maxLength: number): value is string {
  // Compare the complete match: JavaScript's $ also matches before a final newline.
  return typeof value === 'string' && value.length <= maxLength && pattern.exec(value)?.[0] === value;
}

/**
 * Send stable business codes and optional diagnostics to the host logger.
 * Component/code must remain fixed trusted identifiers, never chat content.
 * Full stacks are intentionally preserved; other diagnostic fields are sanitized.
 * Export, persistence, filtering and lifecycle belong to the host, not this plugin.
 */
export function createErrorReporter(logger: Pick<Logger, 'error'>): ErrorReporter {
  return (component, code, details) => {
    try {
      if (!validIdentifier(component, COMPONENT, 48) || !validIdentifier(code, CODE, 192)) return;
      const diagnostic = details === undefined ? undefined : sanitizeDiagnostic(details);
      logger.error({ component, code, ...(diagnostic ? { diagnostic } : {}) });
    } catch { /* Logger/exporter failures must not change business control flow. */ }
  };
}
