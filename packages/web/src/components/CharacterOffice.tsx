import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ROSTER, type Persona } from '../agents';
import { useRunStore, type StageUiStatus } from '../store/runStore';
import { AgentSprite } from './PixelAgent';

/** Scene pixel grid — same units as the 16x16 characters. */
const W = 384;
const H = 180;
const FLOOR_Y = 76;
/** Slow, strolling pace: small steps on a calm tick reads much more natural. */
const STEP = 2.2;
const TICK = 150;

type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';
type Pt = { x: number; y: number };
type IntentKind = 'work' | 'rest' | 'handoff' | 'coffee' | 'window' | 'plant' | 'board' | 'chat' | 'return' | 'idle';
interface Intent {
  kind: IntentKind;
  label: string;
}
interface Mover extends Pt {
  tx: number;
  ty: number;
  dir: 1 | -1;
  frame: number;
  step: number;
  intent: Intent;
  waitUntil: number;
}

const COFFEE: Pt = { x: 344, y: 112 };
const PLANT: Pt = { x: 38, y: 110 };
const WINDOW: Pt = { x: 286, y: 92 };
const BOARD: Pt = { x: 72, y: 92 };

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

function Desk({ x, y, on }: { x: number; y: number; on: boolean }) {
  return (
    <g>
      {/* chair behind the desk */}
      <rect x={x - 6} y={y - 4} width={12} height={3} fill="#3b4054" />
      <rect x={x - 5} y={y - 1} width={2} height={5} fill="#2c3040" />
      <rect x={x + 3} y={y - 1} width={2} height={5} fill="#2c3040" />
      {/* monitor */}
      <rect x={x - 9} y={y - 19} width={18} height={13} fill="#22262f" />
      <rect x={x - 7} y={y - 17} width={14} height={9} fill={on ? '#8ecbff' : '#3c4557'} />
      {on && <rect x={x - 6} y={y - 16} width={6} height={1} fill="#dff0ff" />}
      {on && <rect x={x - 6} y={y - 14} width={10} height={1} fill="#b9e0ff" />}
      {on && <rect x={x - 6} y={y - 12} width={4} height={1} fill="#dff0ff" />}
      <rect x={x - 2} y={y - 6} width={4} height={2} fill="#22262f" />
      <rect x={x - 5} y={y - 4} width={10} height={1} fill="#1b1f27" />
      {/* desktop */}
      <rect x={x - 26} y={y} width={52} height={2} fill="#a07f52" />
      <rect x={x - 26} y={y + 2} width={52} height={3} fill="#7d6141" />
      <rect x={x - 26} y={y + 5} width={52} height={1} fill="#4f3d29" />
      {/* legs */}
      <rect x={x - 24} y={y + 6} width={3} height={8} fill="#4f3d29" />
      <rect x={x + 21} y={y + 6} width={3} height={8} fill="#4f3d29" />
      {/* desk clutter: keyboard, mouse, mug, papers */}
      <rect x={x - 10} y={y - 2} width={16} height={3} fill="#2f3646" />
      <rect x={x - 9} y={y - 1} width={14} height={1} fill="#454e63" />
      <rect x={x + 9} y={y - 2} width={4} height={3} fill="#3a4152" />
      <rect x={x - 20} y={y - 4} width={5} height={5} fill="#cfd6e6" />
      <rect x={x - 19} y={y - 6} width={3} height={2} fill="#c96f4a" />
      <rect x={x + 15} y={y - 3} width={8} height={4} fill="#dfe3ee" />
      <rect x={x + 16} y={y - 2} width={6} height={1} fill="#a9b2c7" />
    </g>
  );
}

