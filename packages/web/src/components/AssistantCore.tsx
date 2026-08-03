import { useRunStore, selectTeamState } from '../store/runStore';

/**
 * 비서 — the assistant, given a face at last (M28).
 *
 * Everyone else on this team has one: the office view draws nine characters
 * who sit down, walk over to each other and hand work along. The assistant,
 * which is the one you actually talk to and the only one that speaks for the
 * whole program, was a `◆` in a rounded square. It read as a logo, so the
 * dashboard felt like a tool with a chat box bolted on rather than something
 * with anyone home.
 *
 * Deliberately NOT a tenth character in the office. The assistant is not a
 * colleague working alongside them — it is what you address when you want the
 * program, so it belongs in the chrome (the header, the reply avatar), present
 * everywhere and seated nowhere.
 *
 * Two rules keep it from being decoration:
 *
 * 1. **It only ever shows what is true.** Every state below is read from the
 *    same store the panels read. A core that spins because spinning looks
 *    alive is a lie told sixty times a second, and it teaches the owner to
 *    stop believing the screen.
 * 2. **It animates transforms and opacity only**, and stops entirely under
 *    `prefers-reduced-motion`. Something that sits on screen all night must
 *    never be the reason a fan turns on — see the keyframes in index.css.
 */

export type CoreState = 'idle' | 'working' | 'attention' | 'sleeping';

const STATE_LABEL: Record<CoreState, string> = {
  idle: '비서 대기 중',
  working: '팀이 일하는 중',
  attention: '봐주셔야 할 일이 있어요',
  sleeping: '사용량을 다 써서 쉬는 중',
};

/**
 * What the core is reflecting, in the order that matters to the owner.
 *
 * Attention outranks working: if something needs a person, that is the fact
 * worth carrying in the corner of the eye, even while other work continues.
 */
export function useCoreState(): CoreState {
  return useRunStore((s) => {
    const team = selectTeamState(s);
    if (team.activity === 'sleeping') return 'sleeping';
    const needsOwner = s.tasks.some((t) => t.status === 'failed' || t.status === 'needs-review');
    if (needsOwner) return 'attention';
    if (team.activity === 'working') return 'working';
    return 'idle';
  });
}

export function AssistantCore({
  size = 36,
  state,
  /** Set on the decorative copies (the chat avatar) so it isn't read twice. */
  decorative = false,
  /**
   * Draw it, don't run it (M31).
   *
   * One of these appears beside every message the assistant has ever sent, and
   * each animated copy is three infinite animations — two rotations and a
   * breathing glow. Twenty replies on screen meant sixty animations running
   * forever to say the same thing the one in the header already says. The
   * copies next to messages are a speaker's mark, not a status light; only
   * the header's needs to move.
   */
  still = false,
}: {
  size?: number;
  state: CoreState;
  decorative?: boolean;
  still?: boolean;
}) {
  const label = STATE_LABEL[state];

  return (
    <span
      className={`core core-${state}${still ? ' core-still' : ''}`}
      style={{ width: size, height: size }}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative ? 'true' : undefined}
      title={decorative ? undefined : label}
    >
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true">
        {/* Outer reticle. Dashed so the rotation is legible at 28px — a solid
            ring turning looks like nothing at all. */}
        <circle className="core-ring-outer" cx="24" cy="24" r="21" />
        {/* Two opposed arcs, turning the other way. The counter-rotation is
            what makes it read as a mechanism rather than a spinner. */}
        <g className="core-ring-mid">
          <path d="M 24 7 A 17 17 0 0 1 41 24" />
          <path d="M 24 41 A 17 17 0 0 1 7 24" />
        </g>
        {/* Inner well and the core itself. */}
        <circle className="core-ring-inner" cx="24" cy="24" r="11.5" />
        <circle className="core-center" cx="24" cy="24" r="5.5" />
      </svg>
    </span>
  );
}

/** The header's copy, wired to live state. */
export function HeaderCore() {
  return <AssistantCore size={38} state={useCoreState()} />;
}
