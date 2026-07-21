import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { ActivityLog } from './components/ActivityLog';
import { ArtifactViewer } from './components/ArtifactViewer';
import { CharacterOffice } from './components/CharacterOffice';
import { CurrentTask } from './components/CurrentTask';
import { QuotaMeter } from './components/QuotaMeter';
import { TaskQueue } from './components/TaskQueue';
import { useRunStore } from './store/runStore';

export function App() {
  const hydrate = useRunStore((s) => s.hydrate);
  const applyEvent = useRunStore((s) => s.applyEvent);

  useEffect(() => {
    // Rebuild live state from REST on load/refresh (WS only carries future events).
    hydrate().catch(() => {});
  }, [hydrate]);

  useEffect(() => {
    const disconnect = connectWs(applyEvent);
    return disconnect;
  }, [applyEvent]);

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-white/[0.06] bg-[#0a0b10]/80 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center gap-3 px-6 py-3.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/15 text-sm">◆</div>
          <div>
            <h1 className="text-sm font-semibold text-slate-100">AI 개발팀 · 무인 러너</h1>
            <p className="text-[11px] text-slate-500">작업을 쌓아두면 팀이 한도가 열릴 때마다 이어서 일해요.</p>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-5xl flex-col gap-5 px-6 py-6">
        <CurrentTask />

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.6fr_1fr]">
          <CharacterOffice />
          <ActivityLog />
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_1.5fr]">
          <QuotaMeter />
          <TaskQueue />
        </div>

        <ArtifactViewer />
      </main>
    </div>
  );
}
