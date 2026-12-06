import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  IMAGE_MEDIA_TYPES,
  MAX_IMAGE_BYTES,
  MAX_TASK_IMAGES,
  detectImageType,
  imageExtension,
  type ArtifactType,
  type ImageMediaType,
  type ImageUpload,
  type TaskAttachment,
} from '@aiteam/shared';
import { config } from '../config.js';
import { getDb } from '../db/index.js';

/**
 * M59 사진 첨부 — where a task's pictures live and who gets to see them.
 *
 * The files sit next to the database (data/attachments/<taskId>/<index>.<ext>),
 * the rows in `task_attachments`. Never in the owner's repository: every stage
 * ends with `git add -A`, and a screenshot committed into someone's project is
 * exactly the kind of surprise this tool must not leave behind overnight.
 */

/** A picture a stage is handed (engine/claude-agent.ts, engine/codex-agent.ts). */
export interface StageImage {
  path: string;
  mediaType: ImageMediaType;
  name: string | null;
  /** Carried over from the task this one continues. */
  inherited: boolean;
}

/** A checked upload, ready to be written. */
export interface DecodedImage {
  bytes: Buffer;
  mediaType: ImageMediaType;
  name: string | null;
}

interface AttachmentRow {
  task_id: string;
  idx: number;
  media_type: string;
  file_name: string;
  name: string | null;
  bytes: number;
  inherited_from: string | null;
  created_at: string;
}

export function attachmentsRoot(): string {
  return join(dirname(config.dbPath), 'attachments');
}

/** Task ids are uuids; anything else never reaches the file system. */
function isSafeTaskId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(id);
}

function taskDir(taskId: string): string {
  return join(attachmentsRoot(), taskId);
}

function rowToAttachment(row: AttachmentRow): TaskAttachment {
  return {
    index: row.idx,
    mediaType: (IMAGE_MEDIA_TYPES as readonly string[]).includes(row.media_type)
      ? (row.media_type as ImageMediaType)
      : 'image/png',
    bytes: row.bytes,
    name: row.name,
    inheritedFrom: row.inherited_from,
    createdAt: row.created_at,
  };
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Turns what the browser sent into checked pictures, or says (in the owner's
 * words) which one is wrong. The bytes decide what a picture is — a renamed
 * PDF or an SVG (which can carry script) is turned away whatever it claims.
 */
export function decodeImageUploads(
  uploads: readonly ImageUpload[],
): { ok: true; images: DecodedImage[] } | { ok: false; error: string } {
  if (uploads.length > MAX_TASK_IMAGES) {
    return { ok: false, error: `사진은 ${MAX_TASK_IMAGES}장까지 붙일 수 있어요` };
  }
  const images: DecodedImage[] = [];
  for (const [i, upload] of uploads.entries()) {
    const which = `${i + 1}번째 사진`;
    const raw = upload.data.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (raw.length === 0 || !BASE64_RE.test(raw)) {
      return { ok: false, error: `${which}을 읽지 못했어요. 다시 붙여 주세요.` };
    }
    // Checked before decoding, so an oversized body is never held twice.
    if (Math.floor((raw.length * 3) / 4) > MAX_IMAGE_BYTES + 2) {
      return { ok: false, error: `${which}이 너무 커요. 한 장에 5MB까지 보낼 수 있어요.` };
    }
    const bytes = Buffer.from(raw, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES) {
      return { ok: false, error: `${which}이 너무 커요. 한 장에 5MB까지 보낼 수 있어요.` };
    }
    const mediaType = detectImageType(bytes);
    if (!mediaType) {
      return { ok: false, error: `${which}은 사진 파일이 아니에요. png·jpg·webp·gif만 붙일 수 있어요.` };
    }
    const name = upload.name?.trim().slice(0, 200) || null;
    images.push({ bytes, mediaType, name });
  }
  return { ok: true, images };
}

/** True when `child` is `parent` or inside it. */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Refuses pictures when the server's attachment folder would sit inside the
 * task's repository where git would pick it up — the one setup (DB_PATH
 * pointed into a project) in which "next to the database" is not "outside the
 * owner's work". Inside but git-ignored (aiteam working on its own checkout,
 * whose data/ is ignored) is fine: `git add -A` never sees it.
 */
