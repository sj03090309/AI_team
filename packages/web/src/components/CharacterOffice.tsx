import { useEffect, useMemo, useRef, useState } from 'react';
import { markdownToLines } from '@aiteam/shared';
import { ROSTER } from '../agents';
import { usePageVisible } from '../usePageVisible';
import { selectTeamState, useRunStore, type TeamActivity } from '../store/runStore';
import { AgentSprite, isPassingFrame, type Facing, type Pose } from './PixelAgent';
import { activityOverlay } from './office/activityOverlay';
import { DeskFronts } from './office/Desks';
import { H, W } from './office/officeGeometry';
import {
  advanceMovers,
  loadMovers,
  officeWakeAt,
  restaggerMovers,
  saveMovers,
  sendOnHandoff,
  stageToState,
  TICK,
  type AgentUiState,
  type Mover,
} from './office/officeSim';
import { Room } from './office/Room';

/**
 * Chip colours per team state. Idle is deliberately neutral, not green — a
 * finished, empty queue is not an "all good, working away" condition.
 */
const TEAM_CHIP: Record<TeamActivity, React.CSSProperties> = {
  working: { '--chip-fg': 'var(--ok)', '--chip-bg': 'var(--ok-dim)' } as React.CSSProperties,
  sleeping: { '--chip-fg': 'var(--accent-hi)', '--chip-bg': 'var(--accent-dim)' } as React.CSSProperties,
  idle: { '--chip-fg': 'var(--text-3)', '--chip-bg': 'var(--surface-3)' } as React.CSSProperties,
};

/*
 * The pixel office. The scene's pieces live in ./office: the walkable grid and
 * path search (officeGeometry), the movement rules (officeSim), the room and
 * desk art (Room, Desks), and the at-desk gestures (activityOverlay). This
 * file wires them to the store and draws the people and their labels.
 */

/** A hand-off older than this is history, not something to act out on load. */
const HANDOFF_FRESH_MS = 2 * 60_000;

/** Status dot colours, from the shared token set (see index.css). */
const DOT_TOKEN: Record<AgentUiState, string> = {
  idle: 'var(--text-4)',
  working: 'var(--accent-hi)',
  done: 'var(--ok)',
  failed: 'var(--danger)',
  sleeping: 'var(--accent)',
};

/* ------------------------------ the office ------------------------------ */

/** Office-flavoured wording for the same three states the status bar shows. */
const OFFICE_LABEL: Record<TeamActivity, string> = {
  working: '근무 중',
  sleeping: '휴식 중',
  idle: '자리 지키는 중',
};

