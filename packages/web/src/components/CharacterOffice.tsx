import { useRunStore, type StageUiStatus } from '../store/runStore';
import { PixelAgent, type Accessory, type AgentColors, type AgentUiState } from './PixelAgent';

interface Persona {
  name: string;
  role: string;
  colors: AgentColors;
  accessory: Accessory;
}

/** Fixed 6-agent roster (matches .claude/agents/*.md), each with a muted
 * palette + a subtle pixel accessory. feature-dev drives planner/coder/reviewer. */
const ROSTER: Persona[] = [
  {
    name: 'planner',
    role: '기획',
    colors: { hair: '#3a3550', shirt: '#6366f1', accent: '#a5b4fc' },
    accessory: [
      { x: 5, y: 4, c: '#221a2b' },
      { x: 7, y: 4, c: '#221a2b' },
      { x: 8, y: 4, c: '#221a2b' },
      { x: 10, y: 4, c: '#221a2b' },
    ],
  },
  {
    name: 'coder',
    role: '코딩',
    colors: { hair: '#2a2f3a', shirt: '#4b83c4', accent: '#7fb2e8' },
    accessory: [
      { x: 3, y: 4, c: '#1a1f28' },
      { x: 3, y: 5, c: '#1a1f28' },
      { x: 12, y: 4, c: '#1a1f28' },
      { x: 12, y: 5, c: '#1a1f28' },
      { x: 5, y: 1, c: '#7fb2e8' },
      { x: 10, y: 1, c: '#7fb2e8' },
    ],
  },
  {
    name: 'reviewer',
    role: '검토',
    colors: { hair: '#3a2f2f', shirt: '#3f9e82', accent: '#8fd7c0' },
    accessory: [
      { x: 13, y: 10, c: '#bfe9db' },
      { x: 14, y: 10, c: '#bfe9db' },
      { x: 13, y: 11, c: '#bfe9db' },
      { x: 14, y: 12, c: '#6b4423' },
    ],
  },
  {
    name: 'tester',
    role: '테스트',
    colors: { hair: '#33304a', shirt: '#c99a3f', accent: '#e6c877' },
    accessory: [
      { x: 5, y: 3, c: '#a07a2c' },
      { x: 6, y: 3, c: '#bfe2f5' },
      { x: 7, y: 3, c: '#a07a2c' },
      { x: 8, y: 3, c: '#a07a2c' },
      { x: 9, y: 3, c: '#bfe2f5' },
      { x: 10, y: 3, c: '#a07a2c' },
    ],
  },
  {
    name: 'debugger',
    role: '디버그',
    colors: { hair: '#22252e', shirt: '#c4544f', accent: '#e89b97' },
    accessory: [
      { x: 5, y: 1, c: '#c4544f' },
      { x: 6, y: 1, c: '#c4544f' },
      { x: 7, y: 1, c: '#c4544f' },
      { x: 8, y: 1, c: '#c4544f' },
      { x: 9, y: 1, c: '#c4544f' },
      { x: 10, y: 1, c: '#c4544f' },
      { x: 3, y: 2, c: '#9c3f3b' },
    ],
  },
  {
    name: 'docs-writer',
    role: '문서',
    colors: { hair: '#3a3a42', shirt: '#9268c4', accent: '#c6a3e6' },
    accessory: [
      { x: 12, y: 3, c: '#e6b84a' },
      { x: 12, y: 4, c: '#e6b84a' },
      { x: 12, y: 5, c: '#333333' },
    ],
  },
];

const STATE_LABEL: Record<AgentUiState, string> = {
  idle: '대기',
  working: '작업 중',
  done: '완료',
  failed: '멈춤',
  sleeping: '휴식',
};
const DOT_COLOR: Record<AgentUiState, string> = {
  idle: 'bg-slate-500',
  working: 'bg-sky-400',
  done: 'bg-emerald-400',
  failed: 'bg-red-400',
  sleeping: 'bg-indigo-400',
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
    <section className="panel overflow-hidden">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">AI 팀</h2>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
            sleeping ? 'bg-indigo-500/10 text-indigo-300' : 'bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${sleeping ? 'bg-indigo-400' : 'bg-emerald-400'}`} />
          {sleeping ? '휴식 중' : '근무 중'}
        </span>
      </div>

      {/* subtle studio backdrop */}
      <div className="bg-gradient-to-b from-white/[0.015] to-transparent p-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {ROSTER.map((p, i) => {
            const stage = stages.find((s) => s.stage === p.name);
            let state = stageToState(stage?.status);
            if (sleeping && (state === 'working' || state === 'failed')) state = 'sleeping';
            const active = state === 'working';

            return (
              <div
                key={p.name}
                className={`flex flex-col items-center gap-2 rounded-xl border p-3 transition-colors ${
                  active ? 'border-sky-500/30 bg-sky-500/[0.04]' : 'border-white/[0.05] bg-white/[0.015]'
                }`}
              >
                <div className="flex h-14 items-end justify-center">
                  <PixelAgent colors={p.colors} accessory={p.accessory} state={state} index={i} size={56} />
                </div>

                <div className="text-center leading-tight">
                  <div className="text-[13px] font-medium text-slate-200">{p.role}</div>
                  <div className="text-[10px] text-slate-500">{p.name}</div>
                </div>

                <div className="flex items-center gap-1.5">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${DOT_COLOR[state]} ${active ? 'animate-pulse' : ''}`}
                  />
                  <span className="text-[10px] text-slate-400">{STATE_LABEL[state]}</span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
