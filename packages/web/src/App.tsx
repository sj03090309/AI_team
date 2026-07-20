import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { ActivityLog } from './components/ActivityLog';
import { ArtifactViewer } from './components/ArtifactViewer';
import { CharacterOffice } from './components/CharacterOffice';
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
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 px-6 py-3">
        <h1 className="text-base font-semibold">AI 개발팀 · 무인 러너</h1>
        <p className="text-xs text-slate-500">작업을 쌓아두면 팀이 한도가 열릴 때마다 알아서 이어서 일해요.</p>
      </header>

      <main className="mx-auto flex max-w-5xl flex-col gap-4 p-5">
        {/* office + live progress side-by-side */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.7fr_1fr]">
          <CharacterOffice />
          <ActivityLog />
        </div>

        {/* quota + queue */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.4fr]">
          <QuotaMeter />
          <TaskQueue />
        </div>

        <ArtifactViewer />
      </main>
    </div>
  );
}
