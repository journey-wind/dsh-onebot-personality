export type ImageFailurePhase = 'preflight' | 'preparation' | 'pricing' | 'download' | 'decode' | 'attachment-save';

// Exact public/local fixed codes only. Never admit a prefix, message, URL or cause.
// Keep this diagnostic allowlist independent of error classes and their dependency graphs.
const fixedCodes: ReadonlySet<string> = new Set([
  // StageError codes from llm/calls, plus image/quota admission failures.
  'image-capability-unavailable', 'image-pricing-invalid', 'image-pricing-changed',
  'snapshot-route-mismatch', 'input-budget-or-context-unobservable', 'authorization-invalid',
  'cancelled', 'deadline', 'call-budget', 'token-budget', 'dispatch-deferred',
  'quota-request-exceeds-window', 'image-token-budget', 'non-json-input',
  'images-require-router-or-reply', 'provider-or-authorization-error', 'data-after-finish',
  'unexpected-tool-call', 'inconsistent-text-block', 'output-byte-budget', 'incomplete-output',
  'missing-finish-or-empty-output', 'invalid-structured-output',

  // VisionDownloadError codes from vision/download.
  'INVALID_LIMITS', 'INVALID_URL', 'HOST_NOT_ALLOWED', 'UNSAFE_ADDRESS', 'DNS_FAILED',
  'NETWORK', 'HTTP_STATUS', 'REDIRECT', 'TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE',
  'INVALID_IMAGE', 'INVALID_RESPONSE', 'TIMEOUT', 'ABORTED', 'AUTHORIZATION_CHANGED',

  // VisionImageError and unavailable-image status codes from vision/images.
  'invalid-image-or-pixels', 'normalized-image-too-large', 'host-media-type-unavailable',
  'image-processing-busy', 'image-storage-busy', 'attachment-policy-mismatch',
  'message-images-too-large', 'image-deadline', 'too-many-images', 'image-url-unavailable',

  // AttachmentErrorCode from @deepseek-ai/dsh-attachment/lib/types/error.d.ts.
  // INVALID_IMAGE is already present in the downloader group above.
  'TOO_MANY_IMAGES', 'IMAGES_TOO_LARGE', 'UNSUPPORTED_IMAGE_TYPE', 'INVALID_IMAGE_BASE64',
  'IMAGE_TYPE_MISMATCH', 'IMAGE_TOO_LARGE', 'IMAGE_TOO_MANY_PIXELS', 'IMAGE_DIMENSION_TOO_LARGE',
  'INVALID_FILE_BASE64', 'INVALID_ATTACHMENT_REF', 'ATTACHMENT_CORRUPT', 'ATTACHMENT_WRITE_FAILED',
  'ATTACHMENT_NOT_FOUND', 'ATTACHMENT_READ_FAILED', 'ATTACHMENT_PROJECTION_UNSUPPORTED',
  'ATTACHMENT_FILES_UNSUPPORTED',

  // Attachment lifecycle and this helper's fixed fallbacks.
  'vision-attachments-unavailable', 'vision-attachments-revoked',
  'image-preflight-failed', 'image-preparation-failed', 'image-pricing-failed',
  'image-download-failed', 'image-decode-failed', 'attachment-unavailable',
]);

const fallbackCodes: Readonly<Record<ImageFailurePhase, string>> = {
  preflight: 'image-preflight-failed',
  preparation: 'image-preparation-failed',
  pricing: 'image-pricing-failed',
  download: 'image-download-failed',
  decode: 'image-decode-failed',
  'attachment-save': 'attachment-unavailable',
};

/** Diagnostic normalization only: a recognized code proves no identity or authorization. */
export function imageFailureCode(error: unknown, phase: ImageFailurePhase): string {
  try {
    if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
      const code: unknown = (error as { readonly code?: unknown }).code;
      if (typeof code === 'string' && fixedCodes.has(code)) return code;
    }
  } catch { /* A hostile accessor/proxy must not escape or disclose its thrown value. */ }
  return fallbackCodes[phase];
}
