import { Buffer } from 'node:buffer';
import type { AttachmentStore, ImageMediaType, SaveImageAttachment } from '@deepseek-ai/dsh-attachment';
import type { ImageBlock } from '@deepseek-ai/dsh-llm';
import type { PluginConfig } from '../config.js';
import type { ImageCandidate } from '../onebot/protocol.js';
import { abortable } from '../llm/calls.js';
import { downloadImage } from './download.js';
import { imageFailureCode } from './failures.js';
import type { ImageFailurePhase } from './failures.js';

export type VisionAttachments = Pick<AttachmentStore, 'imageLimits' | 'saveImage' | 'readImageRequest'>;
export interface ImageReadStatus {
  index: number;
  state: 'ready' | 'unavailable';
  code: string;
  firstFrameOnly?: boolean;
}
export interface PreparedVision { images: readonly ImageBlock[]; status: readonly ImageReadStatus[] }
export interface VisionReadContext {
  signal: AbortSignal;
  deadlineAt: number;
  authorize: () => Promise<void>;
  check: () => void;
}
export class VisionImageError extends Error {
  override readonly name = 'VisionImageError';
  constructor(readonly code: string) { super(code); }
}

function animatedPng(data: Uint8Array): boolean {
  // libvips may expose an APNG as a single PNG page. Read only bounded container chunks;
  // actual pixel validation still belongs to the full sharp decode below.
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return false;
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    if (kind === 'acTL' && length === 8) return bytes.readUInt32BE(offset + 8) > 1;
    if (kind === 'IDAT' || kind === 'IEND') return false;
    offset += length + 12;
  }
  return false;
}

/** Fully decode just the first frame, enforce original pixel limits, orient/resize and remove metadata. */
export async function normalizeVisionImage(input: SaveImageAttachment, config: PluginConfig['vision'], signal: AbortSignal,
  originalMaxDimension = 65_535, check: () => void = () => {}): Promise<SaveImageAttachment & { firstFrameOnly?: true }> {
  signal.throwIfAborted(); check();
  const { default: sharp } = await import('sharp');
  signal.throwIfAborted(); check();
  const decoder = sharp(input.data, { failOn: 'error', limitInputPixels: config.maxPixels, page: 0, pages: 1 });
  const cancel = () => { decoder.destroy(); };
  signal.throwIfAborted(); signal.addEventListener('abort', cancel, { once: true });
  try {
    const meta = await decoder.metadata();
    signal.throwIfAborted(); check();
    const formats: Record<string, ImageMediaType> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
    const height = meta.pageHeight ?? meta.height;
    if (formats[meta.format] !== input.mediaType || !meta.width || !height || meta.width * height > config.maxPixels
      || Math.max(meta.width, height) > originalMaxDimension) {
      throw new VisionImageError('invalid-image-or-pixels');
    }
    // png() fully decodes pixels; metadata() alone is never considered validation.
    const data = await decoder.rotate().resize({ width: config.maxDimension, height: config.maxDimension,
      fit: 'inside', withoutEnlargement: true }).toColourspace('srgb').png().toBuffer();
    signal.throwIfAborted(); check();
    if (data.length > config.maxImageBytes) throw new VisionImageError('normalized-image-too-large');
    return { data, mediaType: 'image/png', ...((meta.pages ?? 1) > 1 || (input.mediaType === 'image/png' && animatedPng(input.data)) ? { firstFrameOnly: true } : {}) };
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof VisionImageError) throw error;
    throw new VisionImageError('invalid-image-or-pixels');
  } finally { signal.removeEventListener('abort', cancel); decoder.destroy(); }
}

/** Preserve settlement caps across configuration-driven Session replacement. */
let pendingNative = 0;
let pendingHost = 0;

/** Optional native image capability; no private Host store access or provider HTTP calls. */
export class CurrentMessageImages {
  constructor(private readonly attachments: VisionAttachments, private readonly download: typeof downloadImage = downloadImage) {}

