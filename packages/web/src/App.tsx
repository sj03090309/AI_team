import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { AuthBanner, DiskBanner } from './components/AuthBanner';
import { JourneyView } from './components/journey/JourneyView';
import { TaskQueue } from './components/TaskQueue';
import { CommandPalette } from './components/term/CommandPalette';
import { FolderTabs } from './components/term/FolderTabs';
import { KeyHints } from './components/term/KeyHints';
import { MoreFooter } from './components/term/MoreFooter';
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

  // One-line list layout (M55): a single centred column — status line, folder
  // tabs, the list with its add-task line, then the 더 보기 line whose panels
  // open below it. The journey of one task opens over all of it.
  return (
    <div className="min-h-screen pb-4 md:pb-16">
      <StatusLine />

      <main className="mx-auto flex max-w-[1080px] flex-col gap-4 px-5 py-4">
        {/* The one stop that never clears itself — above everything. */}
        <AuthBanner />
        <DiskBanner />
        <FolderTabs />
        <TaskQueue />
        <MoreFooter />
      </main>

      <KeyHints />
      <CommandPalette />
      <JourneyView />
    </div>
  );
}
