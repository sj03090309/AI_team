import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { AuthBanner, DiskBanner } from './components/AuthBanner';
import { Backlog } from './components/Backlog';
import { Briefing } from './components/Briefing';
import { StatusBar } from './components/StatusBar';
import { TaskQueue } from './components/TaskQueue';
import { TeamChat } from './components/TeamChat';
import { TeamLearning } from './components/TeamLearning';
import { TeamStudy } from './components/TeamStudy';
import { FolderTree } from './components/term/FolderTree';
import { KeyHints } from './components/term/KeyHints';
import { OfficeDrawer } from './components/term/OfficeDrawer';
import { StatusLine } from './components/term/StatusLine';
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

  // Terminal layout (M54): status line on top, key legend at the bottom, and
  // three panes between — folders | what needs me + the queue | the selected
  // run's record. Below xl the record pane drops under the queue; below lg
  // everything stacks.
  return (
    <div className="min-h-screen pb-4 md:pb-12">
      <StatusLine />

      <main className="mx-auto grid max-w-[1680px] grid-cols-1 gap-3 px-3 py-3 lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[220px_minmax(0,1fr)_400px]">
        <aside className="min-w-0 lg:sticky lg:top-[52px] lg:self-start">
          <FolderTree />
        </aside>

        <div className="flex min-w-0 flex-col gap-3">
          {/* The one stop that never clears itself — above everything. */}
          <AuthBanner />
          <DiskBanner />
          {/* What needs the owner. Renders nothing on a quiet visit. */}
          <Briefing />
          <TaskQueue />
          {/* Suggestions sit right under the queue: "이거 맡기기" is the same
              decision as typing a task. */}
          <Backlog />
          <OfficeDrawer />
          {/* Reference material, collapsed by default — last on purpose. */}
          <TeamLearning />
          <TeamStudy />
        </div>

        {/* The selected run: its stages, then its record. Sticky at full
            width so it stays beside the queue while scrolling. */}
        <div className="flex min-w-0 flex-col gap-3 lg:col-span-2 xl:sticky xl:top-[52px] xl:col-span-1 xl:h-[calc(100vh-52px-44px)] xl:self-start">
          <StatusBar />
          <div className="flex min-h-[420px] flex-1 flex-col xl:min-h-0">
            <TeamChat />
          </div>
        </div>
      </main>

      <KeyHints />
    </div>
  );
}
