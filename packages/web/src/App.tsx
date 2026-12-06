import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { AuthBanner, DiskBanner } from './components/AuthBanner';
import { MainPane } from './components/shell/MainPane';
import { SideNav } from './components/shell/SideNav';
import { SidePanel } from './components/shell/SidePanel';
import { TaskList } from './components/shell/TaskList';
import { CommandPalette } from './components/term/CommandPalette';
import { ensureNotificationPermission } from './notifications';
import { useRunStore } from './store/runStore';
import { useShell } from './store/shellStore';
import { useSocketStore } from './store/socketStore';

export function App() {
  const hydrate = useRunStore((s) => s.hydrate);
  const applyEvent = useRunStore((s) => s.applyEvent);
  const resync = useRunStore((s) => s.resync);
  const sideOpen = useShell((s) => s.sideOpen);

  useEffect(() => {
    hydrate().catch(() => {});
  }, [hydrate]);

  useEffect(() => {
    const disconnect = connectWs(applyEvent, {
      // Back from a drop (server restart, sleep, network): read what was missed.
      onOpen: (reconnected) => {
        useSocketStore.setState({ connected: true });
        if (reconnected) resync().catch(() => {});
      },
      onClose: () => useSocketStore.setState({ connected: false }),
    });
    return disconnect;
  }, [applyEvent, resync]);

  // Ask once per browser (a no-op after the first grant/deny) — this is a
  // single-owner dashboard the owner opened on purpose, not a site soliciting
  // permission from a stranger, so a mount-time ask is the right call here.
  useEffect(() => {
    ensureNotificationPermission();
  }, []);

  // Inbox layout (M58, D 시안): menu | tasks | the chosen task or page |
  // who is doing what, and the assistant. Each column scrolls on its own.
  return (
    <div className={`shell${sideOpen ? ' shell-side-open' : ''}`}>
      <div className="shell-nav">
        <SideNav />
      </div>
      <div className="shell-list">
        <TaskList />
      </div>
      <main className="shell-main" id="main" tabIndex={-1}>
        {/* The one stop that never clears itself — above everything. */}
        <div className="flex flex-col gap-2 empty:hidden">
          <AuthBanner />
          <DiskBanner />
        </div>
        <MainPane />
      </main>
      <div className="shell-side" id="side-panel">
        <SidePanel />
      </div>
      <CommandPalette />
    </div>
  );
}