export function attachmentsLandInRepo(workspacePath: string): boolean {
  const root = realOrResolved(attachmentsRoot());
  const workspace = realOrResolved(workspacePath);
  if (!isInside(workspace, root)) return false;
  try {
    // Exit 0 = ignored. Asked about a path that may not exist yet, which git allows.
    execFileSync('git', ['check-ignore', '-q', join(root, 'probe.png')], { cwd: workspace, stdio: 'ignore' });
    return false;
  } catch {
    return true;
  }
}

/** The pictures of one task, in order. */
export function listTaskAttachments(taskId: string): TaskAttachment[] {
  const rows = getDb()
    .prepare('SELECT * FROM task_attachments WHERE task_id = ? ORDER BY idx ASC')
    .all(taskId) as AttachmentRow[];
  return rows.map(rowToAttachment);
}

/** Every task's pictures in one query — for the list, which must not ask once per task. */
export function listAttachmentsByTask(): Map<string, TaskAttachment[]> {
  const rows = getDb().prepare('SELECT * FROM task_attachments ORDER BY task_id, idx ASC').all() as AttachmentRow[];
  const out = new Map<string, TaskAttachment[]>();
  for (const row of rows) {
    const list = out.get(row.task_id) ?? [];
    list.push(rowToAttachment(row));
    out.set(row.task_id, list);
  }
  return out;
}

/** A task as the screen gets it: with its pictures, when it has any. */
export function withAttachments<T extends { id: string }>(task: T, byTask?: Map<string, TaskAttachment[]>): T & { attachments?: TaskAttachment[] } {
  const list = byTask ? byTask.get(task.id) : listTaskAttachments(task.id);
  return list && list.length > 0 ? { ...task, attachments: list } : task;
}

/** The file behind GET /api/tasks/:id/attachments/:index, or null when there is no such picture. */
export function attachmentFile(taskId: string, index: number): { path: string; mediaType: ImageMediaType } | null {
  if (!isSafeTaskId(taskId) || !Number.isInteger(index) || index < 0) return null;
  const row = getDb()
    .prepare('SELECT * FROM task_attachments WHERE task_id = ? AND idx = ?')
    .get(taskId, index) as AttachmentRow | undefined;
  if (!row) return null;
  const path = join(taskDir(taskId), row.file_name);
  // file_name is written by this module only; still, nothing outside the task's folder is ever served.
  if (!isInside(taskDir(taskId), path)) return null;
  return { path, mediaType: rowToAttachment(row).mediaType };
}

/** What the engines are handed for a task's stages. */
export function stageImagesOf(taskId: string): StageImage[] {
  if (!isSafeTaskId(taskId)) return [];
  const rows = getDb()
    .prepare('SELECT * FROM task_attachments WHERE task_id = ? ORDER BY idx ASC')
    .all(taskId) as AttachmentRow[];
  return rows.map((row) => ({
    path: join(taskDir(taskId), row.file_name),
    mediaType: rowToAttachment(row).mediaType,
    name: row.name,
    inherited: row.inherited_from != null,
  }));
}

/**
 * Stores a new task's pictures: the owner's new ones first, then — for a
 * follow-up — the ones the earlier task had, as many as still fit under
 * MAX_TASK_IMAGES. All or nothing: a failed write leaves no rows and no folder.
 */
