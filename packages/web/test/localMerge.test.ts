import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LocalMergePreview, TaskStatus } from '@aiteam/shared';
import type { RunBrief } from '../src/api/client';
import { LocalMergeError, getLocalMergePreview, mergeRunPr, mergeTaskLocally } from '../src/api/client';
import { ACTION_COPY } from '../src/components/shell/detail/actionCopy';
import {
  bannerFor,
  isolatedChipTitle,
  isolationNote,
  landingView,
  localMergeButton,
  localMergeFacts,
  localMergeNotice,
  prMergeNotice,
  taskActions,
  type BannerKind,
} from '../src/components/shell/detail/taskDetailModel';
import { mineReason } from '../src/components/shell/list/rowText';
import { CARRIED_NOTE, LOCAL_MERGE_NOTE, classifyAll } from '../src/components/taskQueue/queueGroups';
import {
  ISOLATED_BY_DEFAULT,
  ISOLATED_HINT,
  ISOLATED_LABEL,
  folderSummaries,
} from '../src/components/taskQueue/taskQueueModel';
import { json, makeTask, stubFetch } from './helpers';

/*
 * M59-E: a task that worked in its own workspace leaves the owner's folder
 * alone; its result comes in with 내 폴더에 반영. These pin how the list, the
 * task pane and the API client tell that story — without GitHub.
 */

const ALL_STATUSES: TaskStatus[] = ['pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled'];
const MERGED = '2026-12-01T00:00:00.000Z';

const brief = (over: Partial<RunBrief> = {}): RunBrief => ({
  prNumber: null,
  prUrl: null,
  prMergedAt: null,
  lastPauseReason: null,
  currentStage: null,
  ...over,
});

/** A finished task in its own workspace, on branch `aiteam/x`. */
const isolatedDone = (over: Parameters<typeof makeTask>[0] = {}) =>
  makeTask({ status: 'completed', runId: 'r1', isolated: true, workBranch: 'aiteam/x', ...over });

const preview = (over: Partial<LocalMergePreview> = {}): LocalMergePreview => ({
  taskId: 't',
  folder: '/Users/me/projects/app',
  targetBranch: 'main',
  sourceBranch: 'aiteam/x',
  files: ['a.ts', 'b.ts'],
  fileCount: 2,
  commitCount: 3,
  includes: [],
  alreadyMerged: false,
  blockedReason: null,
  dirtyFiles: [],
  ...over,
});

describe('where a separate workspace result stands', () => {
  test('finished, no PR, not landed: waiting for 내 폴더에 반영', () => {
    const t = isolatedDone();
    assert.deepEqual(landingView(t, brief(), [t]), { localPending: true, carried: false, landedLocally: false });
  });

  test('landed without a PR: 내 폴더에 반영됨', () => {
    const t = isolatedDone();
    assert.deepEqual(landingView(t, brief({ prMergedAt: MERGED }), [t]), {
      localPending: false,
      carried: false,
      landedLocally: true,
    });
  });

  test('a PR is the way in when there is one — not the local merge, and a PR merge is not "landed locally"', () => {
    const t = isolatedDone();
    assert.equal(landingView(t, brief({ prNumber: 4 }), [t]).localPending, false);
    assert.equal(landingView(t, brief({ prNumber: 4, prMergedAt: MERGED }), [t]).landedLocally, false);
  });

  test('a task in the folder itself never waits for one', () => {
    const t = makeTask({ status: 'completed', runId: 'r1' });
    assert.deepEqual(landingView(t, brief(), [t]), { localPending: false, carried: false, landedLocally: false });
  });

  test('a later task on the same branch carries it — unless that one failed or was stopped', () => {
    const parent = isolatedDone({ position: 1 });
    const child = isolatedDone({ position: 2, isolatedReason: 'parent', status: 'running' });
    assert.deepEqual(landingView(parent, brief(), [parent, child]), { localPending: false, carried: true, landedLocally: false });
    for (const status of ['failed', 'cancelled'] as const) {
      const stopped = { ...child, status };
      assert.equal(landingView(parent, brief(), [parent, stopped]).localPending, true, status);
    }
  });
});

