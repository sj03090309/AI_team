import { useEffect } from 'react';
import { connectWs } from './api/ws';
import { CharacterOffice } from './components/CharacterOffice';
import { StatusBar } from './components/StatusBar';
import { TaskQueue } from './components/TaskQueue';
import { TeamChat } from './components/TeamChat';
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

  return (
    <div className="min-h-screen">
      <header className="border-b border-white/[0.06]">
        <div className="mx-auto flex max-w-[1400px] items-center gap-3 px-6 py-3.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/15 text-sm">◆</div>
          <div>
            <h1 className="text-sm font-semibold text-slate-100">AI 개발팀 · 무인 러너</h1>
            <p className="text-[11px] text-slate-500">작업을 쌓아두면 팀이 한도가 열릴 때마다 이어서 일해요.</p>
          </div>
        </div>
      </header>

      {/* left column = office (top) + queue/status (bottom); right = team chat, full height */}
      <main className="mx-auto grid max-w-[1400px] grid-cols-1 gap-4 px-6 py-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          <CharacterOffice />
          <StatusBar />
          <TaskQueue />
        </div>

        <div className="lg:sticky lg:top-5 lg:h-[calc(100vh-6.5rem)]">
          <TeamChat />
        </div>
      </main>
    </div>
  );
}