export function saveTaskAttachments(
  taskId: string,
  input: { images?: readonly DecodedImage[]; inheritFrom?: string | null },
): TaskAttachment[] {
  if (!isSafeTaskId(taskId)) throw new Error(`잘못된 작업 번호예요: ${taskId}`);
  const fresh = input.images ?? [];
  const parent = input.inheritFrom && isSafeTaskId(input.inheritFrom) ? input.inheritFrom : null;
  const carried = parent
    ? (getDb()
        .prepare('SELECT * FROM task_attachments WHERE task_id = ? ORDER BY idx ASC')
        .all(parent) as AttachmentRow[]).slice(0, Math.max(0, MAX_TASK_IMAGES - fresh.length))
    : [];
  if (fresh.length === 0 && carried.length === 0) return [];

  const dir = taskDir(taskId);
  const now = new Date().toISOString();
  const insert = getDb().prepare(
    `INSERT INTO task_attachments (task_id, idx, media_type, file_name, name, bytes, inherited_from, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  try {
    mkdirSync(dir, { recursive: true });
    getDb().transaction(() => {
      let idx = 0;
      for (const image of fresh.slice(0, MAX_TASK_IMAGES)) {
        const fileName = `${idx}.${imageExtension(image.mediaType)}`;
        writeFileSync(join(dir, fileName), image.bytes);
        insert.run(taskId, idx, image.mediaType, fileName, image.name, image.bytes.length, null, now);
        idx += 1;
      }
      for (const row of carried) {
        const type = rowToAttachment(row).mediaType;
        const fileName = `${idx}.${imageExtension(type)}`;
        copyFileSync(join(taskDir(parent!), row.file_name), join(dir, fileName));
        insert.run(taskId, idx, type, fileName, row.name, row.bytes, row.inherited_from ?? parent, now);
        idx += 1;
      }
    })();
  } catch (err) {
    removeTaskAttachments(taskId);
    throw err;
  }
  return listTaskAttachments(taskId);
}

/** Drops a task's pictures — rows and files. Called whenever a task row is deleted. */
export function removeTaskAttachments(taskId: string): void {
  if (!isSafeTaskId(taskId)) return;
  getDb().prepare('DELETE FROM task_attachments WHERE task_id = ?').run(taskId);
  try {
    rmSync(taskDir(taskId), { recursive: true, force: true });
  } catch (err) {
    console.warn(`[attachments] 작업 ${taskId}의 사진 폴더를 지우지 못했어요: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Which stages are shown the pictures (by what they produce, so a stage added
 * later is decided by its job, not its name). Every picture is ~1–2k input
 * tokens on every stage it goes to, so only the stages whose work is to
 * understand the ask, build it, or judge it against the ask get them:
 *
 * - plan (기획자): what is wrong on that screen, what the design asks for.
 * - design (디자이너): the reference to match.
 * - diff / ui-diff (화면·서버·빌드 담당): the thing to build or fix.
 * - rework (다시 고치기): fixes against review findings that refer to the picture.
 * - test-result (QA): checks the result against what was shown.
 * - review (팀장): judges whether it matches what was asked.
 *
 * Left out: security-review (reads the change for attack surface — a screenshot
 * adds nothing), test-fix (works from the failing test output), direction
 * (CEO judges direction from the reports). They are told pictures exist and
 * to go by the earlier reports.
 */
export const STAGES_THAT_SEE_IMAGES: ReadonlySet<ArtifactType> = new Set<ArtifactType>([
  'plan',
  'design',
  'diff',
  'ui-diff',
  'rework',
  'test-result',
  'review',
]);

export function stageSeesImages(produces: ArtifactType): boolean {
  return STAGES_THAT_SEE_IMAGES.has(produces);
}

/** The prompt's line about the pictures — so a stage knows they exist even when it is not shown them. */
export function renderImageNote(images: readonly StageImage[], shown: boolean): string {
  if (images.length === 0) return '';
  const inherited = images.filter((i) => i.inherited).length;
  const carried = inherited > 0 ? ` 그중 ${inherited}장은 이어서 하는 이전 작업에 붙어 있던 사진이에요.` : '';
  const names = images
    .map((img, i) => `${i + 1}. ${img.name ?? '이름 없는 사진'}${img.inherited ? ' (이전 작업)' : ''}`)
    .join('\n');
  return shown
    ? [
        '## 첨부 사진',
        `사장님이 사진 ${images.length}장을 함께 보냈어요. 이 메시지에 순서대로 붙어 있으니 직접 보고 판단하세요 — 버그 화면이면 무엇이 잘못 보이는지, 디자인이면 무엇을 맞춰야 하는지.${carried}`,
        names,
      ].join('\n')
    : [
        '## 첨부 사진',
        `사장님이 사진 ${images.length}장을 보냈지만 이 단계에는 넣지 않았어요. 사진 내용은 앞 단계 보고를 따르세요.${carried}`,
      ].join('\n');
}
