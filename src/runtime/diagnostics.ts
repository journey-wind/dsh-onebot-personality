/** Local, best-effort diagnostics. Never serialize the exception or its request/cause. */
export interface DiagnosticContext {
  replyId?: string;
  stage?: string;
  phase: string;
  cancelled: boolean;
  deadlineExceeded: boolean;
  internalType?: string;
  internalCode?: string;
  setupStep?: string;
}

export interface DiagnosticOptions {
  knownSecrets?: readonly string[];
  sensitiveTexts?: readonly string[];
  /** Include the complete, unredacted stack by default; false disables stack capture. */
  includeStack?: boolean;
}

export interface ErrorDiagnostic extends DiagnosticContext {
  errorType: string;
  networkCode?: string;
  httpStatus?: number;
  message?: string;
  stack?: string;
  capture?: DiagnosticCapture;
}

type ValueType = 'undefined' | 'object' | 'boolean' | 'number' | 'bigint' | 'string' | 'symbol' | 'function' | null;
type FieldReadType = ValueType | 'not-read' | 'read-failed';
export const DIAGNOSTIC_CAPTURE_STEPS = ['secrets', 'error-fields', 'message-clean', 'stack-read', 'cause-read'] as const;
export interface DiagnosticCapture {
  version: 1;
  valueType: ValueType;
  isError: boolean | 'read-failed';
  messageType: FieldReadType;
  stackType: FieldReadType;
  stackEnabled: boolean;
  completed: boolean;
  failureStep?: typeof DIAGNOSTIC_CAPTURE_STEPS[number];
}

export const DSH_SETUP_STEPS = [
  'workspace-directory', 'workspace-create', 'session-id', 'session-reservation', 'checkpoint-prepare',
  'history-read', 'session-lookup', 'authorize', 'intent-record', 'agent-create', 'agent-resume',
  'agent-tools', 'agent-prompt', 'history-verify', 'workspace-attach', 'agent-cleanup', 'turn-init',
] as const;

export const DIAGNOSTIC_STAGES = ['online', 'router', 'recall', 'reflect', 'retain', 'reply'] as const;
export const DIAGNOSTIC_PHASES = [
  'unknown', 'online', 'authorize', 'validate', 'budget', 'quota', 'prepare', 'stream',
  'structured-parse', 'structured-repair', 'retrieve', 'track', 'compose', 'outbox-prepare', 'outbox-send',
  'image-preflight', 'image-prepare', 'image-preparation', 'image-pricing', 'dsh-session', 'checkpoint',
  'admission', 'scope', 'router', 'recall-plan', 'recall-retrieve', 'recall-digest', 'reflect', 'reply',
  'output-validation', 'dsh-setup', 'dsh-stream', 'dsh-turn', 'startup', 'shutdown',
] as const;
export const DIAGNOSTIC_ERROR_TYPES = [
  'Unknown', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError',
  'AggregateError', 'AbortError', 'TimeoutError', 'StageError', 'DispatchDeferred', 'RuntimeError',
  'RecallError', 'StorageError', 'OwnedStorageError', 'BankError', 'OneBotTransportError',
  'AttachmentLeaseError', 'ConfigurationError', 'ProtocolError', 'EmbeddingRepairError',
  'KnowledgeAdapterError', 'FactValidationError', 'PolicyValidationError', 'VisionDownloadError', 'VisionImageError',
] as const;
export const DIAGNOSTIC_NETWORK_CODES = [
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'ESOCKETTIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_ABORTED', 'UND_ERR_RESPONSE_STATUS_CODE', 'ERR_NETWORK', 'ERR_CANCELED',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED',
] as const;

function read(value: unknown, key: string): unknown {
  try {
    return value !== null && (typeof value === 'object' || typeof value === 'function')
      ? (value as Record<string, unknown>)[key] : undefined;
  } catch { return undefined; }
}

function member(value: unknown, allowed: readonly string[]): value is string {
  return typeof value === 'string' && allowed.includes(value);
}

function identifier(value: unknown, pattern: RegExp, max: number): value is string {
  // `$` alone also accepts a final newline. Always compare the whole match.
  return typeof value === 'string' && value.length <= max && pattern.exec(value)?.[0] === value;
}

function copyContext(source: unknown): DiagnosticContext {
  const phase = read(source, 'phase');
  const result: DiagnosticContext = {
    phase: member(phase, DIAGNOSTIC_PHASES) ? phase : 'unknown',
    cancelled: read(source, 'cancelled') === true,
    deadlineExceeded: read(source, 'deadlineExceeded') === true,
  };
  const replyId = read(source, 'replyId');
  // Production uses randomUUID(); fixtures also use opaque internal keys, including reply:... .
  if (identifier(replyId, /^[A-Za-z0-9][A-Za-z0-9:_.-]*$/u, 192)) result.replyId = replyId;
  const stage = read(source, 'stage');
  if (member(stage, DIAGNOSTIC_STAGES)) result.stage = stage;
  const setupStep = read(source, 'setupStep');
  if (member(setupStep, DSH_SETUP_STEPS)) result.setupStep = setupStep;
  const internalType = read(source, 'internalType');
  if (member(internalType, DIAGNOSTIC_ERROR_TYPES)) result.internalType = internalType;
  const internalCode = read(source, 'internalCode');
  if (identifier(internalCode, /^[A-Za-z][A-Za-z0-9:_-]*$/u, 192)) result.internalCode = internalCode;
  return result;
}

