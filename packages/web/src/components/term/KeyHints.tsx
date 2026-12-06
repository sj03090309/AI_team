import { useRunStore } from '../../store/runStore';

const HINTS: [string, string][] = [
  ['j k', '이동'],
  ['enter', '열기'],
  ['a a', '받아들이기'],
  ['r r', '다시'],
  ['n', '새 작업'],
  [/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K', '명령'],
];

/**
 * The key legend pinned to the bottom (M54), like a TUI's last row — six
 * keys, and gone on a phone, where there is no keyboard to remind. When a
 * destructive-ish key is armed ("a" once = ready, "a" again = do it), the
 * bar says so instead, so a stray keypress never acts silently.
 */
export function KeyHints() {
  const armed = useRunStore((s) => s.armedKey);
  return (
    <footer className="term-bar term-bar-bottom fixed inset-x-0 bottom-0 z-20 hidden md:block">
      <div
        className="mx-auto flex max-w-[1080px] flex-wrap items-center gap-x-4 gap-y-1 px-5 py-2 text-[12px]"
        style={{ color: 'var(--text-3)' }}
        aria-live="polite"
      >
        {armed ? (
          // One line whatever the title's length: the title is what gives way,
          // so the key and what it will do always stay readable.
          <span className="flex w-full min-w-0 items-center gap-1.5" style={{ color: 'var(--warn)' }}>
            <kbd className="kbd shrink-0">{armed.key}</kbd>
            <span className="shrink-0">를 한 번 더 누르면</span>
            <span className="min-w-0 truncate" title={armed.title}>
              「{armed.title}」
            </span>
            <span className="shrink-0">
              {armed.label} — 다른 키는 취소
            </span>
          </span>
        ) : (
          HINTS.map(([k, label]) => (
            <span key={k} className="flex items-center gap-1.5">
              {k.split(' ').map((part, i) => (
                <kbd key={i} className="kbd">
                  {part}
                </kbd>
              ))}
              {label}
            </span>
          ))
        )}
      </div>
    </footer>
  );
}
