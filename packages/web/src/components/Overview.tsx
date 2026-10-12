import { compactCount } from '../format';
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
  /** Before the first fetch lands, show a shimmer instead of a hard zero. */
  loading?: boolean;
  /** Marks the card as the live one — see .panel-live. */
  live?: boolean;
}

function Card({ label, value, hint, accent, badge, loading, live }: CardProps) {
  return (
    <div
      className={`panel flex min-w-0 flex-col justify-between gap-2.5 p-4${live ? ' panel-live' : ''}`}
      title={loading ? undefined : hint}
    >
      <p
        className="text-[12px] font-medium uppercase tracking-[0.06em]"
        style={{ color: 'var(--text-3)' }}
      >
        {label}
      </p>
      {loading ? (
        <div className="skeleton h-[26px] w-16" aria-hidden="true" />
      ) : (
        (badge ?? (
          <p
            className="nums truncate text-[26px] font-semibold leading-none tracking-[-0.03em]"
            style={{ color: accent ?? 'var(--text-1)' }}
          >
            {value}
          </p>
        ))
      )}
    </div>
  );
}

export function Overview() {
  const tasks = useRunStore((s) => s.tasks);
  const quota = useRunStore((s) => s.quota);
  const currentRun = useRunStore((s) => s.currentRun);
  const loading = !useRunStore((s) => s.hydrated);

  const team = selectTeamState({ tasks, quota, currentRun });
  const done = tasks.filter((t) => t.status === 'completed').length;
  // 'needs-review' counts here too (M17): the work finished but the reviewer
  // asked for changes, and that needs a human just as much as a failure does.
  const failed = tasks.filter(
    (t) => t.status === 'failed' || t.status === 'needs-review',
  ).length;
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
          <p
            className="flex items-center gap-2 text-[19px] font-semibold leading-none tracking-[-0.02em]"
            style={chipStyle}
          >
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${team.activity === 'working' ? 'animate-pulse' : ''}`}
              style={{ background: 'currentColor' }}
            />
            <span className="truncate">{team.label}</span>
          </p>
        }
        loading={loading}
        live={!loading && team.activity === 'working'}
      />
      <Card
        label="끝낸 일"
        value={String(done)}
        accent={done > 0 ? 'var(--ok)' : undefined}
        hint="완료된 작업 수"
        loading={loading}
      />
      <Card
        label={failed > 0 ? '기다리는 일 · 봐줄 일' : '기다리는 일'}
        value={failed > 0 ? `${waiting} · ${failed}` : String(waiting)}
        accent={failed > 0 ? 'var(--danger)' : undefined}
        hint={
          failed > 0
            ? '차례를 기다리는 일 · 실패했거나 검토가 필요한 일'
            : '차례를 기다리는 일'
        }
        loading={loading}
      />
      <Card
        label="이번 시간에 쓴 양"
        value={compactCount(quota?.windowTokensUsed ?? 0)}
        hint={`${(quota?.windowTokensUsed ?? 0).toLocaleString()} — 다섯 시간마다 쓸 수 있는 양이 다시 채워져요`}
        loading={loading}
      />
    </section>
  );
}
