import { useRunStore } from '../store/runStore';

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

/** Live "진행 상황" feed — a readable log of what the team is doing, newest first. */
export function ActivityLog() {
  const log = useRunStore((s) => s.activityLog);

  return (
    <section className="panel flex h-full min-h-[240px] flex-col">
      <div className="border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">진행 상황</h2>
      </div>

      {log.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 py-6 text-center text-xs leading-relaxed text-slate-500">
          작업이 시작되면 무슨 일이
          <br />
          일어나는지 여기에 설명이 떠요.
        </div>
      ) : (
        <ul className="flex-1 overflow-y-auto px-2 py-1.5">
          {log.map((entry) => (
            <li key={entry.id} className="flex items-start gap-3 rounded-lg px-3 py-2 hover:bg-white/[0.02]">
              <span className="mt-0.5 w-4 text-center text-[13px] leading-none">{entry.icon}</span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] leading-snug text-slate-200">{entry.text}</p>
              </div>
              <span className="mt-0.5 shrink-0 text-[10px] tabular-nums text-slate-600">{timeLabel(entry.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
