import { useMemo } from 'react';
import { useRunStore } from '../store/runStore';
import { useNow } from '../useNow';
import { computeAchievements, textBar } from './achievementsModel';

function Stat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="min-w-0" title={hint}>
      <dt className="text-[13px]" style={{ color: 'var(--text-3)' }}>
        {label}
      </dt>
      <dd className="nums mt-1 text-[20px] font-bold leading-none" style={{ color: 'var(--text-1)' }}>
        {value}
      </dd>
    </div>
  );
}

/**
 * 성과 — what the team has finished, counted from the task list and its runs
 * and nothing else. No estimated "hours saved", no money: only numbers the
 * list itself can back up.
 */
export function Achievements({ embedded = false }: { embedded?: boolean }) {
  const tasks = useRunStore((s) => s.tasks);
  const runs = useRunStore((s) => s.runBriefs);
  const hydrated = useRunStore((s) => s.hydrated);
  const now = useNow(60_000);
  const stats = useMemo(() => computeAchievements(tasks, runs, now), [tasks, runs, now]);
  const top = stats.byFolder[0]?.count ?? 0;

  return (
    <section className="panel flex flex-col" aria-label="성과">
      {!embedded && (
        <div className="panel-head">
          <div className="min-w-0">
            <h2 className="h-title">성과</h2>
            <p className="h-sub">맡긴 일 목록에서 세어 본 숫자예요.</p>
          </div>
        </div>
      )}

      {!hydrated ? (
        <div className="skeleton m-4 h-[88px]" aria-hidden="true" />
      ) : stats.finished === 0 ? (
        <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--text-3)' }}>
          아직 끝낸 일이 없어요. 일이 끝나면 여기에 쌓여요.
        </p>
      ) : (
        <div className="flex flex-col gap-6 p-4">
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <Stat label="끝낸 일" value={stats.finished} hint="다 됐어요로 끝난 작업 수" />
            <Stat label="반영된 변경(PR)" value={stats.prMerged} hint="GitHub에 올린 변경을 실제 프로젝트에 합친 수" />
            <Stat label="최근 7일에 끝낸 일" value={stats.last7Days} hint="일주일 안에 끝난 작업 수" />
          </dl>

          <div>
            <h3 className="mb-2 text-[13px] font-bold" style={{ color: 'var(--text-2)' }}>
              폴더별로 끝낸 일
            </h3>
            <ul className="flex flex-col gap-1">
              {stats.byFolder.map((f) => (
                <li key={f.path} className="flex min-w-0 items-center gap-3 text-[13px]" title={f.path}>
                  <span className="w-[120px] shrink-0 truncate sm:w-[200px]" style={{ color: 'var(--text-2)' }}>
                    {f.name}
                  </span>
                  <span aria-hidden="true" className="shrink-0" style={{ color: 'var(--accent)', letterSpacing: '-0.5px' }}>
                    {textBar(f.count, top)}
                  </span>
                  <span className="nums shrink-0" style={{ color: 'var(--text-1)' }}>
                    {f.count}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
