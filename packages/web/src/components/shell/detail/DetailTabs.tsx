import { useRef } from 'react';
import { TAB_LABEL, tabAfterKey, type DetailTab } from './taskDetailModel';

export const tabId = (tab: DetailTab) => `detail-tab-${tab}`;
export const panelId = (tab: DetailTab) => `detail-panel-${tab}`;

/**
 * The pane's tab strip: underline style, 44px tall. The chosen tab is bold,
 * in the main text colour, with a 2px accent line; the others are quiet.
 * Arrow keys, Home and End move between tabs and select as they go — there is
 * only one panel's worth of work behind each, so no extra Enter is needed.
 */
export function DetailTabs({
  tabs,
  selected,
  onSelect,
  codeCount,
}: {
  tabs: readonly DetailTab[];
  selected: DetailTab;
  onSelect: (tab: DetailTab) => void;
  /** Files the run changed, when known — shown on 바뀐 코드. */
  codeCount: number | null;
}) {
  const refs = useRef<Partial<Record<DetailTab, HTMLButtonElement | null>>>({});

  function onKeyDown(e: React.KeyboardEvent) {
    const next = tabAfterKey(tabs, selected, e.key);
    if (!next) return;
    e.preventDefault();
    onSelect(next);
    refs.current[next]?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label="작업 내용"
      className="flex overflow-x-auto"
      style={{ borderBottom: '1px solid var(--line)' }}
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => {
        const active = tab === selected;
        return (
          <button
            key={tab}
            ref={(el) => {
              refs.current[tab] = el;
            }}
            id={tabId(tab)}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={panelId(tab)}
            tabIndex={active ? 0 : -1}
            className={`relative flex h-[44px] shrink-0 items-center gap-1.5 whitespace-nowrap px-4 text-[14px] focus-visible:outline-offset-[-2px] ${
              active ? 'font-bold' : 'font-medium hover:!text-[color:var(--text-2)]'
            }`}
            style={{
              color: active ? 'var(--text-1)' : 'var(--text-3)',
              // The 2px line sits on the strip's own 1px line, so the pair reads as one rule.
              boxShadow: active ? 'inset 0 -2px 0 var(--accent)' : undefined,
              transition: 'color var(--dur) var(--ease)',
            }}
            onClick={() => onSelect(tab)}
          >
            {TAB_LABEL[tab]}
            {tab === 'code' && codeCount !== null && codeCount > 0 && (
              <>
                <span className="nums text-[13px] font-medium" style={{ color: active ? 'var(--text-2)' : 'var(--text-3)' }} aria-hidden="true">
                  {codeCount}
                </span>
                <span className="sr-only">(파일 {codeCount}개)</span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}
