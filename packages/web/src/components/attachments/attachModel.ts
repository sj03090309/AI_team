import {
  IMAGE_MEDIA_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  MAX_TASK_IMAGES,
  photoCountLabel,
  type ImageMediaType,
  type ImageUpload,
  type TaskAttachment,
} from '@aiteam/shared';

/*
 * M59 사진 첨부, the browser side: which files can be attached, how big they
 * become, what the owner is told. Pure, so it is tested without a browser —
 * the canvas work is in imagePrep.ts.
 */

/** A picture ready to send: shrunk, re-encoded, and kept as a data URL for its thumbnail. */
export interface PreparedImage {
  id: string;
  name: string;
  mediaType: ImageMediaType;
  /** `data:<type>;base64,...` — the thumbnail's src (the page's CSP allows data: images) and what is sent. */
  dataUrl: string;
  bytes: number;
}

/** What the file input's `accept` says. */
export const ACCEPT_ATTR = IMAGE_MEDIA_TYPES.join(',');

export function isAcceptedType(type: string): type is ImageMediaType {
  return (IMAGE_MEDIA_TYPES as readonly string[]).includes(type);
}

/**
 * Of the files the owner dropped, pasted or picked: the ones to prepare, and
 * what to say about the rest. Room is what is left of MAX_TASK_IMAGES.
 */
export function pickFiles<F extends { type: string }>(
  files: readonly F[],
  have: number,
): { take: F[]; message: string | null } {
  const images = files.filter((f) => isAcceptedType(f.type));
  const room = Math.max(0, MAX_TASK_IMAGES - have);
  const take = images.slice(0, room);
  const notes: string[] = [];
  if (images.length < files.length) notes.push('png·jpg·webp·gif 사진만 붙일 수 있어요.');
  if (images.length > room) notes.push(`사진은 ${MAX_TASK_IMAGES}장까지 붙일 수 있어요.`);
  return { take, message: notes.length > 0 ? notes.join(' ') : null };
}

/** The size to draw a picture at: the long side down to MAX_IMAGE_EDGE, never up. */
export function scaledSize(width: number, height: number, maxEdge = MAX_IMAGE_EDGE): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= maxEdge || long <= 0) return { width, height };
  const k = maxEdge / long;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** Bytes a base64 string decodes to (without decoding it). */
export function base64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

/** The base64 part of a data URL. */
export function base64Of(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma === -1 ? dataUrl : dataUrl.slice(comma + 1);
}

export function fitsSizeLimit(bytes: number): boolean {
  return bytes <= MAX_IMAGE_BYTES;
}

export function tooBigMessage(name: string): string {
  return `“${name}”은 줄여도 5MB가 넘어서 붙이지 못했어요.`;
}

export function unreadableMessage(name: string): string {
  return `“${name}”을 사진으로 읽지 못했어요. 다른 파일로 다시 해 보세요.`;
}

/** The request body's `images` — undefined when there are none, so a plain task looks as it always did. */
export function toUploads(images: readonly PreparedImage[]): ImageUpload[] | undefined {
  if (images.length === 0) return undefined;
  return images.map((img) => ({ data: base64Of(img.dataUrl), mediaType: img.mediaType, name: img.name }));
}

/**
 * Why the pictures can't go with this card as it is set, or null. A schedule
 * would have to keep them for every run, and one picture set can't be split
 * across lines — the server says the same.
 */
export function attachBlockReason(opts: { count: number; scheduling: boolean; splitLines: boolean }): string | null {
  if (opts.count === 0) return null;
  if (opts.scheduling) return '예약 작업에는 아직 사진을 붙일 수 없어요. 사진을 빼거나 “지금 맡기기”로 보내 주세요.';
  if (opts.splitLines) return '사진은 한 번에 하나씩 맡길 때만 붙일 수 있어요. 자세한 설정에서 “한 줄에 하나씩”을 꺼 주세요.';
  return null;
}

/** "1.2MB" / "340KB" — next to a thumbnail. */
export function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

/** The hint under the attach button. */
export function attachHint(count: number, pasteKey: string): string {
  return count >= MAX_TASK_IMAGES
    ? `${MAX_TASK_IMAGES}장을 다 붙였어요.`
    : `${pasteKey}+V로 붙여넣거나 끌어다 놓아도 돼요 · ${MAX_TASK_IMAGES}장까지`;
}

/** The list card's small mark: "사진 2장", or nothing. */
export function photoMark(task: { attachments?: readonly TaskAttachment[] }): string | null {
  const n = task.attachments?.length ?? 0;
  return n > 0 ? photoCountLabel(n) : null;
}

/** The detail's caption for the pictures, saying which came from the earlier task. */
export function attachmentsCaption(list: readonly TaskAttachment[]): string {
  const carried = list.filter((a) => a.inheritedFrom != null).length;
  const base = `붙인 ${photoCountLabel(list.length)}`;
  if (carried === 0) return base;
  return carried === list.length ? `${base} · 모두 이전 작업에서 이어받았어요` : `${base} · ${carried}장은 이전 작업에서 이어받았어요`;
}

/** The follow-up box's line about the earlier task's pictures. */
export function inheritLabel(count: number): string {
  return `이전 작업의 ${photoCountLabel(count)}도 함께 보내기`;
}
