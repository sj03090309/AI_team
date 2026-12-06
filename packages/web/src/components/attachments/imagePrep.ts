import { detectImageType, type ImageMediaType } from '@aiteam/shared';
import {
  base64Bytes,
  base64Of,
  fitsSizeLimit,
  isAcceptedType,
  scaledSize,
  tooBigMessage,
  unreadableMessage,
  type PreparedImage,
} from './attachModel';

/*
 * The canvas half of 사진 첨부 (M59): every picture except a GIF is drawn again
 * at most MAX_IMAGE_EDGE on its long side and re-encoded. Re-encoding also
 * drops what the file carried besides pixels — a phone photo's location, for
 * one — which the team has no use for. A GIF keeps its frames and is only
 * checked for size. No library: the browser's own canvas does it.
 */

let seq = 0;

function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** What the bytes are — the browser's `type` can be empty or wrong for a pasted file. */
async function sniff(file: Blob): Promise<ImageMediaType | null> {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  return detectImageType(head);
}

async function draw(file: Blob): Promise<HTMLCanvasElement> {
  // createImageBitmap reads the file without an <img> (blob: URLs are not
  // allowed by the page's CSP) and applies the photo's own rotation.
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = scaledSize(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas;
  } finally {
    bitmap.close();
  }
}

/** A JPEG on white — the fallback when a lossless PNG is still over the limit. */
function flattenToJpeg(source: HTMLCanvasElement): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0);
  return toBlob(canvas, 'image/jpeg', 0.88);
}

/**
 * One file → a picture ready to send, or the sentence that says why not.
 * Never throws: whatever goes wrong comes back as words for the owner.
 */
export async function prepareImage(file: File): Promise<{ ok: true; image: PreparedImage } | { ok: false; message: string }> {
  const name = file.name || '붙여넣은 사진';
  try {
    const type = (await sniff(file)) ?? (isAcceptedType(file.type) ? file.type : null);
    if (!type) return { ok: false, message: unreadableMessage(name) };

    let blob: Blob | null;
    let outType: ImageMediaType = type;
    if (type === 'image/gif') {
      blob = file;
    } else {
      const canvas = await draw(file);
      blob = await toBlob(canvas, type, type === 'image/png' ? undefined : 0.9);
      // Some browsers can't write webp and hand back a PNG instead: go by what came out.
      outType = blob && isAcceptedType(blob.type) ? blob.type : type;
      if (blob && !fitsSizeLimit(blob.size)) {
        const smaller = await flattenToJpeg(canvas);
        if (smaller && smaller.size < blob.size) {
          blob = smaller;
          outType = 'image/jpeg';
        }
      }
    }
    if (!blob) return { ok: false, message: unreadableMessage(name) };
    if (!fitsSizeLimit(blob.size)) return { ok: false, message: tooBigMessage(name) };

    const raw = await readDataUrl(blob);
    const dataUrl = `data:${outType};base64,${base64Of(raw)}`;
    seq += 1;
    return { ok: true, image: { id: `img-${Date.now()}-${seq}`, name, mediaType: outType, dataUrl, bytes: base64Bytes(base64Of(raw)) } };
  } catch {
    return { ok: false, message: unreadableMessage(name) };
  }
}
