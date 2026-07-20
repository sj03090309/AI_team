import { useRunStore, type StageUiStatus } from '../store/runStore';
import { PixelAgent, type Accessory, type AgentColors, type AgentUiState } from './PixelAgent';

interface Persona {
  name: string;
  role: string;
  emoji: string;
  colors: AgentColors;
  accessory: Accessory;
}

/** The fixed 6-agent roster (matches .claude/agents/*.md). Each has its own
 * palette + a pixel accessory for personality. feature-dev drives only
 * planner/coder/reviewer; the rest stay idle (but stay alive — breathing/blinking). */
const ROSTER: Persona[] = [
  {
    name: 'planner',
    role: '기획',
    emoji: '🧠',
    colors: { hair: '#3b2f2f', shirt: '#6366f1', accent: '#a5b4fc' },
    // glasses
    accessory: [
      { x: 5, y: 4, c: '#20142e' },
      { x: 7, y: 4, c: '#20142e' },
      { x: 8, y: 4, c: '#20142e' },
      { x: 10, y: 4, c: '#20142e' },
    ],
  },
  {
    name: 'coder',
    role: '코딩',
    emoji: '🔨',
    colors: { hair: '#1f2937', shirt: '#0ea5e9', accent: '#38bdf8' },
    // headphones
    accessory: [
      { x: 3, y: 4, c: '#111827' },
      { x: 3, y: 5, c: '#111827' },
      { x: 12, y: 4, c: '#111827' },
      { x: 12, y: 5, c: '#111827' },
      { x: 5, y: 1, c: '#38bdf8' },
      { x: 10, y: 1, c: '#38bdf8' },
    ],
  },
  {
    name: 'reviewer',
    role: '검토',
    emoji: '🔍',
    colors: { hair: '#4b2e2e', shirt: '#10b981', accent: '#6ee7b7' },
    // magnifying glass held to the side
    accessory: [
      { x: 13, y: 10, c: '#a7f3d0' },
      { x: 14, y: 10, c: '#a7f3d0' },
      { x: 13, y: 11, c: '#a7f3d0' },
      { x: 14, y: 12, c: '#6b4423' },
    ],
  },
  {
    name: 'tester',
    role: '테스트',
    emoji: '🧪',
    colors: { hair: '#2d2a4a', shirt: '#f59e0b', accent: '#fcd34d' },
    // goggles on forehead
    accessory: [
      { x: 5, y: 3, c: '#f59e0b' },
      { x: 6, y: 3, c: '#bae6fd' },
      { x: 7, y: 3, c: '#f59e0b' },
      { x: 8, y: 3, c: '#f59e0b' },
      { x: 9, y: 3, c: '#bae6fd' },
      { x: 10, y: 3, c: '#f59e0b' },
    ],
  },
  {
    name: 'debugger',
    role: '디버그',
    emoji: '🐛',
    colors: { hair: '#111827', shirt: '#ef4444', accent: '#fca5a5' },
    // cap (brim + band)
    accessory: [
      { x: 5, y: 1, c: '#ef4444' },
      { x: 6, y: 1, c: '#ef4444' },
      { x: 7, y: 1, c: '#ef4444' },
      { x: 8, y: 1, c: '#ef4444' },
      { x: 9, y: 1, c: '#ef4444' },
      { x: 10, y: 1, c: '#ef4444' },
      { x: 3, y: 2, c: '#b91c1c' },
    ],
  },
  {
    name: 'docs-writer',
    role: '문서',
    emoji: '📝',
    colors: { hair: '#3f3f46', shirt: '#a855f7', accent: '#d8b4fe' },
    // pencil behind the ear
    accessory: [
      { x: 12, y: 3, c: '#f4c542' },
      { x: 12, y: 4, c: '#f4c542' },
      { x: 12, y: 5, c: '#333333' },
    ],
  },
];

const STATE_LABEL: Record<AgentUiState, string> = {
  idle: '대기',
  working: '작업 중',
  done: '완료',
  failed: '멈춤',
  sleeping: '자는 중',
};
const STATE_BADGE: Record<AgentUiState, string> = {
  idle: 'bg-slate-800 text-slate-400',
  working: 'bg-sky-600 text-white',
  done: 'bg-emerald-600 text-white',
  failed: 'bg-red-600 text-white',
  sleeping: 'bg-indigo-600 text-white',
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
      {/* ---- wall ---- */}
      <div className="relative bg-gradient-to-b from-[#31314e] via-[#26263f] to-[#1e1e33] px-4 pb-5 pt-3">
        {/* header */}
        <div className="relative z-10 mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span>🏢</span>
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

        {/* wall decor */}
        <div className="pointer-events-none absolute inset-x-4 top-11 flex items-start justify-between opacity-90">
          {/* window with sky */}
          <div className="h-12 w-16 rounded-sm border-2 border-[#5a5a7a] bg-gradient-to-b from-sky-300 to-sky-500">
            <div className="grid h-full grid-cols-2 grid-rows-2">
              <div className="border border-[#5a5a7a]/60" />
              <div className="border border-[#5a5a7a]/60" />
              <div className="border border-[#5a5a7a]/60" />
              <div className="border border-[#5a5a7a]/60" />
            </div>
          </div>
          {/* framed picture */}
          <div className="flex h-9 w-12 items-center justify-center rounded-sm border-2 border-amber-800/70 bg-[#3a3a55] text-[10px]">
            🖼️
          </div>
          {/* clock */}
          <div className="flex h-9 w-9 items-center justify-center rounded-full border-2 border-slate-500 bg-slate-200 text-[12px]">
            🕐
          </div>
        </div>

        {/* ---- desks ---- */}
        <div className="relative z-10 mt-14 grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3">
          {ROSTER.map((p, i) => {
            const stage = stages.find((s) => s.stage === p.name);
            let state = stageToState(stage?.status);
            if (sleeping && (state === 'working' || state === 'failed')) state = 'sleeping';

            return (
              <div key={p.name} className="flex flex-col items-center">
                <div className="flex h-16 items-end justify-center">
                  <PixelAgent colors={p.colors} accessory={p.accessory} state={state} index={i} size={62} />
                </div>

                {/* desk with a little monitor */}
                <div className="relative -mt-1 w-full max-w-[128px]">
                  {/* monitor */}
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                    <div
                      className={`h-3 w-5 rounded-[2px] border border-slate-900 ${
                        state === 'working' ? 'bg-sky-300' : 'bg-slate-700'
                      }`}
                    />
                    <div className="mx-auto h-1 w-1.5 bg-slate-800" />
                  </div>
                  {/* desktop */}
                  <div className="h-1.5 rounded-t-sm bg-[#9a6a3f]" />
                  <div className="h-2.5 rounded-b-sm bg-[#6b4423] shadow-inner" />
                  {/* nameplate */}
                  <div className="absolute inset-x-0 -bottom-1 flex justify-center">
                    <span className="rounded-sm bg-black/50 px-1.5 text-[10px] font-semibold text-amber-100">
                      {p.emoji} {p.name}
                    </span>
                  </div>
                </div>

                <div className="mt-2.5 flex items-center gap-1.5">
                  <span className="text-[10px] text-slate-400">{p.role}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ${STATE_BADGE[state]}`}
                  >
                    {STATE_LABEL[state]}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        {/* plant in the corner */}
        <div className="pointer-events-none absolute bottom-1 right-3 text-lg">🪴</div>
      </div>

      {/* ---- floor ---- */}
      <div className="h-2.5 bg-gradient-to-b from-[#403a58] to-[#2b2740]" />
    </section>
  );
}
