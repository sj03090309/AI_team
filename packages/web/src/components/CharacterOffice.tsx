import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ROSTER, roleKo, type Persona } from '../agents';
import { useRunStore, type StageUiStatus } from '../store/runStore';
import { AgentSprite } from './PixelAgent';

/** Scene is drawn in a fixed pixel grid so it matches the 16x16 characters. */
const W = 320;
const H = 176;
const FLOOR_Y = 72;
const STEP = 6; // pixels advanced per tick — discrete, game-like movement
const TICK = 130;

type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';
type Pt = { x: number; y: number };
type IntentKind = 'work' | 'rest' | 'handoff' | 'coffee' | 'window' | 'plant' | 'board' | 'chat' | 'return';
interface Intent {
  kind: IntentKind;
  label: string;
}
interface Mover extends Pt {
  tx: number;
  ty: number;
  dir: 1 | -1;
  frame: number;
  intent: Intent;
  waitUntil: number;
}

/** Places worth walking to, so wandering has a reason. */
const COFFEE: Pt = { x: 292, y: 100 };
const PLANT: Pt = { x: 30, y: 100 };
const WINDOW: Pt = { x: 248, y: 86 };
const BOARD: Pt = { x: 60, y: 86 };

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

const DOT_COLOR: Record<AgentUiState, string> = {
  idle: 'bg-slate-500',
  working: 'bg-sky-400',
  done: 'bg-emerald-400',
  failed: 'bg-red-400',
  sleeping: 'bg-indigo-400',
};

/* ------------------------------ pixel room ------------------------------ */

function Room({ activeDesks }: { activeDesks: Set<string> }) {
  const tiles = useMemo(() => {
    const out: ReactElement[] = [];
    for (let y = FLOOR_Y; y < H; y += 16) {
      for (let x = 0; x < W; x += 16) {
        const alt = ((x / 16 + y / 16) % 2) === 0;
        out.push(
          <rect key={`t${x}-${y}`} x={x} y={y} width={16} height={16} fill={alt ? '#2b2839' : '#262336'} />,
        );
      }
    }
    return out;
  }, []);

  return (
    <g shapeRendering="crispEdges">
      {/* wall */}
      <rect x={0} y={0} width={W} height={FLOOR_Y} fill="#232537" />
      <rect x={0} y={FLOOR_Y - 6} width={W} height={6} fill="#1b1d2b" />
      {/* floor */}
      {tiles}

      {/* window (night) */}
      <rect x={214} y={10} width={68} height={44} fill="#3a3f5c" />
      <rect x={217} y={13} width={62} height={38} fill="#0e1c3c" />
      <rect x={258} y={18} width={8} height={8} fill="#e8eaf2" />
      <rect x={224} y={22} width={2} height={2} fill="#c9d2f0" />
      <rect x={240} y={34} width={2} height={2} fill="#aab6e0" />
      <rect x={230} y={44} width={2} height={2} fill="#8f9bd0" />
      <rect x={246} y={13} width={2} height={38} fill="#3a3f5c" />
      <rect x={217} y={30} width={62} height={2} fill="#3a3f5c" />

      {/* whiteboard */}
      <rect x={22} y={12} width={68} height={40} fill="#4a4f63" />
      <rect x={25} y={15} width={62} height={34} fill="#d9dde8" />
      <rect x={31} y={22} width={30} height={2} fill="#7b86a8" />
      <rect x={31} y={29} width={44} height={2} fill="#7b86a8" />
      <rect x={31} y={36} width={22} height={2} fill="#9aa3bf" />

      {/* wall clock */}
      <rect x={148} y={18} width={16} height={16} fill="#3a3f5c" />
      <rect x={150} y={20} width={12} height={12} fill="#e8eaf2" />
      <rect x={155} y={22} width={2} height={5} fill="#3a3f5c" />
      <rect x={155} y={26} width={5} height={2} fill="#3a3f5c" />

      {/* coffee machine */}
      <rect x={288} y={74} width={22} height={30} fill="#3c4055" />
      <rect x={291} y={78} width={16} height={9} fill="#191c2a" />
      <rect x={295} y={92} width={8} height={6} fill="#cfd6e6" />
      <rect x={296} y={90} width={6} height={2} fill="#8f5a3c" />

      {/* plant */}
      <rect x={22} y={92} width={14} height={10} fill="#8a5a33" />
      <rect x={26} y={84} width={3} height={9} fill="#3f9e6a" />
      <rect x={22} y={86} width={4} height={3} fill="#3f9e6a" />
      <rect x={31} y={83} width={4} height={4} fill="#4ab07a" />

      {/* desks */}
      {ROSTER.map((p) => {
        const on = activeDesks.has(p.name);
        return (
          <g key={`desk-${p.name}`}>
            {/* monitor */}
            <rect x={p.desk.x - 7} y={p.desk.y - 15} width={14} height={10} fill="#2f3446" />
            <rect x={p.desk.x - 5} y={p.desk.y - 13} width={10} height={6} fill={on ? '#8ecbff' : '#4a5266'} />
            <rect x={p.desk.x - 1} y={p.desk.y - 5} width={2} height={3} fill="#2f3446" />
            {/* desktop */}
            <rect x={p.desk.x - 22} y={p.desk.y} width={44} height={3} fill="#8a6a45" />
            <rect x={p.desk.x - 22} y={p.desk.y + 3} width={44} height={3} fill="#5d4530" />
            <rect x={p.desk.x - 20} y={p.desk.y + 6} width={3} height={6} fill="#4a3626" />
            <rect x={p.desk.x + 17} y={p.desk.y + 6} width={3} height={6} fill="#4a3626" />
          </g>
        );
      })}
    </g>
  );
}

