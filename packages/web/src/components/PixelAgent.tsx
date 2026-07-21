export interface AgentColors {
  hair: string;
  shirt: string;
  accent: string;
}

export type Accessory = { x: number; y: number; c: string }[];
export type Pose = 'stand' | 'walk' | 'sit' | 'type';

/**
 * 16x16 pixel person. Rows 0-13 are the body; the bottom rows swap per pose so
 * the character can walk (4-frame gait), sit at a desk, or type.
 *   .=. h=hair g=hair-hi s=skin n=skin-shadow e=eye w=brow m=mouth
 *   b=shirt c=collar d=shirt-shade k=arm/shoe l=belt p=pants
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
];
/** Row 13 (hands + belt) — swapped while typing so the hands bob. */
const HANDS = ['...slllllllds...', '..s.lllllllds...', '...slllllllds..s'];

/** Walk cycle: 0 = stand, then contact / passing / contact / passing. */
const LEGS = [
  ['.....pp..pp.....', '....kkk..kkk....'],
  ['....pp...pp.....', '...kkk...kkk....'],
  ['.....pp.pp......', '....kkk.kkk.....'],
  ['.....pp...pp....', '....kkk...kkk...'],
  ['......pp.pp.....', '.....kkk.kkk....'],
];
/** Seated: legs foreshortened so the character reads as sitting at the desk. */
const SEATED = ['....pppppp......', '...kk....kk.....'];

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
      return tint(c.hair, 0.22);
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
      return shade(c.shirt, 0.38);
    case 'd':
      return shade(c.shirt, 0.24);
    case 'k':
      return shade(c.shirt, 0.55);
    case 'l':
      return '#3b3348';
    case 'p':
      return '#2f2b40';
    default:
      return null;
  }
}

/** True on the "passing" frames of the gait, where the body rides a pixel higher. */
export function isPassingFrame(frame: number): boolean {
  return frame === 2 || frame === 4;
}

export function AgentSprite({
  colors,
  accessory = [],
  pose = 'stand',
  frame = 0,
  sleeping = false,
  blinkDelay = 0,
}: {
  colors: AgentColors;
  accessory?: Accessory;
  pose?: Pose;
  /** Walk frame 0-4, or typing frame when pose === 'type'. */
  frame?: number;
  sleeping?: boolean;
  blinkDelay?: number;
}) {
  const hands = pose === 'type' ? HANDS[1 + (frame % 2)] : HANDS[0];
  const lower = pose === 'sit' ? SEATED : LEGS[pose === 'walk' ? 1 + (frame % 4) : 0];
  const rows = [...BODY, hands, ...lower];

  return (
    <g shapeRendering="crispEdges">
      {pose !== 'sit' && <ellipse cx={8} cy={15.6} rx={3.6} ry={0.7} fill="rgba(0,0,0,0.35)" />}

      {rows.flatMap((row, y) =>
        row.split('').map((ch, x) => {
          const fill = colorFor(ch, colors);
          return fill ? <rect key={`b${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} /> : null;
        }),
      )}

      {accessory.map((px, i) => (
        <rect key={`a${i}`} x={px.x} y={px.y} width={1.02} height={1.02} fill={px.c} />
      ))}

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

      {sleeping &&
        [6, 9].map((x, i) => <rect key={`sl${i}`} x={x} y={4} width={1.02} height={1.02} fill={shade(SKIN, 0.2)} />)}
    </g>
  );
}