  async prepare(candidates: readonly ImageCandidate[], config: PluginConfig['vision'], ctx: VisionReadContext): Promise<PreparedVision> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    ctx.signal.addEventListener('abort', cancel, { once: true });
    if (ctx.signal.aborted) cancel();
    const timer = setTimeout(cancel, Math.max(1, Math.min(config.timeoutMs, ctx.deadlineAt - Date.now())));
    const signal = controller.signal;
    const check = () => { ctx.check(); signal.throwIfAborted(); };
    const authorize = async () => { check(); await abortable(ctx.authorize(), signal); check(); };
    const images: ImageBlock[] = []; const status: ImageReadStatus[] = [];
    let remainingBytes = Math.min(config.maxMessageBytes, this.attachments.imageLimits.maxMessageImageBytes);
    const effective = { ...config,
      maxImageBytes: Math.min(config.maxImageBytes, this.attachments.imageLimits.maxImageBytes),
      maxPixels: Math.min(config.maxPixels, this.attachments.imageLimits.maxImagePixels),
      maxDimension: Math.min(config.maxDimension, this.attachments.imageLimits.maxImageDimension),
    };
    let storedBytes = 0;
    try {
      for (const candidate of candidates) {
        ctx.check(); ctx.signal.throwIfAborted();
        if (signal.aborted || Date.now() >= ctx.deadlineAt) {
          status.push({ index: candidate.index, state: 'unavailable', code: 'image-deadline' }); continue;
        }
        if (candidate.index > Math.min(config.maxImages, this.attachments.imageLimits.maxImagesPerMessage)) {
          status.push({ index: candidate.index, state: 'unavailable', code: 'too-many-images' }); continue;
        }
        if (!candidate.url || remainingBytes <= 0) {
          status.push({ index: candidate.index, state: 'unavailable', code: candidate.url ? 'message-images-too-large' : 'image-url-unavailable' }); continue;
        }
        await authorize();
        const allowance = Math.min(config.maxImageBytes, remainingBytes, this.attachments.imageLimits.maxImageBytes);
        // Failed streams consume their worst-case reservation as the received count is not observable.
        remainingBytes -= allowance;
        let failurePhase: ImageFailurePhase = 'download';
        try {
          const input = await this.download(candidate.url, { ...config, maxImageBytes: allowance }, signal, check);
          remainingBytes += allowance - input.data.byteLength;
          failurePhase = 'decode';
          await authorize();
          // A cancelled native operation may still settle: retain its slot until actual settlement.
          if (!this.attachments.imageLimits.mediaTypes.includes(input.mediaType)) throw new VisionImageError('host-media-type-unavailable');
          if (pendingNative >= 2) throw new VisionImageError('image-processing-busy');
          pendingNative++;
          const native = normalizeVisionImage(input, effective, signal, this.attachments.imageLimits.maxImageDimension, check);
          void native.then(() => { pendingNative--; }, () => { pendingNative--; });
          const normalized = await abortable(native, signal);
          check();
          if (storedBytes + normalized.data.byteLength > Math.min(config.maxMessageBytes, this.attachments.imageLimits.maxMessageImageBytes)) {
            throw new VisionImageError('message-images-too-large');
          }
          await authorize();
          failurePhase = 'attachment-save';
          // saveImage is intentionally allowed to persist; privacy confirmation explains Host retention.
          // Its interface has no cancellation: reauthorize on settlement, never use a late result.
          if (pendingHost >= 2) throw new VisionImageError('image-storage-busy');
          pendingHost++;
          const saving = Promise.resolve().then(() => { check(); return this.attachments.saveImage({ data: normalized.data, mediaType: normalized.mediaType }); });
          void saving.then(() => { pendingHost--; }, () => { pendingHost--; });
          const attachment = await abortable(saving, signal);
          await authorize();
          if (![attachment.bytes, attachment.width, attachment.height].every(n => Number.isSafeInteger(n) && n > 0)
            || attachment.bytes > effective.maxImageBytes || attachment.width > effective.maxDimension || attachment.height > effective.maxDimension
            || attachment.width * attachment.height > effective.maxPixels) throw new VisionImageError('attachment-policy-mismatch');
          if (storedBytes + attachment.bytes > Math.min(config.maxMessageBytes, this.attachments.imageLimits.maxMessageImageBytes)) {
            throw new VisionImageError('message-images-too-large');
          }
          storedBytes += attachment.bytes;
          images.push({ type: 'image', attachment });
          status.push({ index: candidate.index, state: 'ready', code: 'image-ready', ...(normalized.firstFrameOnly ? { firstFrameOnly: true } : {}) });
        } catch (error) {
          // Authorization/owner/config failures must escape even when a network/codec operation also failed.
          ctx.check(); ctx.signal.throwIfAborted();
          const code = signal.aborted ? 'image-deadline' : imageFailureCode(error, failurePhase);
          status.push({ index: candidate.index, state: 'unavailable', code });
        }
      }
      return { images, status };
    } finally { clearTimeout(timer); ctx.signal.removeEventListener('abort', cancel); }
  }
}
