import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RunCapture, WorkspaceSettingsView } from '@aiteam/shared';
import { runCaptureUrl } from '../src/api/client';
import { captureSlots } from '../src/components/journey/captureModel';
import {
  folderTitle,
  formErrors,
  formFromView,
  guidesNote,
  isFormDirty,
  normalizeForm,
  rulesCounter,
} from '../src/components/term/folderSettingsModel';
import { createDemoEngine } from '../src/demo/engine';
import { createDemoFetch } from '../src/demo/network';

const view = (over: Partial<WorkspaceSettingsView['settings']> = {}, guides = { claudeMd: false, agentsMd: false }): WorkspaceSettingsView => ({
  settings: {
    workspacePath: '/Users/me/shop',
    setupCommand: 'pnpm install',
    testCommand: 'pnpm test',
    rules: '한국어로',
    previewCommand: '',
    previewUrl: '',
    updatedAt: '2026-12-06T01:00:00.000Z',
    ...over,
  },
  guides,
});

describe('폴더 설정 편집기 (M56 ⑨)', () => {
  test('불러온 설정 → 입력칸, 없으면 빈 칸', () => {
    assert.deepEqual(formFromView(null), { setupCommand: '', testCommand: '', rules: '', previewCommand: '', previewUrl: '' });
    const form = formFromView(view());
    assert.equal(form.setupCommand, 'pnpm install');
    assert.ok(!('workspacePath' in form) && !('updatedAt' in form));
  });

  test('앞뒤 공백만 바뀐 건 바뀐 게 아니다', () => {
    const saved = formFromView(view());
    assert.equal(isFormDirty({ ...saved, setupCommand: '  pnpm install ' }, saved), false);
    assert.equal(isFormDirty({ ...saved, testCommand: 'pnpm test:unit' }, saved), true);
    assert.equal(normalizeForm({ ...saved, rules: '\n 규칙 \n' }).rules, '규칙');
  });

  test('저장 전에 서버와 같은 검사를 한다', () => {
    const saved = formFromView(view());
    assert.deepEqual(formErrors(saved), {});
    assert.ok(formErrors({ ...saved, previewCommand: 'pnpm dev' }).previewUrl, '주소 없이 명령만');
    assert.ok(formErrors({ ...saved, previewCommand: 'pnpm dev', previewUrl: 'https://naver.com' }).previewUrl);
    assert.deepEqual(formErrors({ ...saved, previewCommand: 'pnpm dev', previewUrl: ' http://localhost:5600 ' }), {});
    assert.ok(formErrors({ ...saved, setupCommand: 'a\nb' }).setupCommand);
  });

  test('규칙 글자 수 표시', () => {
    assert.deepEqual(rulesCounter('abc'), { text: '3 / 4,000', over: false });
    assert.equal(rulesCounter('x'.repeat(4001)).over, true);
  });

  test('CLAUDE.md · AGENTS.md 안내 문구', () => {
    assert.equal(guidesNote(undefined), '');
    assert.match(guidesNote({ claudeMd: false, agentsMd: false }), /없어요/);
    assert.match(guidesNote({ claudeMd: true, agentsMd: false }), /CLAUDE\.md이\(가\) 있어요/);
    assert.match(guidesNote({ claudeMd: true, agentsMd: true }), /CLAUDE\.md · AGENTS\.md/);
    assert.equal(folderTitle('/Users/me/shop/'), 'shop');
  });
});

describe('화면 전/후 (M56 ⑥)', () => {
  const before: RunCapture = { kind: 'before', capturedAt: '2026-12-06T01:00:00.000Z' };
  const after: RunCapture = { kind: 'after', capturedAt: '2026-12-06T02:00:00.000Z' };

  test('캡처가 하나도 없으면 칸을 만들지 않는다 (섹션 자체가 없음)', () => {
    assert.deepEqual(captureSlots([], false), []);
    assert.deepEqual(captureSlots(undefined, true), []);
  });

  test('항상 전 → 후 순서, 빈 칸은 진행 중이면 "끝나면 찍어요"', () => {
    const slots = captureSlots([after, before], false);
    assert.deepEqual(slots.map((s) => [s.kind, s.label, s.capture?.capturedAt]), [
      ['before', '작업 전', before.capturedAt],
      ['after', '작업 후', after.capturedAt],
    ]);
    const going = captureSlots([before], true);
    assert.equal(going[1].capture, null);
    assert.equal(going[1].emptyText, '작업이 끝나면 찍어요');
    assert.equal(captureSlots([before], false)[1].emptyText, '찍지 못했어요');
  });

  test('이미지 주소: 실행 번호를 인코딩하고 시각으로 캐시를 깬다', () => {
    assert.equal(runCaptureUrl('r-1', 'before'), '/api/runs/r-1/captures/before.png');
    assert.equal(runCaptureUrl('a/b', 'after', '2026-12-06T02:00:00.000Z'), '/api/runs/a%2Fb/captures/after.png?v=2026-12-06T02%3A00%3A00.000Z');
  });
});

describe('데모: 폴더 설정과 화면 캡처', () => {
  const BASE = new URL('http://demo.test/');
  const engine = createDemoEngine({ now: () => Date.UTC(2026, 11, 6, 3), autoLoop: false, emitDelayMs: 0 });
  const f = createDemoFetch(engine, { base: BASE });
  const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });

  test('예시 값으로 열리고, 저장하면 그 값이 다시 읽힌다', async () => {
    const path = encodeURIComponent('/demo/todo-app');
    const first = await json(await f(`${BASE.origin}/api/workspace-settings?path=${path}`));
    assert.equal(first.status, 200);
    assert.equal(first.body.settings.setupCommand, 'pnpm install');
    assert.equal(first.body.settings.previewUrl, 'http://localhost:5600');
    assert.equal(first.body.guides.claudeMd, true);

    const put = (body: unknown) =>
      f(`${BASE.origin}/api/workspace-settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then(json);
    const saved = await put({ path: '/demo/todo-app', testCommand: ' pnpm vitest ' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.settings.testCommand, 'pnpm vitest');
    assert.ok(saved.body.settings.updatedAt);
    const again = await json(await f(`${BASE.origin}/api/workspace-settings?path=${path}`));
    assert.equal(again.body.settings.testCommand, 'pnpm vitest');

    assert.equal((await put({ path: '/demo/todo-app', previewUrl: 'https://example.com' })).status, 400);
  });

  test('캡처 목록은 비어 있다 — 깨진 이미지가 없다', async () => {
    const res = await json(await f(`${BASE.origin}/api/runs/run-anything/captures`));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.captures, []);
  });
});
