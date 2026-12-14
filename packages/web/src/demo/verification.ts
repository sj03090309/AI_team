import type { RunVerification } from '@aiteam/shared';
import { IDS } from './fixture';
import { taskForRun, type DemoState } from './state';
import { iso } from './util';

/**
 * Example 검증 기록 (M62), one of each level. Most finished demo tasks have
 * none, which is how a task from before the record looks.
 */
const RECORDS: Record<string, Pick<RunVerification, 'level' | 'headline' | 'items'>> = {
  'run-shop-list': {
    level: 'verified',
    headline: '서버가 테스트를 직접 돌려서 통과했어요',
    items: [
      { key: 'tests', status: 'ok', text: '작업이 끝난 뒤 테스트가 모두 통과했어요.' },
      { key: 'review', status: 'ok', text: '팀장이 승인했어요.' },
      { key: 'changes', status: 'ok', text: '바뀐 파일을 모두 기록해 두었어요.' },
    ],
  },
  'run-recipe-cards': {
    level: 'unverified',
    headline: '다 만들었지만 테스트로 확인하지는 못했어요',
    items: [
      { key: 'tests', status: 'skipped', text: '이 폴더에서 테스트 명령을 찾지 못해 돌리지 못했어요.' },
      { key: 'review', status: 'ok', text: '팀장이 승인했어요.' },
      { key: 'changes', status: 'warn', text: '화면이 바뀌었으니 직접 한 번 열어 보는 것이 좋아요.' },
    ],
  },
  [IDS.reviewRun]: {
    level: 'needs-review',
    headline: '팀장이 고칠 점을 남겼어요',
    items: [
      { key: 'tests', status: 'ok', text: '서버가 돌린 테스트는 통과했어요.' },
      { key: 'review', status: 'fail', text: '팀장이 수정을 요구했어요. 가격에 잘못된 값이 들어오는 경우를 막아야 해요.' },
    ],
  },
  [IDS.liveRun]: {
    level: 'verified',
    headline: '서버가 테스트를 직접 돌려서 통과했어요',
    items: [
      { key: 'tests', status: 'ok', text: '작업이 끝난 뒤 테스트가 모두 통과했어요.' },
      { key: 'review', status: 'ok', text: '팀장이 승인했어요.' },
    ],
  },
};

/** What GET /api/runs/:runId/verification answers: nothing until the task has stopped with a result. */
export function demoVerification(state: DemoState, runId: string): RunVerification | null {
  const record = RECORDS[runId];
  const task = taskForRun(state, runId);
  if (!record || !task || (task.status !== 'completed' && task.status !== 'needs-review')) return null;
  return { ...record, runId, createdAt: state.runs[runId]?.updatedAt ?? iso(state.bootAt) };
}
