import { useRunStore, type StageUiStatus } from '../store/runStore';
import { PixelAgent, type AgentColors, type AgentUiState } from './PixelAgent';

interface Persona {
  name: string;
  role: string;
  emoji: string;
  colors: AgentColors;
}

/** The fixed 6-agent roster (matches .claude/agents/*.md), each with its own
 * pixel palette. feature-dev only drives planner/coder/reviewer; the rest idle. */
const ROSTER: Persona[] = [
  { name: 'planner', role: '기획', emoji: '🧠', colors: { hair: '#3b2f2f', shirt: '#6366f1', accent: '#a5b4fc' } },
  { name: 'coder', role: '코딩', emoji: '🔨', colors: { hair: '#1f2937', shirt: '#0ea5e9', accent: '#38bdf8' } },
  { name: 'reviewer', role: '검토', emoji: '🔍', colors: { hair: '#4b2e2e', shirt: '#10b981', accent: '#6ee7b7' } },
  { name: 'tester', role: '테스트', emoji: '🧪', colors: { hair: '#2d2a4a', shirt: '#f59e0b', accent: '#fcd34d' } },
  { name: 'debugger', role: '디버그', emoji: '🐛', colors: { hair: '#111827', shirt: '#ef4444', accent: '#fca5a5' } },
  { name: 'docs-writer', role: '문서', emoji: '📝', colors: { hair: '#3f3f46', shirt: '#a855f7', accent: '#d8b4fe' } },
];

const STATE_LABEL: Record<AgentUiState, string> = {
  idle: '대기',
  working: '작업 중',
  done: '완료',
  failed: '실패',
  sleeping: '자는 중',
};

const STATE_BADGE: Record<AgentUiState, string> = {
  idle: 'bg-slate-800 text-slate-400',
  working: 'bg-sky-600 text-sky-50',
  done: 'bg-emerald-600 text-emerald-50',
  failed: 'bg-red-600 text-red-50',
  sleeping: 'bg-indigo-600 text-indigo-50',
};

function stageToState(status: StageUiStatus | undefined): AgentUiState {
  switch (status) {
    case 'running':
      return 'working';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

export function CharacterOffice() {
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const sleeping = quota?.sleeping ?? false;

  return (
    <section className="overflow-hidden rounded-xl border border-slate-800 shadow-lg">
      {/* wall */}
      <div className="relative bg-gradient-to-b from-[#2a2740] via-[#211f36] to-[#1a1830] p-4 pt-3">
        {/* sign */}
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-base">🏢</span>
            <h2 className="text-sm font-bold tracking-wide text-slate-100">AI 팀 사무실</h2>
          </div>
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
              sleeping ? 'bg-indigo-900/80 text-indigo-200' : 'bg-emerald-900/70 text-emerald-200'
            }`}
          >
            {sleeping ? '😴 쉬는 시간' : '🟢 근무 중'}
          </span>
        </div>

        {/* desks */}
        <div className="grid grid-cols-2 gap-x-3 gap-y-5 sm:grid-cols-3">
          {ROSTER.map((p) => {
            const stage = stages.find((s) => s.stage === p.name);
            let state = stageToState(stage?.status);
            // A rate-limit sleep arrives as stage 'failed' (pipeline emits
            // stage-completed{failed} before halting) — reinterpret active
            // agents as napping while the quota window is asleep.
            if (sleeping && (state === 'working' || state === 'failed')) state = 'sleeping';

            return (
              <div key={p.name} className="flex flex-col items-center">
                {/* character sits above the desk, lower body hidden behind it */}
                <div className="relative flex h-14 items-end justify-center">
                  <PixelAgent colors={p.colors} state={state} size={52} />
                </div>
                {/* desk */}
                <div className="relative -mt-2 w-full max-w-[130px]">
                  <div className="h-2 rounded-t-sm bg-[#8a5a33]" />
                  <div className="h-3 rounded-b-sm bg-[#6b4423] shadow-inner" />
                  {/* nameplate */}
                  <div className="absolute inset-x-0 -bottom-0.5 flex justify-center">
                    <span className="rounded-sm bg-black/40 px-1.5 text-[10px] font-semibold text-amber-100">
                      {p.emoji} {p.name}
                    </span>
                  </div>
                </div>
                {/* status */}
                <div className="mt-2 flex flex-col items-center gap-0.5">
                  <span className="text-[10px] text-slate-400">{p.role}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide ${STATE_BADGE[state]}`}
                  >
                    {STATE_LABEL[state]}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* floor */}
      <div className="h-2 bg-gradient-to-b from-[#3a3550] to-[#2b2740]" />
    </section>
  );
}
