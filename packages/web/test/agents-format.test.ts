import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { jobKo, personaFor, roleKo, ROSTER, withParticle } from '../src/agents';
import { compactCount, dayLabel, headline, whenLabel } from '../src/format';

describe('agents roster', () => {
  test('roleKo/jobKo use the roster and fall back for unknown names', () => {
    assert.equal(roleKo('backend'), '서버 담당');
    assert.equal(roleKo('techlead'), '팀장');
    assert.equal(roleKo('mystery-stage'), 'mystery-stage');
    assert.equal(jobKo('qa'), '진짜 잘 되는지 하나씩 눌러봐요');
    assert.equal(jobKo('mystery-stage'), '');
    assert.equal(personaFor('nobody'), undefined);
  });

  test('names are unique and desks stay far enough apart to walk between', () => {
    const names = ROSTER.map((p) => p.name);
    assert.equal(new Set(names).size, names.length);
    // Same row => centres at least 56px apart (two 28px half-width desks).
    for (const a of ROSTER) {
      for (const b of ROSTER) {
        if (a === b || a.desk.y !== b.desk.y) continue;
        assert.ok(Math.abs(a.desk.x - b.desk.x) >= 56, `${a.name} and ${b.name} desks overlap`);
      }
    }
  });
});

describe('withParticle', () => {
  test('picks the particle from the final Hangul syllable', () => {
    assert.equal(withParticle('기획자', '이', '가'), '기획자가'); // no 받침
    assert.equal(withParticle('서버 담당', '이', '가'), '서버 담당이'); // 받침 ㅇ
    assert.equal(withParticle('팀장', '과', '와'), '팀장과');
    assert.equal(withParticle('디자이너', '과', '와'), '디자이너와');
  });

  test('reads Latin letters and digits the Korean way', () => {
    assert.equal(withParticle('PM', '과', '와'), 'PM과'); // 엠
    assert.equal(withParticle('QA', '과', '와'), 'QA와'); // 에이
    assert.equal(withParticle('api', '이', '가'), 'api가'); // 아이 — case-insensitive
    assert.equal(withParticle('3', '이', '가'), '3이'); // 삼
    assert.equal(withParticle('2', '이', '가'), '2가'); // 이
  });

  test('ignores trailing whitespace when choosing but keeps the word as given', () => {
    assert.equal(withParticle('팀장 ', '이', '가'), '팀장 이');
  });
});

describe('format', () => {
  const now = new Date(2026, 11, 6, 15, 30); // 6 Dec 2026, local time

  test('dayLabel says 오늘/어제, else a date (with year only when it differs)', () => {
    assert.equal(dayLabel(new Date(2026, 11, 6, 0, 5).toISOString(), now), '오늘');
    assert.equal(dayLabel(new Date(2026, 11, 5, 23, 59).toISOString(), now), '어제');
    assert.equal(dayLabel(new Date(2026, 7, 8, 12).toISOString(), now), '8월 8일');
    assert.match(dayLabel(new Date(2025, 7, 8, 12).toISOString(), now), /^2025년 8월 8일$/);
  });

  test('dayLabel handles the month boundary for 어제', () => {
    const first = new Date(2026, 11, 1, 9);
    assert.equal(dayLabel(new Date(2026, 10, 30, 22).toISOString(), first), '어제');
  });

  test('whenLabel prefixes the time with the day when it is not today', () => {
    const today = whenLabel(new Date(2026, 11, 6, 5, 3).toISOString(), now);
    assert.match(today, /05:03$/);
    assert.ok(!today.includes('어제'));
    assert.match(whenLabel(new Date(2026, 11, 5, 5, 3).toISOString(), now), /^어제 .*05:03$/);
    assert.match(whenLabel(new Date(2026, 7, 8, 5, 3).toISOString(), now), /^8월 8일 .*05:03$/);
  });

  test('compactCount reads large numbers in 만/억', () => {
    assert.equal(compactCount(9_999), '9,999');
    assert.equal(compactCount(10_000), '1만');
    assert.equal(compactCount(15_000), '1.5만');
    assert.equal(compactCount(9_009_500), '901만');
    assert.equal(compactCount(123_456_789), '1.2억');
    assert.equal(compactCount(25_000_000_000), '250억');
  });

  test('headline keeps the first line and cuts with an ellipsis', () => {
    assert.equal(headline('  첫 줄\n둘째 줄'), '첫 줄');
    assert.equal(headline('abcdef', 4), 'abc…');
    assert.equal(headline('abcd', 4), 'abcd');
  });
});
