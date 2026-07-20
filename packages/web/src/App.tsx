import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { ArtifactViewer } from './components/ArtifactViewer';
import { CharacterOffice } from './components/CharacterOffice';
import { FlowGraph } from './components/FlowGraph';
import { QuotaMeter } from './components/QuotaMeter';
import { TaskQueue } from './components/TaskQueue';
import { useRunStore } from './store/runStore';

export function App() {
  const hydrate = useRunStore((s) => s.hydrate);
  const applyEvent = useRunStore((s) => s.applyEvent);

  useEffect(() => {
    // Rebuild live state from REST on load/refresh (WS only carries future
    // events). Non-fatal on failure: panels just stay empty until a reload.
    hydrate().catch(() => {});
  }, [hydrate]);

  useEffect(() => {
    const disconnect = connectWs(applyEvent);
    return disconnect;
  }, [applyEvent]);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 px-6 py-4">
        <h1 className="text-lg font-semibold">AI 개발팀 · 무인 러너</h1>
        <p className="text-xs text-slate-500">
          작업을 큐에 쌓아두면 Pro 한도가 열릴 때마다 팀이 알아서 이어서 작업합니다.
        </p>
      </header>

      <main className="mx-auto flex max-w-6xl flex-col gap-4 p-6">
        <CharacterOffice />

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[2fr_1fr]">
          <FlowGraph />
          <QuotaMeter />
        </div>

        <TaskQueue />

        <ArtifactViewer />
      </main>
    </div>
  );
}
