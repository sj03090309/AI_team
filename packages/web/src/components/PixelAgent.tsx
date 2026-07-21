export interface AgentColors {
  hair: string;
  shirt: string;
  accent: string;
}

export type Accessory = { x: number; y: number; c: string }[];

/**
 * 16x16 pixel person. Rows 0-13 are the body; the last two rows are swapped
 * per walk frame so stepping reads as an actual walk cycle.
 *   .=. h=hair s=skin n=skin-shadow e=eye w=brow m=mouth b=shirt d=shirt-shade k=arm/shoe p=pants
 */
const BODY = [
  '................',
  '.....gghhhh.....',
  '....ghhhhhhh....',
  '....hswsswsh....',
  '....hsessesh....',
  '....hsssssnh....',
  '....hssmmssh....',
  '.....ssssss.....',
  '......cssc......',
  '...ccbbbbbbcc...',
  '..kbbbbbbbbddk..',
  '..kbbbbbbbbddk..',
  '...bbbbbbbbdd...',
  '...slllllllds...',
];

/** Leg frames: 0 = stand, 1/2 = alternating steps. */
const LEGS = [
  ['.....pp..pp.....', '....kkk..kkk....'],
  ['....pp...pp.....', '...kkk...kkk....'],
  ['.....pp...pp....', '....kkk...kkk...'],
];

const SKIN = '#eec6a0';
const EYE = '#241a2b';
const MOUTH = '#c98b6b';
const BROW = '#5a4636';

function mix(hex: string, amt: number, toward: number): string {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  const m = (v: number) => Math.round(v + (toward - v) * amt);
  return `#${[m(r), m(g), m(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
const shade = (hex: string, amt: number) => mix(hex, amt, 0);
const tint = (hex: string, amt: number) => mix(hex, amt, 255);

function colorFor(ch: string, c: AgentColors): string | null {
  switch (ch) {
    case 'h':
      return c.hair;
    case 'g':
      return tint(c.hair, 0.22); // hair highlight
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
    case 'c':
      return shade(c.shirt, 0.38); // collar
    case 'd':
      return shade(c.shirt, 0.24);
    case 'k':
      return shade(c.shirt, 0.55);
    case 'l':
      return '#3b3348'; // belt
    case 'p':
      return '#2f2b40';
    default:
      return null;
  }
}

/**
 * Draws the agent as SVG content (a <g>) so it lives in the same pixel
 * coordinate space as the office scene. Origin is the sprite's top-left.
 */
export function AgentSprite({
  colors,
  accessory = [],
  frame = 0,
  sleeping = false,
  blinkDelay = 0,
}: {
  colors: AgentColors;
  accessory?: Accessory;
  /** 0 = standing, 1|2 = walk frames. */
  frame?: number;
  sleeping?: boolean;
  blinkDelay?: number;
}) {
  const rows = [...BODY, ...LEGS[frame] ?? LEGS[0]];

  return (
    <g shapeRendering="crispEdges">
      <ellipse cx={8} cy={15.6} rx={3.6} ry={0.7} fill="rgba(0,0,0,0.35)" />

      {rows.flatMap((row, y) =>
        row.split('').map((ch, x) => {
          const fill = colorFor(ch, colors);
          return fill ? <rect key={`b${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} /> : null;
        }),
      )}

      {accessory.map((px, i) => (
        <rect key={`a${i}`} x={px.x} y={px.y} width={1.02} height={1.02} fill={px.c} />
      ))}

      {/* eyelids — blink keeps them feeling alive */}
      {!sleeping &&
        [6, 9].map((x, i) => (
          <rect
            key={`lid${i}`}
            x={x}
            y={4}
            width={1.02}
            height={1.02}
            fill={SKIN}
            className="anim-blink"
            style={{ animationDelay: `${blinkDelay + i * 0.05}s` }}
          />
        ))}

      {/* closed eyes while napping */}
      {sleeping &&
        [6, 9].map((x, i) => <rect key={`sl${i}`} x={x} y={4} width={1.02} height={1.02} fill={shade(SKIN, 0.2)} />)}
    </g>
  );
}