describe('the task pane offers 내 폴더에 반영', () => {
  test('the 내 차례 card carries it, so the header does not repeat it', () => {
    const t = isolatedDone();
    const landing = landingView(t, brief(), [t]);
    const banner = bannerFor(t, landing.localPending);
    assert.equal(banner, 'merge');
    const p = taskActions(t, { hasOpenPr: false, banner, localMerge: landing.localPending });
    assert.ok(!p.visible.includes('mergeLocal') && !p.more.includes('mergeLocal'));
    assert.ok(!p.visible.includes('merge'));
  });

  test('without the card (no banner) it is the header button', () => {
    const t = isolatedDone();
    assert.deepEqual(taskActions(t, { hasOpenPr: false, banner: null, localMerge: true }).visible, ['mergeLocal']);
  });

  test('a PR wins over the local merge: only 이대로 반영하기 applies', () => {
    const t = isolatedDone();
    const p = taskActions(t, { hasOpenPr: true, banner: null, localMerge: true });
    assert.deepEqual(p.visible, ['merge']);
    assert.ok(!p.more.includes('mergeLocal'));
  });

  test('never offered before the task is finished; no action appears twice', () => {
    for (const status of ALL_STATUSES) {
      for (const localMerge of [false, true]) {
        const t = makeTask({ status });
        const banner: BannerKind | null = bannerFor(t, localMerge);
        const p = taskActions(t, { hasOpenPr: false, banner, localMerge });
        const all = [...p.visible, ...p.more];
        assert.equal(new Set(all).size, all.length, `${status} ${localMerge}`);
        if (status !== 'completed') assert.ok(!all.includes('mergeLocal'), status);
      }
    }
  });

  test('the button and the list row speak plain Korean, and the row works without GitHub', () => {
    assert.equal(ACTION_COPY.mergeLocal.label, '내 폴더에 반영');
    assert.match(ACTION_COPY.mergeLocal.hint, /먼저 보여 줘요/);
    assert.equal(mineReason('merge'), '이대로 반영할지 정해 주세요');
  });
});

describe('the line under the header', () => {
  test('moved off a folder with unsaved changes: says so, and that the folder waits for 내 폴더에 반영', () => {
    const running = makeTask({ status: 'running', isolated: true, isolatedReason: 'dirty-folder', workBranch: 'aiteam/x' });
    const note = isolationNote(running, landingView(running, undefined, [running]), null);
    assert.equal(
      note,
      '폴더에 저장 안 된 변경이 있어서, 건드리지 않게 따로 작업 공간에서 해요. 결과는 끝난 뒤 ‘내 폴더에 반영’을 눌러야 내 폴더에 들어와요.',
    );
    const done = isolatedDone({ isolatedReason: 'dirty-folder' });
    // Finished and waiting: the 내 차례 card already says what to do.
    assert.equal(
      isolationNote(done, landingView(done, brief(), [done]), null),
      '폴더에 저장 안 된 변경이 있어서, 건드리지 않게 따로 작업 공간에서 했어요.',
    );
  });

  test('continuing unmerged work, and a parent carried by its follow-up', () => {
    const parent = isolatedDone({ position: 1 });
    const child = isolatedDone({ position: 2, status: 'pending', isolatedReason: 'parent' });
    assert.match(isolationNote(child, landingView(child, undefined, [parent, child]), null) ?? '', /앞 작업에 이어서/);
    assert.equal(
      isolationNote(parent, landingView(parent, brief(), [parent, child]), null),
      '이어서 시킨 작업을 반영하면 이 결과도 함께 들어와요.',
    );
  });

  test('nothing once landed, nothing for a task in the folder; the chip says why it is separate', () => {
    const t = isolatedDone({ isolatedReason: 'dirty-folder' });
    assert.equal(
      isolationNote(t, landingView(t, brief({ prMergedAt: MERGED }), [t]), null),
      '폴더에 저장 안 된 변경이 있어서, 건드리지 않게 따로 작업 공간에서 했어요.',
    );
    assert.equal(isolationNote(isolatedDone(), landingView(isolatedDone(), brief({ prMergedAt: MERGED }), []), null), null);
    const plain = makeTask({ status: 'running' });
    assert.equal(isolationNote(plain, landingView(plain, undefined, [plain]), null), null);
    assert.match(isolatedChipTitle('dirty-folder'), /저장 안 된 변경/);
    assert.match(isolatedChipTitle('parent'), /앞 작업/);
    assert.match(isolatedChipTitle(null), /내 폴더를 건드리지 않도록/);
  });
});

