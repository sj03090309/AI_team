import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { backlogSourceLabel, backlogSubtitle, groupBacklog } from '../src/components/backlogModel';
import { backlogUpdateMessage } from '../src/store/runStore';

describe('할 일 제안 칸: 건강검진 제안은 따로 (M59)', () => {
  const item = (id: string, source: string) => ({ id, source });

  test('건강검진 · 팀 두 묶음으로 나눈다', () => {
    const groups = groupBacklog([item('a', 'ceo'), item('b', 'health'), item('d', 'techlead'), item('e', 'health')]);
    assert.deepEqual(
      Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.map((i) => i.id)])),
      { health: ['b', 'e'], team: ['a', 'd'] },
    );
  });

  test('줄 밑 출처 표시: 건강검진 / 직무 제안', () => {
    assert.equal(backlogSourceLabel('health'), '건강검진');
    assert.match(backlogSourceLabel('ceo'), / 제안$/);
  });

  test('제목 밑 설명은 있는 묶음만 말한다', () => {
    assert.equal(backlogSubtitle({ health: 0, team: 2 }), '팀이 일하다 떠올린 것이에요.');
    assert.equal(backlogSubtitle({ health: 1, team: 0 }), '할 일이 없을 때 폴더를 건강검진해서 찾은 것이에요.');
    assert.equal(backlogSubtitle({ health: 1, team: 1 }), '건강검진에서 찾은 것과 팀이 일하다 떠올린 것이에요.');
    assert.equal(backlogSubtitle({ health: 0, team: 0 }), '');
  });

  test('비서 말: 건강검진이 깨진 걸 올렸을 때만 말하고, 닫기만 했으면 조용히', () => {
    assert.match(backlogUpdateMessage(1, 'health')!, /건강검진.*깨진 걸 1개/);
    assert.equal(backlogUpdateMessage(0, 'health'), null);
    assert.equal(backlogUpdateMessage(2), null, '건강검진 말고는 혼자 제안을 올리는 곳이 없다 (M60 정찰 삭제)');
  });
});
