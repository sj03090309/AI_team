import { useRunStore, type StageUiStatus } from '../store/runStore';
import { PixelAgent, type Accessory, type AgentColors, type AgentUiState } from './PixelAgent';

interface Persona {
  name: string;
  role: string;
  colors: AgentColors;
  accessory: Accessory;
}

/** Fixed 6-agent roster (matches .claude/agents/*.md). First three sit in the
 * front row (the feature-dev pipeline), the rest in the back row for depth. */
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

function DeskStation({ persona, state, index, back }: { persona: Persona; state: AgentUiState; index: number; back: boolean }) {
  const active = state === 'working';
  const size = back ? 46 : 58;
  return (
    <div className={`flex flex-col items-center ${back ? 'opacity-90' : ''}`}>
      <div className="flex items-end justify-center" style={{ height: back ? 46 : 58 }}>
        <PixelAgent colors={persona.colors} accessory={persona.accessory} state={state} index={index} size={size} />
      </div>

      {/* desk: sleek surface + monitor */}
      <div className="relative -mt-1 w-full max-w-[110px]">
        <div className="absolute -top-3 left-1/2 -translate-x-1/2">
          <div
            className={`h-3 w-5 rounded-[2px] border border-black/40 ${
              active ? 'bg-sky-300 shadow-[0_0_6px_rgba(125,211,252,0.6)]' : 'bg-slate-600'
            }`}
          />
          <div className="mx-auto h-1 w-1 bg-slate-700" />
        </div>
        <div className="h-1 rounded-t-[3px] bg-slate-500/60" />
        <div className="h-1.5 rounded-b-[3px] bg-slate-800/80" />
      </div>

      <div className="mt-2 text-center leading-tight">
        <div className={`text-[12px] font-medium ${back ? 'text-slate-400' : 'text-slate-200'}`}>{persona.role}</div>
      </div>
      <div className="mt-0.5 flex items-center gap-1">
        <span className={`h-1.5 w-1.5 rounded-full ${DOT_COLOR[state]} ${active ? 'animate-pulse' : ''}`} />
        <span className="text-[10px] text-slate-500">{STATE_LABEL[state]}</span>
      </div>
    </div>
  );
}

export function CharacterOffice() {
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const sleeping = quota?.sleeping ?? false;

  const stateOf = (name: string): AgentUiState => {
    let st = stageToState(stages.find((s) => s.stage === name)?.status);
    if (sleeping && (st === 'working' || st === 'failed')) st = 'sleeping';
    return st;
  };

  const back = ROSTER.slice(3);
  const front = ROSTER.slice(0, 3);

  return (
    <section className="panel overflow-hidden">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">AI 팀 사무실</h2>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
            sleeping ? 'bg-indigo-500/10 text-indigo-300' : 'bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${sleeping ? 'bg-indigo-400' : 'bg-emerald-400'}`} />
          {sleeping ? '휴식 중' : '근무 중'}
        </span>
      </div>

      {/* ---- the room ---- */}
      <div className="relative min-h-[280px] overflow-hidden">
        {/* wall */}
        <div className="absolute inset-x-0 top-0 h-[58%] bg-gradient-to-b from-[#1c1e2e] to-[#181a28]" />
        {/* night window */}
        <div className="absolute right-6 top-6 h-16 w-24 overflow-hidden rounded-md border-2 border-white/10 shadow-inner">
          <div className="relative h-full w-full bg-gradient-to-b from-[#0d1b3a] to-[#1b2450]">
            <div className="absolute right-2 top-2 h-3 w-3 rounded-full bg-slate-200/80 shadow-[0_0_8px_rgba(226,232,240,0.6)]" />
            <span className="absolute left-3 top-3 h-0.5 w-0.5 rounded-full bg-white/70" />
            <span className="absolute left-8 top-6 h-0.5 w-0.5 rounded-full bg-white/60" />
            <span className="absolute left-5 top-9 h-0.5 w-0.5 rounded-full bg-white/50" />
          </div>
          {/* muntins */}
          <div className="absolute inset-0 grid grid-cols-2 grid-rows-2">
            <div className="border border-white/10" />
            <div className="border border-white/10" />
            <div className="border border-white/10" />
            <div className="border border-white/10" />
          </div>
        </div>
        {/* small wall shelf w/ a pixel plant */}
        <div className="absolute left-6 top-10">
          <div className="ml-1 flex items-end gap-[2px]">
            <span className="h-2 w-1 rounded-t bg-emerald-600/80" />
            <span className="h-3 w-1 rounded-t bg-emerald-500/80" />
            <span className="h-2 w-1 rounded-t bg-emerald-600/80" />
          </div>
          <div className="h-1.5 w-5 rounded-sm bg-[#8a5a33]" />
        </div>

        {/* floor */}
        <div className="absolute inset-x-0 bottom-0 h-[42%] bg-gradient-to-b from-[#242232] to-[#1a1826]">
          <div className="absolute inset-x-0 top-0 h-px bg-white/[0.06]" />
        </div>

        {/* desks */}
        <div className="relative z-10 flex flex-col gap-4 px-5 pb-5 pt-16">
          <div className="grid grid-cols-3 gap-3">
            {back.map((p, i) => (
              <DeskStation key={p.name} persona={p} state={stateOf(p.name)} index={i + 3} back />
            ))}
          </div>
          <div className="grid grid-cols-3 gap-3">
            {front.map((p, i) => (
              <DeskStation key={p.name} persona={p} state={stateOf(p.name)} index={i} back={false} />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