describe('the confirmation says which folder, which branch, how many files', () => {
  test('facts in order, and the button words', () => {
    const facts = localMergeFacts(preview());
    assert.deepEqual(
      facts.map((f) => [f.label, f.value]),
      [
        ['내 폴더', 'app'],
        ['들어갈 가지', '「main」'],
        ['가져올 가지', '「aiteam/x」'],
        ['바뀌는 파일', '2개 · 커밋 3개'],
      ],
    );
    assert.equal(facts[0].title, '/Users/me/projects/app');
    assert.equal(localMergeButton(preview()), '반영하기');
    assert.equal(localMergeButton(preview({ alreadyMerged: true })), '반영한 걸로 표시');
    assert.equal(localMergeFacts(preview({ alreadyMerged: true })).length, 3);
  });

  test('what the header says afterwards', () => {
    const done = { ok: true as const, alreadyMerged: false, fastForward: true, targetBranch: 'main', fileCount: 2, landedTaskIds: ['a'] };
    assert.equal(localMergeNotice(done), '내 폴더(「main」)에 반영했어요 · 파일 2개.');
    assert.equal(
      localMergeNotice({ ...done, landedTaskIds: ['a', 'b', 'c'] }),
      '내 폴더(「main」)에 반영했어요 · 파일 2개. 앞에서 이어 온 작업 2개도 함께 들어왔어요.',
    );
    assert.match(localMergeNotice({ ...done, alreadyMerged: true }), /이미 내 폴더에/);
    // M62: a merge commit was never tested as one; a fast-forward is what the tests saw.
    assert.match(localMergeNotice({ ...done, fastForward: false }), /합친 결과는 아직 테스트하지 않았어요\./);
    assert.doesNotMatch(localMergeNotice(done), /테스트/);
    assert.doesNotMatch(localMergeNotice({ ...done, alreadyMerged: true, fastForward: false }), /테스트/);
    assert.equal(prMergeNotice(null), '반영했어요.');
    assert.equal(prMergeNotice({ pulled: true, message: '내 폴더(「main」)에도 가져왔어요.' }), '반영했어요. 내 폴더(「main」)에도 가져왔어요.');
  });
});

