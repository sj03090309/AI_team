import { memo } from 'react';

export interface AgentColors {
  hair: string;
  shirt: string;
  accent: string;
}

export type Accessory = { x: number; y: number; c: string }[];
export type Pose = 'stand' | 'walk' | 'sit' | 'type';
export type Facing = 'front' | 'back';

/**
 * 16x16 pixel person. Rows 0-12 are the torso/head, then a hands row and the
 * pose-dependent legs. A separate back-view head lets characters turn away
 * when they walk upstage or face the window/whiteboard.
 *   .=. h=hair g=hair-hi s=skin n=skin-shadow e=eye w=brow m=mouth
 *   b=shirt c=collar d=shirt-shade k=arm/shoe l=belt p=pants
 */
const BODY_FRONT = [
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
const BODY_BACK = [
  '................',
  '.....gghhhh.....',
  '....ghhhhhhh....',
  '....hhhhhhhh....',
  '....hhhhhhhh....',
  '....hhhhhhhh....',
  '....hhhhhhhn....',
  '.....hhhhhh.....',
  '......cssc......',
  '...ccbbbbbbcc...',
  '..kbbbbbbbbddk..',
  '..kbbbbbbbbddk..',
  '...bbbbbbbbdd...',
];

const HANDS = ['...slllllllds...', '..s.lllllllds...', '...slllllllds..s'];

/** Walk cycle: 0 = stand, then contact / passing / contact / passing. */
const LEGS = [
  ['.....pp..pp.....', '....kkk..kkk....'],
  ['....pp...pp.....', '...kkk...kkk....'],
  ['.....pp.pp......', '....kkk.kkk.....'],
  ['.....pp...pp....', '....kkk...kkk...'],
  ['......pp.pp.....', '.....kkk.kkk....'],
];
/** Seated: thighs foreshorten toward the viewer, shins drop to the floor. */
const SEATED = ['..pppppppppp....', '...kk....kk.....'];
/** Arms come forward onto the desk when seated. */
const SEATED_HANDS = '..sllllllllds..s';

/** Arms swing opposite the legs on the contact frames. */
const ARM_SWING: Record<number, { x: number; y: number }[]> = {
  1: [
    { x: 2, y: 12 },
    { x: 13, y: 9 },
  ],
  3: [
    { x: 2, y: 9 },
    { x: 13, y: 12 },
  ],
};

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

export function isPassingFrame(frame: number): boolean {
  return frame === 2 || frame === 4;
}

/**
 * Content-equality for the overlay pixel list. The parent rebuilds this array
 * every tick (activityOverlay), but its CONTENT only changes on animation
 * beats — comparing by value lets memo skip the ~200-rect rebuild for every
 * seated character on the ticks where nothing about them actually changed.
 */
function sameAccessory(a: Accessory = [], b: Accessory = []): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].x !== b[i].x || a[i].y !== b[i].y || a[i].c !== b[i].c) return false;
  }
  return true;
}

function AgentSpriteInner({
  colors,
  accessory = [],
  overlay = [],
  pose = 'stand',
  facing = 'front',
  frame = 0,
  sleeping = false,
  blinkDelay = 0,
}: {
  colors: AgentColors;
  accessory?: Accessory;
  /** Extra pixels for what the character is doing right now (cup, marker, papers…). */
  overlay?: Accessory;
  pose?: Pose;
  facing?: Facing;
  frame?: number;
  sleeping?: boolean;
  blinkDelay?: number;
}) {
  const back = facing === 'back';
  const seated = pose === 'sit' || pose === 'type';
  const hands = pose === 'type' ? HANDS[1 + (frame % 2)] : seated ? SEATED_HANDS : HANDS[0];
  const lower = seated ? SEATED : LEGS[pose === 'walk' ? 1 + (frame % 4) : 0];
  const rows = [...(back ? BODY_BACK : BODY_FRONT), hands, ...lower];
  const armColor = shade(colors.shirt, 0.55);
  const swing = pose === 'walk' ? (ARM_SWING[((frame - 1) % 4) + 1] ?? []) : [];
  // hats stay visible from behind; face-worn props (glasses…) do not
  const props = back ? accessory.filter((a) => a.y <= 2) : accessory;

  return (
    <g shapeRendering="crispEdges">
      {!seated && <ellipse cx={8} cy={15.6} rx={3.6} ry={0.7} fill="rgba(0,0,0,0.35)" />}

      {rows.flatMap((row, y) =>
        row.split('').map((ch, x) => {
          const fill = colorFor(ch, colors);
          return fill ? <rect key={`b${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} /> : null;
        }),
      )}

      {swing.map((px, i) => (
        <rect key={`sw${i}`} x={px.x} y={px.y} width={1.02} height={1.02} fill={armColor} />
      ))}

      {props.map((px, i) => (
        <rect key={`a${i}`} x={px.x} y={px.y} width={1.02} height={1.02} fill={px.c} />
      ))}

      {overlay.map((px, i) => (
        <rect key={`o${i}`} x={px.x} y={px.y} width={1.02} height={1.02} fill={px.c} />
      ))}

      {!back && !sleeping &&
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

      {!back && sleeping &&
        [6, 9].map((x, i) => <rect key={`sl${i}`} x={x} y={4} width={1.02} height={1.02} fill={shade(SKIN, 0.2)} />)}
    </g>
  );
}

export const AgentSprite = memo(AgentSpriteInner, (prev, next) => {
  return (
    prev.colors === next.colors &&
    prev.pose === next.pose &&
    prev.facing === next.facing &&
    prev.frame === next.frame &&
    prev.sleeping === next.sleeping &&
    prev.blinkDelay === next.blinkDelay &&
    sameAccessory(prev.accessory, next.accessory) &&
    sameAccessory(prev.overlay, next.overlay)
  );
});
