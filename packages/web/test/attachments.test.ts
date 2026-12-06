import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MAX_TASK_IMAGES, type TaskAttachment } from '@aiteam/shared';
import { attachmentUrl, createFollowUp, createTask } from '../src/api/client';
import {
  ACCEPT_ATTR,
  attachBlockReason,
  attachHint,
  attachmentsCaption,
  base64Bytes,
  base64Of,
  fitsSizeLimit,
  inheritLabel,
  photoMark,
  pickFiles,
  scaledSize,
  sizeLabel,
  toUploads,
  type PreparedImage,
} from '../src/components/attachments/attachModel';
import { createDemoEngine } from '../src/demo/engine';
import { IDS } from '../src/demo/fixture';
import { createDemoFetch } from '../src/demo/network';
import { json, stubFetch } from './helpers';

/** M59 사진 첨부, the browser side: what can be attached, how big it gets, what goes over the wire. */

const file = (type: string, name = 'a') => ({ type, name });

describe('사진 고르기', () => {
  test('png·jpg·webp·gif만 받고, 나머지는 이유를 말한다', () => {
    const { take, message } = pickFiles([file('image/png'), file('image/svg+xml'), file('application/pdf'), file('image/gif')], 0);
    assert.deepEqual(take.map((f) => f.type), ['image/png', 'image/gif']);
    assert.match(message ?? '', /png·jpg·webp·gif 사진만/);
    assert.equal(ACCEPT_ATTR, 'image/png,image/jpeg,image/webp,image/gif');
  });

  test(`이미 붙인 것까지 합쳐 ${MAX_TASK_IMAGES}장까지`, () => {
    const four = pickFiles([file('image/png'), file('image/jpeg'), file('image/webp')], 3);
    assert.equal(four.take.length, 2);
    assert.match(four.message ?? '', /5장까지/);
    assert.deepEqual(pickFiles([file('image/png')], 5).take, []);
    assert.equal(pickFiles([file('image/png')], 0).message, null);
  });

  test('긴 변을 2000px로 줄이고, 작은 사진은 키우지 않는다', () => {
    assert.deepEqual(scaledSize(4000, 3000), { width: 2000, height: 1500 });
    assert.deepEqual(scaledSize(1170, 2532), { width: 924, height: 2000 });
    assert.deepEqual(scaledSize(800, 600), { width: 800, height: 600 });
    assert.deepEqual(scaledSize(2000, 10), { width: 2000, height: 10 });
    assert.deepEqual(scaledSize(30000, 1), { width: 2000, height: 1 }, '1px 밑으로 내려가지 않는다');
  });

  test('base64 길이로 실제 크기를 재고, 5MB를 넘으면 안 된다', () => {
    const b64 = Buffer.from('hello world!').toString('base64');
    assert.equal(base64Bytes(b64), 12);
    assert.equal(base64Bytes(Buffer.from('ab').toString('base64')), 2);
    assert.equal(base64Of('data:image/png;base64,QUJD'), 'QUJD');
    assert.equal(fitsSizeLimit(5 * 1024 * 1024), true);
    assert.equal(fitsSizeLimit(5 * 1024 * 1024 + 1), false);
    assert.equal(sizeLabel(340 * 1024), '340KB');
    assert.equal(sizeLabel(1.25 * 1024 * 1024), '1.3MB');
  });

  test('예약이나 한 줄에 하나씩일 때는 사진을 보낼 수 없다고 미리 말한다', () => {
    assert.equal(attachBlockReason({ count: 0, scheduling: true, splitLines: true }), null, '사진이 없으면 상관없다');
    assert.match(attachBlockReason({ count: 1, scheduling: true, splitLines: false }) ?? '', /예약 작업에는 아직/);
    assert.match(attachBlockReason({ count: 2, scheduling: false, splitLines: true }) ?? '', /한 번에 하나씩/);
    assert.equal(attachBlockReason({ count: 2, scheduling: false, splitLines: false }), null);
  });

  test('안내 문구', () => {
    assert.match(attachHint(0, '⌘'), /⌘\+V로 붙여넣거나 끌어다 놓아도 돼요 · 5장까지/);
    assert.equal(attachHint(5, '⌘'), '5장을 다 붙였어요.');
    assert.equal(inheritLabel(2), '이전 작업의 사진 2장도 함께 보내기');
  });
});

const att = (index: number, inheritedFrom: string | null = null): TaskAttachment => ({
  index,
  mediaType: 'image/png',
  bytes: 10,
  name: `${index}.png`,
  inheritedFrom,
  createdAt: '2026-12-07T00:00:00Z',
});

describe('사진 표시', () => {
  test('목록 카드엔 "사진 N장", 없으면 아무것도', () => {
    assert.equal(photoMark({ attachments: [att(0), att(1)] }), '사진 2장');
    assert.equal(photoMark({}), null);
    assert.equal(photoMark({ attachments: [] }), null);
  });

  test('상세 머리말은 이어받은 사진을 따로 말한다', () => {
    assert.equal(attachmentsCaption([att(0)]), '붙인 사진 1장');
    assert.equal(attachmentsCaption([att(0), att(1, 'p')]), '붙인 사진 2장 · 1장은 이전 작업에서 이어받았어요');
    assert.equal(attachmentsCaption([att(0, 'p')]), '붙인 사진 1장 · 모두 이전 작업에서 이어받았어요');
  });

  test('사진 주소', () => {
    assert.equal(attachmentUrl('t-1', 0), '/api/tasks/t-1/attachments/0');
  });
});

describe('보내는 모양', () => {
  const img: PreparedImage = { id: 'i', name: '버그.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,QUJD', bytes: 3 };

  test('사진은 base64와 이름으로 가고, 없으면 images 칸 자체가 없다', async () => {
    assert.equal(toUploads([]), undefined);
    assert.deepEqual(toUploads([img]), [{ data: 'QUJD', mediaType: 'image/png', name: '버그.png' }]);

    const calls = stubFetch(() => json({ id: 'new' }, 201));
    await createTask({ prompt: '고쳐 주세요', workspacePath: '/w', images: toUploads([img]) });
    await createTask({ prompt: '그냥', workspacePath: '/w', images: toUploads([]) });
    await createFollowUp('t-1', '이어서', { images: toUploads([img]), inheritImages: false });
    await createFollowUp('t-1', '이어서');
    assert.deepEqual((calls[0].body as { images: unknown }).images, [{ data: 'QUJD', mediaType: 'image/png', name: '버그.png' }]);
    assert.equal('images' in (calls[1].body as object), false);
    assert.deepEqual(calls[2].body, { prompt: '이어서', images: [{ data: 'QUJD', mediaType: 'image/png', name: '버그.png' }], inheritImages: false });
    assert.deepEqual(calls[3].body, { prompt: '이어서' }, '예전 모양 그대로');
  });

  test('데모: 사진을 붙여 맡겨도 깨지지 않고, 사진 없는 작업으로 만든다', async () => {
    const engine = createDemoEngine({ now: () => Date.UTC(2026, 11, 7), autoLoop: false, emitDelayMs: 0 });
    const demo = createDemoFetch(engine, { base: new URL('http://demo.test/'), passthrough: undefined });
    const post = (path: string, body: unknown) =>
      demo(`http://demo.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const created = await post('/api/tasks', { prompt: '이 화면 고쳐줘', workspacePath: '/demo/blog', images: toUploads([img]) });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).attachments, undefined);
    const followed = await post(`/api/tasks/${IDS.mergedTask}/follow-up`, { prompt: '이것도', images: toUploads([img]) });
    assert.equal(followed.status, 201);
    engine.dispose();
  });
});
