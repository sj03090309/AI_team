import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { backlogSourceLabel, backlogSubtitle, groupBacklog } from '../src/components/backlogModel';
import { backlogUpdateMessage } from '../src/store/runStore';

describe('할 일 제안 칸: 건강검진 제안은 따로 (M59)', () => {
  const item = (id: string, source: string) => ({ id, source });

  test('건강검진 · 팀 · 비서 세 묶음으로 나눈다', () => {
    const groups = groupBacklog([item('a', 'ceo'), item('b', 'health'), item('c', 'scout'), item('d', 'techlead'), item('e', 'health')]);
    assert.deepEqual(
      Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.map((i) => i.id)])),
      { health: ['b', 'e'], team: ['a', 'd'], scout: ['c'] },
    );
  });

  test('줄 밑 출처 표시: 건강검진 / 비서가 찾아온 것 / 직무 제안', () => {
    assert.equal(backlogSourceLabel('health'), '건강검진');
    assert.equal(backlogSourceLabel('scout'), '비서가 찾아온 것');
    assert.match(backlogSourceLabel('ceo'), / 제안$/);
  });

  test('제목 밑 설명은 있는 묶음만 말한다 (예전 문장은 그대로)', () => {
    assert.equal(backlogSubtitle({ health: 0, team: 2, scout: 0 }), '팀이 일하다 떠올린 것이에요.');
    assert.equal(backlogSubtitle({ health: 0, team: 0, scout: 3 }), '할 일이 없을 때 비서가 찾아온 것이에요.');
    assert.equal(backlogSubtitle({ health: 0, team: 1, scout: 1 }), '팀이 일하다 떠올린 것과 비서가 찾아온 것이에요.');
    assert.equal(backlogSubtitle({ health: 1, team: 0, scout: 0 }), '할 일이 없을 때 폴더를 건강검진해서 찾은 것이에요.');
    assert.equal(backlogSubtitle({ health: 1, team: 1, scout: 0 }), '건강검진에서 찾은 것과 팀이 일하다 떠올린 것이에요.');
    assert.equal(
      backlogSubtitle({ health: 1, team: 1, scout: 1 }),
      '건강검진에서 찾은 것, 팀이 일하다 떠올린 것, 비서가 찾아온 것이에요.',
    );
  });

  test('비서 말: 건강검진이 깨진 걸 올렸을 때만 말하고, 닫기만 했으면 조용히', () => {
    assert.match(backlogUpdateMessage(1, 'health')!, /건강검진.*깨진 걸 1개/);
    assert.equal(backlogUpdateMessage(0, 'health'), null);
    assert.match(backlogUpdateMessage(2)!, /2가지 제안/, '정찰 문장은 그대로');
  });
});