function literals(options: DiagnosticOptions | undefined): string[] {
  const result = new Set<string>();
  for (const key of ['knownSecrets', 'sensitiveTexts']) {
    const values = read(options, key);
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value !== 'string' || !value) continue;
      result.add(value);
      result.add(JSON.stringify(value).slice(1, -1));
      // Include common wire encodings; no claim is made about arbitrary encodings/prose.
      const encoded = encodeURIComponent(value);
      result.add(encoded);
      result.add(encodeURIComponent(encoded));
      result.add(encodeURI(value));
      result.add(new URLSearchParams({ v: value }).toString().slice(2));
      result.add(Buffer.from(value).toString('base64'));
      result.add(Buffer.from(value).toString('base64url'));
    }
  }
  return [...result].sort((a, b) => b.length - a.length);
}

/** Encoded literals were matched case-insensitively, but compiling an encoded
 * prompt as a RegExp can exceed V8's pattern limit. Fold ASCII without changing
 * indexes, including hex letters after double-encoded %25 escape prefixes. */
function replaceEncodedLiteral(text: string, secret: string): string {
  const normalize = (value: string) => value.replace(/[A-Z]/gu, match => match.toLowerCase());
  const haystack = normalize(text);
  const needle = normalize(secret);
  let offset = 0; let found: number; let result = '';
  while ((found = haystack.indexOf(needle, offset)) !== -1) {
    result += text.slice(offset, found) + '[REDACTED]';
    offset = found + needle.length;
  }
  return result + text.slice(offset);
}

function redactLiterals(text: string, secrets: readonly string[]): string {
  let value = text;
  for (const secret of secrets) {
    value = value.split(secret).join('[REDACTED]');
    if (secret.includes('%')) {
      value = replaceEncodedLiteral(value, secret);
    }
  }
  return value;
}

