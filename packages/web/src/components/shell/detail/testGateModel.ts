import {
  formatTestDuration,
  gateDisappeared,
  isFlakyFailure,
  TEST_GATE_VERDICT_KO,
  testGateVerdict,
  type GateSubject,
  type TestGateRecord,
  type TestGateStatus,
  type TestGateVerdict,
} from '@aiteam/shared';

/*
 * M59 테스트 관문, as the 진행 tab shows it: the server's own test runs for a
 * task — before the team started and after — in plain words. Kept out of the
 * component so it can be tested without a browser. M62: the type check's runs
 * are listed on their own, never mixed into the test rows.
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

export interface TestGateSection {
  /** The latest result in a few words (e.g. "테스트 통과"). */
  headline: string;
  tone: TestGateTone;
  rows: TestGateRow[];
}

export interface TestGateView extends TestGateSection {
  /** Shown instead of rows when the folder has no tests at all. */
  emptyNote: string | null;
  /** null = the folder has no type check. */
  typecheck: TestGateSection | null;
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

const SUBJECT_KO: Record<GateSubject, string> = { test: '테스트', typecheck: '타입 검사' };

const TYPECHECK_VERDICT_KO: Record<TestGateVerdict, string> = {
  passed: '타입 검사 통과',
  regressed: '타입 검사 실패',
  'already-broken': '원래부터 깨져 있던 타입 검사',
  'unknown-baseline': '타입 검사 실패 (작업 전 상태는 몰라요)',
  'not-run': '타입 검사를 돌리지 못했어요',
  none: '타입 검사 없음',
};

function noteFor(record: TestGateRecord, verdict: TestGateVerdict, what: string, gone: boolean): string | null {
  if (gone) return `작업 전에 통과하던 ${what}가 이제 실행되지 않아요.`;
  if (record.status === 'error') return '명령을 실행하지 못했어요. 설치가 안 됐거나 이름이 틀렸을 수 있어요.';
  if (record.kind === 'baseline') {
    return record.status === 'failed' || record.status === 'timeout'
      ? `팀이 손대기 전부터 실패했어요 — 이 ${what}가 실패해도 작업을 막지 않아요.`
      : null;
  }
  switch (verdict) {
    case 'regressed':
      return '작업 전에는 통과했어요 — 이번 작업이 깨뜨렸어요.';
    case 'already-broken':
      return `작업 전에도 실패했어요 — 원래부터 깨져 있던 ${what}예요.`;
    case 'unknown-baseline':
      return '작업 전 결과가 없어 이번 작업 탓인지는 몰라요.';
    default:
      return null;
  }
}

/** One subject's runs (at least one), oldest first. */
function sectionOf(records: readonly TestGateRecord[], subject: GateSubject): TestGateSection {
  const what = SUBJECT_KO[subject];
  const headlines = subject === 'typecheck' ? TYPECHECK_VERDICT_KO : TEST_GATE_VERDICT_KO;
  const baseline = records.find((r) => r.kind === 'baseline');
  const latest = records[records.length - 1];
  const latestVerdict = testGateVerdict(latest, baseline);

  let checks = 0;
  const rows = records.map((record): TestGateRow => {
    const verdict = testGateVerdict(record, baseline);
    const gone = gateDisappeared(record, baseline);
    const flaky = isFlakyFailure(record, records);
    const label = record.kind === 'baseline' ? '작업 전' : checks++ === 0 ? '작업 후' : '다시 확인';
    const tone = record.kind === 'baseline' ? (record.status === 'passed' ? 'ok' : 'muted') : VERDICT_TONE[verdict];
    return {
      id: record.id,
      label,
      statusText: record.status === 'none' ? (gone ? '없어졌어요' : `${what} 없음`) : STATUS_TEXT[record.status],
      tone: flaky ? 'warn' : tone,
      command: record.command,
      duration: record.status === 'none' ? '' : formatTestDuration(record.durationMs),
      note: flaky ? `다시 돌리니 통과했어요 — 흔들리는 ${what}였어요.` : noteFor(record, verdict, what, gone),
      output: record.outputTail,
    };
  });

  return {
    headline: gateDisappeared(latest, baseline) ? `${what}가 이제 실행되지 않아요` : headlines[latestVerdict],
    tone: VERDICT_TONE[latestVerdict],
    rows: rows.slice(-MAX_ROWS),
  };
}

/** null = nothing to show (no runs: an older task, or one that wrote no code). */
export function testGateView(records: readonly TestGateRecord[]): TestGateView | null {
  if (records.length === 0) return null;
  const tests = records.filter((r) => r.subject !== 'typecheck');
  const types = records.filter((r) => r.subject === 'typecheck');
  const typecheck = types.length > 0 ? sectionOf(types, 'typecheck') : null;

  if (tests.every((r) => r.status === 'none')) {
    return {
      headline: TEST_GATE_VERDICT_KO.none,
      tone: 'muted',
      rows: [],
      emptyNote: '이 폴더에서 테스트 명령을 찾지 못해 서버 확인은 건너뛰었어요. 폴더 설정에서 테스트 명령을 정할 수 있어요.',
      typecheck,
    };
  }

  return { ...sectionOf(tests, 'test'), emptyNote: null, typecheck };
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
