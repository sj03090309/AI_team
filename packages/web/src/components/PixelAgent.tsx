export type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';

export interface AgentColors {
  hair: string;
  shirt: string;
  accent: string;
}

export type Accessory = { x: number; y: number; c: string }[];

/**
 * 16x16 pixel-art person, authored once and recolored per agent. Uses a small
 * shade/highlight system for depth (shirt shadow, skin shadow, eyebrows) plus
 * a soft ground shadow so it reads as crafted rather than flat.
 *   .=. h=hair s=skin n=skin-shadow e=eye w=brow m=mouth b=shirt d=shirt-shade k=arm/shoe p=pants
 */
const SPRITE = [
  '................',
  '.....hhhhhh.....',
  '....hhhhhhhh....',
  '....hswsswsh....',
  '....hsessesh....',
  '....hsssssnh....',
  '....hssmmssh....',
  '.....ssssss.....',
  '.......ss.......',
  '...bbbbbbbbdd...',
  '..kbbbbbbbbddk..',
  '..kbbbbbbbbddk..',
  '...bbbbbbbbdd...',
  '...sbbbbbbdds...',
  '.....pp..pp.....',
  '.....kk..kk.....',
];

const SKIN = '#eec6a0';
const EYE = '#241a2b';
const MOUTH = '#c98b6b';
const BROW = '#5a4636';

/** Mix a hex color toward black (amt 0..1). */
function shade(hex: string, amt: number): string {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const m = (v: number) => Math.round(v * (1 - amt));
  return `#${[m(r), m(g), m(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function colorFor(ch: string, c: AgentColors): string | null {
  switch (ch) {
    case 'h':
      return c.hair;
    case 's':
      return SKIN;
    case 'n':
      return shade(SKIN, 0.14);
    case 'e':
      return EYE;
    case 'w':
      return BROW;
    case 'm':
      return MOUTH;
    case 'b':
      return c.shirt;
    case 'd':
      return shade(c.shirt, 0.24);
    case 'k':
      return shade(c.shirt, 0.55);
    case 'p':
      return '#2f2b40';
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
  index?: number;
  size?: number;
}) {
  const dim = state === 'idle' ? 'opacity-90' : state === 'failed' ? 'opacity-55 grayscale' : '';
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
        {/* soft ground shadow */}
        <ellipse cx="8" cy="15.6" rx="3.6" ry="0.7" fill="rgba(0,0,0,0.35)" />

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
          className="pointer-events-none absolute right-0 top-0 text-[11px] font-semibold text-indigo-300/90"
          style={{ animation: 'pixel-zzz 2.4s ease-in-out infinite' }}
        >
          z
        </span>
      )}
    </div>
  );
}