describe('the list and the folder tabs', () => {
  test('a separate workspace result waiting is 내 차례 (반영하면 끝); landed it is 반영됨', () => {
    const waiting = isolatedDone({ id: 'w', runId: 'r1' });
    const landed = isolatedDone({ id: 'l', runId: 'r2', workBranch: 'aiteam/y' });
    const rows = classifyAll([waiting, landed], {
      runs: { r1: brief(), r2: brief({ prMergedAt: MERGED }) },
      blockedIds: new Set(),
    });
    const w = rows.find((r) => r.task.id === 'w')!;
    assert.deepEqual([w.group, w.kind, w.state, w.note], ['mine', 'merge', '반영하면 끝', LOCAL_MERGE_NOTE]);
    const l = rows.find((r) => r.task.id === 'l')!;
    assert.deepEqual([l.group, l.state], ['done', '반영됨']);
  });

  test('a parent carried by its follow-up is 끝 with a note, and only the follow-up asks', () => {
    const parent = isolatedDone({ id: 'p', runId: 'r1', position: 1 });
    const child = isolatedDone({ id: 'c', runId: 'r2', position: 2, isolatedReason: 'parent' });
    const rows = classifyAll([parent, child], { runs: { r1: brief(), r2: brief() }, blockedIds: new Set() });
    const p = rows.find((r) => r.task.id === 'p')!;
    assert.deepEqual([p.group, p.state, p.note], ['done', '끝', CARRIED_NOTE]);
    assert.equal(rows.find((r) => r.task.id === 'c')!.group, 'mine');
  });

  test('folder tabs count it as needing the owner', () => {
    const t = isolatedDone({ workspacePath: '/p/a', runId: 'r1' });
    const [f] = folderSummaries([t], new Set(), { r1: { prNumber: null, prMergedAt: null } });
    assert.deepEqual([f.review, f.done, f.needsMe], [1, 0, 1]);
    const [landed] = folderSummaries([t], new Set(), { r1: { prNumber: null, prMergedAt: MERGED } });
    assert.deepEqual([landed.review, landed.done], [0, 1]);
  });
});

describe('a new task', () => {
  test('works in its own workspace unless turned off, and the switch says the folder waits for 내 폴더에 반영', () => {
    assert.equal(ISOLATED_BY_DEFAULT, true);
    assert.match(ISOLATED_LABEL, /추천/);
    assert.match(ISOLATED_HINT, /내 폴더는 그대로/);
    assert.match(ISOLATED_HINT, /‘내 폴더에 반영’을 눌러야 들어와요/);
  });
});

describe('api client', () => {
  test('getLocalMergePreview reads the preview; a refusal is a plain error', async () => {
    const calls = stubFetch((url) => (url === '/api/tasks/t1/local-merge' ? json(preview()) : json({ error: '작업을 찾지 못했어요' }, 404)));
    assert.equal((await getLocalMergePreview('t1')).fileCount, 2);
    assert.equal(calls[0].method, 'GET');
    await assert.rejects(getLocalMergePreview('nope'), /작업을 찾지 못했어요/);
  });

  test('mergeTaskLocally posts, and a conflict comes back with its files', async () => {
    const calls = stubFetch((url) =>
      url === '/api/tasks/ok/local-merge'
        ? json({ ok: true, alreadyMerged: false, fastForward: false, targetBranch: 'main', fileCount: 1, landedTaskIds: ['ok'] })
        : json(
            { ok: false, reason: 'conflict', message: '겹치는 곳이 있어서 되돌렸어요', conflictFiles: ['a.ts'], error: '겹치는 곳이 있어서 되돌렸어요' },
            409,
          ),
    );
    const done = await mergeTaskLocally('ok');
    assert.equal(done.targetBranch, 'main');
    assert.equal(calls[0].method, 'POST');
    const err = await mergeTaskLocally('bad').then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof LocalMergeError);
    assert.equal(err.message, '겹치는 곳이 있어서 되돌렸어요');
    assert.equal(err.reason, 'conflict');
    assert.deepEqual(err.conflictFiles, ['a.ts']);
    assert.deepEqual(err.dirtyFiles, []);
  });

  test('mergeRunPr hands back what happened to the owner folder', async () => {
    stubFetch(() => json({ merged: true, localSync: { pulled: false, message: '내 폴더에 저장하지 않은 변경이 있어서 아직 가져오지 않았어요.' } }));
    assert.deepEqual(await mergeRunPr('r1'), {
      localSync: { pulled: false, message: '내 폴더에 저장하지 않은 변경이 있어서 아직 가져오지 않았어요.' },
    });
    stubFetch(() => json({ merged: true }));
    assert.deepEqual(await mergeRunPr('r1'), { localSync: null });
  });
});