function Room({ activeDesks }: { activeDesks: Set<string> }) {
  const floor = useMemo(() => {
    const out: ReactElement[] = [];
    for (let y = FLOOR_Y; y < H; y += 16) {
      for (let x = 0; x < W; x += 16) {
        const alt = (x / 16 + y / 16) % 2 === 0;
        out.push(<rect key={`t${x}-${y}`} x={x} y={y} width={16} height={16} fill={alt ? '#2c2939' : '#272435'} />);
        // plank seam for texture
        out.push(<rect key={`s${x}-${y}`} x={x} y={y} width={16} height={1} fill="#211f2e" opacity={0.5} />);
      }
    }
    return out;
  }, []);

  return (
    <g shapeRendering="crispEdges">
      {/* wall + wainscot + baseboard */}
      <rect x={0} y={0} width={W} height={FLOOR_Y} fill="#252739" />
      <rect x={0} y={54} width={W} height={16} fill="#202232" />
      <rect x={0} y={54} width={W} height={1} fill="#33364c" />
      <rect x={0} y={FLOOR_Y - 6} width={W} height={6} fill="#191b28" />
      {floor}
      {/* rug — subtle, sits into the floor rather than on top of it */}
      <rect x={138} y={130} width={108} height={26} fill="#2f2c3f" />
      <rect x={142} y={132} width={100} height={22} fill="#343047" />
      <rect x={150} y={137} width={84} height={12} fill="#2f2c3f" />
      {[140, 148, 156, 164, 172, 180, 188, 196, 204, 212, 220, 228, 236].map((fx) => (
        <rect key={`fr${fx}`} x={fx} y={156} width={4} height={2} fill="#2b2839" />
      ))}

      {/* ceiling lamps */}
      {[96, 288].map((lx) => (
        <g key={`lamp${lx}`}>
          <rect x={lx - 1} y={0} width={2} height={8} fill="#3a3f57" />
          <rect x={lx - 9} y={8} width={18} height={4} fill="#4a5069" />
          <rect x={lx - 7} y={12} width={14} height={2} fill="#f2e2a8" opacity={0.85} />
        </g>
      ))}

      {/* whiteboard */}
      <rect x={30} y={14} width={82} height={44} fill="#4a4f63" />
      <rect x={33} y={17} width={76} height={38} fill="#dfe3ee" />
      <rect x={39} y={24} width={38} height={2} fill="#6f7ba0" />
      <rect x={39} y={31} width={56} height={2} fill="#6f7ba0" />
      <rect x={39} y={38} width={28} height={2} fill="#95a0c0" />
      <rect x={39} y={45} width={46} height={2} fill="#95a0c0" />
      <rect x={96} y={50} width={10} height={3} fill="#c96f4a" />

      {/* wall clock */}
      <rect x={176} y={18} width={18} height={18} fill="#3a3f5c" />
      <rect x={178} y={20} width={14} height={14} fill="#eef1f8" />
      <rect x={184} y={22} width={2} height={6} fill="#3a3f5c" />
      <rect x={184} y={26} width={6} height={2} fill="#3a3f5c" />

      {/* bookshelf */}
      <rect x={210} y={20} width={40} height={38} fill="#4a3626" />
      <rect x={212} y={22} width={36} height={34} fill="#2e2419" />
      {[24, 34, 44].map((sy) => (
        <rect key={`shelf${sy}`} x={212} y={sy + 8} width={36} height={2} fill="#4a3626" />
      ))}
      {[
        [214, 24, '#c96f4a'],
        [218, 24, '#7fa9d8'],
        [222, 24, '#8fc79a'],
        [214, 34, '#d8b26a'],
        [219, 34, '#a78fd8'],
        [231, 44, '#c96f4a'],
        [236, 44, '#7fa9d8'],
      ].map(([bx, by, c], i) => (
        <rect key={`bk${i}`} x={bx as number} y={by as number} width={3} height={8} fill={c as string} />
      ))}

      {/* night window with city skyline + sill */}
      <rect x={272} y={12} width={84} height={46} fill="#3a3f5c" />
      <rect x={275} y={15} width={78} height={40} fill="#0d1a38" />
      {/* stars */}
      {[
        [282, 20],
        [300, 26],
        [330, 19],
        [344, 33],
        [292, 40],
      ].map(([sx, sy], i) => (
        <rect key={`st${i}`} x={sx} y={sy} width={2} height={2} fill="#cdd6f4" opacity={0.9} />
      ))}
      <rect x={334} y={20} width={10} height={10} fill="#eef1f8" />
      <rect x={336} y={22} width={3} height={3} fill="#d6dcee" />
      {/* skyline */}
      {[
        [277, 44, 8, 11],
        [287, 40, 6, 15],
        [295, 46, 10, 9],
        [307, 38, 7, 17],
        [316, 44, 9, 11],
        [327, 41, 6, 14],
        [335, 47, 12, 8],
      ].map(([bx, by, bw, bh], i) => (
        <rect key={`bl${i}`} x={bx} y={by} width={bw} height={bh} fill="#161f3d" />
      ))}
      {[
        [279, 47],
        [289, 43],
        [309, 41],
        [318, 47],
        [329, 44],
      ].map(([lx, ly], i) => (
        <rect key={`wl${i}`} x={lx} y={ly} width={2} height={2} fill="#f2d98a" opacity={0.8} />
      ))}
      {/* muntins + sill */}
      <rect x={313} y={15} width={2} height={40} fill="#3a3f5c" />
      <rect x={275} y={33} width={78} height={2} fill="#3a3f5c" />
      <rect x={268} y={56} width={92} height={4} fill="#4a4f63" />

      {/* coffee corner */}
      <rect x={334} y={86} width={30} height={6} fill="#7d6141" />
      <rect x={338} y={64} width={22} height={24} fill="#3c4055" />
      <rect x={341} y={68} width={16} height={8} fill="#171a26" />
      <rect x={341} y={78} width={4} height={3} fill="#c96f4a" />
      <rect x={347} y={78} width={4} height={3} fill="#6f7ba0" />
      <rect x={344} y={82} width={8} height={5} fill="#e7ecf7" />
      <rect x={345} y={80} width={6} height={2} fill="#8f5a3c" />
      <rect x={330} y={92} width={6} height={7} fill="#cfd6e6" />

      {/* potted plant */}
      <rect x={26} y={96} width={18} height={12} fill="#8a5a33" />
      <rect x={26} y={96} width={18} height={2} fill="#a8703f" />
      <rect x={33} y={84} width={3} height={13} fill="#3f9e6a" />
      <rect x={27} y={87} width={6} height={3} fill="#3f9e6a" />
      <rect x={36} y={90} width={6} height={3} fill="#4ab07a" />
      <rect x={29} y={82} width={4} height={4} fill="#4ab07a" />
      <rect x={37} y={83} width={5} height={4} fill="#3f9e6a" />

      {/* desks */}
      {ROSTER.map((p) => (
        <Desk key={`desk-${p.name}`} x={p.desk.x} y={p.desk.y} on={activeDesks.has(p.name)} />
      ))}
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
          step: 0,
          intent: { kind: 'work' as IntentKind, label: '자리에 있음' },
          waitUntil: 0,
        },
      ]),
    ),
  );

  function decide(p: Persona, prev: Intent): { pt: Pt; intent: Intent } {
    if (prev.kind === 'handoff') return { pt: p.desk, intent: { kind: 'return', label: '자리로 돌아가는 중' } };

    const others = ROSTER.filter((o) => o.name !== p.name);
    const mate = others[Math.floor(Math.random() * others.length)];
    const options: { pt: Pt; intent: Intent }[] = [
      { pt: COFFEE, intent: { kind: 'coffee', label: '커피 한 잔' } },
      { pt: WINDOW, intent: { kind: 'window', label: '창밖 보는 중' } },
      { pt: PLANT, intent: { kind: 'plant', label: '화분에 물 주는 중' } },
      { pt: BOARD, intent: { kind: 'board', label: '아이디어 정리' } },
      { pt: { x: mate.desk.x - 28, y: mate.desk.y }, intent: { kind: 'chat', label: `${mate.role}와 얘기 중` } },
      { pt: p.desk, intent: { kind: 'idle', label: '자리에서 쉬는 중' } },
      { pt: p.desk, intent: { kind: 'idle', label: '자리 정리 중' } },
    ];
    return options[Math.floor(Math.random() * options.length)];
  }

  useEffect(() => {
    const id = setInterval(() => {
      const now = Date.now();
      setMovers((prev) => {
        const next: Record<string, Mover> = {};
        for (const p of ROSTER) {
          const m = { ...prev[p.name] };
          const st = stateRef.current(p.name);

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
              m.step = 0;
              // linger a good while before the next errand — unhurried
              m.waitUntil = now + 5000 + Math.random() * 9000;
            } else {
              m.x += (dx / dist) * STEP;
              m.y += (dy / dist) * STEP;
              m.dir = dx < 0 ? -1 : 1;
              m.step += 1;
              // change leg frame every 3 ticks so the stride matches the pace
              if (m.step % 3 === 0) m.frame = m.frame === 1 ? 2 : 1;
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

  // real hand-off: walk the result over to the next agent's desk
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
            tx: toPersona.desk.x - 28,
            ty: toPersona.desk.y,
            intent: { kind: 'handoff', label: `${toPersona.role}에게 전달하러 가는 중` },
            waitUntil: 0,
          },
        };
      });
    }
    const t = setTimeout(() => setBubble(null), 9000);
    return () => clearTimeout(t);
  }, [lastArtifact?.id]);

  const activeDesks = useMemo(
    () => new Set(ROSTER.filter((p) => stateOf(p.name) === 'working').map((p) => p.name)),
    [stages, sleeping],
  );

  return (
    <section className="panel flex flex-col overflow-hidden">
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

      <div className="relative w-full flex-1" style={{ aspectRatio: `${W} / ${H}` }}>
        <svg viewBox={`0 0 ${W} ${H}`} className="pixel-crisp absolute inset-0 h-full w-full">
          <Room activeDesks={activeDesks} />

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
                className="pointer-events-none absolute w-max max-w-[170px] -translate-x-1/2 -translate-y-full rounded-lg border border-white/10 bg-[#1e2130] px-2 py-1 text-[10px] leading-snug text-slate-200 shadow-lg"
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
