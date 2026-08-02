import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M16 idle-time study. The owner's requirement was explicitly that the team
 * NOT follow fashion — so a note without a stance and a reason is worthless,
 * and the parser is what enforces that.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-trends-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { parseTrendNotes, saveRoleTrends, getRoleTrends, renderTrendsForPrompt, listAllTrends } =
  await import('../src/owner/trends.js');
const { pickRoleToStudy } = await import('../src/study/index.js');

test('입장(도입/보완/지양)과 이유가 있는 줄만 저장된다', () => {
  const notes = parseTrendNotes(
    [
      '이번에 정리한 내용입니다.',
      '- [흐름] 서버 컴포넌트로 데이터 페칭을 옮기는 흐름 :: 보완 :: 개인용 소규모 앱에선 배포가 복잡해져 이득보다 비용이 크다. 정적 빌드로 충분한 화면은 그대로 둔다',
      '- [흐름] 접근성 기준을 컴포넌트 단계에서 자동 검사 :: 도입 :: 나중에 몰아서 고치는 비용이 훨씬 크다',
      '- [흐름] 무조건 최신 프레임워크로 갈아타기', // 형식 미달 — 버려져야 함
      '- [흐름] 마이크로 프론트엔드 :: 지양 :: 팀이 1인 규모라 조직 분리를 전제한 구조는 관리 비용만 늘어난다',
      '- 이건 흐름 태그가 없다 :: 도입 :: 이유',
    ].join('\n'),
  );

  assert.equal(notes.length, 3, '형식에 맞는 3줄만 남아야 한다');
  assert.deepEqual(
    notes.map((n) => n.stance),
    ['adapt', 'adopt', 'avoid'],
  );
  assert.match(notes[0].reason, /배포가 복잡/);
});

test('입장을 알 수 없는 줄은 추측하지 않고 버린다', () => {
  // 반쯤 해석한 노트가 실제 작업 에이전트의 프롬프트로 들어가면 안 된다.
  const notes = parseTrendNotes('- [흐름] 뭔가 좋아 보이는 것 :: 글쎄요 :: 잘 모르겠다');
  assert.equal(notes.length, 0);
});

test('저장한 뒤 프롬프트로 렌더링하면 지양 항목도 이유와 함께 들어간다', () => {
  saveRoleTrends('frontend', [
    { text: '뷰 전환 API로 페이지 전환 애니메이션', stance: 'adopt', reason: '브라우저 기본 기능이라 의존성이 늘지 않는다' },
    { text: '전역 상태 라이브러리 전면 도입', stance: 'avoid', reason: '화면 수가 적어 컨텍스트로 충분하다' },
  ]);

  const rendered = renderTrendsForPrompt('frontend');
  assert.match(rendered, /요즘 흐름/);
  assert.match(rendered, /도입/);
  // 피하기로 한 것을 빼버리면 다음 세션이 같은 걸 또 제안한다.
  assert.match(rendered, /지양/);
  assert.match(rendered, /화면 수가 적어/);
});

test('공부한 적 없는 직무가 먼저 공부 대상이 된다', () => {
  // frontend만 위에서 저장됐으므로 나머지 중 하나가 골라져야 한다.
  const role = pickRoleToStudy();
  assert.ok(role, '아직 공부 안 한 직무가 남아 있어야 한다');
  assert.notEqual(role, 'frontend', '방금 공부한 직무를 또 고르면 안 된다');
});

test('모든 직무가 최근에 공부했으면 아무도 고르지 않는다 (놀고 있을 때만 도는 루프)', () => {
  const roles = ['pm', 'designer', 'backend', 'frontend', 'qa', 'techlead', 'devops', 'security'];
  for (const r of roles) {
    saveRoleTrends(r, [{ text: '무언가', stance: 'adopt', reason: '이유' }]);
  }
  assert.equal(pickRoleToStudy(), null);
});

test('직무별로 따로 저장돼 서로 덮어쓰지 않는다', () => {
  const all = listAllTrends();
  assert.ok(all.length >= 8);
  assert.equal(getRoleTrends('security')!.notes.length, 1);
  assert.equal(getRoleTrends('없는직무'), null);
});
