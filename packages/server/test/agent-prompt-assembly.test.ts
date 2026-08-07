import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * M43: 페르소나에서 공통 규약을 빼내되, 모델이 보는 것은 그대로여야 한다.
 *
 * 교훈 규약이 9개 파일에 복붙돼 있었다(파일당 19~39%). 규칙이 바뀌면 고칠 곳이
 * 아홉 군데이고, 실제로 이미 어긋나 있었다 — "대상을 좁혀라" 줄이 있는 파일과
 * 없는 파일이 섞여 있었다.
 *
 * 공통 문장만 로더로 옮겼다. 이런 리팩터링의 위험은 하나뿐이다: 옮기다가 조용히
 * 빠뜨리는 것. 프롬프트는 컴파일되지 않으니 빠져도 아무도 모르고, 몇 밤 뒤에
 * 결과물 품질로만 나타난다. 그래서 조립 결과를 직접 확인한다.
 */

process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { loadAgentDefinitions } = await import('../src/agents/loader.js');

const agents = loadAgentDefinitions();

test('직원 9명이 모두 로드된다', () => {
  assert.equal(agents.length, 9, `9명이어야 한다 (실제 ${agents.map((a) => a.name).join(', ')})`);
});

test('공통 규약이 모든 직원 프롬프트에 정확히 한 번씩 들어간다', () => {
  const shared = [
    '- [교훈] <다음에도 적용될 한 줄 교훈>',
    '- [교훈:역할1,역할2] <특정 직원에게만 해당되는 교훈>',
    '역할은 pm/designer/backend/frontend/qa/techlead/devops/ceo 중에서 쓴다.',
    '없으면 쓰지 마라 — 억지 교훈이 쌓이면 진짜 교훈이 묻힌다.',
    '진행 상황·설명·요약 등 사람이 읽는 문장은 한국어로 작성하세요 (코드·식별자 제외).',
  ];

  for (const agent of agents) {
    for (const line of shared) {
      const hits = agent.systemPrompt.split(line).length - 1;
      assert.equal(hits, 1, `${agent.name}: "${line.slice(0, 30)}…" 가 ${hits}번 나온다 (1번이어야)`);
    }
  }
});

test('직무별 예시는 각자 자기 것을 유지한다', () => {
  // 규약은 공유해도 예시는 공유하면 안 된다. 백엔드에게 QA의 예를 주는 순간
  // 그 예시가 가르치던 것이 사라진다 — 예시가 이 블록에서 제일 쓸모 있는 부분이다.
  const byName = new Map(agents.map((a) => [a.name, a.systemPrompt]));
  assert.match(byName.get('backend') ?? '', /execFileSync|maxBuffer/, '백엔드는 자기 예시를 갖는다');
  assert.match(byName.get('qa') ?? '', /DB_PATH|테스트/, 'QA는 자기 예시를 갖는다');
  assert.ok(
    !(byName.get('backend') ?? '').includes('DB_PATH를 import 전에'),
    '남의 직무 예시가 섞이면 안 된다',
  );
});

test('모든 직원이 교훈을 남길 자리를 안내받는다', () => {
  for (const agent of agents) {
    assert.match(
      agent.systemPrompt,
      /교훈/,
      `${agent.name}: 교훈 규약이 빠지면 팀이 스스로 배우지 못한다`,
    );
  }
});