function cleanMessage(text: string, secrets: readonly string[] = []): string | undefined {
  // Work on the complete input BEFORE truncation, including values crossing the 1024 boundary.
  // Literal replacement comes first so pattern removal cannot split a known sensitive value.
  let value = redactLiterals(text, secrets)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/giu, '[REDACTED_AUTH]')
    .replace(/\b(?:sk|pk)-(?:proj-)?[A-Za-z0-9_-]{8,}/gu, '[REDACTED_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, '[REDACTED_JWT]')
    .replace(/\b(?:https?|wss?|ftp|file):\/\/[^\s<>"']+/giu, '[REDACTED_URL]')
    .replace(/\b(?:authorization|proxy-authorization|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|passwd|token)\b["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}\]]+)/giu, '[REDACTED_CREDENTIAL]')
    // Nested/ill-formed structured payloads are deliberately removed to the end, not JSON-parsed.
    .replace(/\b(?:body|request|config|prompt|messages|payload|response|input|output|system)\b["']?\s*[:=][\s\S]*/giu, '[REDACTED_CONTENT]');
  for (const secret of secrets) {
    value = value.split(secret).join('[REDACTED]');
    if (secret.includes('%')) {
      value = replaceEncodedLiteral(value, secret);
    }
  }
  value = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, ' ').trim();
  // Avoid ending with half a surrogate pair.
  value = Array.from(value).slice(0, 1024).join('');
  // The public bound is UTF-16 characters as well as Unicode code points.
  if (value.length > 1024) value = value.slice(0, 1024).replace(/[\ud800-\udbff]$/u, '');
  return value || undefined;
}

function valueType(value: unknown): ValueType { return value === null ? null : typeof value; }

/** Messages are redacted best-effort; stacks are deliberately retained verbatim, including sensitive text. */
export function captureDiagnostic(error: unknown, context: DiagnosticContext, options?: DiagnosticOptions): ErrorDiagnostic {
  const result: ErrorDiagnostic = { ...copyContext(context), errorType: 'Unknown' };
  const capture: DiagnosticCapture = {
    version: 1, valueType: valueType(error), isError: false,
    messageType: 'not-read', stackType: 'not-read',
    stackEnabled: read(options, 'includeStack') !== false, completed: false,
  };
  try { capture.isError = error instanceof Error; } catch { capture.isError = 'read-failed'; }
  let step: typeof DIAGNOSTIC_CAPTURE_STEPS[number] = 'secrets';
  const readField = (value: unknown, key: string, rootField?: 'messageType' | 'stackType'): unknown => {
    try {
      const field = value !== null && (typeof value === 'object' || typeof value === 'function')
        ? (value as Record<string, unknown>)[key] : undefined;
      if (rootField) capture[rootField] = valueType(field);
      return field;
    } catch {
      if (rootField) capture[rootField] = 'read-failed';
      capture.failureStep ??= step;
      return undefined;
    }
  };
  try {
    const secrets = literals(options);
    let current = error;
    const visited = new Set<unknown>();
    // Root plus at most three cause links. Do not enumerate or serialize any object.
    for (let depth = 0; depth <= 3 && !visited.has(current); depth++) {
      visited.add(current);
      step = 'error-fields';
      const name = readField(current, 'name');
      if (result.errorType === 'Unknown' && member(name, DIAGNOSTIC_ERROR_TYPES)) result.errorType = name;
      const code = readField(current, 'code');
      if (!result.networkCode && member(code, DIAGNOSTIC_NETWORK_CODES)) result.networkCode = code;
      for (const key of ['status', 'statusCode']) {
        const status = readField(current, key);
        if (result.httpStatus === undefined && typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) result.httpStatus = status;
      }
      const message = typeof current === 'string' ? current : readField(current, 'message', depth === 0 ? 'messageType' : undefined);
      if (depth === 0 && typeof current === 'string') capture.messageType = 'string';
      if (!result.message && typeof message === 'string') {
        step = 'message-clean';
        const cleaned = cleanMessage(message, secrets);
        if (cleaned) result.message = cleaned;
      }
      if (capture.stackEnabled && result.stack === undefined) {
        step = 'stack-read';
        const stack = readField(current, 'stack', depth === 0 ? 'stackType' : undefined);
        if (typeof stack === 'string') result.stack = stack;
      }
      step = 'cause-read';
      current = readField(current, 'cause');
      if (current === undefined || current === null) break;
    }
    capture.completed = true;
  } catch {
    capture.failureStep = step;
    // Message/secret processing must not hide an available original stack.
    // Read only if the root getter was not already visited; never invent a stack.
    if (capture.stackEnabled && capture.stackType === 'not-read') {
      const stack = readField(error, 'stack', 'stackType');
      if (typeof stack === 'string') result.stack = stack;
    }
    // Preserve the partial result and identify the step, never the thrown value.
  }
  if (result.stack === undefined || !capture.completed) result.capture = capture;
  return result;
}

const VALUE_TYPES = ['undefined', 'object', 'boolean', 'number', 'bigint', 'string', 'symbol', 'function'] as const;
function isValueType(value: unknown): value is ValueType { return value === null || member(value, VALUE_TYPES); }
function isFieldReadType(value: unknown): value is FieldReadType {
  return isValueType(value) || value === 'not-read' || value === 'read-failed';
}

function sanitizeCapture(source: unknown): DiagnosticCapture | undefined {
  const version = read(source, 'version');
  const type = read(source, 'valueType');
  const isError = read(source, 'isError');
  const messageType = read(source, 'messageType');
  const stackType = read(source, 'stackType');
  const stackEnabled = read(source, 'stackEnabled');
  const completed = read(source, 'completed');
  if (version !== 1 || !isValueType(type) || (typeof isError !== 'boolean' && isError !== 'read-failed')
    || !isFieldReadType(messageType) || !isFieldReadType(stackType)
    || typeof stackEnabled !== 'boolean' || typeof completed !== 'boolean') return undefined;
  const result: DiagnosticCapture = { version, valueType: type, isError, messageType, stackType, stackEnabled, completed };
  const failureStep = read(source, 'failureStep');
  if (member(failureStep, DIAGNOSTIC_CAPTURE_STEPS)) result.failureStep = failureStep as DiagnosticCapture['failureStep'] & string;
  return result;
}

/** Revalidate at the log boundary; never spread caller details or retain caller object references. */
export function sanitizeDiagnostic(details: ErrorDiagnostic): ErrorDiagnostic | undefined {
  try {
    const phase = read(details, 'phase');
    const errorType = read(details, 'errorType');
    if (!member(phase, DIAGNOSTIC_PHASES) || !member(errorType, DIAGNOSTIC_ERROR_TYPES)
      || typeof read(details, 'cancelled') !== 'boolean' || typeof read(details, 'deadlineExceeded') !== 'boolean') return undefined;
    const result: ErrorDiagnostic = { ...copyContext(details), errorType };
    const networkCode = read(details, 'networkCode');
    if (member(networkCode, DIAGNOSTIC_NETWORK_CODES)) result.networkCode = networkCode;
    const httpStatus = read(details, 'httpStatus');
    if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) result.httpStatus = httpStatus;
    const message = read(details, 'message');
    if (typeof message === 'string') {
      const cleaned = cleanMessage(message);
      if (cleaned) result.message = cleaned;
    }
    const stack = read(details, 'stack');
    // Stack disclosure is intentional; preserve the original string without redaction or truncation.
    if (typeof stack === 'string') result.stack = stack;
    const capture = sanitizeCapture(read(details, 'capture'));
    if (capture && (result.stack === undefined || !capture.completed)) result.capture = capture;
    return result;
  } catch { return undefined; }
}
