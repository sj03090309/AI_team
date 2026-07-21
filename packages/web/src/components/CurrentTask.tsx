import { useState } from 'react';
import { useRunStore, type StageUiStatus } from '../store/runStore';

const ROLE_KO: Record<string, string> = {
  planner: '기획',
  coder: '코딩',
  reviewer: '검토',
  tester: '테스트',
  debugger: '디버그',
  'docs-writer': '문서',
};

const STAGE_LABEL: Record<StageUiStatus, string> = {
  pending: '대기',
  running: '진행 중',
  done: '완료',
  failed: '멈춤',
};
const STAGE_DOT: Record<StageUiStatus, string> = {
  pending: 'bg-slate-600',
  running: 'bg-sky-400 animate-pulse',
  done: 'bg-emerald-400',
  failed: 'bg-red-400',
};

const RUN_STATUS_KO: Record<string, string> = {
  queued: '대기',
  running: '진행 중',
  paused: '휴식',
  completed: '완료',
  failed: '실패',
  halted: '중단',
};

/** Current-run progress with a collapsible detail view (숨김/펼침 버튼). */
export function CurrentTask() {
  const currentRun = useRunStore((s) => s.currentRun);
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const [open, setOpen] = useState(false);

  const sleeping = quota?.sleeping ?? false;
  const doneCount = stages.filter((s) => s.status === 'done').length;
  const running = stages.find((s) => s.status === 'running');

  // While the quota window is asleep, the in-flight stage is paused, not
  // actively running — reflect that so it matches the office/quota panels.
  const eff = (status: StageUiStatus): { label: string; dot: string } =>
    sleeping && status === 'running'
      ? { label: '휴식', dot: 'bg-indigo-400' }
      : { label: STAGE_LABEL[status], dot: STAGE_DOT[status] };

  return (
    <section className="panel">
      <div className="flex items-center justify-between gap-3 px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <h2 className="h-label shrink-0">현재 작업</h2>
          {currentRun ? (
            <>
              <span className="truncate text-[13px] text-slate-300">{currentRun.task}</span>
              <span className="shrink-0 rounded-full bg-white/[0.06] px-2 py-0.5 text-[10px] text-slate-400">
                {RUN_STATUS_KO[currentRun.status] ?? currentRun.status}
              </span>
            </>
          ) : (
            <span className="text-[13px] text-slate-500">진행 중인 작업이 없어요</span>
          )}
        </div>

        {currentRun && (
          <button
            type="button"
            className="btn-ghost shrink-0"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            {open ? '접기 ▴' : '자세히 ▾'}
          </button>
        )}
      </div>

      {/* compact progress bar of stage dots (always visible when there's a run) */}
      {currentRun && stages.length > 0 && (
        <div className="flex items-center gap-2 px-5 pb-3">
          <div className="flex flex-1 items-center gap-1.5">
            {stages.map((s) => (
              <div
                key={s.stage}
                className="flex flex-1 items-center gap-1.5"
                title={`${ROLE_KO[s.stage] ?? s.stage} · ${eff(s.status).label}`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${eff(s.status).dot}`} />
                <span className="h-px flex-1 bg-white/[0.06]" />
              </div>
            ))}
          </div>
          <span className="shrink-0 text-[11px] text-slate-500">
            {doneCount}/{stages.length} 단계
          </span>
        </div>
      )}

      {/* detail (collapsible) */}
      {open && currentRun && (
        <div className="border-t border-white/[0.06] px-5 py-4">
          <ul className="flex flex-col gap-2">
            {stages.map((s) => (
              <li key={s.stage} className="flex items-center gap-3">
                <span className={`h-2 w-2 shrink-0 rounded-full ${eff(s.status).dot}`} />
                <span className="w-16 text-[13px] text-slate-200">{ROLE_KO[s.stage] ?? s.stage}</span>
                <span className="font-mono text-[11px] text-slate-500">{s.stage}</span>
                <span className="ml-auto text-[11px] text-slate-400">{eff(s.status).label}</span>
              </li>
            ))}
          </ul>

          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1.5 border-t border-white/[0.05] pt-3 text-[11px] text-slate-500">
            <span>
              현재 단계:{' '}
              <span className="text-slate-300">{running ? ROLE_KO[running.stage] ?? running.stage : '—'}</span>
            </span>
            <span>
              이 작업 토큰: <span className="font-mono text-slate-300">{currentRun.tokensUsed.toLocaleString()}</span>
            </span>
            <span>
              프리셋: <span className="text-slate-300">{currentRun.preset}</span>
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
