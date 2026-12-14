import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { taskStatusSchema, type RunVerification, type VerificationLevel } from '@aiteam/shared';
import { getVerification } from '../src/api/client';
import { ACTION_COPY } from '../src/components/shell/detail/actionCopy';
import { REVIEW_TITLE, hasVerification, verificationView } from '../src/components/shell/detail/verificationModel';
import { json, stubFetch } from './helpers';

const record = (level: VerificationLevel, over: Partial<RunVerification> = {}): RunVerification => ({
  runId: 'r1',
  level,
  headline: '한 줄 요약',
  items: [],
  createdAt: '2026-12-14T00:00:00.000Z',
  ...over,
});

describe('which tasks show a record', () => {
  test('only a finished or 봐주세요 one', () => {
    assert.deepEqual(taskStatusSchema.options.filter(hasVerification), ['completed', 'needs-review']);
    for (const status of taskStatusSchema.options) {
      assert.equal(verificationView(record('unverified'), status) !== null, hasVerification(status), status);
    }
  });

  test('no record draws nothing', () => {
    assert.equal(verificationView(null, 'completed'), null);
    assert.equal(verificationView(null, 'needs-review'), null);
  });
});

describe('how loudly it says it', () => {
  test('verified is quiet, unverified a caution, needs-review asks for a look', () => {
    assert.equal(verificationView(record('verified'), 'completed')?.tone, 'ok');
    assert.equal(verificationView(record('unverified'), 'completed')?.tone, 'caution');
    assert.equal(verificationView(record('needs-review'), 'needs-review')?.tone, 'attention');
  });

  test('every level says it in words, not only in colour', () => {
    const labels = [
      verificationView(record('verified'), 'completed'),
      verificationView(record('unverified'), 'completed'),
      verificationView(record('needs-review'), 'needs-review'),
    ].map((v) => v?.label);
    assert.deepEqual(labels, ['확인 끝', '확인 못 함', '확인 필요']);
  });

  test('accepted as it was: the finding stays, without asking for anything', () => {
    const view = verificationView(record('needs-review'), 'completed');
    assert.equal(view?.tone, 'caution');
    assert.equal(view?.label, '걸리는 점 있음');
  });

  test('a green record never sits on a 봐주세요 task (the work changed after it)', () => {
    assert.equal(verificationView(record('verified'), 'needs-review'), null);
  });

  test('each item carries a glyph and a word', () => {
    const view = verificationView(
      record('unverified', {
        items: [
          { key: 'tests', status: 'skipped', text: '테스트 없음' },
          { key: 'review', status: 'ok', text: '승인' },
          { key: 'qa', status: 'warn', text: '주의할 점' },
          { key: 'secrets', status: 'fail', text: '비밀번호가 보여요' },
        ],
      }),
      'completed',
    );
    assert.deepEqual(
      view?.items.map((i) => [i.word, i.tone, i.text]),
      [
        ['안 함', 'muted', '테스트 없음'],
        ['괜찮음', 'ok', '승인'],
        ['주의', 'warn', '주의할 점'],
        ['문제', 'danger', '비밀번호가 보여요'],
      ],
    );
    assert.equal(new Set(view?.items.map((i) => i.glyph)).size, 4);
  });
});

describe('a 봐주세요 task is not called done', () => {
  test('neither the card title nor the accept button says so', () => {
    for (const words of [REVIEW_TITLE, ACTION_COPY.accept.hint]) assert.doesNotMatch(words, /다 됐|다 만들|다 끝/);
    assert.match(REVIEW_TITLE, /확인/);
  });
});

describe('getVerification', () => {
  test('reads the record; none and 404 are both null', async () => {
    const calls = stubFetch((url) => {
      if (url === '/api/runs/r1/verification') return json({ verification: record('verified') });
      if (url === '/api/runs/old/verification') return json({ verification: null });
      return json({ error: '없어요' }, 404);
    });
    assert.equal((await getVerification('r1'))?.level, 'verified');
    assert.equal(await getVerification('old'), null);
    assert.equal(await getVerification('nope'), null);
    assert.equal(calls[0].url, '/api/runs/r1/verification');
  });

  test('another failure throws, so a record already on screen is kept', async () => {
    stubFetch(() => json({ error: '고장' }, 500));
    await assert.rejects(getVerification('r1'), /HTTP 500/);
  });
});
