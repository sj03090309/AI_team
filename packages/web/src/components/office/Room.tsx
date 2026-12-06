import { memo, useMemo, type ReactElement } from 'react';
import { ROSTER } from '../../agents';
import { DeskBack } from './Desks';
import { FLOOR_Y, H, W } from './officeGeometry';

/** The room itself — wall, floor, furniture — plus the back half of every desk. */
export const Room = memo(function Room({ activeKey }: { activeKey: string }) {
  const activeDesks = useMemo(() => new Set(activeKey ? activeKey.split(',') : []), [activeKey]);
  const floor = useMemo(() => {
    const out: ReactElement[] = [];
    for (let y = FLOOR_Y; y < H; y += 16) {
      for (let x = 0; x < W; x += 16) {
        const alt = (x / 16 + y / 16) % 2 === 0;
        out.push(<rect key={`t${x}-${y}`} x={x} y={y} width={16} height={16} fill={alt ? '#2d2643' : '#28223c'} />);
        out.push(<rect key={`s${x}-${y}`} x={x} y={y} width={16} height={1} fill="#221d36" opacity={0.45} />);
        out.push(<rect key={`v${x}-${y}`} x={x} y={y} width={1} height={16} fill="#221d36" opacity={0.25} />);
      }
    }
    return out;
  }, []);

  return (
    <g shapeRendering="crispEdges">
      {/* wall */}
      <rect x={0} y={0} width={W} height={FLOOR_Y} fill="#282343" />
      <rect x={0} y={54} width={W} height={16} fill="#231e3a" />
      <rect x={0} y={54} width={W} height={1} fill="#3a3457" />
      <rect x={0} y={FLOOR_Y - 6} width={W} height={6} fill="#1b1730" />
      {floor}

      {/* lamp glow pools on the floor */}
      {[96, 288].map((lx) => (
        <ellipse key={`pool${lx}`} cx={lx} cy={104} rx={54} ry={26} fill="#ffe9a8" opacity={0.12} className="anim-glow" />
      ))}

      {/* rug */}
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
          <rect x={lx - 10} y={8} width={20} height={4} fill="#4a5069" />
          <rect x={lx - 8} y={12} width={16} height={2} fill="#f6e6ad" />
          <rect x={lx - 6} y={14} width={12} height={1} fill="#f6e6ad" opacity={0.5} />
        </g>
      ))}

      {/* whiteboard + sticky notes */}
      <rect x={30} y={14} width={78} height={44} fill="#4a4f63" />
      <rect x={33} y={17} width={72} height={38} fill="#dfe3ee" />
      <rect x={38} y={23} width={34} height={2} fill="#6f7ba0" />
      <rect x={38} y={29} width={50} height={2} fill="#6f7ba0" />
      <rect x={38} y={35} width={26} height={2} fill="#95a0c0" />
      <rect x={38} y={41} width={42} height={2} fill="#95a0c0" />
      <rect x={86} y={20} width={8} height={8} fill="#f2d98a" />
      <rect x={95} y={30} width={8} height={8} fill="#a8dcc0" />
      <rect x={86} y={40} width={8} height={8} fill="#f0a9a4" />
      <rect x={94} y={50} width={11} height={3} fill="#c96f4a" />

      {/* door */}
      <rect x={118} y={16} width={48} height={54} fill="#3c3145" />
      <rect x={121} y={19} width={42} height={51} fill="#5a4536" />
      <rect x={125} y={23} width={34} height={20} fill="#4b3a2c" />
      <rect x={125} y={47} width={34} height={19} fill="#4b3a2c" />
      <rect x={156} y={44} width={3} height={3} fill="#d8c07a" />

      {/* AC unit above the door, with a lazy breeze */}
      <rect x={126} y={3} width={32} height={7} fill="#4a5069" />
      <rect x={128} y={5} width={28} height={2} fill="#39405a" />
      <rect x={129} y={8} width={26} height={1} fill="#2c3040" />
      <rect x={152} y={4} width={2} height={1} fill="#6fd08a" />
      <g className="anim-steam">
        <rect x={132} y={12} width={2} height={1} fill="#9fd0ee" opacity={0.5} />
        <rect x={144} y={14} width={2} height={1} fill="#9fd0ee" opacity={0.4} />
      </g>

      {/* coat stand by the door — one jacket per early bird */}
      <rect x={170} y={44} width={2} height={44} fill="#5a4536" />
      <rect x={166} y={44} width={10} height={2} fill="#5a4536" />
      <rect x={166} y={86} width={10} height={2} fill="#4a3626" />
      <rect x={164} y={48} width={6} height={9} fill="#e07a9a" />
      <rect x={165} y={57} width={4} height={2} fill="#c56585" />
      <rect x={174} y={48} width={6} height={11} fill="#6fc3d8" />
      <rect x={175} y={59} width={4} height={2} fill="#58a8bd" />

      {/* wall clock */}
      <rect x={176} y={18} width={18} height={18} fill="#3a3f5c" />
      <rect x={178} y={20} width={14} height={14} fill="#eef1f8" />
      <rect x={184} y={22} width={2} height={6} fill="#3a3f5c" />
      <rect x={184} y={26} width={6} height={2} fill="#3a3f5c" />

      {/* wall calendar with a marked deadline */}
      <rect x={196} y={22} width={9} height={13} fill="#cfd6e6" />
      <rect x={196} y={22} width={9} height={3} fill="#c96f4a" />
      <rect x={198} y={27} width={2} height={2} fill="#8b93ad" />
      <rect x={201} y={27} width={2} height={2} fill="#8b93ad" />
      <rect x={198} y={30} width={2} height={2} fill="#8b93ad" />
      <rect x={201} y={30} width={2} height={2} fill="#e05252" />

      {/* bookshelf */}
      <rect x={206} y={20} width={40} height={38} fill="#4a3626" />
      <rect x={208} y={22} width={36} height={34} fill="#2e2419" />
      {[24, 34, 44].map((sy) => (
        <rect key={`shelf${sy}`} x={208} y={sy + 8} width={36} height={2} fill="#4a3626" />
      ))}
      {[
        [210, 24, '#c96f4a'],
        [214, 24, '#7fa9d8'],
        [218, 24, '#8fc79a'],
        [223, 24, '#d8b26a'],
        [210, 34, '#a78fd8'],
        [215, 34, '#c96f4a'],
        [228, 44, '#7fa9d8'],
        [233, 44, '#8fc79a'],
      ].map(([bx, by, c], i) => (
        <rect key={`bk${i}`} x={bx as number} y={by as number} width={3} height={8} fill={c as string} />
      ))}

      {/* framed poster */}
      <rect x={252} y={22} width={18} height={26} fill="#4a4f63" />
      <rect x={254} y={24} width={14} height={22} fill="#2c3352" />
      <rect x={256} y={38} width={10} height={6} fill="#3f6ea8" />
      <rect x={258} y={28} width={4} height={4} fill="#e6c877" />

      {/* night window with skyline */}
      <rect x={274} y={12} width={84} height={46} fill="#3a3f5c" />
      <rect x={277} y={15} width={78} height={40} fill="#0d1a38" />
      {[
        [284, 20],
        [302, 26],
        [332, 19],
        [346, 33],
        [294, 40],
      ].map(([sx, sy], i) => (
        <rect key={`st${i}`} x={sx} y={sy} width={2} height={2} fill="#cdd6f4" opacity={0.9} />
      ))}
      <rect x={336} y={20} width={10} height={10} fill="#eef1f8" />
      <rect x={338} y={22} width={3} height={3} fill="#d6dcee" />
      {[
        [279, 44, 8, 11],
        [289, 40, 6, 15],
        [297, 46, 10, 9],
        [309, 38, 7, 17],
        [318, 44, 9, 11],
        [329, 41, 6, 14],
        [337, 47, 12, 8],
      ].map(([bx, by, bw, bh], i) => (
        <rect key={`bl${i}`} x={bx} y={by} width={bw} height={bh} fill="#161f3d" />
      ))}
      {[
        [281, 47],
        [291, 43],
        [311, 41],
        [320, 47],
        [331, 44],
      ].map(([lx, ly], i) => (
        <rect key={`wl${i}`} x={lx} y={ly} width={2} height={2} fill="#f2d98a" opacity={0.8} />
      ))}
      <rect x={315} y={15} width={2} height={40} fill="#3a3f5c" />
      <rect x={277} y={33} width={78} height={2} fill="#3a3f5c" />
      <rect x={270} y={56} width={92} height={4} fill="#4a4f63" />

      {/* coffee corner */}
      <ellipse cx={348} cy={96} rx={22} ry={4} fill="rgba(0,0,0,0.25)" />
      <rect x={332} y={86} width={34} height={6} fill="#7d6141" />
      <rect x={332} y={92} width={34} height={3} fill="#4f3d29" />
      <rect x={338} y={62} width={24} height={26} fill="#3c4055" />
      <rect x={338} y={62} width={24} height={2} fill="#4d5470" />
      <rect x={341} y={66} width={18} height={9} fill="#171a26" />
      <rect x={341} y={77} width={4} height={3} fill="#c96f4a" />
      <rect x={347} y={77} width={4} height={3} fill="#6f7ba0" />
      <rect x={353} y={77} width={4} height={3} fill="#8fc79a" />
      <rect x={345} y={81} width={8} height={5} fill="#e7ecf7" />
      <rect x={346} y={79} width={6} height={2} fill="#8f5a3c" />
      {/* steam */}
      <g className="anim-steam">
        <rect x={347} y={75} width={2} height={2} fill="#e7ecf7" />
        <rect x={350} y={73} width={2} height={2} fill="#e7ecf7" />
      </g>

      {/* water cooler */}
      <ellipse cx={14} cy={144} rx={12} ry={3} fill="rgba(0,0,0,0.25)" />
      <rect x={6} y={112} width={16} height={12} fill="#8fd0e6" />
      <rect x={8} y={114} width={12} height={8} fill="#b6e4f2" />
      <rect x={5} y={124} width={18} height={20} fill="#e2e7f2" />
      <rect x={9} y={130} width={10} height={4} fill="#6f7ba0" />
      <rect x={11} y={134} width={2} height={3} fill="#4a5266" />

      {/* printer on a low cabinet */}
      <ellipse cx={352} cy={148} rx={18} ry={4} fill="rgba(0,0,0,0.25)" />
      <rect x={336} y={130} width={32} height={18} fill="#4a3626" />
      <rect x={336} y={130} width={32} height={2} fill="#5f4732" />
      <rect x={340} y={116} width={24} height={14} fill="#3c4256" />
      <rect x={343} y={119} width={18} height={4} fill="#232838" />
      <rect x={343} y={126} width={18} height={3} fill="#e6eaf4" />
      <rect x={358} y={120} width={3} height={2} fill="#8fc79a" />

      {/* trash bin */}
      <rect x={300} y={92} width={10} height={12} fill="#3a4152" />
      <rect x={299} y={90} width={12} height={2} fill="#4a5266" />

      {/* mini fridge next to the coffee corner */}
      <rect x={316} y={98} width={13} height={17} fill="#d8dde8" />
      <rect x={316} y={98} width={13} height={2} fill="#e8ecf4" />
      <rect x={317} y={104} width={11} height={1} fill="#aab2c4" />
      <rect x={326} y={100} width={1} height={3} fill="#8b93ad" />
      <rect x={326} y={106} width={1} height={5} fill="#8b93ad" />
      <rect x={318} y={99} width={4} height={3} fill="#8fd0a8" />

      {/* potted plants */}
      <rect x={26} y={96} width={18} height={12} fill="#8a5a33" />
      <rect x={26} y={96} width={18} height={2} fill="#a8703f" />
      <rect x={33} y={84} width={3} height={13} fill="#3f9e6a" />
      <rect x={27} y={87} width={6} height={3} fill="#3f9e6a" />
      <rect x={36} y={90} width={6} height={3} fill="#4ab07a" />
      <rect x={29} y={82} width={4} height={4} fill="#4ab07a" />
      <rect x={37} y={83} width={5} height={4} fill="#3f9e6a" />
      <rect x={264} y={100} width={12} height={9} fill="#8a5a33" />
      <rect x={268} y={92} width={3} height={9} fill="#3f9e6a" />
      <rect x={265} y={94} width={4} height={3} fill="#4ab07a" />
      <rect x={271} y={95} width={4} height={3} fill="#3f9e6a" />

      {ROSTER.filter((p) => p.name !== 'cleaner').map((p) => (
        <DeskBack key={`deskb-${p.name}`} x={p.desk.x} y={p.desk.y} on={activeDesks.has(p.name)} />
      ))}
    </g>
  );
});
