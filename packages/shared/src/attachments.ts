import { z } from 'zod';

/**
 * M59 사진 첨부: pictures the owner hands over with a task — a screen that is
 * broken, a design to match. The browser shrinks them before sending (long
 * side ≤ MAX_IMAGE_EDGE, GIFs as they are), the server checks what the bytes
 * really are and keeps them in its own data folder (never in the owner's
 * repository), and the stages that need to see them get them as images.
 */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/** How many pictures one task may carry, inherited ones included. */
export const MAX_TASK_IMAGES = 5;
/** Per picture, after the browser has shrunk it. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** The browser scales the long side down to this (GIFs excepted — they keep their size). */
export const MAX_IMAGE_EDGE = 2000;

/**
 * Body limit for the routes that take pictures: five at the cap, as base64
 * (4/3 of the bytes), plus room for the rest of the request.
 */
export const ATTACHMENT_BODY_LIMIT = Math.ceil((MAX_TASK_IMAGES * MAX_IMAGE_BYTES * 4) / 3) + 512 * 1024;

/**
 * One picture as it travels in a request: base64 bytes (a `data:` prefix is
 * fine), and its file name. Kept loose on purpose — the server's own check
 * (count, bytes, type) is what says, in plain words, which picture is wrong.
 */
export const imageUploadSchema = z.object({
  data: z.string(),
  /** What the browser thinks it is. Only a hint — the server reads the bytes. */
  mediaType: z.string().optional(),
  name: z.string().max(200).optional(),
});
export type ImageUpload = z.infer<typeof imageUploadSchema>;

/** The count (MAX_TASK_IMAGES) is checked by the server with the rest, so the refusal reads the same. */
export const imageUploadsSchema = z.array(imageUploadSchema);

/** A picture a task carries, as the screen sees it. The bytes are at GET /api/tasks/:id/attachments/:index. */
export interface TaskAttachment {
  /** 0-based, in the order they were attached. */
  index: number;
  mediaType: ImageMediaType;
  bytes: number;
  /** The owner's file name, when the browser had one. */
  name: string | null;
  /** Set when a follow-up carried this picture over from the task it continues. */
  inheritedFrom: string | null;
  createdAt: string;
}

/**
 * What the bytes actually are, by their first bytes ("magic numbers") — never
 * by the name or the type the browser claimed. null = not one of the four.
 */
export function detectImageType(bytes: Uint8Array): ImageMediaType | null {
  const at = (i: number, ...want: number[]) => want.every((b, k) => bytes[i + k] === b);
  if (bytes.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (bytes.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  // "GIF87a" / "GIF89a"
  if (bytes.length >= 6 && at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  // "RIFF" <size> "WEBP"
  if (bytes.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** File extension the server stores a picture under. */
export function imageExtension(type: ImageMediaType): string {
  return type === 'image/jpeg' ? 'jpg' : type.slice('image/'.length);
}

/** "사진 2장" — how a task's pictures are counted on screen. */
export function photoCountLabel(count: number): string {
  return `사진 ${count}장`;
}
