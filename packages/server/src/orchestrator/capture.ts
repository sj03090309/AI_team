import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CAPTURE_KINDS,
  checkPreviewUrl,
  checkWorkspaceCommand,
  type CaptureKind,
  type RunCapture,
  type WorkspaceSettingsFields,
} from '@aiteam/shared';
import { config } from '../config.js';
import { realProcDeps, type ProcDeps } from './owner-commands.js';

/**
 * M56 ⑥ 실행 화면 전/후 캡처: when a folder has a preview command + address,
 * start the app, wait for it to answer, photograph it with the system's
 * Chrome (headless), and stop it again — once right before a fresh run's
 * first stage ("before") and once after the pipeline finishes ("after").
 *
 * A capture is a nice-to-have on top of the run, never part of it: every
 * failure (no browser, port taken, app never answers, screenshot crashes) is a
 * console warning and nothing else, and every wait is bounded.
 */

/** How long the preview gets to start answering. */
export const PREVIEW_READY_TIMEOUT_MS = 90_000;
const PREVIEW_POLL_MS = 500;
/** How long one headless screenshot may take. */
const SCREENSHOT_TIMEOUT_MS = 40_000;

/** Where browsers live, most likely first. AITEAM_CAPTURE_BROWSER overrides. */
export function browserCandidates(home = homedir()): string[] {
  const apps = [
    'Google Chrome.app/Contents/MacOS/Google Chrome',
    'Chromium.app/Contents/MacOS/Chromium',
    'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ];
  return [
    ...apps.map((a) => `/Applications/${a}`),
    ...apps.map((a) => join(home, 'Applications', a)),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
}

/** The first browser that exists, or null. Pure apart from `exists`. */
export function pickBrowser(
  candidates: readonly string[],
  exists: (path: string) => boolean,
  override = process.env.AITEAM_CAPTURE_BROWSER,
): string | null {
  if (override && exists(override)) return override;
  return candidates.find((c) => exists(c)) ?? null;
}

/** Headless Chrome arguments for one screenshot. Arguments, never a shell line. */
export function screenshotArgs(url: string, file: string, profileDir: string): string[] {
  return [
    '--headless=new',
    `--screenshot=${file}`,
    '--window-size=1280,800',
    '--hide-scrollbars',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    // Its own throwaway profile: never the owner's, never shared with their open Chrome.
    `--user-data-dir=${profileDir}`,
    // Lets a page that renders after load (an SPA fetching data) settle first.
    '--virtual-time-budget=2000',
    url,
  ];
}

/** Whether a folder's settings ask for captures at all — and are well-formed. */
export function previewConfigured(settings: Pick<WorkspaceSettingsFields, 'previewCommand' | 'previewUrl'>): boolean {
  const cmd = settings.previewCommand.trim();
  const url = settings.previewUrl.trim();
  return cmd !== '' && url !== '' && checkWorkspaceCommand(cmd) === null && checkPreviewUrl(url) === null;
}

export function captureEnabled(): boolean {
  return process.env.AITEAM_CAPTURE !== '0';
}

/** Run ids are uuids; anything else never reaches the file system. */
export function isSafeRunId(runId: string): boolean {
  return /^[A-Za-z0-9_-]{1,80}$/.test(runId);
}

export function capturesRoot(): string {
  return join(dirname(config.dbPath), 'captures');
}

/** Absolute path of one capture image, or null for an id/kind that can't be one. */
export function capturePath(runId: string, kind: string): string | null {
  if (!isSafeRunId(runId) || !(CAPTURE_KINDS as readonly string[]).includes(kind)) return null;
  return join(capturesRoot(), runId, `${kind}.png`);
}

/** The captures a run has, before first. */
export function listRunCaptures(runId: string): RunCapture[] {
  const out: RunCapture[] = [];
  for (const kind of CAPTURE_KINDS) {
    const file = capturePath(runId, kind);
    if (!file) continue;
    try {
      const st = statSync(file);
      if (st.isFile() && st.size > 0) out.push({ kind, capturedAt: st.mtime.toISOString() });
    } catch {
      /* not captured */
    }
  }
  return out;
}

// Two isolated tasks of one folder share its preview address; their captures
// must take turns or one would photograph the other's server.
const urlLocks = new Map<string, Promise<unknown>>();
function withUrlLock<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const prev = urlLocks.get(url) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  urlLocks.set(url, settled);
  void settled.then(() => {
    if (urlLocks.get(url) === settled) urlLocks.delete(url);
  });
  return next;
}

export interface CaptureParams {
  runId: string;
  kind: CaptureKind;
  /** The folder the run works in (a task's worktree, when isolated). */
  cwd: string;
  previewCommand: string;
  previewUrl: string;
  deps?: ProcDeps;
  /** Test knob; defaults to PREVIEW_READY_TIMEOUT_MS. */
  readyTimeoutMs?: number;
}

export type CaptureOutcome = { ok: true; file: string } | { ok: false; reason: string };

/**
 * Starts the preview, waits for it, photographs it, stops it. Never throws;
 * the reason comes back for the log.
 */
export function captureRunScreen(params: CaptureParams): Promise<CaptureOutcome> {
  return withUrlLock(params.previewUrl.trim(), () => captureUnlocked(params)).catch((err: unknown) => ({
    ok: false as const,
    reason: err instanceof Error ? err.message : String(err),
  }));
}

async function captureUnlocked(params: CaptureParams): Promise<CaptureOutcome> {
  const deps = params.deps ?? realProcDeps;
  const url = params.previewUrl.trim();
  const command = params.previewCommand.trim();
  const target = capturePath(params.runId, params.kind);
  if (!target) return { ok: false, reason: '잘못된 실행 번호예요' };
  if (!previewConfigured({ previewCommand: command, previewUrl: url })) {
    return { ok: false, reason: '미리보기 설정이 비었거나 올바르지 않아요' };
  }

  const browser = pickBrowser(browserCandidates(), deps.exists);
  if (!browser) return { ok: false, reason: 'Chrome·Chromium·Edge를 찾지 못했어요' };

  // Something already answering there would be photographed instead of this
  // run's app — and our own server could not take the port anyway.
  if (await deps.probe(url)) {
    return { ok: false, reason: `${url}에서 이미 다른 프로그램이 응답하고 있어요` };
  }

  const proc = deps.startShell(command, params.cwd);
  try {
    const deadline = Date.now() + (params.readyTimeoutMs ?? PREVIEW_READY_TIMEOUT_MS);
    let ready = false;
    while (Date.now() < deadline) {
      if (await deps.probe(url)) {
        ready = true;
        break;
      }
      if (proc.exited()) {
        return { ok: false, reason: `미리보기 명령이 먼저 끝나 버렸어요 — ${proc.output().slice(-300).trim()}` };
      }
      await deps.sleep(PREVIEW_POLL_MS);
    }
    if (!ready) return { ok: false, reason: `${url}이(가) 제한 시간 안에 응답하지 않았어요` };

    mkdirSync(dirname(target), { recursive: true });
    const tmpFile = `${target}.tmp.png`;
    const profile = mkdtempSync(join(tmpdir(), 'aiteam-shot-'));
    try {
      const shot = await deps.runFile(browser, screenshotArgs(url, tmpFile, profile), SCREENSHOT_TIMEOUT_MS);
      let size = 0;
      try {
        size = statSync(tmpFile).size;
      } catch {
        /* no file */
      }
      if (size === 0) {
        const why = shot.timedOut ? '시간 초과' : shot.error ?? `종료 코드 ${shot.code}`;
        return { ok: false, reason: `화면을 찍지 못했어요 (${why})` };
      }
      renameSync(tmpFile, target);
      return { ok: true, file: target };
    } finally {
      rmSync(profile, { recursive: true, force: true });
      rmSync(tmpFile, { force: true });
    }
  } finally {
    await proc.stop();
  }
}

/**
 * The pipeline's entry point: capture when the folder asks for it and the
 * switch is on, log the outcome, never throw.
 */
export async function maybeCaptureRunScreen(
  params: Omit<CaptureParams, 'previewCommand' | 'previewUrl'> & { settings: WorkspaceSettingsFields },
): Promise<void> {
  if (!captureEnabled() || !previewConfigured(params.settings)) return;
  const label = params.kind === 'before' ? '전' : '후';
  try {
    const outcome = await captureRunScreen({
      ...params,
      previewCommand: params.settings.previewCommand,
      previewUrl: params.settings.previewUrl,
    });
    if (outcome.ok) {
      console.log(`[capture] run ${params.runId.slice(0, 8)}: 화면 ${label} 캡처 저장 — ${outcome.file}`);
    } else {
      console.warn(`[capture] run ${params.runId.slice(0, 8)}: 화면 ${label} 캡처를 건너뛰었어요 — ${outcome.reason}`);
    }
  } catch (err) {
    console.warn(`[capture] run ${params.runId.slice(0, 8)}: 화면 ${label} 캡처 중 오류 — ${err instanceof Error ? err.message : String(err)}`);
  }
}