export function CharacterOffice({ embedded = false }: { embedded?: boolean }) {
  const stages = useRunStore((s) => s.stages);
  const quota = useRunStore((s) => s.quota);
  const artifacts = useRunStore((s) => s.artifacts);
  const tasks = useRunStore((s) => s.tasks);
  const currentRun = useRunStore((s) => s.currentRun);
  const team = selectTeamState({ tasks, quota, currentRun });
  const sleeping = quota?.sleeping ?? false;

  const stateOf = (name: string): AgentUiState => {
    const raw = stageToState(stages.find((s) => s.stage === name)?.status);
    return sleeping && (raw === 'working' || raw === 'failed') ? 'sleeping' : raw;
  };
  const stateRef = useRef(stateOf);
  stateRef.current = stateOf;

  const [movers, setMovers] = useState<Record<string, Mover>>(loadMovers);
  const visible = usePageVisible();

  // Persist the scene so a reload resumes it instead of restarting it. Written
  // on a slow timer (the 130ms tick would thrash localStorage) plus on the way
  // out, which is the case that actually matters for a refresh.
  const moversRef = useRef(movers);
  moversRef.current = movers;
  useEffect(() => {
    const save = () => saveMovers(moversRef.current);
    const id = visible ? setInterval(save, 2_000) : undefined;
    window.addEventListener('pagehide', save);
    return () => {
      if (id) clearInterval(id);
      window.removeEventListener('pagehide', save);
      save();
    };
  }, [visible]);

  useEffect(() => {
    // Everyone's waitUntil is wall-clock, so after a long hidden stretch they
    // are all overdue and would set off on the same tick. Re-stagger first —
    // the same synchronised-exodus problem the localStorage restore has.
    if (visible) setMovers((prev) => restaggerMovers(prev, Date.now()));
  }, [visible]);

  // When the scene next changes: 0 = something is moving now, so tick; a time
  // = everyone is still until then; Infinity = still until a stage or a
  // hand-off changes something (both re-render, which recomputes this).
  const wakeAt = visible ? officeWakeAt(movers, Date.now(), stateOf) : Infinity;
  const restUntil = wakeAt > Date.now() ? wakeAt : 0;
  // Re-reads the scene after a timed wake, even if that tick changed nothing.
  const [, setWoken] = useState(0);

  useEffect(() => {
    // The office is decoration. While the tab is hidden there is nothing to
    // animate for, so the timer stops entirely rather than computing seven
    // people's movement 7.7x a second all night. M60: the same while everyone
    // in view is sitting still — the timer sleeps until the next errand.
    if (!visible || restUntil === Infinity) return;
    const step = () => {
      const now = Date.now();
      setMovers((prev) => advanceMovers(prev, now, (name) => stateRef.current(name)));
    };
    if (restUntil === 0) {
      const id = setInterval(() => {
        step();
        // Settled without a change left to re-render for: look again, so the timer can stop.
        const now = Date.now();
        if (officeWakeAt(moversRef.current, now, stateRef.current) > now) setWoken((n) => n + 1);
      }, TICK);
      return () => clearInterval(id);
    }
    const t = setTimeout(() => {
      step();
      setWoken((n) => n + 1);
    }, Math.max(0, restUntil - Date.now()));
    return () => clearTimeout(t);
  }, [visible, restUntil]);

  const lastArtifact = artifacts[artifacts.length - 1];
  const [bubble, setBubble] = useState<{ agent: string; text: string } | null>(null);
  useEffect(() => {
    if (!lastArtifact) return;
    // Only a hand-off that just happened is acted out. On load the office is
    // handed the most recent record — often weeks old — and used to replay its
    // last hand-off every visit, so an idle team showed "팀장 · 대표에게
    // 전달하러 가는 중" with a bubble from a finished job.
    if (Date.now() - new Date(lastArtifact.createdAt).getTime() > HANDOFF_FRESH_MS) return;
    const from = lastArtifact.producedBy;
    const i = stages.findIndex((s) => s.stage === from);
    const to = i >= 0 && i + 1 < stages.length ? stages[i + 1].stage : null;
    const toPersona = ROSTER.find((p) => p.name === to);

    const summary = (lastArtifact.payload as { summary?: string } | null)?.summary ?? '';
    // First real line, markdown stripped — the raw text opened with "---" or
    // "**승인**" and the bubble showed exactly that.
    const first = markdownToLines(summary)[0] ?? '';
    setBubble({ agent: from, text: first.slice(0, 40) || '결과물을 넘겨요' });

    if (toPersona) {
      setMovers((prev) => sendOnHandoff(prev, from, toPersona));
    }
    const t = setTimeout(() => setBubble(null), 9000);
    return () => clearTimeout(t);
  }, [lastArtifact?.id]);

  // primitive so <Room> memo compares by value instead of Set identity
  const activeKey = useMemo(
    () => ROSTER.filter((p) => stateOf(p.name) === 'working').map((p) => p.name).join(','),
    [stages, sleeping],
  );

  return (
    <section className="panel flex flex-col overflow-hidden">
      <div className="panel-head">
        <div className="min-w-0">
          {!embedded && <h2 className="h-title">우리 팀 사무실</h2>}
          <p className={embedded ? 'text-[13px]' : 'h-sub'} style={embedded ? { color: 'var(--text-3)' } : undefined}>
            이름 아래가 지금 하는 일이에요.
          </p>
        </div>
        <span className="chip" style={TEAM_CHIP[team.activity]}>
          <span className={`chip-dot ${team.activity === 'working' ? 'animate-pulse' : ''}`} />
          {OFFICE_LABEL[team.activity]}
        </span>
      </div>

      <div className="relative w-full flex-1" style={{ aspectRatio: `${W} / ${H}` }}>
        <svg viewBox={`0 0 ${W} ${H}`} className="pixel-crisp absolute inset-0 h-full w-full">
          <Room activeKey={activeKey} />

          {[...ROSTER]
            .map((p, i) => ({ p, i, m: movers[p.name] }))
            .sort((a, b) => a.m.y - b.m.y)
            .map(({ p, i, m }) => {
              const st = stateOf(p.name);
              const dxLeg = m.tx - m.x;
              const dyLeg = m.ty - m.y;
              const moving = Math.hypot(dxLeg, dyLeg) > 0.5;
              const atDesk = Math.abs(m.x - p.desk.x) < 3 && Math.abs(m.y - p.desk.y) < 3;
              const pose: Pose = moving ? 'walk' : atDesk ? (st === 'working' ? 'type' : 'sit') : 'stand';
              const yOffset = pose === 'sit' || pose === 'type' ? -13 : moving && isPassingFrame(m.frame) ? -17 : -16;
              // turn away when heading upstage, or when facing the window / whiteboard
              const facing: Facing = moving
                ? dyLeg < -1.5 && Math.abs(dyLeg) > Math.abs(dxLeg)
                  ? 'back'
                  : 'front'
                : m.intent.kind === 'window' || m.intent.kind === 'board'
                  ? 'back'
                  : 'front';
              const talking = !moving && m.intent.kind === 'chat';

              return (
                // Position moves as a CSS transform rather than an SVG
                // attribute, so the browser fills in the gap between ticks.
                //
                // The simulation runs at ~8fps (TICK), which is right for the
                // *sprite* — a walk cycle that changes frame 60 times a second
                // stops looking like pixel art. But the same 8fps applied to
                // the character's position is a jump every 130ms, and that is
                // what made the office look like it was stuttering rather than
                // walking. Interpolating only the position keeps every drawn
                // pixel exactly as authored while the movement between them
                // becomes continuous. Linear, because a walk has no easing
                // inside a single step — ease it and each tick lurches.
                <g
                  key={p.name}
                  className="mover"
                  style={{ transform: `translate(${m.x - 8}px, ${m.y + yOffset}px)` }}
                >
                  <g transform={m.dir === -1 ? 'translate(16 0) scale(-1 1)' : undefined}>
                    <AgentSprite
                      colors={p.colors}
                      accessory={p.accessory}
                      overlay={activityOverlay(m.intent.kind, m.actFrame, moving)}
                      pose={pose}
                      facing={facing}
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
                  {talking && (
                    <text x={12} y={1} fontSize={7} fill="#cbd5f5" opacity={0.85}>
                      {m.actFrame % 24 < 8 ? '·' : m.actFrame % 24 < 16 ? '··' : '···'}
                    </text>
                  )}
                </g>
              );
            })}

          <DeskFronts />
        </svg>

        {ROSTER.map((p) => {
          const m = movers[p.name];
          const st = stateOf(p.name);
          return (
            <div
              key={`lbl-${p.name}`}
              className="mover-label pointer-events-none absolute -translate-x-1/2 text-center"
              style={{ left: `${(m.x / W) * 100}%`, top: `${(m.y / H) * 100}%` }}
            >
              {/* Names are words now ("서버 담당"), not abbreviations, so they
                  need more room — shrink the labels on narrow screens instead
                  of letting neighbouring desks collide. The text sits on top of
                  a busy pixel scene, so it carries its own dark shadow rather
                  than relying on whatever pixel happens to be behind it. */}
              <div
                className="flex items-center justify-center gap-1 whitespace-nowrap"
                style={{ textShadow: '0 1px 3px rgba(8,5,16,0.95), 0 0 8px rgba(8,5,16,0.8)' }}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${st === 'working' ? 'animate-pulse' : ''}`}
                  style={{ background: DOT_TOKEN[st], boxShadow: '0 0 4px rgba(8,5,16,0.9)' }}
                />
                <span
                  className="text-[8px] font-semibold sm:text-[10px]"
                  style={{ color: 'var(--text-1)' }}
                >
                  {p.role}
                </span>
              </div>
              <div
                className="whitespace-nowrap text-[7px] sm:text-[9px]"
                style={{ color: 'var(--text-3)', textShadow: '0 1px 3px rgba(8,5,16,0.95)' }}
              >
                {m.intent.label}
              </div>
            </div>
          );
        })}

        {bubble &&
          (() => {
            const m = movers[bubble.agent];
            if (!m) return null;
            return (
              <div
                className="mover-label pointer-events-none absolute w-max max-w-[170px] -translate-x-1/2 -translate-y-full rounded-lg px-2 py-1 text-[10px] leading-snug text-slate-100"
                style={{
                  background: 'rgba(38, 30, 58, 0.72)',
                  border: '1px solid rgba(255, 255, 255, 0.18)',
                  backdropFilter: 'blur(10px)',
                  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.12), 0 8px 20px rgba(10,6,24,0.4)',
                  left: `${(m.x / W) * 100}%`,
                  top: `${((m.y - 20) / H) * 100}%`,
                }}
              >
                {bubble.text}
              </div>
            );
          })()}
      </div>
    </section>
  );
}
