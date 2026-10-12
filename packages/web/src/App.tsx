import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { HeaderCore } from './components/AssistantCore';
import { AuthBanner, DiskBanner } from './components/AuthBanner';
import { Backlog } from './components/Backlog';
import { Briefing } from './components/Briefing';
import { CharacterOffice } from './components/CharacterOffice';
import { Overview } from './components/Overview';
import { StatusBar } from './components/StatusBar';
import { TaskQueue } from './components/TaskQueue';
import { TeamChat } from './components/TeamChat';
import { TeamLearning } from './components/TeamLearning';
import { TeamStudy } from './components/TeamStudy';
import { ensureNotificationPermission } from './notifications';
import { useRunStore } from './store/runStore';

export function App() {
  const hydrate = useRunStore((s) => s.hydrate);
  const applyEvent = useRunStore((s) => s.applyEvent);

  useEffect(() => {
    hydrate().catch(() => {});
  }, [hydrate]);

  useEffect(() => {
    const disconnect = connectWs(applyEvent);
    return disconnect;
  }, [applyEvent]);

  // Ask once per browser (a no-op after the first grant/deny) — this is a
  // single-owner dashboard the owner opened on purpose, not a site soliciting
  // permission from a stranger, so a mount-time ask is the right call here.
  useEffect(() => {
    ensureNotificationPermission();
  }, []);

  return (
    <div className="min-h-screen">
      <header
        className="sticky top-0 z-20"
        style={{
          background: 'color-mix(in srgb, var(--bg) 82%, transparent)',
          borderBottom: '1px solid var(--line)',
          backdropFilter: 'blur(20px) saturate(140%)',
          WebkitBackdropFilter: 'blur(20px) saturate(140%)',
        }}
      >
        <div className="mx-auto flex max-w-[1480px] items-center gap-3.5 px-5 py-4 sm:px-8">
          {/* The assistant, present in the chrome rather than seated in the
              office — see components/AssistantCore.tsx. It is also the page's
              only always-visible status: what it is doing is readable from
              across the room without parsing a single number. */}
          <HeaderCore />
          <div className="min-w-0">
            <h1 className="text-[15px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-1)' }}>
              나의 AI 개발팀
            </h1>
            <p className="mt-0.5 text-[12.5px] leading-snug" style={{ color: 'var(--text-3)' }}>
              만들고 싶은 걸 적어두면 팀이 알아서 만들어요.
            </p>
          </div>
        </div>
      </header>

      {/* left column = office (top) + queue/status (bottom); right = team chat, full height */}
      <main className="mx-auto grid max-w-[1480px] grid-cols-1 gap-5 px-5 py-6 sm:px-8 lg:grid-cols-[minmax(0,1fr)_368px]">
        <div className="flex min-w-0 flex-col gap-5">
          {/* Numbers first: "is it working, is anything stuck?" is the question
              this page is opened to answer. */}
          {/* Leads the page when there is something to say: what happened and
              what needs the owner. Renders nothing on a quiet, idle visit. */}
          {/* The one stop that never clears itself — above everything. */}
          <AuthBanner />
          <DiskBanner />
          <Briefing />
          <Overview />
          <CharacterOffice />
          <StatusBar />
          {/* Suggestions sit directly above the queue: "이거 맡기기" creates a
              task, so this is the same decision as typing one — at the bottom
              of the page it was below three panels and never got looked at. */}
          <Backlog />
          <TaskQueue />
          {/* Reference material, collapsed by default — last on purpose. */}
          <TeamLearning />
          <TeamStudy />
        </div>

        <div className="lg:sticky lg:top-[88px] lg:h-[calc(100vh-112px)]">
          <TeamChat />
        </div>
      </main>
    </div>
  );
}
