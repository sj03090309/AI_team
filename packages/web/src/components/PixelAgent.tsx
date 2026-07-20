export type AgentUiState = 'idle' | 'working' | 'done' | 'failed' | 'sleeping';

export interface AgentColors {
  hair: string;
  shirt: string;
  accent: string;
}

/**
 * A single 12x12 pixel-art person, authored once as a character grid and
 * recolored per agent (hair / shirt / accessory-band). Rendered as crisp SVG
 * rects so it stays sharp at any size.
 *   .=transparent  a=accessory band  h=hair  s=skin  e=eye  o=neck  b=shirt
 */
const SPRITE = [
  '............',
  '...aaaaaa...',
  '..hhhhhhhh..',
  '..hssssssh..',
  '..hsessesh..',
  '..hssssssh..',
  '...ssssss...',
  '....oooo....',
  '..bbbbbbbb..',
  '.bbbbbbbbbb.',
  '.bb.bbbb.bb.',
  '...b....b...',
];

const SKIN = '#f2c9a0';
const EYE = '#20142e';
const NECK = '#d9a97e';

function colorFor(ch: string, c: AgentColors): string | null {
  switch (ch) {
    case 'a':
      return c.accent;
    case 'h':
      return c.hair;
    case 's':
      return SKIN;
    case 'e':
      return EYE;
    case 'o':
      return NECK;
    case 'b':
      return c.shirt;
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

export function PixelAgent({
  colors,
  state,
  size = 56,
}: {
  colors: AgentColors;
  state: AgentUiState;
  size?: number;
}) {
  const dim = state === 'idle' ? 'opacity-70' : state === 'failed' ? 'opacity-60 grayscale' : '';

  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg
        viewBox="0 0 12 12"
        width={size}
        height={size}
        className={`pixel-crisp ${ANIM_CLASS[state]} ${dim}`}
        style={{ transformOrigin: '50% 100%' }}
      >
        {SPRITE.flatMap((row, y) =>
          row.split('').map((ch, x) => {
            const fill = colorFor(ch, colors);
            return fill ? <rect key={`${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} /> : null;
          }),
        )}
      </svg>

      {state === 'sleeping' && (
        <span
          className="pointer-events-none absolute -right-1 top-0 text-[10px] font-bold text-indigo-300"
          style={{ animation: 'pixel-zzz 2s ease-in-out infinite' }}
        >
          z
        </span>
      )}
      {state === 'working' && (
        <span className="pointer-events-none absolute -right-1 -top-1 text-[10px]">✨</span>
      )}
      {state === 'done' && (
        <span className="pointer-events-none absolute -right-1 -top-1 text-[11px]">✅</span>
      )}
      {state === 'failed' && (
        <span className="pointer-events-none absolute -right-1 -top-1 text-[11px]">❌</span>
      )}
    </div>
  );
}
