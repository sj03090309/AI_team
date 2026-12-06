import { memo } from 'react';
import { ROSTER } from '../../agents';

/* Desks are drawn in two halves so a seated person sits between them. */

/** Role-specific clutter that sits on the right of each desk. */
function DeskProp({ name, x, y }: { name: string; x: number; y: number }) {
  switch (name) {
    case 'ceo': // desk nameplate + a single decisive coffee
      return (
        <g>
          <rect x={x + 14} y={y - 3} width={13} height={3} fill="#8a6b3f" />
          <rect x={x + 15} y={y - 2} width={11} height={1} fill="#e6d9b8" />
          <rect x={x + 16} y={y - 8} width={5} height={5} fill="#dfe4f0" />
          <rect x={x + 17} y={y - 9} width={3} height={1} fill="#8f5a3c" />
        </g>
      );
    case 'pm': // kanban mini-board + sticky notes
      return (
        <g>
          <rect x={x + 14} y={y - 9} width={12} height={8} fill="#e6eaf4" />
          <rect x={x + 15} y={y - 8} width={3} height={2} fill="#e8c85a" />
          <rect x={x + 19} y={y - 8} width={3} height={2} fill="#8fd0a8" />
          <rect x={x + 23} y={y - 8} width={2} height={2} fill="#e89bb0" />
          <rect x={x + 15} y={y - 5} width={3} height={2} fill="#7fa9d8" />
          <rect x={x + 19} y={y - 5} width={3} height={2} fill="#e8c85a" />
          <rect x={x + 15} y={y - 1} width={7} height={1} fill="#9aa3bf" />
        </g>
      );
    case 'backend': // laptop as a second screen + energy drink
      return (
        <g>
          <rect x={x + 14} y={y - 8} width={11} height={7} fill="#2b3040" />
          <rect x={x + 15} y={y - 7} width={9} height={5} fill="#5f89b8" />
          <rect x={x + 15} y={y - 6} width={6} height={1} fill="#cfe4ff" />
          <rect x={x + 15} y={y - 4} width={4} height={1} fill="#9fc4ee" />
          <rect x={x + 13} y={y - 1} width={13} height={2} fill="#3c4356" />
          <rect x={x + 10} y={y - 5} width={3} height={5} fill="#4ab07a" />
          <rect x={x + 10} y={y - 5} width={3} height={1} fill="#77d6a4" />
        </g>
      );
    case 'frontend': // colour swatches + stylus
      return (
        <g>
          <rect x={x + 14} y={y - 3} width={12} height={4} fill="#2e3446" />
          {['#e07a9a', '#6fc3d8', '#e6c877', '#8fd0a8'].map((c, i) => (
            <rect key={c} x={x + 15 + i * 3} y={y - 2} width={2} height={2} fill={c} />
          ))}
          <rect x={x + 16} y={y - 6} width={8} height={1} fill="#cfd6e6" />
          <rect x={x + 23} y={y - 6} width={2} height={1} fill="#c96f4a" />
        </g>
      );
    case 'techlead': // dual reading: an open book + magnifier
      return (
        <g>
          <rect x={x + 14} y={y - 3} width={6} height={3} fill="#e6eaf4" />
          <rect x={x + 20} y={y - 3} width={6} height={3} fill="#dfe4f0" />
          <rect x={x + 19} y={y - 3} width={1} height={3} fill="#9aa3bf" />
          <rect x={x + 15} y={y - 2} width={4} height={1} fill="#9aa3bf" />
          <rect x={x + 21} y={y - 2} width={4} height={1} fill="#9aa3bf" />
          <rect x={x + 22} y={y - 8} width={4} height={4} fill="#bfe9db" />
          <rect x={x + 23} y={y - 7} width={2} height={2} fill="#3f9e82" />
          <rect x={x + 24} y={y - 4} width={1} height={3} fill="#6b4423" />
        </g>
      );
    case 'designer': // drawing tablet + pen cup
      return (
        <g>
          <rect x={x + 13} y={y - 4} width={10} height={5} fill="#2e3446" />
          <rect x={x + 14} y={y - 3} width={8} height={3} fill="#cfd6e6" />
          <rect x={x + 16} y={y - 2} width={3} height={1} fill="#c99a3f" />
          <rect x={x + 24} y={y - 5} width={3} height={6} fill="#3c4356" />
          <rect x={x + 24} y={y - 8} width={1} height={3} fill="#e6c877" />
          <rect x={x + 26} y={y - 7} width={1} height={2} fill="#e07a9a" />
        </g>
      );
    case 'qa': // clipboard with ticks + a bug jar
      return (
        <g>
          <rect x={x + 14} y={y - 7} width={8} height={8} fill="#e6eaf4" />
          <rect x={x + 16} y={y - 8} width={4} height={2} fill="#9aa3bf" />
          <rect x={x + 15} y={y - 5} width={2} height={1} fill="#4ab07a" />
          <rect x={x + 15} y={y - 3} width={2} height={1} fill="#4ab07a" />
          <rect x={x + 15} y={y - 1} width={2} height={1} fill="#c4544f" />
          <rect x={x + 23} y={y - 5} width={4} height={5} fill="#bfe2f5" />
          <rect x={x + 24} y={y - 6} width={2} height={1} fill="#8fa3b8" />
          <rect x={x + 24} y={y - 3} width={1} height={1} fill="#241a2b" />
        </g>
      );
    case 'devops': // mini server rack with blinking-ish LEDs
      return (
        <g>
          <rect x={x + 14} y={y - 9} width={10} height={9} fill="#2b303f" />
          <rect x={x + 15} y={y - 8} width={8} height={2} fill="#3c4356" />
          <rect x={x + 15} y={y - 5} width={8} height={2} fill="#3c4356" />
          <rect x={x + 15} y={y - 2} width={8} height={1} fill="#3c4356" />
          <rect x={x + 21} y={y - 8} width={1} height={1} fill="#6fd08a" />
          <rect x={x + 21} y={y - 5} width={1} height={1} fill="#e6c02a" />
          <rect x={x + 19} y={y - 8} width={1} height={1} fill="#6fd08a" className="anim-screen" />
        </g>
      );
    default:
      return null;
  }
}

