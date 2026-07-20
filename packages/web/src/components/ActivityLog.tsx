import { useRunStore } from '../store/runStore';

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** The live "진행 상황" side panel: a human-readable feed of what the team is
 * doing right now, newest first. Fed by store.activityLog (see narrate()). */
export function ActivityLog() {
  const log = useRunStore((s) => s.activityLog);

  return (
    <section className="flex h-full min-h-[220px] flex-col rounded-xl border border-slate-800 bg-slate-900/60">
      <div className="border-b border-slate-800 px-4 py-2.5">
        <h2 className="text-sm font-semibold text-slate-200">진행 상황</h2>
      </div>

      {log.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-slate-500">
          작업이 시작되면 여기에
          <br />
          무슨 일이 일어나는지 설명이 떠요.
        </div>
      ) : (
        <ul className="flex-1 divide-y divide-slate-800/70 overflow-y-auto">
          {log.map((entry) => (
            <li key={entry.id} className="flex items-start gap-2.5 px-4 py-2.5">
              <span className="mt-0.5 text-base leading-none">{entry.icon}</span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] leading-snug text-slate-200">{entry.text}</p>
                <span className="text-[10px] tabular-nums text-slate-500">{timeLabel(entry.at)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
