import {
  formatTestDuration,
  TEST_GATE_VERDICT_KO,
  testGateVerdict,
  type TestGateRecord,
  type TestGateStatus,
  type TestGateVerdict,
} from '@aiteam/shared';

/*
 * M59 테스트 관문, as the 진행 tab shows it: the server's own test runs for a
 * task — before the team started and after — in plain words. Kept out of the
 * component so it can be tested without a browser.
 */

export type TestGateTone = 'ok' | 'danger' | 'warn' | 'muted';

export interface TestGateRow {
  id: number;
  /** 작업 전 / 작업 후 / 다시 확인 */
  label: string;
  statusText: string;
  tone: TestGateTone;
  command: string;
  duration: string;
  /** What this result means against the baseline, when that needs saying. */
  note: string | null;
  /** The output's tail, '' when there is none. */
  output: string;
}

export interface TestGateView {
  /** The latest result in a few words (e.g. "테스트 통과"). */
  headline: string;
  tone: TestGateTone;
  rows: TestGateRow[];
  /** Shown instead of rows when the folder has no tests at all. */
  emptyNote: string | null;
}

/** How many runs are listed (a run normally has two or three). */
const MAX_ROWS = 5;

const STATUS_TEXT: Record<TestGateStatus, string> = {
  passed: '통과',
  failed: '실패',
  timeout: '시간 초과',
  error: '돌리지 못했어요',
  none: '테스트 없음',
  cancelled: '취소됨',
};

const VERDICT_TONE: Record<TestGateVerdict, TestGateTone> = {
  passed: 'ok',
  regressed: 'danger',
  'already-broken': 'warn',
  'unknown-baseline': 'warn',
  'not-run': 'muted',
  none: 'muted',
};

function noteFor(record: TestGateRecord, verdict: TestGateVerdict): string | null {
  if (record.status === 'error') return '명령을 실행하지 못했어요. 설치가 안 됐거나 이름이 틀렸을 수 있어요.';
  if (record.kind === 'baseline') {
    return record.status === 'failed' || record.status === 'timeout'
      ? '팀이 손대기 전부터 실패했어요 — 이 테스트가 실패해도 작업을 막지 않아요.'
      : null;
  }
  switch (verdict) {
    case 'regressed':
      return '작업 전에는 통과했어요 — 이번 작업이 깨뜨렸어요.';
    case 'already-broken':
      return '작업 전에도 실패했어요 — 원래부터 깨져 있던 테스트예요.';
    case 'unknown-baseline':
      return '작업 전 결과가 없어 이번 작업 탓인지는 몰라요.';
    default:
      return null;
  }
}

/** null = nothing to show (no runs: an older task, or one that wrote no code). */
export function testGateView(records: readonly TestGateRecord[]): TestGateView | null {
  if (records.length === 0) return null;
  const baseline = records.find((r) => r.kind === 'baseline');
  const latest = records[records.length - 1];
  const latestVerdict = testGateVerdict(latest, baseline);

  if (records.every((r) => r.status === 'none')) {
    return {
      headline: TEST_GATE_VERDICT_KO.none,
      tone: 'muted',
      rows: [],
      emptyNote: '이 폴더에서 테스트 명령을 찾지 못해 서버 확인은 건너뛰었어요. 폴더 설정에서 테스트 명령을 정할 수 있어요.',
    };
  }

  let checks = 0;
  const rows = records.map((record): TestGateRow => {
    const verdict = testGateVerdict(record, baseline);
    const label = record.kind === 'baseline' ? '작업 전' : checks++ === 0 ? '작업 후' : '다시 확인';
    return {
      id: record.id,
      label,
      statusText: STATUS_TEXT[record.status],
      tone: record.kind === 'baseline' ? (record.status === 'passed' ? 'ok' : 'muted') : VERDICT_TONE[verdict],
      command: record.command,
      duration: record.status === 'none' ? '' : formatTestDuration(record.durationMs),
      note: noteFor(record, verdict),
      output: record.outputTail,
    };
  });

  return {
    headline: TEST_GATE_VERDICT_KO[latestVerdict],
    tone: VERDICT_TONE[latestVerdict],
    rows: rows.slice(-MAX_ROWS),
    emptyNote: null,
  };
}

export function toneColor(tone: TestGateTone): string {
  switch (tone) {
    case 'ok':
      return 'var(--ok)';
    case 'danger':
      return 'var(--danger)';
    case 'warn':
      return 'var(--warn)';
    default:
      return 'var(--text-3)';
  }
}
