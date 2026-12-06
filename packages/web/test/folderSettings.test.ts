import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FolderHealthSummary, RunCapture, WorkspaceSettingsView } from '@aiteam/shared';
import { runCaptureUrl } from '../src/api/client';
import { captureSlots } from '../src/components/journey/captureModel';
import {
  folderTitle,
  formErrors,
  formFromView,
  guidesNote,
  healthLine,
  isFormDirty,
  normalizeForm,
  rulesCounter,
  testCommandWarning,
} from '../src/components/term/folderSettingsModel';
import { createDemoEngine } from '../src/demo/engine';
import { createDemoFetch } from '../src/demo/network';

const view = (
  over: Partial<WorkspaceSettingsView['settings']> = {},
  guides = { claudeMd: false, agentsMd: false },
  testCommandAgentBlocked = false,
): WorkspaceSettingsView => ({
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
  testCommandAgentBlocked,
  health: null,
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

  test('안내 문구는 사실대로: 서버가 앞부분 4,000자를 붙여 주고, 둘 다 있으면 CLAUDE.md만 (M59)', () => {
    for (const guides of [
      { claudeMd: true, agentsMd: false },
      { claudeMd: false, agentsMd: true },
      { claudeMd: true, agentsMd: true },
    ]) {
      const note = guidesNote(guides);
      assert.ok(!note.includes('따로 읽'), '팀이 알아서 읽는다는 말은 사실이 아니다');
      assert.match(note, /앞부분 4,000자를 모든 단계에 참고 자료로 붙여 줘요/);
    }
    assert.match(guidesNote({ claudeMd: false, agentsMd: true }), /AGENTS\.md의 앞부분/);
    assert.match(guidesNote({ claudeMd: true, agentsMd: true }), /CLAUDE\.md의 앞부분.*AGENTS\.md는 CLAUDE\.md가 없을 때만/);
    assert.ok(!guidesNote({ claudeMd: true, agentsMd: false }).includes('없을 때만'));
  });

  test('팀원이 못 돌리는 테스트 명령: 저장된 뒤에만 알려 준다 (M59)', () => {
    const blocked = view({ testCommand: 'pnpm test && pnpm lint' }, undefined, true);
    assert.equal(testCommandWarning(blocked, false), '팀원은 이 명령을 직접 못 돌려요. 대신 작업 끝에 서버가 돌려서 확인해요.');
    assert.equal(testCommandWarning(blocked, true), '', '고치는 중에는 저장된 값의 검사 결과를 보여 주지 않는다');
    assert.equal(testCommandWarning(view(), false), '');
    assert.equal(testCommandWarning(null, false), '');
  });
});

describe('마지막 검진 한 줄 (M59 건강검진)', () => {
  const now = new Date(2026, 11, 7, 9, 0);
  const summary = (over: Partial<FolderHealthSummary> = {}): FolderHealthSummary => ({
    status: 'passed',
    checkedAt: new Date(2026, 11, 7, 3, 12).toISOString(),
    headSha: 'abc1234',
    note: '',
    checks: [{ kind: 'test', command: 'pnpm test', status: 'passed', exitCode: 0, durationMs: 14_000, outputTail: '' }],
    ...over,
  });

  test('통과·깨짐·못 돌림·없음 + 언제, 색으로도 구분', () => {
    const passed = healthLine(summary(), now);
    assert.match(passed.text, /^마지막 검진: 통과 · /);
    assert.match(passed.text, /03:12/);
    assert.equal(passed.tone, 'ok');
    assert.match(passed.title, /토큰은 안 써요/);
    assert.match(passed.title, /테스트 pnpm test → 통과, 14초/);

    const broken = healthLine(
      summary({
        status: 'broken',
        checks: [
          { kind: 'test', command: 'pnpm test', status: 'passed', exitCode: 0, durationMs: 1_000, outputTail: '' },
          { kind: 'typecheck', command: 'pnpm run typecheck', status: 'failed', exitCode: 2, durationMs: 3_000, outputTail: '' },
        ],
      }),
      now,
    );
    assert.match(broken.text, /^마지막 검진: 깨짐/);
    assert.equal(broken.tone, 'danger');
    assert.match(broken.title, /타입 검사 pnpm run typecheck → 실패 \(종료 코드 2\)/);
    assert.match(broken.title, /할 일 제안/);

    assert.equal(healthLine(summary({ status: 'error' }), now).tone, 'warn');
    assert.match(healthLine(summary({ status: 'none', checks: [] }), now).text, /검사할 것 없음/);
  });

  test('검사하면서 파일이 바뀐 건 줄에 같이 보여 준다', () => {
    assert.match(healthLine(summary({ note: '검사하면서 파일이 바뀌었어요' }), now).text, / · 검사하면서 파일이 바뀌었어요$/);
  });

  test('아직 검진 전이면 그렇다고만', () => {
    assert.deepEqual(
      { text: healthLine(null, now).text, tone: healthLine(null, now).tone },
      { text: '마지막 검진: 아직 안 했어요', tone: 'muted' },
    );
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
    assert.equal(first.body.health.status, 'passed', '데모 폴더도 마지막 검진 결과가 있어요');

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
