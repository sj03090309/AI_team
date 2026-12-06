import { useEffect, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import type { WorkspaceSettingsView } from '@aiteam/shared';
import { getWorkspaceSettings, saveWorkspaceSettings } from '../../api/client';
import {
  folderTitle,
  formErrors,
  formFromView,
  guidesNote,
  healthLine,
  isFormDirty,
  normalizeForm,
  rulesCounter,
  testCommandWarning,
  type FolderSettingsForm,
  type HealthLine,
} from './folderSettingsModel';

const HEALTH_COLOR: Record<HealthLine['tone'], string> = {
  ok: 'var(--ok)',
  danger: 'var(--danger)',
  warn: 'var(--warn)',
  muted: 'var(--text-3)',
};

/** Which folder's settings are open, if any (M56 ⑨). Opened from the folder tabs and the ⌘K palette. */
export const useFolderSettings = create<{ path: string | null; open: (path: string) => void; close: () => void }>(
  (set) => ({
    path: null,
    open: (path) => set({ path }),
    close: () => set({ path: null }),
  }),
);

/** Mounted once; the dialog exists only while a folder is open, so every opening starts fresh. */
export function FolderSettingsDialog() {
  const path = useFolderSettings((s) => s.path);
  return path ? <SettingsDialog key={path} path={path} /> : null;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href]';

function SettingsDialog({ path }: { path: string }) {
  const close = useFolderSettings((s) => s.close);
  const [view, setView] = useState<WorkspaceSettingsView | null>(null);
  const [form, setForm] = useState<FolderSettingsForm>(() => formFromView(null));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    let cancelled = false;
    getWorkspaceSettings(path).then(
      (v) => {
        if (cancelled) return;
        setView(v);
        setForm(formFromView(v));
      },
      (err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path]);

  // Focus in, focus back out; Esc closes; Tab stays inside; the main screen's
  // single-key shortcuts must not fire while typing here.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = dialogRef.current;
    root?.focus({ preventScroll: true });
    function onKey(e: KeyboardEvent) {
      e.stopPropagation();
      if (!root) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const errors = formErrors(form);
  const hasErrors = Object.keys(errors).length > 0;
  const savedForm = formFromView(view);
  const dirty = isFormDirty(form, savedForm);
  const counter = rulesCounter(form.rules);
  const testWarning = testCommandWarning(view, normalizeForm(form).testCommand !== savedForm.testCommand);
  const health = healthLine(view?.health);

  function set<K extends keyof FolderSettingsForm>(key: K, value: string) {
    setForm((f) => ({ ...f, [key]: value }));
    setSavedAt(null);
    setSaveError(null);
  }

  async function save() {
    if (!view || hasErrors || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveWorkspaceSettings({ path, ...normalizeForm(form) });
      setView(next);
      setForm(formFromView(next));
      setSavedAt(next.settings.updatedAt);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="anim-backdrop fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-3 py-[6vh]"
      style={{ background: 'rgba(5, 8, 9, 0.66)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-settings-title"
        tabIndex={-1}
        className="panel anim-rise flex w-full max-w-[640px] flex-col outline-none"
        style={{ boxShadow: 'var(--elev-2)' }}
      >
        <div className="flex items-start gap-3 px-4 py-3" style={{ borderBottom: '1px solid var(--line)' }}>
          <div className="min-w-0 flex-1">
            <h3 id="folder-settings-title" className="text-[14px] font-bold" style={{ color: 'var(--text-1)' }}>
              폴더 설정 · {folderTitle(path)}
            </h3>
            <p className="mt-0.5 truncate font-mono text-[12px]" style={{ color: 'var(--text-3)' }} title={path}>
              {path}
            </p>
          </div>
          <button type="button" className="term-btn shrink-0" onClick={close}>
            <kbd className="kbd">esc</kbd> 닫기
          </button>
        </div>

        {loadError ? (
          <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
            {loadError}
          </p>
        ) : !view ? (
          <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--text-3)' }} role="status">
            불러오는 중이에요…
          </p>
        ) : (
          <form
            className="flex flex-col gap-4 px-4 py-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <Field
              id="fs-setup"
              label="준비 명령"
              help="새로 시작하는 작업마다 첫 단계 전에 이 폴더에서 한 번 돌려요. 따로 떼어낸 작업 공간은 node_modules가 없어서 특히 필요해요. 10분 안에 끝나야 하고, 실패하면 작업을 멈춰요."
              error={errors.setupCommand}
            >
              <input
                id="fs-setup"
                className="field font-mono text-[13px]"
                placeholder="예: pnpm install"
                spellCheck={false}
                autoComplete="off"
                value={form.setupCommand}
                onChange={(e) => set('setupCommand', e.target.value)}
              />
            </Field>

            <Field
              id="fs-test"
              label="테스트 명령"
              help="작업 전과 코드 작업이 끝난 뒤에 서버가 이 폴더에서 직접 돌려 확인해요. 개발자·QA·팀장에게도 알려 줘요. 비워 두면 package.json이나 pytest 설정을 보고 알아서 찾아요."
              error={errors.testCommand}
              warning={testWarning}
              aside={
                <span className="text-[12px]" style={{ color: HEALTH_COLOR[health.tone] }} title={health.title}>
                  {health.text}
                </span>
              }
            >
              <input
                id="fs-test"
                className="field font-mono text-[13px]"
                placeholder="예: pnpm test"
                spellCheck={false}
                autoComplete="off"
                value={form.testCommand}
                onChange={(e) => set('testCommand', e.target.value)}
              />
            </Field>

            <Field
              id="fs-rules"
              label="이 폴더의 규칙"
              help="모든 단계의 지시문 끝에 '이 폴더의 규칙 (오너가 정함)'으로 붙어요."
              error={errors.rules}
              aside={
                <span className="nums text-[12px]" style={{ color: counter.over ? 'var(--danger)' : 'var(--text-3)' }}>
                  {counter.text}
                </span>
              }
            >
              <textarea
                id="fs-rules"
                className="field min-h-[110px] resize-y text-[13px] leading-relaxed"
                placeholder={'예: 주석은 한국어로 써요.\n예: src/legacy 폴더는 건드리지 마세요.'}
                value={form.rules}
                onChange={(e) => set('rules', e.target.value)}
              />
            </Field>

            <fieldset className="flex flex-col gap-3 pt-3" style={{ borderTop: '1px solid var(--line)' }}>
              <legend className="sr-only">화면 전/후 캡처</legend>
              <p className="text-[13px] font-bold" style={{ color: 'var(--text-1)' }}>
                화면 전/후 캡처
                <span className="ml-2 font-normal text-[12px]" style={{ color: 'var(--text-3)' }}>
                  둘 다 적으면 작업 전과 끝난 뒤에 화면을 찍어 작업 이야기에 보여줘요
                </span>
              </p>
              <Field id="fs-preview-cmd" label="미리보기 실행 명령" error={errors.previewCommand}>
                <input
                  id="fs-preview-cmd"
                  className="field font-mono text-[13px]"
                  placeholder="예: pnpm dev --port 5600"
                  spellCheck={false}
                  autoComplete="off"
                  value={form.previewCommand}
                  onChange={(e) => set('previewCommand', e.target.value)}
                />
              </Field>
              <Field id="fs-preview-url" label="미리보기 주소" help="이 컴퓨터 주소만 돼요 (localhost)." error={errors.previewUrl}>
                <input
                  id="fs-preview-url"
                  className="field font-mono text-[13px]"
                  placeholder="예: http://localhost:5600"
                  spellCheck={false}
                  autoComplete="off"
                  inputMode="url"
                  value={form.previewUrl}
                  onChange={(e) => set('previewUrl', e.target.value)}
                />
              </Field>
            </fieldset>

            <p
              className="px-3 py-2 text-[12.5px] leading-relaxed"
              style={{ borderRadius: 'var(--r-sm)', background: 'var(--surface-2)', color: 'var(--text-2)' }}
            >
              {guidesNote(view.guides)}
            </p>

            {saveError && (
              <p className="text-[13px]" style={{ color: 'var(--danger)' }} role="alert">
                {saveError}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="mr-auto text-[12.5px]" style={{ color: 'var(--ok)' }} role="status" aria-live="polite">
                {savedAt && !dirty ? '저장했어요. 다음에 시작하는 작업부터 적용돼요.' : ''}
              </span>
              <button type="button" className="term-btn" onClick={close}>
                닫기
              </button>
              <button type="submit" className="term-btn term-btn-primary" disabled={!dirty || hasErrors || saving}>
                {saving ? '저장 중…' : '저장'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function Field({
  id,
  label,
  help,
  error,
  warning,
  aside,
  children,
}: {
  id: string;
  label: string;
  help?: string;
  error?: string;
  /** Not an error — saving still works — but worth knowing (shown above the help). */
  warning?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2">
        <label htmlFor={id} className="text-[13px] font-bold" style={{ color: 'var(--text-1)' }}>
          {label}
        </label>
        {aside && <span className="ml-auto">{aside}</span>}
      </div>
      {children}
      {!error && warning && (
        <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--warn)' }} role="status">
          {warning}
        </p>
      )}
      {error ? (
        <p className="text-[12.5px]" style={{ color: 'var(--danger)' }} role="alert">
          {error}
        </p>
      ) : (
        help && (
          <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            {help}
          </p>
        )
      )}
    </div>
  );
}
