import { useEffect, useState, type ReactNode } from 'react';
import { useRunStore } from '../../store/runStore';
import { Achievements } from '../Achievements';
import { Backlog } from '../Backlog';
import { PhoneNotify } from '../PhoneNotify';
import { TeamChat } from '../TeamChat';
import { TeamLearning } from '../TeamLearning';
import { TeamStudy } from '../TeamStudy';
import { Schedules } from '../schedules/Schedules';
import { OfficeDrawer } from './OfficeDrawer';
import { MORE_PANELS, useTermUi, type MorePanel } from './termUiStore';
import { useMoreCounts, type MoreCounts } from './useMoreCounts';

/** What a panel says when its list is known to be empty — the panel itself renders nothing then. */
const EMPTY_TEXT: Partial<Record<MorePanel, string>> = {
  backlog: '지금은 제안이 없어요. 일이 끝나면 팀이 다음에 하면 좋을 일을 남겨요.',
  lessons: '아직 배운 게 없어요. 일을 끝낼 때마다 팀이 배운 걸 여기에 쌓아요.',
  study: '아직 공부한 게 없어요. 할 일이 없는 틈에 팀원들이 요즘 흐름을 공부해요.',
};

function countOf(key: MorePanel, counts: MoreCounts): number | null {
  if (key === 'schedules') return counts.schedules;
  return key === 'backlog' ? counts.backlog : key === 'lessons' ? counts.lessons : key === 'study' ? counts.study : null;
}

function EmptyNote({ children }: { children: ReactNode }) {
  return (
    <p className="panel px-4 py-6 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
      {children}
    </p>
  );
}

function PanelBody({ panel, counts }: { panel: MorePanel; counts: MoreCounts }) {
  const known = countOf(panel, counts);
  if (known === 0 && EMPTY_TEXT[panel]) return <EmptyNote>{EMPTY_TEXT[panel]}</EmptyNote>;
  switch (panel) {
    case 'backlog':
      return <Backlog />;
    case 'lessons':
      return <TeamLearning defaultOpen />;
    case 'study':
      return <TeamStudy defaultOpen />;
    case 'team':
    case 'assistant':
      return (
        <div className="flex h-[560px] max-h-[75vh] min-h-[340px] flex-col">
          <TeamChat />
        </div>
      );
    case 'office':
      return <OfficeDrawer />;
    case 'achievements':
      return <Achievements />;
    case 'phone':
      return <PhoneNotify />;
    case 'schedules':
      return <Schedules />;
  }
}

/**
 * The line at the bottom of the page (M55): everything that is not the list.
 * Each item opens one panel under the line; opening another closes the first.
 * A number appears only where the count is cheaply known.
 */
export function MoreFooter() {
  const panel = useTermUi((s) => s.morePanel);
  const setPanel = useTermUi((s) => s.setMorePanel);
  const setPaletteOpen = useTermUi((s) => s.setPaletteOpen);
  const chatTab = useRunStore((s) => s.chatTab);
  const setChatTab = useRunStore((s) => s.setChatTab);
  const askCount = useRunStore((s) => s.askLog.length);
  const counts = useMoreCounts();

  // 팀 대화 and 비서 are the two sides of one chat; which side shows follows the chat itself.
  const shown: MorePanel | null = panel === 'team' || panel === 'assistant' ? chatTab : panel;

  // The assistant can speak first (a failure at night, an idea it found). A dot
  // says so while its side is closed; messages already there at load do not count.
  const [seenAsks, setSeenAsks] = useState(askCount);
  useEffect(() => {
    if (shown === 'assistant') setSeenAsks(askCount);
  }, [shown, askCount]);
  const unreadAssistant = shown !== 'assistant' && askCount > seenAsks;

  useEffect(() => {
    if (panel) document.getElementById('more-panel')?.scrollIntoView({ block: 'nearest' });
  }, [panel]);

  function toggle(key: MorePanel) {
    if (key === 'team' || key === 'assistant') setChatTab(key);
    setPanel(shown === key ? null : key);
  }

  return (
    <section aria-label="더 보기" className="flex flex-col gap-3">
      <div
        className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-3"
        style={{ borderTop: '1px solid var(--line)' }}
      >
        <span className="mr-2 text-[13px]" style={{ color: 'var(--text-3)' }}>
          더 보기
        </span>
        {MORE_PANELS.map((p) => {
          const n = countOf(p.key, counts);
          return (
            <button
              key={p.key}
              type="button"
              className="term-tab"
              aria-expanded={shown === p.key}
              aria-controls={shown === p.key ? 'more-panel' : undefined}
              onClick={() => toggle(p.key)}
            >
              {p.label}
              {n !== null && (
                <span className="nums" style={{ color: 'var(--text-1)' }}>
                  {n}
                </span>
              )}
              {p.key === 'assistant' && unreadAssistant && (
                <>
                  <span aria-hidden="true" style={{ color: 'var(--jarvis)' }}>
                    ●
                  </span>
                  <span className="sr-only">새 소식</span>
                </>
              )}
              <span aria-hidden="true" style={{ color: 'var(--text-3)' }}>
                {shown === p.key ? '▾' : '▸'}
              </span>
            </button>
          );
        })}
        <button type="button" className="term-btn ml-auto" onClick={() => setPaletteOpen(true)}>
          <kbd className="kbd">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd> 명령 찾기
        </button>
      </div>

      {panel && (
        <div id="more-panel" className="anim-rise min-w-0">
          <PanelBody panel={panel} counts={counts} />
          {/* Shown only when the panel above drew nothing (its list is empty, or could not be loaded). */}
          <p className="panel hidden px-4 py-6 text-[13px] leading-relaxed only:block" style={{ color: 'var(--text-3)' }}>
            아직 보여드릴 게 없어요. 잠시 뒤에 다시 열어 보세요.
          </p>
        </div>
      )}
    </section>
  );
}
