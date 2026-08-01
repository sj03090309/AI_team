import { selectTeamState, useRunStore } from '../store/runStore';

/**
 * The at-a-glance row: what the team is doing, what it has finished, what is
 * waiting, and how much of the allowance this window has cost.
 *
 * Deliberately four plain numbers rather than a chart. The owner opens this to
 * answer "is it working, and is anything stuck?" — a sparkline answers neither,
 * and this dashboard is read by someone who does not write code.
 */

interface CardProps {
  label: string;
  value: string;
  hint?: string;
  accent?: string;
  /** Rendered instead of the value when present — used for the live status. */
  badge?: React.ReactNode;
}

function Card({ label, value, hint, accent, badge }: CardProps) {
  return (
    <div
      className="panel flex min-w-0 flex-col justify-between gap-2 p-4"
      title={hint}
    >
      <p className="text-[12.5px]" style={{ color: 'var(--text-3)' }}>
        {label}
      </p>
      {badge ?? (
        <p
          className="nums truncate text-[22px] font-semibold leading-none tracking-[-0.02em]"
          style={{ color: accent ?? 'var(--text-1)' }}
        >
          {value}
        </p>
      )}
    </div>
  );
}

export function Overview() {
  const tasks = useRunStore((s) => s.tasks);
  const quota = useRunStore((s) => s.quota);
  const currentRun = useRunStore((s) => s.currentRun);

  const team = selectTeamState({ tasks, quota, currentRun });
  const done = tasks.filter((t) => t.status === 'completed').length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  const waiting = tasks.filter((t) => t.status === 'pending').length;

  const chipStyle: React.CSSProperties =
    team.activity === 'working'
      ? { color: 'var(--ok)' }
      : team.activity === 'sleeping'
        ? { color: 'var(--accent-hi)' }
        : { color: 'var(--text-3)' };

  return (
    <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Card
        label="지금 상태"
        value={team.label}
        hint={
          team.runningCount > 1
            ? `${team.runningCount}개 프로젝트를 동시에 진행하고 있어요 (같은 폴더끼리는 절대 겹치지 않아요)`
            : '팀이 실제로 일하는 중인지, 쉬는 중인지, 할 일이 없는지'
        }
        badge={
          <p className="flex items-center gap-2 text-[18px] font-semibold leading-none" style={chipStyle}>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${team.activity === 'working' ? 'animate-pulse' : ''}`}
              style={{ background: 'currentColor' }}
            />
            <span className="truncate">{team.label}</span>
          </p>
        }
      />
      <Card
        label="끝낸 일"
        value={String(done)}
        accent={done > 0 ? 'var(--ok)' : undefined}
        hint="완료된 작업 수"
      />
      <Card
        label={failed > 0 ? '기다리는 일 · 실패' : '기다리는 일'}
        value={failed > 0 ? `${waiting} · ${failed}` : String(waiting)}
        accent={failed > 0 ? 'var(--danger)' : undefined}
        hint={failed > 0 ? '차례를 기다리는 일 · 실패한 일' : '차례를 기다리는 일'}
      />
      <Card
        label="이번 시간에 쓴 양"
        value={(quota?.windowTokensUsed ?? 0).toLocaleString()}
        hint="정해진 시간마다 쓸 수 있는 양이 다시 채워져요"
      />
    </section>
  );
}
