import { useEffect, useRef, useState } from 'react';
import { ROSTER } from '../agents';
import { useRunStore, type StageUiStatus } from '../store/runStore';
import { PixelAgent, type AgentUiState } from './PixelAgent';

const MOVE_MS = 2800;
const TICK_MS = 3800;

type Pos = { x: number; y: number };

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

/** A random spot on the office floor to wander to. */
function randomSpot(): Pos {
  return { x: 12 + Math.random() * 76, y: 40 + Math.random() * 42 };
}

const initialPos = (): Record<string, Pos> =>
  Object.fromEntries(ROSTER.map((p) => [p.name, p.desk]));

export function CharacterOffice() {
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const artifacts = useRunStore((s) => s.artifacts);
  const sleeping = quota?.sleeping ?? false;

  const [pos, setPos] = useState<Record<string, Pos>>(initialPos);
  const [facing, setFacing] = useState<Record<string, number>>({});
  const [walking, setWalking] = useState<Record<string, boolean>>({});
  const posRef = useRef(pos);
  posRef.current = pos;

  const stateOf = (name: string): AgentUiState => {
    let st = stageToState(stages.find((s) => s.stage === name)?.status);
    if (sleeping && (st === 'working' || st === 'failed')) st = 'sleeping';
    return st;
  };

  // Ambient life: agents at work (or asleep) stay at their desk; everyone else
  // wanders the floor now and then, so the office feels lived-in.
  useEffect(() => {
    const id = setInterval(() => {
      const prev = posRef.current;
      const nextPos: Record<string, Pos> = { ...prev };
      const nextFacing: Record<string, number> = {};
      const moved: Record<string, boolean> = {};

      for (const p of ROSTER) {
        // Only the agent actually mid-stage stays put (working, or napping
        // through a quota pause) — everyone else is free to wander, so a rest
        // window looks like a break room rather than a frozen office.
        const raw = stageToState(stages.find((s) => s.stage === p.name)?.status);
        const st: AgentUiState = sleeping && (raw === 'working' || raw === 'failed') ? 'sleeping' : raw;
        const atDesk = st === 'working' || st === 'sleeping';
        const here = prev[p.name] ?? p.desk;
        const target = atDesk ? p.desk : Math.random() < 0.55 ? randomSpot() : here;

        if (target.x !== here.x || target.y !== here.y) {
          nextFacing[p.name] = target.x < here.x ? -1 : 1;
          moved[p.name] = true;
        }
        nextPos[p.name] = target;
      }

      setPos(nextPos);
      if (Object.keys(nextFacing).length) setFacing((f) => ({ ...f, ...nextFacing }));
      setWalking(moved);
      setTimeout(() => setWalking({}), MOVE_MS);
    }, TICK_MS);
    return () => clearInterval(id);
  }, [stages, sleeping]);

  // Speech bubble: whenever an agent produces something, they "say" it briefly.
  const lastArtifact = artifacts[artifacts.length - 1];
  const [bubble, setBubble] = useState<{ agent: string; text: string } | null>(null);
  useEffect(() => {
    if (!lastArtifact) return;
    const summary = (lastArtifact.payload as { summary?: string } | null)?.summary ?? '';
    setBubble({ agent: lastArtifact.producedBy, text: summary.slice(0, 42) || '결과물을 넘겼어요' });
    const t = setTimeout(() => setBubble(null), 6500);
    return () => clearTimeout(t);
  }, [lastArtifact?.id]);

  return (
    <section className="panel overflow-hidden">
      <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">사무실</h2>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
            sleeping ? 'bg-indigo-500/10 text-indigo-300' : 'bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${sleeping ? 'bg-indigo-400' : 'bg-emerald-400'}`} />
          {sleeping ? '휴식 중' : '근무 중'}
        </span>
      </div>

      <div className="relative h-[340px] overflow-hidden">
        {/* wall + floor */}
        <div className="absolute inset-x-0 top-0 h-[38%] bg-gradient-to-b from-[#1b1d2b] to-[#191b28]" />
        <div className="absolute inset-x-0 top-[38%] bottom-0 bg-gradient-to-b from-[#23212f] to-[#1a1826]">
          <div className="absolute inset-x-0 top-0 h-px bg-white/[0.06]" />
        </div>

        {/* night window */}
        <div className="absolute right-6 top-5 h-14 w-20 overflow-hidden rounded-md border-2 border-white/10">
          <div className="relative h-full w-full bg-gradient-to-b from-[#0d1b3a] to-[#1b2450]">
            <div className="absolute right-2 top-2 h-2.5 w-2.5 rounded-full bg-slate-200/80 shadow-[0_0_8px_rgba(226,232,240,0.5)]" />
            <span className="absolute left-3 top-3 h-0.5 w-0.5 rounded-full bg-white/70" />
            <span className="absolute left-7 top-7 h-0.5 w-0.5 rounded-full bg-white/50" />
          </div>
          <div className="absolute inset-0 grid grid-cols-2 grid-rows-2">
            <div className="border border-white/10" />
            <div className="border border-white/10" />
            <div className="border border-white/10" />
            <div className="border border-white/10" />
          </div>
        </div>

        {/* desks (static) */}
        {ROSTER.map((p) => {
          const active = stateOf(p.name) === 'working';
          return (
            <div
              key={`desk-${p.name}`}
              className="absolute w-[76px]"
              style={{ left: `${p.desk.x}%`, top: `${p.desk.y}%`, transform: 'translate(-50%, -2px)' }}
            >
              <div className="absolute -top-3 left-1/2 -translate-x-1/2">
                <div
                  className={`h-3 w-5 rounded-[2px] border border-black/40 ${
                    active ? 'bg-sky-300 shadow-[0_0_6px_rgba(125,211,252,0.6)]' : 'bg-slate-600'
                  }`}
                />
                <div className="mx-auto h-1 w-1 bg-slate-700" />
              </div>
              <div className="h-1 rounded-t-[3px] bg-slate-500/50" />
              <div className="h-1.5 rounded-b-[3px] bg-slate-800/80" />
            </div>
          );
        })}

        {/* agents (walk around) */}
        {ROSTER.map((p, i) => {
          const st = stateOf(p.name);
          const at = pos[p.name] ?? p.desk;
          // pseudo-depth: further back (smaller y) = smaller + behind
          const size = Math.round(42 + ((at.y - 40) / 42) * 16);
          const showBubble = bubble?.agent === p.name;

          return (
            <div
              key={p.name}
              className="absolute flex flex-col items-center transition-[left,top] ease-in-out"
              style={{
                left: `${at.x}%`,
                top: `${at.y}%`,
                transform: 'translate(-50%, -100%)',
                transitionDuration: `${MOVE_MS}ms`,
                zIndex: Math.round(at.y),
              }}
            >
              {showBubble && (
                <div className="mb-1 max-w-[150px] rounded-lg border border-white/10 bg-[#1e2130] px-2 py-1 text-[10px] leading-snug text-slate-200 shadow-lg">
                  {bubble.text}
                </div>
              )}

              <div style={{ transform: `scaleX(${facing[p.name] ?? 1})` }}>
                <PixelAgent
                  colors={p.colors}
                  accessory={p.accessory}
                  state={walking[p.name] ? 'idle' : st}
                  index={i}
                  size={size}
                />
              </div>

              <div className="mt-0.5 flex items-center gap-1 whitespace-nowrap">
                <span className={`h-1.5 w-1.5 rounded-full ${DOT_COLOR[st]} ${st === 'working' ? 'animate-pulse' : ''}`} />
                <span className="text-[10px] text-slate-400">{p.role}</span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