/* ------------------------------ the office ------------------------------ */

export function CharacterOffice() {
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const artifacts = useRunStore((s) => s.artifacts);
  const sleeping = quota?.sleeping ?? false;

  const stateOf = (name: string): AgentUiState => {
    const raw = stageToState(stages.find((s) => s.stage === name)?.status);
    return sleeping && (raw === 'working' || raw === 'failed') ? 'sleeping' : raw;
  };
  const stateRef = useRef(stateOf);
  stateRef.current = stateOf;

  const [movers, setMovers] = useState<Record<string, Mover>>(() =>
    Object.fromEntries(
      ROSTER.map((p) => [
        p.name,
        {
          x: p.desk.x,
          y: p.desk.y,
          tx: p.desk.x,
          ty: p.desk.y,
          dir: 1 as const,
          frame: 0,
          intent: { kind: 'work' as IntentKind, label: '자리에 있음' },
          waitUntil: 0,
        },
      ]),
    ),
  );

  /** Pick the next purposeful destination for an idle agent. */
  function decide(p: Persona, prev: Intent): { pt: Pt; intent: Intent } {
    // after a hand-off, head back to your own desk
    if (prev.kind === 'handoff') {
      return { pt: p.desk, intent: { kind: 'return', label: '자리로 돌아가는 중' } };
    }
    const others = ROSTER.filter((o) => o.name !== p.name);
    const mate = others[Math.floor(Math.random() * others.length)];
    const options: { pt: Pt; intent: Intent }[] = [
      { pt: COFFEE, intent: { kind: 'coffee', label: '커피 한 잔' } },
      { pt: WINDOW, intent: { kind: 'window', label: '창밖 보는 중' } },
      { pt: PLANT, intent: { kind: 'plant', label: '화분 구경' } },
      { pt: BOARD, intent: { kind: 'board', label: '아이디어 정리' } },
      { pt: { x: mate.desk.x - 24, y: mate.desk.y }, intent: { kind: 'chat', label: `${mate.role}와 얘기 중` } },
      { pt: p.desk, intent: { kind: 'work', label: '자리에 있음' } },
    ];
    return options[Math.floor(Math.random() * options.length)];
  }

  // main step loop — discrete, tile-ish movement with a walk cycle
  useEffect(() => {
    const id = setInterval(() => {
      const now = Date.now();
      setMovers((prev) => {
        const next: Record<string, Mover> = {};
        for (const p of ROSTER) {
          const m = { ...prev[p.name] };
          const st = stateRef.current(p.name);

          // working / napping agents are pinned to their desk
          if (st === 'working' && m.intent.kind !== 'handoff') {
            m.tx = p.desk.x;
            m.ty = p.desk.y;
            m.intent = { kind: 'work', label: '작업 중' };
          } else if (st === 'sleeping') {
            m.tx = p.desk.x;
            m.ty = p.desk.y;
            m.intent = { kind: 'rest', label: '쉬는 중' };
          }

          const dx = m.tx - m.x;
          const dy = m.ty - m.y;
          const dist = Math.hypot(dx, dy);

          if (dist > 0.5) {
            if (dist <= STEP) {
              m.x = m.tx;
              m.y = m.ty;
              m.frame = 0;
              m.waitUntil = now + 1800 + Math.random() * 2600;
            } else {
              m.x += (dx / dist) * STEP;
              m.y += (dy / dist) * STEP;
              m.dir = dx < 0 ? -1 : 1;
              m.frame = m.frame === 1 ? 2 : 1;
            }
          } else if (now >= m.waitUntil && st !== 'working' && st !== 'sleeping') {
            const d = decide(p, m.intent);
            m.tx = d.pt.x;
            m.ty = d.pt.y;
            m.intent = d.intent;
          }

          next[p.name] = m;
        }
        return next;
      });
    }, TICK);
    return () => clearInterval(id);
  }, []);

  // Real hand-off: when an agent produces an artifact, they walk it over to
  // the next agent's desk and say what they're passing along.
  const lastArtifact = artifacts[artifacts.length - 1];
  const [bubble, setBubble] = useState<{ agent: string; text: string } | null>(null);
  useEffect(() => {
    if (!lastArtifact) return;
    const from = lastArtifact.producedBy;
    const i = stages.findIndex((s) => s.stage === from);
    const to = i >= 0 && i + 1 < stages.length ? stages[i + 1].stage : null;
    const toPersona = ROSTER.find((p) => p.name === to);

    const summary = (lastArtifact.payload as { summary?: string } | null)?.summary ?? '';
    setBubble({ agent: from, text: summary.slice(0, 40) || '결과물을 넘겨요' });

    if (toPersona) {
      setMovers((prev) => {
        const m = prev[from];
        if (!m) return prev;
        return {
          ...prev,
          [from]: {
            ...m,
            tx: toPersona.desk.x - 24,
            ty: toPersona.desk.y,
            intent: { kind: 'handoff', label: `${toPersona.role}에게 전달하러 가는 중` },
            waitUntil: 0,
          },
        };
      });
    }
    const t = setTimeout(() => setBubble(null), 7000);
    return () => clearTimeout(t);
  }, [lastArtifact?.id]);

  const activeDesks = useMemo(
    () => new Set(ROSTER.filter((p) => stateOf(p.name) === 'working').map((p) => p.name)),
    [stages, sleeping],
  );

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

      <div className="relative w-full" style={{ aspectRatio: `${W} / ${H}` }}>
        <svg viewBox={`0 0 ${W} ${H}`} className="pixel-crisp absolute inset-0 h-full w-full">
          <Room activeDesks={activeDesks} />

          {/* agents, sorted so lower ones draw in front */}
          {[...ROSTER]
            .map((p, i) => ({ p, i, m: movers[p.name] }))
            .sort((a, b) => a.m.y - b.m.y)
            .map(({ p, i, m }) => {
              const st = stateOf(p.name);
              return (
                <g key={p.name} transform={`translate(${m.x} ${m.y - 16})`}>
                  <g transform={m.dir === -1 ? 'translate(16 0) scale(-1 1)' : undefined}>
                    <AgentSprite
                      colors={p.colors}
                      accessory={p.accessory}
                      frame={m.frame}
                      sleeping={st === 'sleeping'}
                      blinkDelay={i * 0.7}
                    />
                  </g>
                  {st === 'sleeping' && (
                    <text x={13} y={2} fontSize={6} fill="#a5b4fc" style={{ animation: 'pixel-zzz 2.4s infinite' }}>
                      z
                    </text>
                  )}
                </g>
              );
            })}
        </svg>

        {/* HTML overlay: names + what they're doing + speech bubble */}
        {ROSTER.map((p) => {
          const m = movers[p.name];
          const st = stateOf(p.name);
          return (
            <div
              key={`lbl-${p.name}`}
              className="pointer-events-none absolute -translate-x-1/2 text-center"
              style={{ left: `${(m.x / W) * 100}%`, top: `${(m.y / H) * 100}%` }}
            >
              <div className="flex items-center justify-center gap-1 whitespace-nowrap">
                <span className={`h-1.5 w-1.5 rounded-full ${DOT_COLOR[st]} ${st === 'working' ? 'animate-pulse' : ''}`} />
                <span className="text-[10px] font-medium text-slate-300">{p.role}</span>
              </div>
              <div className="whitespace-nowrap text-[9px] text-slate-500">{m.intent.label}</div>
            </div>
          );
        })}

        {bubble &&
          (() => {
            const m = movers[bubble.agent];
            if (!m) return null;
            return (
              <div
                className="pointer-events-none absolute w-max max-w-[160px] -translate-x-1/2 -translate-y-full rounded-lg border border-white/10 bg-[#1e2130] px-2 py-1 text-[10px] leading-snug text-slate-200 shadow-lg"
                style={{ left: `${(m.x / W) * 100}%`, top: `${((m.y - 20) / H) * 100}%` }}
              >
                {bubble.text}
              </div>
            );
          })()}
      </div>
    </section>
  );
}
