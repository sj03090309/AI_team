import { latestModelForAgent, useRunStore, type StageUiStatus } from '../store/runStore';

const STATUS_STYLES: Record<StageUiStatus, string> = {
  pending: 'border-slate-700 bg-slate-800 text-slate-400',
  running: 'border-sky-500 bg-sky-950 text-sky-300 animate-pulse',
  done: 'border-emerald-500 bg-emerald-950 text-emerald-300',
  failed: 'border-red-500 bg-red-950 text-red-300',
};

const STATUS_LABEL: Record<StageUiStatus, string> = {
  pending: '대기',
  running: '진행 중',
  done: '완료',
  failed: '실패',
};

/**
 * Reacts to: stage-started (-> 'running'), stage-completed (-> 'done'|'failed'),
 * and run-started (resets the node list for the new preset), all via the
 * store's `stages` slice. Model badges are derived from `ledger`, which is
 * refetched by the store whenever a budget-updated event arrives.
 */
export function FlowGraph() {
  const stages = useRunStore((s) => s.stages);
  const ledger = useRunStore((s) => s.ledger);

  if (stages.length === 0) {
    return (
      <section className="flex min-h-[160px] items-center justify-center rounded-lg border border-slate-800 bg-slate-900/60 p-4 text-sm text-slate-500">
        run을 시작하면 파이프라인이 여기 표시됩니다.
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-900/60 p-4">
      <h2 className="text-xs font-medium uppercase tracking-wide text-slate-400">파이프라인</h2>
      <div className="flex flex-wrap items-center gap-2">
        {stages.map((stage, i) => {
          const model = latestModelForAgent(ledger, stage.agent);
          return (
            <div key={stage.stage} className="flex items-center gap-2">
              <div
                className={`flex min-w-[128px] flex-col items-center gap-1 rounded-lg border-2 px-4 py-3 text-center transition-colors ${STATUS_STYLES[stage.status]}`}
              >
                <span className="text-sm font-semibold">{stage.stage}</span>
                <span className="text-[11px] uppercase tracking-wide">{STATUS_LABEL[stage.status]}</span>
                {model && (
                  <span className="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                    {model}
                  </span>
                )}
              </div>
              {i < stages.length - 1 && <span className="text-slate-600">→</span>}
            </div>
          );
        })}
      </div>
    </section>
  );
}
