export type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';

export interface AgentColors {
  hair: string;
  shirt: string;
  accent: string;
}

/** A per-agent accessory drawn on top of the base sprite (glasses, headphones…). */
export type Accessory = { x: number; y: number; c: string }[];

/**
 * A 16x16 pixel-art person, authored once and recolored per agent, with a
 * per-agent accessory overlay for personality. Rendered as crisp SVG rects.
 *   .=transparent h=hair s=skin e=eye m=mouth b=shirt k=shade/arm p=pants
 */
const SPRITE = [
  '................',
  '.....hhhhhh.....',
  '....hhhhhhhh....',
  '....hssssssh....',
  '....hsessesh....',
  '....hssssssh....',
  '....hssmmssh....',
  '.....ssssss.....',
  '.......ss.......',
  '...bbbbbbbbbb...',
  '..bbbbbbbbbbbb..',
  '..kbbbbbbbbbbk..',
  '...bbbbbbbbbb...',
  '...sbbbbbbbbs...',
  '.....pp..pp.....',
  '.....kk..kk.....',
];

const SKIN = '#f4cfa6';
const EYE = '#20142e';
const MOUTH = '#cf9273';
const SHADE = '#221a30';
const PANTS = '#3a3652';

function colorFor(ch: string, c: AgentColors): string | null {
  switch (ch) {
    case 'h':
      return c.hair;
    case 's':
      return SKIN;
    case 'e':
      return EYE;
    case 'm':
      return MOUTH;
    case 'b':
      return c.shirt;
    case 'k':
      return SHADE;
    case 'p':
      return PANTS;
    default:
      return null;
  }
}

const ANIM_CLASS: Record<AgentUiState, string> = {
  idle: 'anim-idle',
  working: 'anim-work',
  done: '',
  failed: '',
  sleeping: 'anim-sleep',
};

// Eye pixel positions in the sprite (row 4), for the blink overlay.
const EYES: [number, number][] = [
  [6, 4],
  [9, 4],
];

export function PixelAgent({
  colors,
  accessory = [],
  state,
  index = 0,
  size = 64,
}: {
  colors: AgentColors;
  accessory?: Accessory;
  state: AgentUiState;
  /** Staggers idle motion + blink so the team doesn't move in lockstep. */
  index?: number;
  size?: number;
}) {
  const dim = state === 'idle' ? 'opacity-80' : state === 'failed' ? 'opacity-60 grayscale' : '';
  // Blink while "alive" — not when done/failed (those show a status badge instead).
  const blinks = state === 'idle' || state === 'working' || state === 'sleeping';

  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg
        viewBox="0 0 16 16"
        width={size}
        height={size}
        className={`pixel-crisp ${ANIM_CLASS[state]} ${dim}`}
        style={{ transformOrigin: '50% 100%', animationDelay: `${index * 0.5}s` }}
      >
        {SPRITE.flatMap((row, y) =>
          row.split('').map((ch, x) => {
            const fill = colorFor(ch, colors);
            return fill ? <rect key={`b${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} /> : null;
          }),
        )}

        {accessory.map((px, i) => (
          <rect key={`a${i}`} x={px.x} y={px.y} width={1.02} height={1.02} fill={px.c} />
        ))}

        {blinks &&
          EYES.map(([x, y], i) => (
            <rect
              key={`lid${i}`}
              x={x}
              y={y}
              width={1.02}
              height={1.02}
              fill={SKIN}
              className="anim-blink"
              style={{ animationDelay: `${index * 0.7 + i * 0.05}s` }}
            />
          ))}
      </svg>

      {state === 'sleeping' && (
        <span
          className="pointer-events-none absolute -right-0.5 top-0 text-xs font-bold text-indigo-300"
          style={{ animation: 'pixel-zzz 2.2s ease-in-out infinite' }}
        >
          z
        </span>
      )}
      {state === 'working' && (
        <span className="pointer-events-none absolute -right-0.5 -top-1 text-xs">✨</span>
      )}
      {state === 'done' && (
        <span className="pointer-events-none absolute -right-0.5 -top-1 text-sm">✅</span>
      )}
      {state === 'failed' && (
        <span className="pointer-events-none absolute -right-0.5 -top-1 text-sm">❌</span>
      )}
    </div>
  );
}