/** Everything behind the person: chair, drawers, monitor, cabling. */
export const DeskBack = memo(function DeskBack({ x, y, on }: { x: number; y: number; on: boolean }) {
  return (
    <g>
      <ellipse cx={x} cy={y + 15} rx={29} ry={3} fill="rgba(0,0,0,0.28)" />

      {/* task chair: tall padded back, seat, gas post, star base + castors */}
      <rect x={x - 9} y={y - 17} width={18} height={12} fill="#39405a" />
      <rect x={x - 7} y={y - 15} width={14} height={8} fill="#4a5273" />
      <rect x={x - 7} y={y - 15} width={14} height={1} fill="#5b648a" />
      <rect x={x - 11} y={y - 5} width={22} height={3} fill="#39405a" />
      <rect x={x - 1} y={y - 2} width={2} height={7} fill="#2c3040" />
      <rect x={x - 10} y={y + 5} width={20} height={2} fill="#2c3040" />
      <rect x={x - 11} y={y + 7} width={3} height={2} fill="#20242f" />
      <rect x={x + 8} y={y + 7} width={3} height={2} fill="#20242f" />

      {/* monitor, set to the left so it never hides a face */}
      <rect x={x - 25} y={y - 20} width={19} height={14} fill="#1e222b" />
      <rect x={x - 23} y={y - 18} width={15} height={10} fill={on ? '#7cc0f5' : '#39414f'} className={on ? 'anim-screen' : undefined} />
      {on && (
        <g className="anim-screen">
          <rect x={x - 22} y={y - 17} width={7} height={1} fill="#e6f4ff" />
          <rect x={x - 22} y={y - 15} width={11} height={1} fill="#c2e2ff" />
          <rect x={x - 22} y={y - 13} width={5} height={1} fill="#e6f4ff" />
          <rect x={x - 22} y={y - 11} width={9} height={1} fill="#a8d5ff" />
        </g>
      )}
      <rect x={x - 8} y={y - 19} width={1} height={12} fill="#2c313d" />
      <rect x={x - 17} y={y - 7} width={2} height={1} fill="#6fd08a" />
      <rect x={x - 17} y={y - 6} width={3} height={4} fill="#1e222b" />
      <rect x={x - 21} y={y - 2} width={11} height={2} fill="#252a35" />
      {/* sticky note on the bezel */}
      <rect x={x - 9} y={y - 16} width={4} height={4} fill="#e8c85a" />
      {/* cable down to the floor */}
      <rect x={x - 16} y={y + 6} width={1} height={9} fill="#20242f" />
    </g>
  );
});

/** Everything in front of the person: the desktop and what is on it. */
export const DeskFront = memo(function DeskFront({ name, x, y }: { name: string; x: number; y: number }) {
  return (
    <g shapeRendering="crispEdges">
      {/* desktop slab */}
      <rect x={x - 27} y={y} width={54} height={2} fill="#b08c5e" />
      <rect x={x - 27} y={y + 2} width={54} height={3} fill="#7d6141" />
      <rect x={x - 27} y={y + 5} width={54} height={1} fill="#4a3728" />
      {/* left leg + right drawer unit */}
      <rect x={x - 25} y={y + 6} width={3} height={10} fill="#4f3d29" />
      <rect x={x + 9} y={y + 6} width={17} height={10} fill="#5d4530" />
      <rect x={x + 10} y={y + 7} width={15} height={3} fill="#6d5238" />
      <rect x={x + 10} y={y + 11} width={15} height={3} fill="#6d5238" />
      <rect x={x + 15} y={y + 8} width={5} height={1} fill="#3a2b1e" />
      <rect x={x + 15} y={y + 12} width={5} height={1} fill="#3a2b1e" />
      {/* mug */}
      <rect x={x - 24} y={y - 5} width={5} height={5} fill="#dfe4f0" />
      <rect x={x - 19} y={y - 4} width={1} height={2} fill="#dfe4f0" />
      <rect x={x - 23} y={y - 5} width={3} height={1} fill="#8f5a3c" />
      {/* keyboard + mousepad + mouse */}
      <rect x={x - 10} y={y - 4} width={18} height={5} fill="#2b3040" />
      <rect x={x - 9} y={y - 3} width={16} height={1} fill="#49506a" />
      <rect x={x - 9} y={y - 1} width={16} height={1} fill="#3d4459" />
      <rect x={x + 9} y={y - 2} width={7} height={3} fill="#242835" />
      <rect x={x + 11} y={y - 3} width={3} height={4} fill="#8b93ad" />
      <DeskProp name={name} x={x} y={y} />
    </g>
  );
});

/** Desk fronts render *after* the characters so a seated person is tucked in behind their desk. */
export const DeskFronts = memo(function DeskFronts() {
  return (
    <g>
      {ROSTER.filter((p) => p.name !== 'cleaner').map((p) => (
        <DeskFront key={`deskf-${p.name}`} name={p.name} x={p.desk.x} y={p.desk.y} />
      ))}
    </g>
  );
});
